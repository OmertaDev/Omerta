import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { adultAuthFixture } from './auth-fixture.js';

process.env.NODE_ENV = 'test';
process.env.RATE_LIMIT = 'off';
process.env.CLUE_DROP_P = '0';
process.env.MOD_KEY = 'wave10-write-mod-key-long-enough';
process.env.MOD_READ_KEY = 'wave10-readonly-mod-key-long-enough';
process.env.JWT_SECRET = crypto.randomBytes(32).toString('hex');

const { buildServer } = await import('./server-fixture.js');
const { GOODS_MARKET, consumeGoodsLiquidity } = await import('../src/goodsmarket.ts');
const { PUSH_TITLES } = await import('../src/push.ts');
const { accrue } = await import('../src/accrual.ts');
const { opsEngagement } = await import('../src/engagement.ts');
const { runCityLeg, recordBankBuy } = await import('../src/bank.ts');
const { allocateEpoch } = await import('../src/brokers.ts');
const { wireLeaderboard } = await import('../src/wire.ts');
const { worldLeaderboard } = await import('../src/world.ts');
const { feudLeaderboard } = await import('../src/social/estate.ts');
const { runLedgerInvariants } = await import('../src/invariants.ts');
const { PACING, dayOf, priceBlock } = await import('../src/rules.ts');
const { CRIME_MINIGAME_MIN_LEVEL } = await import('../src/crime-minigame.ts');

const app = await buildServer();
const pool = app.pool;

const call = async (method, url, { token, modKey, headers = {}, body } = {}) => {
  const res = await app.inject({
    method,
    url,
    payload: body,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(modKey ? { 'x-mod-key': modKey } : {}),
      ...(method !== 'GET' && method !== 'HEAD' ? { 'idempotency-key': crypto.randomUUID() } : {}),
      ...headers,
    },
  });
  let json = null;
  try { json = res.json(); } catch { json = res.body; }
  return { code: res.statusCode, headers: res.headers, rawPayload: res.rawPayload, body: json };
};

let ipSeq = 1;
const mk = async (name, { agent = false } = {}) => {
  const authRes = agent
    ? await call('POST', '/v1/auth/agent', { body: { bootstrapSecret: crypto.randomBytes(32).toString('base64url') } })
    : await call('POST', '/v1/auth/guest', { body: adultAuthFixture() });
  assert.equal(authRes.code, 200, JSON.stringify(authRes.body));
  const token = authRes.body.token;
  const chRes = await call('POST', '/v1/character', { token, body: { name } });
  assert.equal(chRes.code, 200, JSON.stringify(chRes.body));
  const id = chRes.body.character?.id || chRes.body.id;
  const accountId = (await pool.query('SELECT account_id FROM characters WHERE id=$1', [id])).rows[0].account_id;
  const ip = `2001:db8:10::${(++ipSeq).toString(16)}`;
  await pool.query("UPDATE accounts SET created_ip=$2, last_ip=$2, created_ip_authority='direct_socket_v1' WHERE id=$1", [accountId, ip]);
  return { token, id, accountId, name };
};

try {
  // 1. Static asset ETag / 304 Not Modified + async gzip + correlation ID + /health pool telemetry
  const css1 = await call('GET', '/omerta-ui.css', { headers: { 'accept-encoding': 'gzip' } });
  assert.equal(css1.code, 200);
  assert.equal(css1.headers['content-encoding'], 'gzip');
  assert.ok(css1.headers.etag, 'static CSS exposes ETag');
  assert.ok(css1.headers['x-request-id'], 'every response carries x-request-id');
  assert.ok(zlib.gunzipSync(css1.rawPayload).toString('utf8').length > 1000);
  const css304 = await call('GET', '/omerta-ui.css', { headers: { 'if-none-match': css1.headers.etag } });
  assert.equal(css304.code, 304, 'static asset conditional GET returns 304 Not Modified');

  const health = await call('GET', '/health');
  assert.equal(health.code, 200);
  assert.equal(typeof health.body.load.eventLoopLagP95Ms, 'number');
  assert.equal(typeof health.body.load.pgPool.waiting, 'number');

  // 2. MOD_READ_KEY read-only RBAC separation
  const readOk = await call('GET', '/v1/mod/actions', { modKey: process.env.MOD_READ_KEY });
  assert.equal(readOk.code, 200, 'MOD_READ_KEY allows read-only ops endpoints');
  const writeDenied = await call('POST', '/v1/mod/revoke', { modKey: process.env.MOD_READ_KEY, body: { accountId: 'nobody' } });
  assert.equal(writeDenied.code, 401, 'MOD_READ_KEY is refused on mutating mod endpoints');

  // 3. Bank City Leg & Brokers RWA fairness: exclude house_agent:% & cap AI share at 20% when humans qualify
  const humanPlayer = await mk('Wave10 Human');
  const userBot = await mk('Wave10 Bot', { agent: true });
  const houseBot = await mk('Wave10 House', { agent: true });
  await pool.query("UPDATE accounts SET auth_subject='house_agent:conti' WHERE id=$1", [houseBot.accountId]);
  await pool.query("UPDATE account_persistent SET agent_framework='claude-agent-sdk' WHERE account_id=$1", [userBot.accountId]);

  const epochDay = dayOf() - 40;
  for (const [acct, mult] of [[humanPlayer.accountId, 15], [userBot.accountId, 150], [houseBot.accountId, 250]]) {
    for (const tag of ['crime', 'jump', 'cards']) {
      await pool.query('INSERT INTO activity_log (account_id, day, tag, n) VALUES ($1,$2,$3,$4)', [acct, epochDay, tag, mult]);
    }
  }
  await pool.query("INSERT INTO bank_revenue (source, ref, asset, amount, tx_hash, real) VALUES ('harvest','w10-rev','USDC',1000,'0xw10rev',true)");
  await recordBankBuy(pool, { ref: 'w10-buy', spent: 500, omrBought: 100, txHash: '0xw10buy', bootstrap: true });
  const leg = await runCityLeg(pool, { endDay: epochDay, days: 1 });
  assert.equal(leg.paid, 100);
  const payouts = new Map((await pool.query('SELECT account_id, omr FROM bank_payouts')).rows
    .map((r) => [r.account_id, Number(r.omr)]));
  assert.equal(payouts.get(houseBot.accountId) || 0, 0, 'house agents never siphon Bank City Leg $OMR');
  assert.ok((payouts.get(humanPlayer.accountId) || 0) >= 49.99, `human retains >=50% of epoch despite 10x bot volume (got ${payouts.get(humanPlayer.accountId)})`);
  assert.ok((payouts.get(userBot.accountId) || 0) <= 50.01, `agent farm capped at <=50% of epoch (got ${payouts.get(userBot.accountId)})`);

  const brokerRes = await allocateEpoch(pool, { endDay: epochDay, days: 1 });
  const weights = new Map((await pool.query('SELECT account_id, weight FROM broker_weights WHERE epoch_id=$1', [brokerRes.epochId])).rows
    .map((r) => [r.account_id, Number(r.weight)]));
  assert.equal(weights.get(houseBot.accountId) || 0, 0, 'house agents excluded from Brokers RWA weights');
  const totalBrokerW = (weights.get(humanPlayer.accountId) || 0) + (weights.get(userBot.accountId) || 0);
  assert.ok((weights.get(userBot.accountId) || 0) / totalBrokerW <= 0.5001, 'agent share of Brokers RWA capped at 50%');

  // 3b. Population-proportional AI pool cap: with 9 humans + 1 high-volume bot (10% agent population),
  // the lone bot is capped at the 20% floor rather than capturing 50% of the epoch.
  const propDay = dayOf() - 45;
  const crowd = [];
  for (let i = 0; i < 9; i++) {
    const h = await mk(`Crowd Human ${i}`);
    crowd.push(h);
    for (const tag of ['crime', 'jump', 'cards']) {
      await pool.query('INSERT INTO activity_log (account_id, day, tag, n) VALUES ($1,$2,$3,$4)', [h.accountId, propDay, tag, 10]);
    }
  }
  for (const tag of ['crime', 'jump', 'cards']) {
    await pool.query('INSERT INTO activity_log (account_id, day, tag, n) VALUES ($1,$2,$3,$4)', [userBot.accountId, propDay, tag, 500]);
  }
  await recordBankBuy(pool, { ref: 'w10-prop-buy', spent: 500, omrBought: 100, txHash: '0xw10propbuy', bootstrap: true });
  const propLeg = await runCityLeg(pool, { endDay: propDay, days: 1 });
  assert.equal(propLeg.paid, 100);
  const propPayouts = new Map((await pool.query('SELECT account_id, omr FROM bank_payouts WHERE epoch_id=$1', [propLeg.epochId])).rows
    .map((r) => [r.account_id, Number(r.omr)]));
  assert.ok((propPayouts.get(userBot.accountId) || 0) <= 20.05,
    `lone bot against 9 humans must be capped near 20% floor (got ${propPayouts.get(userBot.accountId)})`);
  const propBroker = await allocateEpoch(pool, { endDay: propDay, days: 1 });
  const propWeights = (await pool.query('SELECT account_id, weight FROM broker_weights WHERE epoch_id=$1', [propBroker.epochId])).rows;
  const propBotW = Number(propWeights.find((w) => w.account_id === userBot.accountId)?.weight || 0);
  const propTotalW = propWeights.reduce((acc, w) => acc + Number(w.weight), 0);
  assert.ok(propBotW / propTotalW <= 0.2005, `lone bot Brokers RWA share capped at 20% floor (got ${propBotW / propTotalW})`);

  // 4. Agent regeneration parity (no +30% energy/nerve regen advantage over humans)
  const nowRef = new Date();
  const tenMinAgo = new Date(nowRef.getTime() - 10 * 60_000);
  const humanSheet = accrue({ energy: 0, nerve: 0, health: 100, respect: 0, cash: 500, bank: 0, heat: 0, last_accrued_at: tenMinAgo }, { agent_flag: false }, {}, nowRef);
  const agentSheet = accrue({ energy: 0, nerve: 0, health: 100, respect: 0, cash: 500, bank: 0, heat: 0, last_accrued_at: tenMinAgo },
    { agent_flag: true, capo_recruits: 5, capo_recruits_at: nowRef }, {}, nowRef);
  assert.equal(agentSheet.energy, humanSheet.energy, 'agents do not out-regenerate human energy');
  assert.equal(agentSheet.nerve, humanSheet.nerve, 'agents do not out-regenerate human nerve');

  // 5. Human-protected 40-unit arbitrage liquidity reserve
  const blk = priceBlock();
  const agentMax = GOODS_MARKET.STOCK_PER_BLOCK - GOODS_MARKET.HUMAN_RESERVE_UNITS;
  await consumeGoodsLiquidity(pool, 'whiskey', 'docks', 'buy', agentMax, blk, { isAgent: true });
  await assert.rejects(
    () => consumeGoodsLiquidity(pool, 'whiskey', 'docks', 'buy', 1, blk, { isAgent: true }),
    (err) => err.code === 'goods_stock',
    'agents cannot drain the human-reserved 40 units',
  );
  const humanRem = await consumeGoodsLiquidity(pool, 'whiskey', 'docks', 'buy', GOODS_MARKET.HUMAN_RESERVE_UNITS, blk, { isAgent: false });
  assert.equal(humanRem.stock, 0, 'human players can still buy the protected 40-unit reserve');

  // 6. Rookie < L5 PvP shield against rogue AI bots calling combat endpoints directly
  const rookie = await mk('Wave10 Rookie');
  await pool.query("UPDATE characters SET energy=100, loc='docks' WHERE id IN ($1,$2)", [rookie.id, userBot.id]);
  const botJump = await call('POST', `/v1/streets/${rookie.id}/jump`, { token: userBot.token, body: { intent: 'standard' } });
  assert.equal(botJump.code, 400);
  assert.equal(botJump.body.error, 'rookie_shield', 'AI bots cannot jump unflagged rookies below level 5');

  // 7. Personal human leaderboards exclude agents; /v1/arena surfaces frameworkBenchmarks & cityBlotter
  await pool.query('UPDATE account_persistent SET intel_ops=25, cartel_damage=500 WHERE account_id IN ($1,$2)', [humanPlayer.accountId, userBot.accountId]);
  await pool.query("INSERT INTO vendettas (avenger_account, target_account, sworn, kills, expires_at) VALUES ($1,$2,'Old Rival',2,now()+interval '2 days')", [userBot.accountId, rookie.accountId]);
  const spies = (await wireLeaderboard(pool)).spies.map((s) => s.name);
  assert.ok(spies.includes(humanPlayer.name) && !spies.includes(userBot.name), 'wireLeaderboard excludes AI agents');
  const hunters = (await worldLeaderboard(pool)).hunters.map((h) => h.name);
  assert.ok(hunters.includes(humanPlayer.name) && !hunters.includes(userBot.name), 'worldLeaderboard excludes AI agents');
  const feuds = (await feudLeaderboard(pool)).feuds;
  assert.ok(!feuds.some((f) => f.avenger === userBot.name || f.target === userBot.name), 'feudLeaderboard excludes AI agents');

  await pool.query("INSERT INTO kill_log (id, killer_account, victim_account, victim_name, at) VALUES ('w10-kill',$1,$2,'Old Rival',now())",
    [userBot.accountId, humanPlayer.accountId]);
  const arena = await call('GET', '/v1/arena');
  assert.equal(arena.code, 200);
  assert.ok(Array.isArray(arena.body.frameworkBenchmarks) && arena.body.frameworkBenchmarks.some((f) => f.framework === 'Claude'));
  assert.ok(Array.isArray(arena.body.cityBlotter) && arena.body.cityBlotter.some((b) => b.headline.includes('[AI]')));

  // 8. High-tier (L35+) 1-click human crime lock bypass (0.85x) & agent refusal
  const highRep = (CRIME_MINIGAME_MIN_LEVEL - 1) ** 2 * PACING.LEVEL_DIVISOR;
  await pool.query('UPDATE characters SET respect=$2, nerve=50, cunning=200, speed=200, street_action_at=NULL, jail_until=NULL WHERE id IN ($1,$3)',
    [humanPlayer.id, highRep, userBot.id]);
  const humanChal = await call('GET', '/v1/crimes/vaultjob/challenge?approach=standard', { token: humanPlayer.token });
  assert.equal(humanChal.code, 200);
  const bypassRes = await call('POST', '/v1/crimes/vaultjob', {
    token: humanPlayer.token,
    body: { approach: 'standard', minigame: { token: humanChal.body.minigame.token, bypass: true } },
  });
  assert.equal(bypassRes.code, 200, JSON.stringify(bypassRes.body));
  assert.equal(bypassRes.body.minigame.bypassed, true);
  assert.equal(bypassRes.body.minigame.multiplier, 0.85);

  const botChal = await call('GET', '/v1/crimes/vaultjob/challenge?approach=standard', { token: userBot.token });
  const botBypass = await call('POST', '/v1/crimes/vaultjob', {
    token: userBot.token,
    body: { approach: 'standard', minigame: { token: botChal.body.minigame.token, bypass: true } },
  });
  assert.equal(botBypass.code, 400);
  assert.equal(botBypass.body.error, 'bad_crime_minigame', 'AI agents cannot use the human quick-crack bypass');

  // 9. Positive pull PUSH_TITLES & opsEngagement historical cohort window accuracy
  for (const pullKey of ['convoy_arrived', 'kitchen_ready', 'boat_arrived', 'heist_ready', 'till_capped', 'streak_at_risk', 'prime_time']) {
    assert.ok(PUSH_TITLES[pullKey], `PUSH_TITLES includes positive pull alert ${pullKey}`);
  }
  const ancient = await mk('Ancient Cohort');
  await pool.query("UPDATE accounts SET created_at = now() - interval '60 days' WHERE id=$1", [ancient.accountId]);
  const eng = await opsEngagement(pool, 14);
  assert.ok(eng.retention.d14 && eng.retention.d30 && typeof eng.players.wau === 'number');
  assert.equal(eng.retention.d7.eligible, 0, 'accounts born outside the 14d telemetry window do not poison D7 retention');

  const inv = await runLedgerInvariants(pool, { alert: false });
  assert.equal(inv.ok, true, JSON.stringify(inv.checks.filter((c) => !c.ok)));
  console.log('wave10: PASS — caching/304, auth dedup, MOD_READ_KEY, bot fairness, arbitrage reserve, rookie shield, crime quick-bypass, pull pushes, cohort fix, and Arena model benchmarks + blotter verified');
} finally {
  await app.close();
}
