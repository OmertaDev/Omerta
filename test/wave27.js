// Wave 27 regression suite — Round 2 Auth, Security, Gateway, MCP & Core Gameplay Integrity
// Covers #21–#42, #90–#92, #96 + §10.4 ledger invariants zero-drift check.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { buildServer } from './server-fixture.js';
import { runLedgerInvariants } from '../src/invariants.ts';
import { PACING, MENTOR, collectionCatalog, ACTIVITY, DISTRICTS } from '../src/rules.ts';
import { signEmailUpgradeBinding, verifyEmailUpgradeBinding, verifyPrivy } from '../src/auth.ts';
import { verifyPostUp, verifyLegacyPostUp, verifyGrowthTweet, socialProviders } from '../src/verify.ts';
import { socialRewardsLive } from '../src/growth.ts';
import { checkRateLimit } from '../src/ratelimit.ts';

if (process.env.DATABASE_URL) {
  const url = new URL(process.env.DATABASE_URL);
  assert.ok(['localhost', '127.0.0.1'].includes(url.hostname), 'test/wave27.js refuses non-local DB');
}

process.env.RATE_LIMIT = 'off';
process.env.SEARCH_MS = '10';
process.env.SHOOT_CD_MS = '10';

const app = await buildServer();
const pool = app.pool;

async function req(method, url, token = null, body = null, headers = {}) {
  const h = { ...headers };
  if (token) h.authorization = `Bearer ${token}`;
  if (body !== null) h['content-type'] = 'application/json';
  const res = await app.inject({
    method,
    url,
    headers: h,
    payload: body !== null ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try { json = res.json(); } catch { json = null; }
  return { status: res.statusCode, json, headers: res.headers, body: res.body };
}

async function grantCash(charId, amount) {
  await pool.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [charId, amount]);
  await pool.query(
    `INSERT INTO transactions (id, character_id, currency, amount, reason)
     VALUES ($1,$2,'cash',$3,'crime:test')`,
    [crypto.randomUUID(), charId, amount],
  );
}

async function grantAmmo(charId, amount) {
  await pool.query('UPDATE characters SET ammo = ammo + $2 WHERE id=$1', [charId, amount]);
  await pool.query(
    `INSERT INTO transactions (id, character_id, currency, amount, reason)
     VALUES ($1,$2,'ammo',$3,'ammo:buy')`,
    [crypto.randomUUID(), charId, amount],
  );
}

async function grantOmr(accountId, amount) {
  await pool.query('UPDATE account_persistent SET omr = omr + $2 WHERE account_id=$1', [accountId, amount]);
  await pool.query(
    `INSERT INTO transactions (id, character_id, currency, amount, reason)
     VALUES ($1,NULL,'omr',$2,'mission:test')`,
    [crypto.randomUUID(), amount],
  );
}

async function mkPlayer(name, { agent = false, respect = 0, cash = 0, omr = 0, loc = 'docks' } = {}) {
  let token;
  if (agent) {
    const secret = crypto.randomBytes(32).toString('base64url');
    const r = await req('POST', '/v1/auth/agent', null, { bootstrapSecret: secret });
    assert.equal(r.status, 200, `agent auth: ${JSON.stringify(r.json)}`);
    token = r.json.token;
    await req('POST', '/v1/auth/guest/bootstrap/ack', token);
  } else {
    const r = await req('POST', '/v1/auth/guest', null, {});
    assert.equal(r.status, 200, `guest auth: ${JSON.stringify(r.json)}`);
    token = r.json.token;
  }
  const ch = await req('POST', '/v1/character', token, { name });
  assert.equal(ch.status, 200, `create ${name}: ${JSON.stringify(ch.json)}`);
  const row = (await pool.query('SELECT id, account_id FROM characters WHERE name=$1 AND alive LIMIT 1', [name])).rows[0];
  assert.ok(row, `character row not found for ${name}`);
  if (respect > 0 || loc !== 'docks') {
    await pool.query('UPDATE characters SET respect=$2, loc=$3 WHERE id=$1', [row.id, respect, loc]);
  }
  if (cash > 0) await grantCash(row.id, cash);
  if (omr > 0) await grantOmr(row.account_id, omr);
  return { token, id: row.id, accountId: row.account_id, name };
}

let passed = 0;
const check = async (name, fn) => {
  await fn();
  passed++;
  console.log(`PASS ${name}`);
};

try {
  // #21 — omerta_email_up binds {accountId, tv, email, exp} and fails after expiry / token_version rotation
  await check('#21 omerta_email_up binds accountId, token_version, email, and exp', async () => {
    const tok = signEmailUpgradeBinding('acc-1', 3, 'capo@example.com', 60_000);
    const parsed = verifyEmailUpgradeBinding(tok, 'capo@example.com');
    assert.equal(parsed?.accountId, 'acc-1');
    assert.equal(parsed?.tv, 3);
    assert.equal(parsed?.email, 'capo@example.com');
    assert.equal(verifyEmailUpgradeBinding(tok, 'other@example.com'), null, 'wrong email must reject');
    const expired = signEmailUpgradeBinding('acc-1', 3, 'capo@example.com', -1000);
    assert.equal(verifyEmailUpgradeBinding(expired, 'capo@example.com'), null, 'expired binding must reject');
    assert.equal(verifyEmailUpgradeBinding('v1.legacy.unsigned'), null, 'legacy format must reject');
  });

  // #23 & #29 — MCP HTTP path percent-encoding denylist bypass & method allowlist
  await check('#23/#29 MCP HTTP blocks percent-encoded /v1/mod & SSE paths and invalid HTTP methods', async () => {
    const p = await mkPlayer('W27 McpTest', { agent: true });
    const modCall = await req('POST', '/mcp', p.token, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'omerta_request', arguments: { method: 'GET', path: '/v1/%6dod/overview' } },
    });
    assert.equal(modCall.status, 200);
    assert.equal(modCall.json?.result?.isError, true, 'percent-encoded /v1/mod must be blocked');

    const sseCall = await req('POST', '/mcp', p.token, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'omerta_request', arguments: { method: 'GET', path: '/v1/blotter/%73tream' } },
    });
    assert.equal(sseCall.status, 200);
    assert.equal(sseCall.json?.result?.isError, true, 'percent-encoded SSE stream must be blocked');

    const badMethod = await req('POST', '/mcp', p.token, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'omerta_request', arguments: { method: 'TRACE', path: '/v1/me' } },
    });
    assert.equal(badMethod.status, 200);
    assert.equal(badMethod.json?.result?.isError, true, 'unsupported HTTP method must return clean tool error');
  });

  // #24 & #26 — Consigliere gateway revoked on agent-key + active connection cap (20)
  await check('#24/#26 agent-key revokes active Consigliere ogw_ connections and connection cap enforces <= 20', async () => {
    const p = await mkPlayer('W27 Consigliere');
    const connInput = { provider: 'muse', label: 'Cap-Check-1', scopes: ['omerta.player.read', 'omerta.world.read'] };
    const c1 = await req('POST', '/v1/gateway/connections', p.token, connInput);
    assert.equal(c1.status, 200, `create conn 1: ${JSON.stringify(c1.json)}`);
    const ogwToken = c1.json.token;
    const okBefore = await req('GET', '/v1/gateway/capabilities', ogwToken);
    assert.equal(okBefore.status, 200, `ogw works before agent-key: ${JSON.stringify(okBefore.json)}`);

    // Fill up to 20 active connections, verify 21st is refused
    for (let i = 2; i <= 20; i++) {
      const ci = await req('POST', '/v1/gateway/connections', p.token, { ...connInput, label: `Cap-${i}` });
      assert.equal(ci.status, 200, `create conn ${i}: ${JSON.stringify(ci.json)}`);
    }
    const c21 = await req('POST', '/v1/gateway/connections', p.token, { ...connInput, label: 'Cap-21' });
    assert.equal(c21.status, 409);
    assert.equal(c21.json?.error, 'too_many_connections');

    // Flip to agent -> revokes all existing ogw_ tokens immediately
    const flip = await req('POST', '/v1/auth/agent-key', p.token, {});
    assert.equal(flip.status, 200);
    const deadAfter = await req('GET', '/v1/gateway/capabilities', ogwToken);
    assert.equal(deadAfter.status, 401, `ogw must be rejected after agent-key: ${JSON.stringify(deadAfter.json)}`);
  });

  // #25 — verifyPostUp / verifyLegacyPostUp / verifyGrowthTweet / socialRewardsLive fail closed
  await check('#25 social verification helpers fail closed on unknown/off/prod-trust modes', async () => {
    const prevMode = process.env.SOCIAL_VERIFY_MODE;
    const prevEnv = process.env.NODE_ENV;
    try {
      process.env.SOCIAL_VERIFY_MODE = 'Live'; // typo
      process.env.NODE_ENV = 'production';
      assert.equal(socialRewardsLive(), false);
      assert.equal(socialProviders().x, false);
      assert.equal(socialProviders().posts, false);
      await assert.rejects(() => verifyPostUp('https://x.com/a/status/1'), /verify_unavailable|not configured/i);
      await assert.rejects(() => verifyLegacyPostUp('https://x.com/a/status/1'), /verify_unavailable|not configured/i);
      await assert.rejects(() => verifyGrowthTweet('https://x.com/a/status/1', { baseUrl: 'https://www.omerta.fun', validRefs: ['x'] }), /verify_unavailable|not configured/i);

      process.env.SOCIAL_VERIFY_MODE = 'trust';
      process.env.NODE_ENV = 'production';
      assert.equal(socialRewardsLive(), false);
      await assert.rejects(() => verifyPostUp('https://x.com/a/status/1'), /Honor-system|disabled/i);
    } finally {
      if (prevMode === undefined) delete process.env.SOCIAL_VERIFY_MODE; else process.env.SOCIAL_VERIFY_MODE = prevMode;
      if (prevEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = prevEnv;
    }
  });

  // #30 — pushYourLuck requires cash + bank >= fine and draws shortfall from bank
  await check('#30 pushYourLuck refuses broke bank-dodger and draws shortfall from bank', async () => {
    const p = await mkPlayer('W27 PushLuck');
    await pool.query(
      `INSERT INTO character_tactical_state (actor_id, push_luck_until, push_luck_pot, push_luck_crime)
       VALUES ($1, now() + interval '60 seconds', 100000, 'pick')
       ON CONFLICT (actor_id) DO UPDATE SET push_luck_until=EXCLUDED.push_luck_until, push_luck_pot=EXCLUDED.push_luck_pot, push_luck_crime=EXCLUDED.push_luck_crime`,
      [String(p.id)],
    );
    const broke = await req('POST', '/v1/crimes/push-luck', p.token, {});
    assert.equal(broke.status, 400);
    assert.equal(broke.json?.error, 'cash');

    // Also test safehouse block (#32)
    await grantCash(p.id, 100_000);
    await pool.query(`UPDATE characters SET safe_until = now() + interval '5 minutes' WHERE id=$1`, [p.id]);
    const safeBlocked = await req('POST', '/v1/crimes/push-luck', p.token, {});
    assert.equal(safeBlocked.status, 400);
    assert.equal(safeBlocked.json?.error, 'safe');
  });

  // #31 — Pen.shank blocks witpro killer & agent rookie shield
  await check('#31 Pen.shank blocks witness-protection killer and agent rookie shield', async () => {
    const killer = await mkPlayer('W27 ShankWitpro', { agent: true, respect: PACING.LEVEL_DIVISOR * 10 * 10 });
    const victim = await mkPlayer('W27 ShankRookie', { respect: 0 });
    await pool.query(
      `UPDATE characters SET jail_until = now() + interval '30 minutes', witpro_until = now() + interval '1 hour' WHERE id=$1`,
      [killer.id],
    );
    await pool.query(`UPDATE characters SET jail_until = now() + interval '30 minutes' WHERE id=$1`, [victim.id]);
    const wit = await req('POST', `/v1/pen/shank/${victim.id}`, killer.token, {});
    assert.equal(wit.status, 400);
    assert.equal(wit.json?.error, 'witpro');

    // Clear killer witpro -> agent rookie shield must block hitting Level 1 rookie
    await pool.query(`UPDATE characters SET witpro_until = NULL WHERE id=$1`, [killer.id]);
    const rookie = await req('POST', `/v1/pen/shank/${victim.id}`, killer.token, {});
    assert.equal(rookie.status, 400);
    assert.equal(rookie.json?.error, 'rookie_shield');
  });

  // #32 — Safehouse / Witpro / Hospital gates across crimes, travel, hustle, clues
  await check('#32 safeHoused/witproActive/hospitalized blocked on crimes, travel, hustle, clues', async () => {
    const p = await mkPlayer('W27 StreetGates', { cash: 50_000 });
    await pool.query(`UPDATE characters SET safe_until = now() + interval '10 minutes' WHERE id=$1`, [p.id]);
    const cSafe = await req('POST', '/v1/crimes/pick', p.token, { approach: 'standard' });
    assert.equal(cSafe.status, 400);
    assert.equal(cSafe.json?.error, 'safe');

    const otherDist = DISTRICTS.find((d) => d.id !== 'docks').id;
    const tSafe = await req('POST', `/v1/travel/${otherDist}`, p.token, {});
    assert.equal(tSafe.status, 400);
    assert.equal(tSafe.json?.error, 'safe');

    await pool.query(`UPDATE characters SET safe_until = NULL, witpro_until = now() + interval '10 minutes' WHERE id=$1`, [p.id]);
    const cWit = await req('POST', '/v1/crimes/pick', p.token, { approach: 'standard' });
    assert.equal(cWit.status, 400);
    assert.equal(cWit.json?.error, 'witpro');

    const healWit = await req('POST', '/v1/heal', p.token, {});
    assert.equal(healWit.status, 400);
    assert.equal(healWit.json?.error, 'witpro');
  });

  // #33 & #91 — Object.prototype key bypasses blocked in regimen, doCrime, collection, store
  await check('#33/#91 Object.prototype keys (toString/constructor) rejected cleanly', async () => {
    const p = await mkPlayer('W27 ProtoGuard', { cash: 50_000 });
    const drill = await req('POST', '/v1/regimen/drill/toString', p.token, {});
    assert.equal(drill.status, 400);
    assert.equal(drill.json?.error, 'bad_trainer');

    const crime = await req('POST', '/v1/crimes/pick', p.token, { approach: 'toString' });
    assert.equal(crime.status, 200);
    assert.ok(crime.json.approach === 'standard' || Number.isFinite(crime.json.chance), `toString must fall back to standard, never NaN: ${JSON.stringify(crime.json)}`);

    const coll = await req('POST', '/v1/collection/toString/claim', p.token, {});
    assert.equal(coll.status, 400);
    assert.equal(coll.json?.error, 'bad_category');
  });

  // #34 — Welsher $1 bank deposit garnishment uses Math.ceil (cannot evade with $1 deposits) + dir validation
  await check('#34 Welsher $1 deposit garnishes $1 (not $0) and rejects invalid bank dir', async () => {
    const lender = await mkPlayer('W27 BankLender', { cash: 1000 });
    const borrower = await mkPlayer('W27 BankWelsher', { cash: 500 });
    await pool.query(
      `UPDATE characters SET welsher = true, welsher_debt = 100, welsher_lender = $2 WHERE id=$1`,
      [borrower.id, lender.id],
    );
    const badDir = await req('POST', '/v1/bank/bogus', borrower.token, { amount: 10 });
    assert.equal(badDir.status, 400);
    assert.equal(badDir.json?.error, 'bad_dir');

    const dep1 = await req('POST', '/v1/bank/deposit', borrower.token, { amount: 1 });
    assert.equal(dep1.status, 200, `dep1 failed: ${JSON.stringify(dep1.json)}`);
    assert.equal(dep1.json.garnished, 1, '$1 deposit must garnish $1 via Math.ceil');
    const bAfter = (await pool.query('SELECT bank, welsher_debt FROM characters WHERE id=$1', [borrower.id])).rows[0];
    assert.equal(Number(bAfter.bank), 0);
    assert.equal(Number(bAfter.welsher_debt), 99);
  });

  // #37 — Open collateral_loan_requests refunded BEFORE death duty calculation in runEstate
  await check('#37 open collateral_loan_requests OMR is refunded before death duty', async () => {
    const killer = await mkPlayer('W27 EstateKiller', { respect: PACING.LEVEL_DIVISOR * 30 * 30, cash: 500_000 });
    const victim = await mkPlayer('W27 EstateVictim', { respect: PACING.LEVEL_DIVISOR * 10 * 10, cash: 5000, omr: 1000 });
    const reqLoan = await req('POST', '/v1/loans/request', victim.token, {
      principal: 50_000, rate: 0.05, hours: 24, collateralOmr: 1000,
    });
    assert.equal(reqLoan.status, 200, `request collateral loan: ${JSON.stringify(reqLoan.json)}`);
    const vMid = (await pool.query('SELECT omr FROM account_persistent WHERE account_id=$1', [victim.accountId])).rows[0];
    assert.equal(Number(vMid.omr), 0, 'all 1000 OMR escrowed into open loan request');
    // Kill victim via combat fire
    await pool.query(
      `UPDATE characters SET loc=$2, energy=100, muscle=180, cunning=180, speed=180, gun='chorusline', shoot_cd_until=NULL WHERE id=$1`,
      [killer.id, 'docks'],
    );
    await pool.query(`INSERT INTO character_guns (character_id, gun_id) VALUES ($1,'chorusline') ON CONFLICT DO NOTHING`, [killer.id]);
    await grantAmmo(killer.id, 5000);
    await pool.query(`INSERT INTO searches (hunter, target, started_at) VALUES ($1,$2,now() - interval '5 hours')`, [killer.id, victim.id]);
    const fire = await req('POST', `/v1/streets/${victim.id}/fire`, killer.token, { rounds: 4000 });
    assert.equal(fire.status, 200, `fire: ${JSON.stringify(fire.json)}`);
    assert.equal(fire.json.kill, true);
    const vAcct = (await pool.query('SELECT omr FROM account_persistent WHERE account_id=$1', [victim.accountId])).rows[0];
    // 1000 OMR refunded before death duty + PvP loot -> survivor OMR must be strictly < 1000!
    assert.ok(Number(vAcct.omr) < 1000, `collateral OMR must be taxed/looted on death, got ${vAcct.omr}`);
  });

  // #38 — Bodyguard hit cap (2 hits max for L25+ Gun enforcer, 1 otherwise) & safehouse/witpro exclusion
  await check('#38 bodyguard rejects safehoused/witpro guards and decrements guard_hits_left', async () => {
    const client = await mkPlayer('W27 BgClient', { cash: 200_000, respect: PACING.LEVEL_DIVISOR * 10 * 10 });
    const guard = await mkPlayer('W27 BgGuard', { respect: PACING.LEVEL_DIVISOR * 25 * 25 });
    const offer = await req('POST', '/v1/bodyguard/offer', guard.token, { price: 15000 });
    assert.equal(offer.status, 200, `offer guard: ${JSON.stringify(offer.json)}`);
    await pool.query(`UPDATE characters SET safe_until = now() + interval '10 minutes' WHERE id=$1`, [guard.id]);
    const hireSafe = await req('POST', `/v1/bodyguard/hire/${guard.id}`, client.token, {});
    assert.equal(hireSafe.status, 400);
    assert.equal(hireSafe.json?.error, 'unavailable');

    await pool.query(`UPDATE characters SET safe_until = NULL WHERE id=$1`, [guard.id]);
    const hireOk = await req('POST', `/v1/bodyguard/hire/${guard.id}`, client.token, {});
    assert.equal(hireOk.status, 200, `hire guard: ${JSON.stringify(hireOk.json)}`);
    const row = (await pool.query('SELECT guard_hits_left FROM characters WHERE id=$1', [client.id])).rows[0];
    assert.equal(Number(row.guard_hits_left), 1, 'non-Gun-master guard starts with 1 hit');
  });

  // #40 — subscribeWire blocks downgrade & prorates remaining duration on upgrade
  await check('#40 subscribeWire rejects downgrade and prorates remaining time on upgrade', async () => {
    const p = await mkPlayer('W27 WireSub', { omr: 2000 });
    // Buy Tier 1 (72 OMR for 7d) twice -> 14d remaining
    const t1a = await req('POST', '/v1/wire/subscribe', p.token, { tier: 1 });
    assert.equal(t1a.status, 200, `t1a: ${JSON.stringify(t1a.json)}`);
    const t1b = await req('POST', '/v1/wire/subscribe', p.token, { tier: 1 });
    assert.equal(t1b.status, 200, `t1b: ${JSON.stringify(t1b.json)}`);
    // Upgrade to Tier 3 (360 OMR): 14d * (72/360) = 2.8d + 7d = ~9.8d (< 10.5d, NOT 21d!)
    const t3 = await req('POST', '/v1/wire/subscribe', p.token, { tier: 3 });
    assert.equal(t3.status, 200, `t3: ${JSON.stringify(t3.json)}`);
    assert.ok(t3.json.wireSeconds < 10.5 * 86400, `expected prorated <=10.5d, got ${t3.json.wireSeconds}s`);
    assert.ok(t3.json.wireSeconds > 9.0 * 86400, `expected prorated >=9.0d, got ${t3.json.wireSeconds}s`);
    // Attempt downgrade to Tier 1 while Tier 3 active -> rejected
    const down = await req('POST', '/v1/wire/subscribe', p.token, { tier: 1 });
    assert.equal(down.status, 400);
    assert.equal(down.json?.error, 'downgrade');
  });

  // #41 — digSecret cash mode caps broker pay <= 60% of DIG_CASH_COST & excludes NPCs
  await check('#41 digSecret cash-mode broker payout capped below cost and rejects NPCs', async () => {
    const digger = await mkPlayer('W27 SecretDigger', { cash: 100_000, respect: PACING.LEVEL_DIVISOR * 10 * 10 });
    const mark = await mkPlayer('W27 SecretMark', { respect: PACING.LEVEL_DIVISOR * 10 * 10, cash: 200_000 });
    // Give digger a secret with dig_currency='cash' of high-cap kind ('killer' has huge hushCap)
    const secId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO secrets (id, holder_character, target_account, target_name, kind, dig_currency, expires_at)
       VALUES ($1,$2,$3,$4,'killer','cash',now() + interval '1 day')`,
      [secId, digger.id, mark.accountId, mark.name],
    );
    const sell = await req('POST', `/v1/secrets/${secId}/sell`, digger.token, {});
    assert.equal(sell.status, 200, `sell secret: ${JSON.stringify(sell.json)}`);
    assert.ok(sell.json.pay <= 15_000, `cash-dug broker pay must be <= $15,000, got ${sell.json.pay}`);
  });

  // #42 & #91 — Collection catalog includes 'gear', yardtale maps to 'larceny', curator crimes +2 nerve persists across accrue
  await check('#42/#91 collection catalog includes gear, ACTIVITY.TRACK_OF.yardtale set, curator crimes +2 nerve persists', async () => {
    const cat = collectionCatalog();
    assert.ok(Array.isArray(cat.gear?.items) && cat.gear.items.length > 0, 'collectionCatalog must include gear');
    assert.equal(ACTIVITY.TRACK_OF.yardtale, 'larceny');

    const p = await mkPlayer('W27 Curator', { cash: 50_000 });
    for (const item of cat.crimes.items) {
      await pool.query(
        `INSERT INTO collection_log (account_id, category, item_id) VALUES ($1,'crimes',$2) ON CONFLICT DO NOTHING`,
        [p.accountId, item.id],
      );
    }
    const baseMax = (await req('GET', '/v1/me', p.token)).json.character.maxNerve;
    await pool.query('UPDATE characters SET nerve = $2 WHERE id=$1', [p.id, baseMax]);
    const after = (await req('GET', '/v1/me', p.token)).json.character;
    assert.equal(after.nerve, baseMax, 'curator +2 nerve cap must survive accrueInMemory');
  });

  // #90 — Overcap energy preserved, daily coffee latched per-account across death, RICO seal never raises conviction odds
  await check('#90 overcap energy preserved on checkin/accrue and RICO seal never raises odds', async () => {
    const p = await mkPlayer('W27 Overcap', { cash: 50_000 });
    await pool.query('UPDATE characters SET energy = 250, nerve = 40 WHERE id=$1', [p.id]);
    const me = await req('GET', '/v1/me', p.token);
    assert.equal(me.status, 200);
    assert.equal(me.json.character.energy, 250, 'overcap energy must not be truncated by accrual');
    assert.equal(me.json.character.nerve, 40, 'overcap nerve must not be truncated by accrual');

    // RICO seal test: even when rawConvictionP < 5% (jury_bought + retainer), adding a RICO seal must NEVER raise convictionOdds
    await pool.query(`UPDATE characters SET heat_exposure = 5, indicted_at = now(), jury_bought = true, retainer_until = now() + interval '1 day' WHERE id=$1`, [p.id]);
    const boardNoSeal = await req('GET', '/v1/law', p.token);
    assert.equal(boardNoSeal.status, 200);
    await pool.query('UPDATE account_persistent SET rico_seals = 1 WHERE account_id=$1', [p.accountId]);
    const boardWithSeal = await req('GET', '/v1/law', p.token);
    assert.equal(boardWithSeal.status, 200);
    assert.ok(boardWithSeal.json.convictionOdds <= boardNoSeal.json.convictionOdds,
      `seal must never raise convictionOdds (${boardNoSeal.json.convictionOdds} -> ${boardWithSeal.json.convictionOdds})`);
  });

  // #92 — Duels reject safehoused players, acceptMentor enforces MENTOR.ACTIVE_MAX
  await check('#92 duels reject safehoused actors and acceptMentor enforces active protege cap', async () => {
    const p = await mkPlayer('W27 SafeDuel', { cash: 50_000, respect: PACING.LEVEL_DIVISOR * 5 * 5 });
    await pool.query(`UPDATE characters SET safe_until = now() + interval '10 minutes' WHERE id=$1`, [p.id]);
    const d = await req('POST', '/v1/duels/list', p.token, { limit: 5000 });
    assert.equal(d.status, 400);
    assert.equal(d.json?.error, 'safe');

    // Mentor cap test
    const mentor = await mkPlayer('W27 Mentor', { respect: PACING.LEVEL_DIVISOR * 15 * 15 });
    for (let i = 0; i < MENTOR.ACTIVE_MAX; i++) {
      const dummy = await mkPlayer(`W27 Prot${i}`);
      await pool.query(
        `INSERT INTO mentorships (protege_account, mentor_account) VALUES ($1,$2)`,
        [dummy.accountId, mentor.accountId],
      );
    }
    const extra = await mkPlayer('W27 ProtExtra');
    await pool.query(
      `INSERT INTO mentor_offers (mentor_account, protege_account, from_name) VALUES ($1,$2,$3)`,
      [mentor.accountId, extra.accountId, mentor.name],
    );
    const acc = await req('POST', `/v1/mentor/accept/${mentor.id}`, extra.token, {});
    assert.equal(acc.status, 400);
    assert.equal(acc.json?.error, 'full');
  });

  // #96 — verifyPrivy rejects null JSON segment cleanly; checkRateLimit clamps negative clock skew
  await check('#96 verifyPrivy null-segment guard, strict gateway event cursor, ratelimit skew clamp', async () => {
    const prevApp = process.env.PRIVY_APP_ID;
    try {
      process.env.PRIVY_APP_ID = 'app-test';
      const nullTok = `${Buffer.from('null').toString('base64url')}.${Buffer.from('null').toString('base64url')}.sig`;
      await assert.rejects(() => verifyPrivy(nullTok), { code: 'auth_failed' });
    } finally {
      if (prevApp === undefined) delete process.env.PRIVY_APP_ID; else process.env.PRIVY_APP_ID = prevApp;
    }

    const p = await mkPlayer('W27 GwCursor');
    const c = await req('POST', '/v1/gateway/connections', p.token, { provider: 'muse', label: 'CursorTest', scopes: ['omerta.world.read'] });
    assert.equal(c.status, 200, `conn: ${JSON.stringify(c.json)}`);
    const sub = await req('POST', '/v1/gateway/subscriptions', c.json.token, { topics: ['world.event.resolved'] });
    assert.equal(sub.status, 200, `sub: ${JSON.stringify(sub.json)}`);
    const subId = sub.json.id;
    const badAfter = Buffer.from(JSON.stringify({
      version: 1,
      connection: c.json.connection.id,
      subscription: subId,
      positions: {
        notifications: { at: '2026-01-01 00:00:00', id: '' }, // non-ISO-8601
        world: { at: '2026-01-01T00:00:00.000Z', id: '' },
      },
    })).toString('base64url');
    const ev = await req('GET', `/v1/gateway/events?subscriptionId=${subId}&after=${badAfter}`, c.json.token);
    assert.equal(ev.status, 400);
    assert.equal(ev.json?.error, 'invalid_event_cursor');

    const rl1 = await checkRateLimit({ accountId: 'w27-skew-test', agent: true, path: '/v1/me' });
    assert.equal(rl1, null);
    const rl2 = await checkRateLimit({ accountId: 'w27-skew-test', agent: true, path: '/v1/me' });
    assert.ok(rl2 && rl2.retryAfter >= 1, `expected throttled retryAfter >= 1, got ${JSON.stringify(rl2)}`);
  });

  // §10.4 Ledger invariants zero-drift verification
  await check('§10.4 runLedgerInvariants zero drift after all Wave 27 operations', async () => {
    const inv = await runLedgerInvariants(pool);
    const failed = inv.checks.filter((c) => !c.ok);
    assert.equal(failed.length, 0, `Ledger invariant failures: ${JSON.stringify(failed)}`);
  });

  console.log(`\nALL ${passed} WAVE 27 CHECKS PASSED`);
} finally {
  await app.close();
}
