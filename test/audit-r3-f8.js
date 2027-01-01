// Round 3 Audit Remediation Regression Suite — Fixer R3-F8
// Covers: R3-H8-001, R3-H8-003, R3-H8-004, R3-H8-005, R3-H8-007, R3-H8-010,
//         R3-H8-013, R3-H8-015, R3-H10-004, R3-H10-001 (peace slice), R3-H10-010
//         (gangs/contracts/combat strict int slices), plus §10.4 zero-drift invariants.
process.env.NODE_ENV = 'test';
process.env.MOD_KEY = 'test-mod-key';
process.env.RATE_LIMIT = 'off';
process.env.RING_TURN_MS = '60000';
process.env.SEARCH_MS = '0';
process.env.SHOOT_CD_MS = '0';
process.env.BLEED_OUT_MS = '90000';
process.env.SEASON_MOD = 'dead_quiet';

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { buildServer } from './server-fixture.js';
import { runLedgerInvariants } from '../src/invariants.ts';
import { CASINO, LAW, PACING, SPEAKEASY } from '../src/rules.ts';
import { sweepSecrets } from '../src/secrets.ts';
import { recordPlayerIntel } from '../src/playerintel.ts';
import { accrued, rowPadCount, upkeepOwed } from '../src/business.ts';

const app = await buildServer();
const pool = app.pool;

const call = async (method, url, { token, body, mod } = {}) => {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (mod) headers['x-mod-key'] = 'test-mod-key';
  if (method !== 'GET' && method !== 'HEAD') {
    headers['idempotency-key'] = crypto.randomUUID();
    if (body !== undefined) headers['content-type'] = 'application/json';
  }
  const res = await app.inject({
    method,
    url,
    headers,
    ...(body !== undefined ? { payload: body } : {}),
  });
  let parsed = null;
  try { parsed = res.json(); } catch { parsed = res.body; }
  return { code: res.statusCode, body: parsed };
};

let seq = 0;
const lvlRespect = (lvl) => PACING.LEVEL_DIVISOR * Math.max(0, lvl - 1) * Math.max(0, lvl - 1) + 10;

const mk = async (base) => {
  const name = `${base}${(seq++).toString(36)}`;
  const g = await call('POST', '/v1/auth/guest', { body: { bootstrapSecret: crypto.randomBytes(32).toString('base64url') } });
  assert.equal(g.code, 200, JSON.stringify(g.body));
  const token = g.body.token;
  const c = await call('POST', '/v1/character', { token, body: { name } });
  assert.equal(c.code, 200, JSON.stringify(c.body));
  const me = (await call('GET', '/v1/me', { token })).body.character;
  const acct = (await pool.query('SELECT account_id FROM characters WHERE id=$1', [me.id])).rows[0].account_id;
  return { token, id: me.id, accountId: acct, name };
};

const grantCash = async (charId, amount) => {
  await pool.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [charId, amount]);
  await pool.query(
    "INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1,$2,'cash',$3,'crime:pick')",
    [crypto.randomUUID(), charId, amount],
  );
};

const grantOmr = async (accountId, amount) => {
  await pool.query('UPDATE account_persistent SET omr = omr + $2 WHERE account_id=$1', [accountId, amount]);
  await pool.query(
    "INSERT INTO transactions (id, account_id, currency, amount, reason) VALUES ($1,$2,'omr',$3,'prize:omr')",
    [crypto.randomUUID(), accountId, amount],
  );
};

const grantAmmo = async (charId, rounds) => {
  await pool.query('UPDATE characters SET ammo = ammo + $2 WHERE id=$1', [charId, rounds]);
  await pool.query(
    "INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1,$2,'ammo',$3,'ammo:buy')",
    [crypto.randomUUID(), charId, rounds],
  );
};

const know = async (viewer, target) => {
  const row = (await pool.query('SELECT * FROM characters WHERE id=$1', [target.id])).rows[0];
  await recordPlayerIntel(pool, viewer.accountId, row, { source: 'gossip', location: false });
};

const assertZeroDrift = async (label) => {
  const inv = await runLedgerInvariants(pool, { alert: false });
  const failed = inv.checks.filter((c) => !c.ok);
  assert.equal(inv.ok, true, `${label} §10.4 drift: ${JSON.stringify(failed, null, 2)}`);
};

try {
  // ══════════════════════════════════════════════════════════════════════════
  // 1. R3-H8-001: Ring Poker finishHand() returns uncalled overbets before rake
  // ══════════════════════════════════════════════════════════════════════════
  {
    const a = await mk('RingOverA');
    const b = await mk('RingOverB');
    for (const p of [a, b]) {
      await pool.query("UPDATE characters SET respect=$2, loc='neon' WHERE id=$1", [p.id, lvlRespect(12)]);
      await grantCash(p.id, 3_000_000);
    }
    const open = await call('POST', '/v1/casino/ring/open', { token: a.token, body: { bb: 10000, buyin: 2_000_000 } });
    assert.equal(open.code, 200, JSON.stringify(open.body));
    const tid = open.body.tableId;
    assert.equal((await call('POST', `/v1/casino/ring/${tid}/sit`, { token: b.token, body: { buyin: 2_000_000 } })).code, 200);
    assert.equal((await call('POST', `/v1/casino/ring/${tid}/deal`, { token: a.token })).code, 200);

    // Seat 0 shoves $1,990,000 uncalled; Seat 1 folds
    const shove = await call('POST', `/v1/casino/ring/${tid}/act`, { token: a.token, body: { action: 'raise', amount: 1_990_000 } });
    assert.equal(shove.code, 200, JSON.stringify(shove.body));
    const fold = await call('POST', `/v1/casino/ring/${tid}/act`, { token: b.token, body: { action: 'fold' } });
    assert.equal(fold.code, 200, JSON.stringify(fold.body));

    const lr = fold.body.table.lastResult;
    assert.equal(lr.showdown, false);
    assert.equal(lr.pot, 20_000, 'R3-H8-001: contested pot is $20,000 (excluding uncalled shove)');
    assert.equal(lr.uncalledRefunded, 1_990_000, 'R3-H8-001: uncalled $1,990,000 returned before rake');
    assert.equal(lr.rake, 600, 'R3-H8-001: rake is 3% of $20,000 contested pot ($600, not $60,300)');
    const seatA = fold.body.seats.find((s) => s.seat === 0);
    const seatB = fold.body.seats.find((s) => s.seat === 1);
    assert.equal(seatA.stack, 2_009_400, 'R3-H8-001: winner nets +$9,400 profit instead of -$50,300 loss');
    assert.equal(seatB.stack, 1_990_000);

    // 3-handed partial-street uncalled bet: 3 antes ($30k) + $50k call ($100k) = $130k contested; flop $500k uncalled -> rake $3,900
    const c = await mk('RingOverC');
    await pool.query("UPDATE characters SET respect=$2, loc='neon' WHERE id=$1", [c.id, lvlRespect(12)]);
    await grantCash(c.id, 3_000_000);
    assert.equal((await call('POST', `/v1/casino/ring/${tid}/sit`, { token: c.token, body: { buyin: 2_000_000 } })).code, 200);
    assert.equal((await call('POST', `/v1/casino/ring/${tid}/deal`, { token: a.token })).code, 200);
    assert.equal((await call('POST', `/v1/casino/ring/${tid}/act`, { token: a.token, body: { action: 'raise', amount: 50_000 } })).code, 200);
    assert.equal((await call('POST', `/v1/casino/ring/${tid}/act`, { token: b.token, body: { action: 'call' } })).code, 200);
    const fC = await call('POST', `/v1/casino/ring/${tid}/act`, { token: c.token, body: { action: 'fold' } });
    assert.equal(fC.code, 200);
    assert.equal(fC.body.table.street, 'flop');
    assert.equal((await call('POST', `/v1/casino/ring/${tid}/act`, { token: a.token, body: { action: 'raise', amount: 500_000 } })).code, 200);
    const fB = await call('POST', `/v1/casino/ring/${tid}/act`, { token: b.token, body: { action: 'fold' } });
    assert.equal(fB.code, 200);
    assert.equal(fB.body.table.lastResult.pot, 130_000, '3-handed contested pot is $130,000');
    assert.equal(fB.body.table.lastResult.uncalledRefunded, 500_000, '3-handed uncalled flop bet refunded');
    assert.equal(fB.body.table.lastResult.rake, Math.floor(130_000 * CASINO.RING.RAKE_BPS / 10000));

    for (const p of [a, b, c]) {
      assert.equal((await call('POST', `/v1/casino/ring/${tid}/leave`, { token: p.token })).code, 200);
    }
    await assertZeroDrift('R3-H8-001');
    console.log('✓ R3-H8-001 Ring Poker fold-win uncalled overbet refund & exact §10.4 reconciliation');
  }

  // ══════════════════════════════════════════════════════════════════════════
  // 2. R3-H8-003: Ring Poker married spouse sit block + dealHand() re-check
  // ══════════════════════════════════════════════════════════════════════════
  {
    const sA = await mk('RingSpA');
    const sB = await mk('RingSpB');
    const cA = await mk('RingColA');
    const cB = await mk('RingColB');
    for (const p of [sA, sB, cA, cB]) {
      await pool.query("UPDATE characters SET respect=$2, loc='neon' WHERE id=$1", [p.id, lvlRespect(15)]);
      await grantCash(p.id, 1_500_000);
    }
    // Marry sA and sB
    const [ma, mb] = [sA.accountId, sB.accountId].sort();
    await pool.query(
      'INSERT INTO dynasty_marriages (account_a, account_b, proposed_by, accepted) VALUES ($1,$2,$1,true)',
      [ma, mb],
    );
    const tSp = (await call('POST', '/v1/casino/ring/open', { token: sA.token, body: { bb: 1000, buyin: 50_000 } })).body.tableId;
    const sitSp = await call('POST', `/v1/casino/ring/${tSp}/sit`, { token: sB.token, body: { buyin: 50_000 } });
    assert.equal(sitSp.code, 400);
    assert.equal(sitSp.body.error, 'spouse', 'R3-H8-003: married spouse blocked at sitAt()');
    await call('POST', `/v1/casino/ring/${tSp}/leave`, { token: sA.token });

    // Sit solo first, then form crew / marriage / family -> dealHand() must block all 3!
    const tCol = (await call('POST', '/v1/casino/ring/open', { token: cA.token, body: { bb: 1000, buyin: 50_000 } })).body.tableId;
    assert.equal((await call('POST', `/v1/casino/ring/${tCol}/sit`, { token: cB.token, body: { buyin: 50_000 } })).code, 200);

    // Post-sit crew
    const crRes = await call('POST', '/v1/crew', { token: cA.token, body: { name: 'R3PokerCrew' } });
    assert.equal(crRes.code, 200, JSON.stringify(crRes.body));
    const crewId = crRes.body.crew?.id || crRes.body.crewId || crRes.body.id;
    await pool.query('INSERT INTO crew_members (crew_id, account_id, name) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [crewId, cB.accountId, cB.name]);
    const dealCrew = await call('POST', `/v1/casino/ring/${tCol}/deal`, { token: cA.token });
    assert.equal(dealCrew.code, 400);
    assert.equal(dealCrew.body.error, 'crew', 'R3-H8-003: post-sit crew blocked at dealHand()');
    await pool.query('DELETE FROM crew_members WHERE crew_id=$1 AND account_id=$2', [crewId, cB.accountId]);

    // Post-sit marriage
    const [ca, cb] = [cA.accountId, cB.accountId].sort();
    await pool.query('INSERT INTO dynasty_marriages (account_a, account_b, proposed_by, accepted) VALUES ($1,$2,$1,true)', [ca, cb]);
    const dealSp = await call('POST', `/v1/casino/ring/${tCol}/deal`, { token: cA.token });
    assert.equal(dealSp.code, 400);
    assert.equal(dealSp.body.error, 'spouse', 'R3-H8-003: post-sit marriage blocked at dealHand()');
    await pool.query('DELETE FROM dynasty_marriages WHERE account_a=$1 AND account_b=$2', [ca, cb]);

    // Post-sit family
    const fg = await call('POST', '/v1/gangs', { token: cA.token, body: { name: 'R3PokerFam', tag: 'R3P' } });
    assert.equal(fg.code, 200);
    assert.equal((await call('POST', `/v1/gangs/${fg.body.gangId}/join`, { token: cB.token })).code, 200);
    const dealFam = await call('POST', `/v1/casino/ring/${tCol}/deal`, { token: cA.token });
    assert.equal(dealFam.code, 400);
    assert.equal(dealFam.body.error, 'family', 'R3-H8-003: post-sit family blocked at dealHand()');

    await call('POST', `/v1/casino/ring/${tCol}/leave`, { token: cA.token });
    await call('POST', `/v1/casino/ring/${tCol}/leave`, { token: cB.token });
    console.log('✓ R3-H8-003 Ring Poker marriage guard + dealHand() collusion re-check');
  }

  // ══════════════════════════════════════════════════════════════════════════
  // 3. R3-H8-004: Secrets safehouse gate, rookie shield, sleep sweep deferral
  // ══════════════════════════════════════════════════════════════════════════
  {
    const spy = await mk('SecSpy');
    const mark = await mk('SecMark');
    const rookie = await mk('SecRookie');
    await pool.query('UPDATE characters SET respect=$2, nerve=50 WHERE id=$1', [spy.id, lvlRespect(15)]);
    await pool.query('UPDATE characters SET respect=$2, season_kills=3 WHERE id=$1', [mark.id, lvlRespect(10)]);
    await pool.query('UPDATE characters SET respect=$2, season_kills=3 WHERE id=$1', [rookie.id, lvlRespect(2)]);
    await grantCash(spy.id, 500_000);
    await grantOmr(spy.accountId, 1000);
    await know(spy, mark);
    await know(spy, rookie);

    // Rookie shield on dig
    const digRookie = await call('POST', `/v1/wire/dig/${rookie.id}`, { token: spy.token });
    assert.equal(digRookie.code, 400);
    assert.equal(digRookie.body.error, 'rookie_shield', 'R3-H8-004: digSecret blocks rookieShielded target');

    // Pre-seeded secret on rookie blocked on extort & expose
    const rkSecId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO secrets (id, holder_character, target_account, target_name, kind, dig_currency, expires_at)
       VALUES ($1,$2,$3,$4,'killer','omr', now() + interval '1 day')`,
      [rkSecId, spy.id, rookie.accountId, rookie.name],
    );
    assert.equal((await call('POST', `/v1/secrets/${rkSecId}/extort`, { token: spy.token, body: { demand: 10000 } })).body.error, 'rookie_shield');
    assert.equal((await call('POST', `/v1/secrets/${rkSecId}/expose`, { token: spy.token })).body.error, 'rookie_shield');
    await pool.query('DELETE FROM secrets WHERE id=$1', [rkSecId]);

    // Dig legitimate Level-10 mark while awake
    const digOk = await call('POST', `/v1/wire/dig/${mark.id}`, { token: spy.token });
    assert.equal(digOk.code, 200, JSON.stringify(digOk.body));
    assert.equal(digOk.body.found, true);
    const sid = digOk.body.id;

    // Safehoused attacker blocked from dig ($OMR & cash), extort, expose, and broker
    await pool.query("UPDATE characters SET safe_until = now() + interval '1 hour' WHERE id=$1", [spy.id]);
    assert.equal((await call('POST', `/v1/wire/dig/${mark.id}`, { token: spy.token })).body.error, 'safe', 'R3-H8-004: safehoused $OMR dig blocked');
    assert.equal((await call('POST', `/v1/wire/dig/${mark.id}`, { token: spy.token, body: { currency: 'cash' } })).body.error, 'safe', 'R3-H8-004: safehoused cash dig blocked');
    assert.equal((await call('POST', `/v1/secrets/${sid}/extort`, { token: spy.token, body: { demand: 10000 } })).body.error, 'safe', 'R3-H8-004: safehoused extort blocked');
    assert.equal((await call('POST', `/v1/secrets/${sid}/expose`, { token: spy.token })).body.error, 'safe', 'R3-H8-004: safehoused expose blocked');
    assert.equal((await call('POST', `/v1/secrets/${sid}/sell`, { token: spy.token })).body.error, 'safe', 'R3-H8-004: safehoused broker sell blocked');
    await pool.query('UPDATE characters SET safe_until=NULL WHERE id=$1', [spy.id]);

    // Sleeping mark cannot be extorted
    assert.equal((await call('POST', '/v1/streets/sleep', { token: mark.token })).code, 200);
    const extSleep = await call('POST', `/v1/secrets/${sid}/extort`, { token: spy.token, body: { demand: 10000 } });
    assert.equal(extSleep.code, 400);
    assert.equal(extSleep.body.error, 'sleeping', 'R3-H8-004: extortSecret blocks sleeping target');

    // Extort while awake, then target sleeps -> sweepSecrets DEFERS exposure instead of indicting asleep
    await pool.query('UPDATE characters SET sleep_until=NULL WHERE id=$1', [mark.id]);
    assert.equal((await call('POST', `/v1/secrets/${sid}/extort`, { token: spy.token, body: { demand: 10000 } })).code, 200);
    await pool.query("UPDATE characters SET sleep_until = now() + interval '2 hours', heat_exposure=0, indicted_at=NULL WHERE id=$1", [mark.id]);
    await pool.query("UPDATE secrets SET extort_deadline = now() - interval '1 minute' WHERE id=$1", [sid]);

    await sweepSecrets(pool);
    const markWhileAsleep = (await pool.query('SELECT heat_exposure, indicted_at, sleep_until FROM characters WHERE id=$1', [mark.id])).rows[0];
    assert.equal(Number(markWhileAsleep.heat_exposure), 0, 'R3-H8-004: sweepSecrets did not expose sleeping mark');
    assert.equal(markWhileAsleep.indicted_at, null, 'R3-H8-004: sweepSecrets did not indict sleeping mark');
    const secAfterDefer = (await pool.query('SELECT extort_deadline FROM secrets WHERE id=$1', [sid])).rows[0];
    assert.ok(secAfterDefer, 'R3-H8-004: deferred secret retained until target wakes');
    assert.ok(
      new Date(secAfterDefer.extort_deadline).getTime() > new Date(markWhileAsleep.sleep_until).getTime(),
      'R3-H8-004: extort_deadline extended past sleep_until',
    );

    // Once awake and past deadline, sweepSecrets exposes cleanly
    await pool.query('UPDATE characters SET sleep_until=NULL WHERE id=$1', [mark.id]);
    await pool.query("UPDATE secrets SET extort_deadline = now() - interval '1 minute' WHERE id=$1", [sid]);
    await sweepSecrets(pool);
    const markAwake = (await pool.query('SELECT heat_exposure FROM characters WHERE id=$1', [mark.id])).rows[0];
    assert.ok(Number(markAwake.heat_exposure) > 0, 'sweepSecrets exposes after target wakes');
    console.log('✓ R3-H8-004 Secrets safehouse, rookie shield & sleep-window sweep deferral');
  }

  // ══════════════════════════════════════════════════════════════════════════
  // 4. R3-H8-005: dismissBodyguard() enforces jail/hosp/safe/witpro/hole gates
  // ══════════════════════════════════════════════════════════════════════════
  {
    const boss = await mk('BgBoss');
    const guard = await mk('BgGuard');
    await pool.query('UPDATE characters SET respect=$2 WHERE id IN ($1,$3)', [boss.id, lvlRespect(20), guard.id]);
    await grantCash(boss.id, 1_000_000);
    assert.equal((await call('POST', '/v1/bodyguard/offer', { token: guard.token, body: { price: 20_000 } })).code, 200);
    const hire = await call('POST', `/v1/bodyguard/hire/${guard.id}`, { token: boss.token, body: { hazardBonus: 100_000 } });
    assert.equal(hire.code, 200, JSON.stringify(hire.body));

    for (const [col, expectedErr] of [
      ["jail_until = now() + interval '10 minutes'", 'jailed'],
      ["hosp_until = now() + interval '10 minutes'", 'hosp'],
      ["safe_until = now() + interval '10 minutes'", 'safe'],
      ["witpro_until = now() + interval '10 minutes'", 'witpro'],
      ["jail_until = now() + interval '10 minutes', hole_until = now() + interval '10 minutes'", 'hole'],
    ]) {
      await pool.query('UPDATE characters SET jail_until=NULL, hosp_until=NULL, safe_until=NULL, witpro_until=NULL, hole_until=NULL WHERE id=$1', [boss.id]);
      await pool.query(`UPDATE characters SET ${col} WHERE id=$1`, [boss.id]);
      const d = await call('DELETE', '/v1/bodyguard', { token: boss.token });
      assert.equal(d.code, 400);
      assert.equal(d.body.error, expectedErr, `R3-H8-005: dismissBodyguard rejects ${expectedErr}`);
    }
    await pool.query('UPDATE characters SET jail_until=NULL, hosp_until=NULL, safe_until=NULL, witpro_until=NULL, hole_until=NULL WHERE id=$1', [boss.id]);
    const disOk = await call('DELETE', '/v1/bodyguard', { token: boss.token });
    assert.equal(disOk.code, 200, JSON.stringify(disOk.body));
    assert.equal(disOk.body.escrowRefunded, 100_000);
    console.log('✓ R3-H8-005 dismissBodyguard() state-gate parity');
  }

  // ══════════════════════════════════════════════════════════════════════════
  // 5. R3-H8-007: Heist Inside Job protections, district locality & net-of-upkeep
  // ══════════════════════════════════════════════════════════════════════════
  {
    const hLead = await mk('InLead');
    const hMate = await mk('InMate');
    const vOwn = await mk('InOwner');
    const vRook = await mk('InRook');
    for (const p of [hLead, hMate, vOwn]) {
      await pool.query("UPDATE characters SET respect=$2, loc='cathedral', muscle=400, cunning=400 WHERE id=$1", [p.id, lvlRespect(25)]);
      await grantCash(p.id, 1_000_000);
    }
    await pool.query("UPDATE characters SET respect=$2, loc='cathedral' WHERE id=$1", [vRook.id, lvlRespect(2)]);
    await grantCash(vRook.id, 500_000);

    const buyFront = await call('POST', '/v1/business/laundromat/buy', { token: vOwn.token });
    assert.equal(buyFront.code, 200, JSON.stringify(buyFront.body));
    const frontId = buyFront.body.id;

    // Rookie-owned front blocked
    const rookFrontId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO businesses (id, character_id, kind, district, tier, last_collect_at, upkeep_at)
       VALUES ($1,$2,'laundromat','cathedral',1, now() - interval '12 hours', now())`,
      [rookFrontId, vRook.id],
    );
    assert.equal((await call('POST', '/v1/heists/plan', { token: hLead.token, body: { job: 'inside', businessId: rookFrontId } })).body.error,
      'rookie_shield', 'R3-H8-007: Inside Job blocks rookie-owned front');

    // Wrong district at planHeist blocked
    await pool.query("UPDATE characters SET loc='docks' WHERE id=$1", [hLead.id]);
    assert.equal((await call('POST', '/v1/heists/plan', { token: hLead.token, body: { job: 'inside', businessId: frontId } })).body.error,
      'district', 'R3-H8-007: Inside Job planHeist requires district locality');
    await pool.query("UPDATE characters SET loc='cathedral' WHERE id=$1", [hLead.id]);

    // Victim protections checked at planHeist AND executeHeist
    for (const [col, err] of [
      ["hosp_until = now() + interval '1 hour'", 'hosp'],
      ["safe_until = now() + interval '1 hour'", 'safe_target'],
      ["sleep_until = now() + interval '1 hour'", 'sleeping'],
      ["witpro_until = now() + interval '1 hour'", 'witpro'],
    ]) {
      await pool.query('UPDATE characters SET hosp_until=NULL, safe_until=NULL, sleep_until=NULL, witpro_until=NULL WHERE id=$1', [vOwn.id]);
      await pool.query(`UPDATE characters SET ${col} WHERE id=$1`, [vOwn.id]);
      const pRes = await call('POST', '/v1/heists/plan', { token: hLead.token, body: { job: 'inside', businessId: frontId } });
      assert.equal(pRes.code, 400);
      assert.equal(pRes.body.error, err, `R3-H8-007: planHeist blocks ${err}`);
    }
    await pool.query('UPDATE characters SET hosp_until=NULL, safe_until=NULL, sleep_until=NULL, witpro_until=NULL WHERE id=$1', [vOwn.id]);

    // Plan cleanly, then test post-plan victim protections, crewmate district, sworn pact, same crew on executeHeist
    const planOk = await call('POST', '/v1/heists/plan', { token: hLead.token, body: { job: 'inside', businessId: frontId } });
    assert.equal(planOk.code, 200, JSON.stringify(planOk.body));
    const hid = planOk.body.id;
    assert.equal((await call('POST', `/v1/heists/${hid}/join`, { token: hMate.token })).code, 200);

    // Crewmate leaves district -> executeHeist rejects 'district'
    await pool.query("UPDATE characters SET loc='docks' WHERE id=$1", [hMate.id]);
    assert.equal((await call('POST', `/v1/heists/${hid}/execute`, { token: hLead.token })).body.error, 'district', 'R3-H8-007: executeHeist enforces whole-crew locality');
    await pool.query("UPDATE characters SET loc='cathedral' WHERE id=$1", [hMate.id]);

    // Victim enters safehouse / sleep / hosp / witpro post-plan -> executeHeist rejects
    for (const [col, err] of [
      ["safe_until = now() + interval '1 hour'", 'safe_target'],
      ["sleep_until = now() + interval '1 hour'", 'sleeping'],
      ["hosp_until = now() + interval '1 hour'", 'hosp'],
      ["witpro_until = now() + interval '1 hour'", 'witpro'],
    ]) {
      await pool.query('UPDATE characters SET hosp_until=NULL, safe_until=NULL, sleep_until=NULL, witpro_until=NULL WHERE id=$1', [vOwn.id]);
      await pool.query(`UPDATE characters SET ${col} WHERE id=$1`, [vOwn.id]);
      assert.equal((await call('POST', `/v1/heists/${hid}/execute`, { token: hLead.token })).body.error, err, `R3-H8-007: executeHeist blocks ${err}`);
    }
    await pool.query('UPDATE characters SET hosp_until=NULL, safe_until=NULL, sleep_until=NULL, witpro_until=NULL WHERE id=$1', [vOwn.id]);

    // Same-crew non-aggression
    const cRes = await call('POST', '/v1/crew', { token: hLead.token, body: { name: 'InsideCrew' } });
    const cId = cRes.body.crew?.id || cRes.body.crewId || cRes.body.id;
    await pool.query('INSERT INTO crew_members (crew_id, account_id, name) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [cId, vOwn.accountId, vOwn.name]);
    assert.equal((await call('POST', `/v1/heists/${hid}/execute`, { token: hLead.token })).body.error, 'crew', 'R3-H8-007: executeHeist blocks same-crew front');
    await pool.query('DELETE FROM crew_members WHERE crew_id=$1 AND account_id=$2', [cId, vOwn.accountId]);

    // Sworn family pact
    const gA = (await call('POST', '/v1/gangs', { token: hLead.token, body: { name: 'PactLead', tag: 'PL1' } })).body.gangId;
    const gV = (await call('POST', '/v1/gangs', { token: vOwn.token, body: { name: 'PactVict', tag: 'PV1' } })).body.gangId;
    const [pA, pB] = [gA, gV].sort();
    await pool.query(
      "INSERT INTO gang_relations (gang_a, gang_b, kind, accepted, proposed_by, until) VALUES ($1,$2,'pact',true,$1, now() + interval '7 days')",
      [pA, pB],
    );
    assert.equal((await call('POST', `/v1/heists/${hid}/execute`, { token: hLead.token })).body.error, 'pact', 'R3-H8-007: executeHeist blocks sworn pact front');
    await pool.query('DELETE FROM gang_relations WHERE gang_a=$1 AND gang_b=$2', [pA, pB]);

    // Net-of-upkeep calculation: 12h accrued, 23h unpaid upkeep -> steals 60% of (gross - upkeep), NOT gross!
    await pool.query(
      `UPDATE businesses
          SET last_collect_at = now() - interval '12 hours',
              upkeep_at = now() - interval '23 hours'
        WHERE id = $1`,
      [frontId],
    );
    const bizBefore = (await pool.query('SELECT * FROM businesses WHERE id=$1', [frontId])).rows[0];
    const ownerFronts = (await pool.query('SELECT * FROM businesses WHERE character_id=$1', [vOwn.id])).rows;
    const grossExpected = accrued(bizBefore, 25);
    const upkeepExpected = upkeepOwed(bizBefore, rowPadCount(bizBefore, ownerFronts), Date.now(), 25);
    assert.ok(upkeepExpected > 0, `expected non-zero unpaid upkeep (${upkeepExpected})`);
    const grossPot = Math.floor(grossExpected * 6000 / 10000);
    const netPot = Math.floor(Math.max(0, grossExpected - upkeepExpected) * 6000 / 10000);

    process.env.HEIST_P = '1';
    const ex = await call('POST', `/v1/heists/${hid}/execute`, { token: hLead.token });
    delete process.env.HEIST_P;
    assert.equal(ex.code, 200, JSON.stringify(ex.body));
    assert.ok(ex.body.pot < grossPot, `R3-H8-007: inside-job pot (${ex.body.pot}) strictly less than gross pot (${grossPot})`);
    assert.ok(Math.abs(ex.body.pot - netPot) <= 50, `R3-H8-007: pot (${ex.body.pot}) matches net-of-upkeep (${netPot})`);
    console.log('✓ R3-H8-007 Heist Inside Job protections, locality & net-of-upkeep take');
  }

  // ══════════════════════════════════════════════════════════════════════════
  // 6. R3-H8-010: standoverSpeakeasy() blocks same-crew seizure
  // ══════════════════════════════════════════════════════════════════════════
  {
    const a = await mk('SpkCrewA');
    const b = await mk('SpkCrewB');
    for (const p of [a, b]) {
      await pool.query("UPDATE characters SET respect=$2, loc='foundry' WHERE id=$1", [p.id, lvlRespect(SPEAKEASY.MIN_LEVEL + 5)]);
      await pool.query("UPDATE account_persistent SET made_until = now() + interval '7 days' WHERE account_id=$1", [p.accountId]);
      await grantCash(p.id, 5_000_000);
    }
    const cr = await call('POST', '/v1/crew', { token: a.token, body: { name: 'SpkCrew' } });
    const cId = cr.body.crew?.id || cr.body.crewId || cr.body.id;
    await pool.query('INSERT INTO crew_members (crew_id, account_id, name) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [cId, b.accountId, b.name]);
    await pool.query(
      `INSERT INTO speakeasies (district_id, owner_character, name, prestige, income_at)
       VALUES ('foundry', $1, 'Foundry Lounge', 0, now())
       ON CONFLICT (district_id) DO UPDATE SET owner_character=$1, shut_until=NULL, standover_cd_until=NULL`,
      [b.id],
    );
    const st = await call('POST', '/v1/speakeasy/foundry/standover', { token: a.token });
    assert.equal(st.code, 400);
    assert.equal(st.body.error, 'crew', 'R3-H8-010: same-crew standover blocked');
    const ownerAfter = (await pool.query("SELECT owner_character FROM speakeasies WHERE district_id='foundry'")).rows[0].owner_character;
    assert.equal(ownerAfter, b.id, 'speakeasy ownership unchanged');
    console.log('✓ R3-H8-010 standoverSpeakeasy() same-crew non-aggression');
  }

  // ══════════════════════════════════════════════════════════════════════════
  // 7. R3-H8-013: stakeClaim() works when a family member is bleeding out
  //    (while joinGang() still blocks bleeding families per R2-H3-008)
  // ══════════════════════════════════════════════════════════════════════════
  {
    const defBoss = await mk('TurfDefB');
    const defMem = await mk('TurfDefM');
    const atkBoss = await mk('TurfAtkB');
    const joiner = await mk('TurfJoin');
    for (const p of [defBoss, defMem, atkBoss, joiner]) {
      await pool.query('UPDATE characters SET respect=$2 WHERE id=$1', [p.id, lvlRespect(20)]);
      await grantCash(p.id, 3_000_000);
    }
    const gDef = (await call('POST', '/v1/gangs', { token: defBoss.token, body: { name: 'DefFam', tag: 'DFM' } })).body.gangId;
    const gAtk = (await call('POST', '/v1/gangs', { token: atkBoss.token, body: { name: 'AtkFam', tag: 'AFM' } })).body.gangId;
    assert.equal((await call('POST', `/v1/gangs/${gDef}/join`, { token: defMem.token })).code, 200);
    assert.equal((await call('POST', '/v1/gangs/tribute', { token: defBoss.token, body: { amount: 2_000_000 } })).code, 200);
    assert.equal((await call('POST', '/v1/gangs/tribute', { token: atkBoss.token, body: { amount: 2_000_000 } })).code, 200);
    await pool.query("UPDATE districts SET holder_gang=$1, npc_holder=NULL, contest_until=NULL WHERE id='cathedral'", [gDef]);

    // Attacker opens turf claim on 'cathedral'
    const openClaim = await call('POST', '/v1/districts/cathedral/claim', { token: atkBoss.token, body: { amount: 1_000_000 } });
    assert.equal(openClaim.code, 200, JSON.stringify(openClaim.body));

    // Put defMem into bleed_outs
    await pool.query(
      `INSERT INTO bleed_outs (victim_id, victim_account, killer_id, killer_account, killer_name, ctx, status, rescued_by, started_at, expires_at, resolved_at)
       VALUES ($1, $2, $3, $4, $5, '{}', 'bleeding', NULL, now(), now() + interval '5 minutes', NULL)`,
      [defMem.id, defMem.accountId, atkBoss.id, atkBoss.accountId, atkBoss.name],
    );

    // Defending Boss MUST be able to counter-stake on their own district!
    const defClaim = await call('POST', '/v1/districts/cathedral/claim', { token: defBoss.token, body: { amount: 1_200_000 } });
    assert.equal(defClaim.code, 200, `R3-H8-013: defending family can stake claim while member bleeds (${JSON.stringify(defClaim.body)})`);

    // Meanwhile joinGang STILL blocks joining a family with an actively bleeding member!
    const joinBlocked = await call('POST', `/v1/gangs/${gDef}/join`, { token: joiner.token });
    assert.equal(joinBlocked.code, 400);
    assert.equal(joinBlocked.body.error, 'bleeding', 'R2-H3-008 preserved: joinGang still blocks bleeding family');
    await pool.query('DELETE FROM bleed_outs WHERE victim_id=$1', [defMem.id]);
    console.log('✓ R3-H8-013 stakeClaim() unblocked during member bleed-out (joinGang preserved)');
  }

  // ══════════════════════════════════════════════════════════════════════════
  // 8. R3-H8-015: Law bribe/plea/trial escrow accounting + sabotage cancel gates
  // ══════════════════════════════════════════════════════════════════════════
  {
    const whale = await mk('LawWhale');
    const bizOwner = await mk('SabBizOwn');
    const guard = await mk('LawGuard');
    for (const p of [whale, bizOwner, guard]) {
      await pool.query("UPDATE characters SET respect=$2, loc='neon' WHERE id=$1", [p.id, lvlRespect(35)]);
      await grantCash(p.id, 1_000_000);
    }
    await grantCash(whale.id, 5_000_000); // whale has $6,000,500 total

    // Create a front for sabotage contract target
    const bRes = await call('POST', '/v1/business/laundromat/buy', { token: bizOwner.token });
    assert.equal(bRes.code, 200);
    const sabBizId = bRes.body.id;

    // Step A: Bribe evasion via WG material order + sabotage contract blocked
    await pool.query('UPDATE characters SET heat_exposure=2900 WHERE id=$1', [whale.id]);
    const wgRes1 = await call('POST', '/v1/market/wg/order', {
      token: whale.token,
      body: { templateId: 'mat:wire', qty: 40, unitPrice: 25_000 },
    });
    assert.equal(wgRes1.code, 200, JSON.stringify(wgRes1.body)); // escrows $1,000,000
    const sabRes = await call('POST', '/v1/contracts/sabotage', {
      token: whale.token,
      body: { targetKind: 'front', targetId: sabBizId, reward: 4_975_000 },
    });
    assert.equal(sabRes.code, 200, JSON.stringify(sabRes.body)); // escrows $4,975,000 -> leaves $25,500 pocket
    const sabId = sabRes.body.id;

    // Bribe attempt with only $25.5k in pocket (while $5.975M is parked in escrows) MUST fail with 'cash'!
    const bribeEvade = await call('POST', '/v1/law/bribe', { token: whale.token });
    assert.equal(bribeEvade.code, 400);
    assert.equal(bribeEvade.body.error, 'cash', 'R3-H8-015: bribe accounts for active escrowed cash');

    // Step B: cancelSabotageContract enforces jail/hosp/safe/witpro/hole gates
    for (const [col, err] of [
      ["jail_until = now() + interval '10 minutes'", 'jailed'],
      ["hosp_until = now() + interval '10 minutes'", 'hosp'],
      ["safe_until = now() + interval '10 minutes'", 'safe'],
      ["witpro_until = now() + interval '10 minutes'", 'witpro'],
      ["jail_until = now() + interval '10 minutes', hole_until = now() + interval '10 minutes'", 'hole'],
    ]) {
      await pool.query('UPDATE characters SET jail_until=NULL, hosp_until=NULL, safe_until=NULL, witpro_until=NULL, hole_until=NULL WHERE id=$1', [whale.id]);
      await pool.query(`UPDATE characters SET ${col} WHERE id=$1`, [whale.id]);
      const cSab = await call('POST', `/v1/contracts/sabotage/${sabId}/cancel`, { token: whale.token });
      assert.equal(cSab.code, 400);
      assert.equal(cSab.body.error, err, `R3-H8-015: cancelSabotageContract blocks ${err}`);
    }
    await pool.query('UPDATE characters SET jail_until=NULL, hosp_until=NULL, safe_until=NULL, witpro_until=NULL, hole_until=NULL WHERE id=$1', [whale.id]);

    // Step C: Indicted escrow creation blocked on owned routes (ring sit, sabotage post, bodyguard hazardBonus)
    await pool.query('UPDATE characters SET indicted_at=now(), heat_exposure=4000 WHERE id=$1', [whale.id]);
    assert.equal((await call('POST', '/v1/casino/ring/open', { token: whale.token, body: { bb: 100, buyin: 5000 } })).body.error, 'indicted');
    assert.equal((await call('POST', '/v1/contracts/sabotage', { token: whale.token, body: { targetKind: 'front', targetId: sabBizId, reward: 25_000 } })).body.error, 'indicted');
    assert.equal((await call('POST', '/v1/bodyguard/offer', { token: guard.token, body: { price: 10_000 } })).code, 200);
    assert.equal((await call('POST', `/v1/bodyguard/hire/${guard.id}`, { token: whale.token, body: { hazardBonus: 10_000 } })).body.error, 'indicted');

    // Step D: RICO plea seizes full 15% of total wealth ($6,000,500) across pocket + escrows!
    const whalePreRow = (await pool.query('SELECT cash, bank FROM characters WHERE id=$1', [whale.id])).rows[0];
    const whaleTotalWealth = Number(whalePreRow.cash) + Number(whalePreRow.bank) + 1_000_000 + 4_975_000;
    const poolBefore = Number((await pool.query('SELECT pool FROM street_tax WHERE id=1')).rows[0].pool);
    const pleaRes = await call('POST', '/v1/law/plea', { token: whale.token });
    assert.equal(pleaRes.code, 200, JSON.stringify(pleaRes.body));
    const expectedPleaForfeit = Math.floor(whaleTotalWealth * LAW.PLEA_FORFEIT_RATE);
    assert.equal(pleaRes.body.forfeited, expectedPleaForfeit, `R3-H8-015: plea forfeits full $${expectedPleaForfeit} including escrows (got ${pleaRes.body.forfeited})`);
    const poolAfter = Number((await pool.query('SELECT pool FROM street_tax WHERE id=1')).rows[0].pool);
    assert.equal(poolAfter - poolBefore, expectedPleaForfeit, 'street_tax received exact escrow-backed plea forfeiture');

    // Step E: RICO trial conviction also seizes parked bodyguard_escrow + open loan offer
    const tri = await mk('LawTrial');
    await pool.query('UPDATE characters SET respect=$2 WHERE id=$1', [tri.id, lvlRespect(35)]);
    await grantCash(tri.id, 1_000_000);
    // Park $300k in bodyguard_escrow and $600k in open loan offer BEFORE indictment
    assert.equal((await call('POST', `/v1/bodyguard/hire/${guard.id}`, { token: tri.token, body: { hazardBonus: 300_000 } })).code, 200);
    const loanOff = await call('POST', '/v1/loans', { token: tri.token, body: { amount: 600_000, rate: 0.1, hours: 24 } });
    assert.equal(loanOff.code, 200, JSON.stringify(loanOff.body));
    const triPreRow = (await pool.query('SELECT cash, bank FROM characters WHERE id=$1', [tri.id])).rows[0];
    const triTotalWealth = Number(triPreRow.cash) + Number(triPreRow.bank) + 300_000 + 600_000;
    await pool.query('UPDATE characters SET indicted_at=now(), heat_exposure=5000 WHERE id=$1', [tri.id]);
    process.env.LAW_BUST_P = '1';
    const trialRes = await call('POST', '/v1/law/trial', { token: tri.token });
    delete process.env.LAW_BUST_P;
    assert.equal(trialRes.code, 200, JSON.stringify(trialRes.body));
    assert.equal(trialRes.body.convicted, true);
    assert.equal(trialRes.body.forfeited, Math.floor(triTotalWealth * LAW.FORFEIT_RATE), 'R3-H8-015: trial forfeits full 30% across pocket + escrows');

    await assertZeroDrift('R3-H8-015');
    console.log('✓ R3-H8-015 Law bribe/plea/trial escrow accounting & forfeiture + sabotage cancel gates');
  }

  // ══════════════════════════════════════════════════════════════════════════
  // 9. R3-H10-004 & R3-H10-001 (peace slice): expectedTributeCash + banned/dead proposer
  // ══════════════════════════════════════════════════════════════════════════
  {
    const baiter = await mk('FeudBait');
    const victim = await mk('FeudVict');
    const bannedProp = await mk('FeudBanP');
    const deadProp = await mk('FeudDeadP');
    for (const p of [baiter, victim, bannedProp, deadProp]) {
      await pool.query('UPDATE characters SET respect=$2 WHERE id=$1', [p.id, lvlRespect(15)]);
      await grantCash(p.id, 2_000_000);
    }

    // Active vendetta between victim and baiter
    await pool.query(
      `INSERT INTO vendettas (avenger_account, target_account, sworn, kills, expires_at)
       VALUES ($1,$2,'sworn',1, now() + interval '7 days')`,
      [victim.accountId, baiter.accountId],
    );
    assert.equal((await call('POST', `/v1/feud/${victim.id}/peace`, { token: baiter.token, body: { tributeCash: 0 } })).code, 200);

    // Invalid expectedTributeCash types rejected with 400 invalid_input
    for (const bad of [true, false, [0], [1000], 10.5, -1, 'abc']) {
      const rBad = await call('POST', `/v1/feud/${baiter.id}/peace/accept`, { token: victim.token, body: { expectedTributeCash: bad } });
      assert.equal(rBad.code, 400, `expected 400 for expectedTributeCash=${JSON.stringify(bad)}`);
      assert.equal(rBad.body.error, 'invalid_input');
    }

    // Bait-and-switch blocked over HTTP!
    const baitRes = await call('POST', `/v1/feud/${baiter.id}/peace/accept`, { token: victim.token, body: { expectedTributeCash: 1_000_000 } });
    assert.equal(baitRes.code, 400);
    assert.equal(baitRes.body.error, 'offer_changed', 'R3-H10-004: HTTP route forwards expectedTributeCash and rejects bait-and-switch');

    // Exact match succeeds
    const okRes = await call('POST', `/v1/feud/${baiter.id}/peace/accept`, { token: victim.token, body: { expectedTributeCash: 0 } });
    assert.equal(okRes.code, 200, JSON.stringify(okRes.body));

    // R3-H10-001 peace slice: banned proposer's escrowed tribute CANNOT be extracted via acceptPeace
    await pool.query(
      `INSERT INTO vendettas (avenger_account, target_account, sworn, kills, expires_at)
       VALUES ($1,$2,'sworn',1, now() + interval '7 days')`,
      [victim.accountId, bannedProp.accountId],
    );
    assert.equal((await call('POST', `/v1/feud/${victim.id}/peace`, { token: bannedProp.token, body: { tributeCash: 500_000 } })).code, 200);
    const banRes = await call('POST', '/v1/mod/ban', { mod: true, body: { accountId: bannedProp.accountId, reason: 'r3-test' } });
    assert.equal(banRes.code, 200, JSON.stringify(banRes.body));
    const vicCashPre = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [victim.id])).rows[0].cash);
    const accBanned = await call('POST', `/v1/feud/${bannedProp.id}/peace/accept`, { token: victim.token, body: { expectedTributeCash: 500_000 } });
    assert.equal(accBanned.code, 400);
    assert.equal(accBanned.body.error, 'banned', 'R3-H10-001: banned proposer peace offer rejected');
    const vicCashPost = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [victim.id])).rows[0].cash);
    assert.equal(vicCashPost, vicCashPre, 'zero cash extracted from banned proposer');

    // Dead proposer with no living heir also rejected
    await pool.query(
      `INSERT INTO vendettas (avenger_account, target_account, sworn, kills, expires_at)
       VALUES ($1,$2,'sworn',1, now() + interval '7 days')`,
      [victim.accountId, deadProp.accountId],
    );
    assert.equal((await call('POST', `/v1/feud/${victim.id}/peace`, { token: deadProp.token, body: { tributeCash: 100_000 } })).code, 200);
    await pool.query('UPDATE characters SET alive=false WHERE id=$1', [deadProp.id]);
    const accDead = await call('POST', `/v1/feud/${deadProp.id}/peace/accept`, { token: victim.token, body: {} });
    assert.equal(accDead.code, 400);
    assert.equal(accDead.body.error, 'no_target', 'R3-H10-001: dead proposer with no living heir rejected');
    console.log('✓ R3-H10-004 & R3-H10-001 peace accept protection');
  }

  // ══════════════════════════════════════════════════════════════════════════
  // 10. R3-H10-010: strict integer validation (gangs, contracts, combat)
  // ══════════════════════════════════════════════════════════════════════════
  {
    const boss = await mk('ValBoss');
    const target = await mk('ValTarget');
    for (const p of [boss, target]) {
      await pool.query("UPDATE characters SET respect=$2, loc='docks', energy=100, gun='lastresort' WHERE id=$1", [p.id, lvlRespect(20)]);
      await grantCash(p.id, 1_000_000);
      await grantOmr(p.accountId, 100);
      await grantAmmo(p.id, 500);
    }
    const gid = (await call('POST', '/v1/gangs', { token: boss.token, body: { name: 'ValFam', tag: 'VAL' } })).body.gangId;
    await pool.query('UPDATE gangs SET treasury=500000, ammo_bank=500 WHERE id=$1', [gid]);
    await know(boss, target);

    // gangs/tribute rejects booleans, arrays, floats
    for (const bad of [true, [1000.95], 1000.5, '1000.99']) {
      const r = await call('POST', '/v1/gangs/tribute', { token: boss.token, body: { amount: bad } });
      assert.equal(r.code, 400, `gangs/tribute rejects ${JSON.stringify(bad)}`);
      assert.equal(r.body.error, 'amount');
    }
    // gangs/tribute/omr rejects booleans (true -> 1 $OMR!), arrays, floats
    const omrPre = Number((await pool.query('SELECT omr FROM account_persistent WHERE account_id=$1', [boss.accountId])).rows[0].omr);
    for (const bad of [true, [10.5], 10.5, '10.9']) {
      const r = await call('POST', '/v1/gangs/tribute/omr', { token: boss.token, body: { amount: bad } });
      assert.equal(r.code, 400, `gangs/tribute/omr rejects ${JSON.stringify(bad)}`);
      assert.equal(r.body.error, 'amount');
    }
    const omrPost = Number((await pool.query('SELECT omr FROM account_persistent WHERE account_id=$1', [boss.accountId])).rows[0].omr);
    assert.equal(omrPost, omrPre, 'boolean true spent 0 $OMR on gangs/tribute/omr');

    // gangs/stipend/cash rejects booleans, arrays, floats
    for (const bad of [true, [5000.9], 5000.5]) {
      const r = await call('POST', '/v1/gangs/stipend/cash', { token: boss.token, body: { amount: bad } });
      assert.equal(r.code, 400, `gangs/stipend/cash rejects ${JSON.stringify(bad)}`);
      assert.equal(r.body.error, 'amount');
    }

    // gangs/armory/draw rejects booleans, arrays, floats
    for (const bad of [true, [10.5], 10.5, '10.5']) {
      const r = await call('POST', '/v1/gangs/armory/draw', { token: boss.token, body: { rounds: bad } });
      assert.equal(r.code, 400, `gangs/armory/draw rejects ${JSON.stringify(bad)}`);
      assert.equal(r.body.error, 'amount');
    }
    assert.equal((await call('POST', '/v1/gangs/armory/draw', { token: boss.token, body: { rounds: 10 } })).code, 200);

    // streets/:targetId/bounty & gangs/contract/:targetId reject booleans, arrays, floats
    for (const bad of [true, [1000.9], 1000.5]) {
      assert.equal((await call('POST', `/v1/streets/${target.id}/bounty`, { token: boss.token, body: { amount: bad } })).body.error, 'amount');
      assert.equal((await call('POST', `/v1/gangs/contract/${target.id}`, { token: boss.token, body: { amount: bad } })).body.error, 'amount');
    }
    assert.equal((await call('POST', `/v1/gangs/contract/${target.id}`, { token: boss.token, body: { amount: 1000, hours: true } })).body.error, 'hours');

    // streets/:targetId/fire rejects booleans, arrays, floats, negatives
    assert.equal((await call('POST', `/v1/streets/${target.id}/search`, { token: boss.token })).code, 200);
    for (const bad of [true, [50.5], 50.5, -10]) {
      const r = await call('POST', `/v1/streets/${target.id}/fire`, { token: boss.token, body: { rounds: bad } });
      assert.equal(r.code, 400, `fire rejects rounds=${JSON.stringify(bad)}`);
      assert.equal(r.body.error, 'rounds');
    }
    // Reset direct treasury adjustment cleanly (no ledger drift since we adjust gang treasury back to match ledger)
    await pool.query('UPDATE gangs SET treasury=0, ammo_bank=0 WHERE id=$1', [gid]);
    await pool.query('UPDATE characters SET ammo = ammo - 10 WHERE id=$1', [boss.id]);
    await pool.query("DELETE FROM transactions WHERE reason='family:armory' AND counterparty=$1", [gid]);
    console.log('✓ R3-H10-010 strict integer validation across gangs, contracts & combat');
  }

  // Final §10.4 zero-drift check
  await assertZeroDrift('Final');
  console.log('✅ test/audit-r3-f8.js passed (all R3-F8 fixes + §10.4 zero-drift invariants)');
} finally {
  await app.close();
}
