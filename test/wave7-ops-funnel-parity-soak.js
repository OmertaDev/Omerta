// Wave 7 Ops Hygiene, Onboarding Funnel, Agent Turn Parity, External Cup & $OMR Market V2 Soak Suite.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { buildServer } from './server-fixture.js';
import { runHouseAgents } from '../src/house-agents.ts';
import { fundExchange, runExchangeInvariants } from '../src/exchange.ts';
import { runLedgerInvariants } from '../src/invariants.ts';
import { grantHotLootItem } from '../src/hotloot.ts';
import { enqueueMaturedPullNotifications, PUSH_TITLES } from '../src/push.ts';
import { takeHouse } from '../src/social/shared.ts';
import { HOT_LOOT_CATALOG, SKILLS } from '../src/rules.ts';

process.env.MOD_KEY = 'wave7-mod-key';
process.env.PUBLIC_READ_CACHE_MS = '0';

const app = await buildServer();
const pool = app.pool;

const call = async (method, url, { token, body, headers } = {}) => {
  const res = await app.inject({
    method,
    url,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(headers || {}),
    },
    payload: body,
  });
  return { code: res.statusCode, body: res.json() };
};

const mk = async (name, { agent = false } = {}) => {
  const { body: { token } } = await call('POST', '/v1/auth/guest');
  const cr = await call('POST', '/v1/character', { token, body: { name } });
  assert.equal(cr.code, 200, `create ${name}: ${JSON.stringify(cr.body)}`);
  const me = (await call('GET', '/v1/me', { token })).body.character;
  const acct = (await pool.query('SELECT account_id FROM characters WHERE id=$1', [me.id])).rows[0].account_id;
  if (agent) {
    await pool.query('UPDATE account_persistent SET agent_flag=true WHERE account_id=$1', [acct]);
    await pool.query("UPDATE accounts SET auth_provider='agent', auth_subject=$2 WHERE id=$1", [acct, `ext_agent:${acct}`]);
  }
  return { token, id: me.id, accountId: acct, name };
};

try {
  // ── 1. House Agents: Starter P2P Credit Floor Never Cannibalized House-to-House ──
  await runHouseAgents(pool, { force: true, maxTurns: 0 });
  const houseRows = (await pool.query(
    `SELECT c.id, c.account_id, c.cash, c.bank
       FROM characters c
       JOIN accounts a ON a.id = c.account_id
      WHERE c.alive AND a.auth_provider = 'agent' AND a.auth_subject LIKE 'house_agent:%'
      ORDER BY a.auth_subject ASC`,
  )).rows;
  assert.ok(houseRows.length >= 4, `4 house agents seeded (got ${houseRows.length})`);
  // Put all house agents into the $15k pocket cash band where Step 4 previously cannibalized Step 8's starter loan!
  for (const row of houseRows) {
    const delta = 15000 - Number(row.cash || 0);
    if (delta !== 0) {
      await pool.query('UPDATE characters SET cash = 15000, bank = bank + 100000 WHERE id = $1', [row.id]);
      await pool.query(
        `INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1, $2, 'cash', $3, 'crime:pick')`,
        [crypto.randomUUID(), row.id, delta + 100000],
      );
    }
  }
  await runHouseAgents(pool, { force: true, maxTurns: 0 });
  await runHouseAgents(pool, { force: true, maxTurns: 0 });
  const openLoansAfter = Number((await pool.query(
    "SELECT COUNT(*) n FROM loans WHERE status = 'open' AND offered_to IS NULL",
  )).rows[0].n);
  assert.ok(openLoansAfter >= 1, `House starter P2P credit offer stays open across repeated cycles (got ${openLoansAfter})`);

  // ── 2. Wave 6 Agent Parity: hotloot_salvage_bulk + loan_collection_bounty via /v1/agent/turn -> /v1/agent/act ──
  const extAgent = await mk('Parity Broker', { agent: true });
  const welsher = await mk('Welsher Willy');
  await pool.query('UPDATE characters SET respect=$2, cash=cash+40000, energy=100, nerve=50 WHERE id=$1', [extAgent.id, 10 * 25 * 25]);
  await pool.query(
    `INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1, $2, 'cash', 40000, 'crime:pick')`,
    [crypto.randomUUID(), extAgent.id],
  );
  // 2a. Grant 4 unequipped Common Hot Loot items -> agent turn emits hotloot_salvage_bulk -> act executes it!
  const commonDef = HOT_LOOT_CATALOG.find((i) => i.tier === 'common' && i.kind === 'gear') || HOT_LOOT_CATALOG.find((i) => i.tier === 'common');
  assert.ok(commonDef, 'common Hot Loot definition exists');
  for (let i = 0; i < 4; i++) {
    await grantHotLootItem(pool, { id: extAgent.id, account_id: extAgent.accountId }, commonDef, { source: 'test' });
  }
  const turnA = await call('GET', '/v1/agent/turn', { token: extAgent.token });
  assert.equal(turnA.code, 200);
  const bulkAct = (turnA.body.actions || []).find((a) => a.kind === 'hotloot_salvage_bulk');
  assert.ok(bulkAct, 'Agent Turn emits executable hotloot_salvage_bulk for >=3 unequipped Common items');
  const bulkExec = await call('POST', '/v1/agent/act', {
    token: extAgent.token,
    body: { turnId: turnA.body.turnId, actionId: bulkAct.id },
  });
  assert.equal(bulkExec.code, 200, `agent bulk salvage: ${JSON.stringify(bulkExec.body)}`);
  assert.ok(Number(bulkExec.body.result?.count || 0) >= 3, `Bulk salvage consumed >=3 Common pieces (got ${JSON.stringify(bulkExec.body.result)})`);

  // 2b. Set agent archetype = syndicate_banker + collected defaulted loan -> agent turn emits loan_collection_bounty -> act executes it!
  await pool.query("UPDATE account_persistent SET agent_policy='syndicate_banker' WHERE account_id=$1", [extAgent.accountId]);
  await pool.query('UPDATE characters SET welsher=false WHERE id=$1', [extAgent.id]);
  await pool.query('UPDATE characters SET respect=$2, welsher=true, welsher_debt=12000 WHERE id=$1', [welsher.id, 10 * 9 * 9]);
  const loanId = crypto.randomUUID();
  await pool.query(
    `INSERT INTO loans (id, lender_character, borrower_character, principal, rate, hours, status, offered_at, due_at)
     VALUES ($1, $2, $3, 12000, 0.1, 24, 'collected', now() - interval '2 days', now() - interval '1 day')`,
    [loanId, extAgent.id, welsher.id],
  );
  await pool.query(
    `INSERT INTO welsher_debts (borrower_id, lender_id, amount) VALUES ($1, $2, 12000)
     ON CONFLICT (borrower_id, lender_id) DO UPDATE SET amount=12000`,
    [welsher.id, extAgent.id],
  );
  const turnB = await call('GET', '/v1/agent/turn', { token: extAgent.token });
  assert.equal(turnB.code, 200);
  const bountyAct = (turnB.body.actions || []).find((a) => a.kind === 'loan_collection_bounty');
  assert.ok(bountyAct, 'Syndicate Banker Agent Turn emits loan_collection_bounty for collected defaulter');
  const bountyExec = await call('POST', '/v1/agent/act', {
    token: extAgent.token,
    body: { turnId: turnB.body.turnId, actionId: bountyAct.id },
  });
  assert.equal(bountyExec.code, 200, `agent loan bounty: ${JSON.stringify(bountyExec.body)}`);
  assert.equal(bountyExec.body.result?.onWetWorkBoard, true);
  const activeBounty = (await pool.query(
    "SELECT amount, kind FROM bounties WHERE target_character=$1 AND kind='hospitalize'",
    [welsher.id],
  )).rows[0];
  assert.ok(activeBounty && Number(activeBounty.amount) >= 250, 'Active hospitalize bounty posted on Wet Work board');

  // ── 3. External Agent Cup on GET /v1/arena + Onboarding Funnel on GET /v1/mod/funnel ──
  const arena = await call('GET', '/v1/arena');
  assert.equal(arena.code, 200);
  assert.ok(arena.body.externalAgentCup, '/v1/arena exposes externalAgentCup');
  assert.ok(arena.body.externalAgentCup.externalCount >= 1, 'externalAgentCup counts external non-house agent');
  assert.ok(
    arena.body.externalAgentCup.topThree.some((r) => r.name === 'Parity Broker'),
    'Parity Broker appears on External Agent Cup podium',
  );
  assert.ok(
    arena.body.externalAgentCup.houseBenchmarkToBeat?.name,
    'externalAgentCup names the top House Benchmark to beat',
  );

  const funnel = await call('GET', '/v1/mod/funnel', { headers: { 'x-mod-key': 'wave7-mod-key' } });
  assert.equal(funnel.code, 200, `mod funnel: ${JSON.stringify(funnel.body)}`);
  assert.ok(funnel.body.cohorts, '/v1/mod/funnel exposes cohorts');
  assert.ok(funnel.body.cohorts.allTime.humanAccounts >= 1, 'Funnel tracks human cohort');
  assert.ok(funnel.body.cohorts.allTime.externalAgents >= 1, 'Funnel tracks external agent cohort');
  assert.equal(typeof funnel.body.cohorts.last7d.pctDay2Returned, 'number');

  // ── 4. Daily Caper Reset & Outbid Web Push Pull Notifications ──
  assert.ok(PUSH_TITLES.outbid && PUSH_TITLES.market_outbid && PUSH_TITLES.daily_caper_reset, 'Outbid & Daily Caper push titles registered');
  const humanPush = await mk('Alert Al');
  await pool.query(
    `INSERT INTO push_subscriptions (id, account_id, endpoint, p256dh, auth)
     VALUES ($1, $2, 'https://push.example/wave7-sub', 'test-p256dh', 'test-auth')`,
    [crypto.randomUUID(), humanPush.accountId],
  );
  const pushed1 = await enqueueMaturedPullNotifications(pool, { forceCaper: true });
  assert.ok(pushed1 >= 1, 'enqueueMaturedPullNotifications enqueues daily_caper_reset for subscribed human');
  const caperNotifs = (await pool.query(
    "SELECT payload FROM notifications WHERE character_id=$1 AND type='daily_caper_reset'",
    [humanPush.id],
  )).rows;
  assert.equal(caperNotifs.length, 1, 'Exactly one daily_caper_reset notification enqueued');
  const payloadObj = JSON.parse(caperNotifs[0].payload);
  assert.ok(payloadObj.seedCode, 'daily_caper_reset notification carries today seedCode');
  const pushed2 = await enqueueMaturedPullNotifications(pool, { forceCaper: true });
  assert.equal(pushed2, 0, 'daily_caper_reset notification is strictly deduplicated per UTC day');

  // ── 5. Pre-Mainnet $OMR Market V2 Multi-Actor Economic Soak (Window Redeem + Skill Respec) ──
  const soakActor = await mk('Omr Soaker');
  // Seed $OMR via ledger (simulating earned $OMR) + fund the street_tax redemption till via canonical takeHouse()
  await pool.query('UPDATE account_persistent SET omr = omr + 500 WHERE account_id = $1', [soakActor.accountId]);
  await pool.query('UPDATE characters SET respect = $2 WHERE id = $1', [soakActor.id, 10 * 20 * 20]);
  await pool.query(
    `INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1, $2, 'omr', 500, 'prize:omr')`,
    [crypto.randomUUID(), soakActor.id],
  );
  await takeHouse(pool, 1_000_000);
  await fundExchange(pool);
  // 5a. Allocate a skill point and respec via $OMR sink
  const skAlloc = await call('POST', '/v1/skills/bruiser', { token: soakActor.token });
  assert.equal(skAlloc.code, 200, `alloc skill: ${JSON.stringify(skAlloc.body)}`);
  const skRespec = await call('POST', '/v1/skills/respec', { token: soakActor.token });
  assert.equal(skRespec.code, 200, `respec $OMR sink: ${JSON.stringify(skRespec.body)}`);
  assert.ok(Number(skRespec.body.cost || SKILLS.RESPEC_OMR) > 0);
  // 5b. One-way redemption window ($OMR -> cash from funded till)
  const winInfo = await call('GET', '/v1/window', { token: soakActor.token });
  assert.equal(winInfo.code, 200, `window info: ${JSON.stringify(winInfo.body)}`);
  assert.ok(Number(winInfo.body.rate || 0) > 0 && Number(winInfo.body.poolOmr || 0) >= 6, `Funded redemption till open: ${JSON.stringify(winInfo.body)}`);
  const redeemRes = await call('POST', '/v1/window/redeem', { token: soakActor.token, body: { amount: Math.max(6, Number(winInfo.body.minOmr || 6)) } });
  assert.equal(redeemRes.code, 200, `window redeem: ${JSON.stringify(redeemRes.body)}`);
  assert.ok(Number(redeemRes.body.cash || 0) > 0, 'One-way $OMR redemption paid cash from funded till');

  // ── 6. §10.4 Full Ledger + Exchange Conservation & Car Conservation Diagnostic Verification ──
  const inv = await runLedgerInvariants(pool, { alert: false });
  const carCheck = inv.checks.find((c) => c.name === 'car conservation');
  assert.ok(carCheck && carCheck.ok && carCheck.drift === 0, `car conservation zero drift: ${JSON.stringify(carCheck)}`);
  assert.equal(typeof carCheck.boosts, 'number', 'car conservation exposes boosts diagnostic count');
  assert.equal(typeof carCheck.deathCars, 'number', 'car conservation exposes deathCars diagnostic count');
  const failed = inv.checks.filter((c) => !c.ok);
  assert.equal(failed.length, 0, `All §10.4 ledger invariants hold at zero drift: ${JSON.stringify(failed)}`);
  const exInv = await runExchangeInvariants(pool);
  assert.equal(exInv.ok, true, `Exchange invariants hold after $OMR soak: ${JSON.stringify(exInv.checks)}`);

  console.log('✅ test/wave7-ops-funnel-parity-soak.js passed — loan floor anti-cannibalization, Wave 6 agent parity (salvage-bulk + loan-bounty), External Agent Cup, /v1/mod/funnel, Daily Caper & outbid push nudges, $OMR Market V2 soak, and §10.4 zero-drift invariants');
} finally {
  await app.close();
}
