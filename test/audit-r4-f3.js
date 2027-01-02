// Round 4 Audit Remediation — Fixer F3 (Casino, Rakeback, Ring, Boxing, Races, Port, Stable, Duels, Shipment, Rivals, Speakeasy)
// Verifies R4-H2-001..013, R4-H7-005..007, R4-H5-008 (races/stable), R4-H3-010 (war-book), R4-H9-002 (port rendezvous),
// plus full §10.4 zero-drift ledger & escrow invariants.
process.env.MOD_KEY = 'test-mod-key';
process.env.DUEL_CD_MS = '0';
process.env.RACE_CD_MS = '0';
process.env.PORT_RUN_MS = '3600000';
import assert from 'node:assert';
import crypto from 'node:crypto';
import { buildServer } from './server-fixture.js';
import { runLedgerInvariants } from '../src/invariants.ts';
import { CASINO, PACING, dayOf, weekOf, numbersDrawOf } from '../src/rules.ts';
import { denAvailable, sweepExpiredCasinoTickets, hasOpenWarBookConflict, placeWarBookBet } from '../src/casino.ts';
import { checkpointCasinoRakeback, casinoRakebackClaim } from '../src/casinorakeback.ts';
import { resolveMainEvent, enforceBeltDefense } from '../src/boxing.ts';
import { sweepRingTables } from '../src/ring.ts';
import { unwindPortRendezvousOffersForLaw } from '../src/port.ts';
import { resolveGrandPrix } from '../src/races.ts';
import { resolveStakes } from '../src/stable.ts';
import { withCharacter } from '../src/game.ts';

const app = await buildServer();
const pool = app.pool;

const call = async (method, url, { token, body, headers } = {}) => {
  const res = await app.inject({
    method,
    url,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(headers || {}) },
    payload: body,
  });
  return { code: res.statusCode, body: res.json() };
};

const meOf = async (token) => (await call('GET', '/v1/me', { token })).body.character;

const mk = async (name, { agent = false, houseSubject = null } = {}) => {
  const { body: { token } } = await call('POST', '/v1/auth/guest');
  await call('POST', '/v1/character', { token, body: { name } });
  const ch = await meOf(token);
  const aid = (await pool.query('SELECT account_id FROM characters WHERE id=$1', [ch.id])).rows[0].account_id;
  if (agent) {
    await pool.query('UPDATE account_persistent SET agent_flag=true WHERE account_id=$1', [aid]);
  }
  if (houseSubject) {
    await pool.query('UPDATE accounts SET auth_subject=$2 WHERE id=$1', [aid, houseSubject]);
  }
  return { token, id: ch.id, aid, name };
};

let cashDrift = 0;
let omrDrift = 0;
const grantCash = async (charId, amt) => {
  await pool.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [charId, amt]);
  cashDrift += amt;
};
const grantOmr = async (aid, amt) => {
  await pool.query('UPDATE account_persistent SET omr = omr + $2 WHERE account_id=$1', [aid, amt]);
  omrDrift += amt;
};
const setLevel = async (charId, lvl) => {
  const rep = PACING.LEVEL_DIVISOR * Math.max(0, lvl - 1) * Math.max(0, lvl - 1);
  await pool.query('UPDATE characters SET respect=$2 WHERE id=$1', [charId, rep]);
};
const giveCar = async (charId, model = 'pigeon') => {
  const id = crypto.randomUUID();
  await pool.query("INSERT INTO cars (id, character_id, model_id, trim_id, dmg) VALUES ($1,$2,$3,'stock',0)", [id, charId, model]);
  return id;
};
const marry = async (aidA, aidB) => {
  const [a, b] = [String(aidA), String(aidB)].sort();
  await pool.query(
    'INSERT INTO dynasty_marriages (account_a, account_b, proposed_by, accepted) VALUES ($1,$2,$1,true) ON CONFLICT DO NOTHING',
    [a, b],
  );
};
const divorce = async (aidA, aidB) => {
  const [a, b] = [String(aidA), String(aidB)].sort();
  await pool.query('DELETE FROM dynasty_marriages WHERE account_a=$1 AND account_b=$2', [a, b]);
};

try {
  // ═══════════════════════════════════════════════════════════════════════════
  // 1. R4-H2-001: openLiability() ignores expired losing tickets & dead/banned accounts
  // ═══════════════════════════════════════════════════════════════════════════
  {
    const griefer = await mk('Ticket Griefer');
    const bjBanned = await mk('BJ Banned');
    await grantCash(griefer.id, 100_000);
    await grantCash(bjBanned.id, 500_000);
    await pool.query("UPDATE characters SET loc='neon', nerve=50 WHERE id IN ($1,$2)", [griefer.id, bjBanned.id]);

    // Seed balanced den_volume.profit = 1_000_000
    await pool.query('UPDATE den_volume SET profit = profit + 1000000 WHERE id=1');
    await pool.query(
      "INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1, NULL, 'cash', -1000000, 'casino:bet:r4seed')",
      [crypto.randomUUID()],
    );

    const getAvail = async () => {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        const v = await denAvailable(c);
        await c.query('COMMIT');
        return v;
      } finally { c.release(); }
    };

    const avail0 = await getAvail();
    assert.equal(avail0, 1_000_000);

    // Insert 2 expired LOSING numbers tickets ($1000 each -> would have locked $1.2M before fix)
    const d1 = dayOf() - 1;
    const d2 = dayOf() - 2;
    const losePick1 = (numbersDrawOf(d1) + 500) % 1000;
    const losePick2 = (numbersDrawOf(d2) + 500) % 1000;
    await pool.query('INSERT INTO numbers_tickets (character_id, day, pick, stake) VALUES ($1,$2,$3,1000)', [griefer.id, d1, losePick1]);
    await pool.query('INSERT INTO numbers_tickets (character_id, day, pick, stake) VALUES ($1,$2,$3,1000)', [griefer.id, d2, losePick2]);
    assert.equal(await getAvail(), avail0, 'R4-H2-001: matured losing numbers tickets reserve $0 liability');

    // Insert 1 expired WINNING ticket -> MUST still reserve exact winning payout (600 * 100 = 60_000)
    const d3 = dayOf() - 3;
    await pool.query('INSERT INTO numbers_tickets (character_id, day, pick, stake) VALUES ($1,$2,$3,100)', [griefer.id, d3, numbersDrawOf(d3)]);
    assert.equal(await getAvail(), avail0 - 100 * CASINO.NUMBERS_PAYOUT, 'R4-H2-001: matured winning ticket reserves exact winning payout');

    // Open blackjack hand on bjBanned ($250k -> $500k liability while alive), then mark alive=false -> $0 liability
    await pool.query("INSERT INTO blackjack_hands (character_id, bet, player, dealer, dbl) VALUES ($1, 250000, '10,6', '9,7', false)", [bjBanned.id]);
    assert.equal(await getAvail(), avail0 - 100 * CASINO.NUMBERS_PAYOUT - 500_000, 'alive blackjack hand reserves 2x bet');
    await pool.query('UPDATE characters SET alive=false WHERE id=$1', [bjBanned.id]);
    assert.equal(await getAvail(), avail0 - 100 * CASINO.NUMBERS_PAYOUT, 'R4-H2-001: dead/banned blackjack hand reserves $0 liability');

    // Expired ticket sweep purges dead-character blackjack hand & very old tickets cleanly
    await pool.query('INSERT INTO numbers_tickets (character_id, day, pick, stake) VALUES ($1,$2,$3,50)', [griefer.id, dayOf() - 30, 123]);
    const swept = await sweepExpiredCasinoTickets(pool);
    assert.equal(swept.blackjack, 1, 'sweepExpiredCasinoTickets removes dead-character blackjack hand');
    assert.equal(swept.numbers, 1, 'sweepExpiredCasinoTickets removes >14d expired numbers ticket');
    await pool.query('DELETE FROM numbers_tickets WHERE character_id=$1', [griefer.id]);
    assert.equal(await getAvail(), avail0, 'denAvailable fully restored after cleanup');
    console.log('✓ R4-H2-001 verified');
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 2. R4-H2-002: Dead/banned casino owners excluded from rakeback denominator
  // ═══════════════════════════════════════════════════════════════════════════
  {
    const own1 = await mk('Casino DeadOwner');
    const own2 = await mk('Casino LiveOwner');
    for (const o of [own1, own2]) {
      await setLevel(o.id, 80);
      await grantCash(o.id, 50_000_000);
      assert.equal((await call('POST', '/v1/business/casino/buy', { token: o.token })).code, 200);
    }
    // Simulate ban marking own1 alive=false without deleting businesses row
    await pool.query('UPDATE characters SET alive=false WHERE id=$1', [own1.id]);
    // Add $1,000,000 volume and verify surviving owner claims full 100% (1% = $10,000), not 50% ($5,000)
    await pool.query('UPDATE den_volume SET total = total + 1000000 WHERE id=1');
    const c = await pool.connect();
    let claimAmt = 0;
    try {
      await c.query('BEGIN');
      const cp = await checkpointCasinoRakeback(c);
      const front = (await c.query("SELECT * FROM businesses WHERE character_id=$1 AND kind='casino'", [own2.id])).rows[0];
      claimAmt = casinoRakebackClaim(front, cp).amount;
      await c.query('COMMIT');
    } finally { c.release(); }
    assert.equal(claimAmt, Math.floor(1_000_000 * CASINO.RAKEBACK_BPS / 10000),
      `R4-H2-002: surviving owner receives un-diluted rakeback (got ${claimAmt})`);
    await pool.query('DELETE FROM businesses WHERE character_id IN ($1,$2)', [own1.id, own2.id]);
    console.log('✓ R4-H2-002 verified');
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 3. R4-H2-003 + R4-H2-005: Dead/banned boxing managers & zero-bet Main Event gate
  // ═══════════════════════════════════════════════════════════════════════════
  {
    const mgrA = await mk('Box MgrA');
    const mgrB = await mk('Box MgrB');
    const bettor = await mk('Box Bettor');
    const bettor2 = await mk('Box Bettor2');
    for (const p of [mgrA, mgrB, bettor, bettor2]) {
      await setLevel(p.id, 15);
      await grantCash(p.id, 2_000_000);
    }
    const fA = (await call('POST', '/v1/boxing/recruit', { token: mgrA.token, body: { name: 'Iron Alive' } })).body.id;
    const fB = (await call('POST', '/v1/boxing/recruit', { token: mgrB.token, body: { name: 'Glass Joe' } })).body.id;
    await pool.query('UPDATE fighters SET power=25, chin=25, speed=25 WHERE id=$1', [fA]);
    await pool.query('UPDATE fighters SET power=5, chin=5, speed=5 WHERE id=$1', [fB]);
    assert.equal((await call('POST', '/v1/boxing/list', { token: mgrB.token, body: { fighter: fB, stake: 50_000 } })).code, 200);

    // R4-H2-005: Zero-bet Main Event awards NO Hot Loot, NO vacant belt, NO boxing_wins
    await pool.query('UPDATE boxing_title SET holder_fighter=NULL, holder_char=NULL, holder_name=NULL, callout_fighter=NULL, callout_char=NULL, callout_deadline=NULL WHERE id=1');
    const annZero = await call('POST', `/v1/boxing/announce/${mgrB.id}`, { token: mgrA.token, body: { myFighter: fA, theirFighter: fB } });
    assert.equal(annZero.code, 200);
    await pool.query("UPDATE boxing_bouts SET resolves_at = now() - interval '1 minute' WHERE id=$1", [annZero.body.bout]);
    const winsPre = Number((await pool.query('SELECT boxing_wins FROM account_persistent WHERE account_id=$1', [mgrA.aid])).rows[0].boxing_wins);
    process.env.HOT_LOOT_ACTIVITY_DROP_P = '1';
    const cZero = await pool.connect();
    let resZero;
    try {
      await cZero.query('BEGIN');
      resZero = await resolveMainEvent(cZero, annZero.body.bout);
      await cZero.query('COMMIT');
    } finally {
      cZero.release();
      delete process.env.HOT_LOOT_ACTIVITY_DROP_P;
    }
    assert.equal(resZero.belt, false, 'R4-H2-005: $0-bet Main Event does NOT award vacant belt');
    assert.equal(resZero.hotLoot, undefined, 'R4-H2-005: $0-bet Main Event does NOT drop Hot Loot');
    assert.equal(
      Number((await pool.query('SELECT boxing_wins FROM account_persistent WHERE account_id=$1', [mgrA.aid])).rows[0].boxing_wins),
      winsPre,
      'R4-H2-005: $0-bet Main Event does NOT increment boxing_wins',
    );

    // Qualifying two-sided Main Event ($10k vs $10k) DOES award belt, boxing_wins, and Hot Loot
    await pool.query('UPDATE fighters SET exhib_at=NULL, injured_until=NULL, booked_until=NULL WHERE id IN ($1,$2)', [fA, fB]);
    const annQual = await call('POST', `/v1/boxing/announce/${mgrB.id}`, { token: mgrA.token, body: { myFighter: fA, theirFighter: fB } });
    assert.equal(annQual.code, 200);
    assert.equal((await call('POST', `/v1/boxing/bout/${annQual.body.bout}/bet`, { token: bettor.token, body: { fighter: fA, amount: 10_000 } })).code, 200);
    assert.equal((await call('POST', `/v1/boxing/bout/${annQual.body.bout}/bet`, { token: bettor2.token, body: { fighter: fB, amount: 10_000 } })).code, 200);
    await pool.query("UPDATE boxing_bouts SET resolves_at = now() - interval '1 minute' WHERE id=$1", [annQual.body.bout]);
    process.env.HOT_LOOT_ACTIVITY_DROP_P = '1';
    const cQual = await pool.connect();
    let resQual;
    try {
      await cQual.query('BEGIN');
      resQual = await resolveMainEvent(cQual, annQual.body.bout);
      await cQual.query('COMMIT');
    } finally {
      cQual.release();
      delete process.env.HOT_LOOT_ACTIVITY_DROP_P;
    }
    assert.equal(resQual.belt, true, 'R4-H2-005: qualifying two-sided Main Event awards vacant belt');
    assert.ok(resQual.hotLoot, 'R4-H2-005: qualifying two-sided Main Event awards Hot Loot');
    assert.equal(
      Number((await pool.query('SELECT boxing_wins FROM account_persistent WHERE account_id=$1', [mgrA.aid])).rows[0].boxing_wins),
      winsPre + 1,
      'R4-H2-005: qualifying two-sided Main Event increments boxing_wins',
    );

    // R4-H2-003 (A): Dead/banned manager on booked Main Event cancels bout and refunds spectators
    const mgrDead = await mk('Box DeadMgr');
    await setLevel(mgrDead.id, 15);
    await grantCash(mgrDead.id, 1_000_000);
    const fDead = (await call('POST', '/v1/boxing/recruit', { token: mgrDead.token, body: { name: 'Banned Crusher' } })).body.id;
    await pool.query('UPDATE fighters SET power=25, chin=25, speed=25 WHERE id=$1', [fDead]);
    await pool.query('UPDATE fighters SET exhib_at=NULL, injured_until=NULL, booked_until=NULL WHERE id=$1', [fB]);
    const annDead = await call('POST', `/v1/boxing/announce/${mgrB.id}`, { token: mgrDead.token, body: { myFighter: fDead, theirFighter: fB } });
    assert.equal(annDead.code, 200);
    const bettorCashPre = (await meOf(bettor.token)).cash;
    assert.equal((await call('POST', `/v1/boxing/bout/${annDead.body.bout}/bet`, { token: bettor.token, body: { fighter: fDead, amount: 25_000 } })).code, 200);
    await pool.query('UPDATE characters SET alive=false WHERE id=$1', [mgrDead.id]);
    await pool.query("UPDATE boxing_bouts SET resolves_at = now() - interval '1 minute' WHERE id=$1", [annDead.body.bout]);
    const cDead = await pool.connect();
    let resDead;
    try {
      await cDead.query('BEGIN');
      resDead = await resolveMainEvent(cDead, annDead.body.bout);
      await cDead.query('COMMIT');
    } finally { cDead.release(); }
    assert.equal(resDead.cancelled, true, 'R4-H2-003: resolveMainEvent cancels bout when manager alive=false');
    assert.equal((await meOf(bettor.token)).cash, bettorCashPre, 'R4-H2-003: spectator refunded on dead-manager cancellation');

    // R4-H2-003 (B): acceptCallout voids callout when challenger alive=false
    await pool.query('UPDATE fighters SET exhib_at=NULL, injured_until=NULL, booked_until=NULL WHERE id IN ($1,$2)', [fA, fDead]);
    await pool.query(
      "UPDATE boxing_title SET holder_fighter=$1, holder_char=$2, holder_name='Iron Alive', callout_fighter=$3, callout_char=$4, callout_deadline=now() + interval '1 hour' WHERE id=1",
      [fA, mgrA.id, fDead, mgrDead.id],
    );
    const accDead = await call('POST', '/v1/boxing/callout/accept', { token: mgrA.token });
    assert.equal(accDead.code, 200);
    assert.equal(accDead.body.voided, true, 'R4-H2-003: acceptCallout voids dead/banned challenger');
    assert.equal(accDead.body.reason, 'gone');

    // R4-H2-003 (C): enforceBeltDefense vacates belt immediately if holder alive=false
    await pool.query(
      "UPDATE boxing_title SET holder_fighter=$1, holder_char=$2, holder_name='Banned Crusher', since=now(), last_defense=now(), callout_fighter=NULL, callout_char=NULL, callout_deadline=NULL WHERE id=1",
      [fDead, mgrDead.id],
    );
    const enf = await enforceBeltDefense(pool);
    assert.equal(enf.stripped, true, 'R4-H2-003: enforceBeltDefense strips dead/banned champion immediately');
    assert.equal(enf.reason, 'dead');
    assert.equal((await pool.query('SELECT holder_fighter FROM boxing_title WHERE id=1')).rows[0].holder_fighter, null);
    console.log('✓ R4-H2-003 + R4-H2-005 verified');
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 4. R4-H2-004 + R4-H3-010: War Book roster snapshot + strict-int validation
  // ═══════════════════════════════════════════════════════════════════════════
  {
    const bossA = await mk('WB BossA');
    const soldA = await mk('WB SoldA');
    const bossB = await mk('WB BossB');
    const spec = await mk('WB NeutralSpec');
    for (const p of [bossA, soldA, bossB, spec]) {
      await setLevel(p.id, 15);
      await grantCash(p.id, 1_500_000);
    }
    const gA = (await call('POST', '/v1/gangs', { token: bossA.token, body: { name: 'WarBook FamA', tag: 'WBA' } })).body.gangId;
    const gB = (await call('POST', '/v1/gangs', { token: bossB.token, body: { name: 'WarBook FamB', tag: 'WBB' } })).body.gangId;
    assert.equal((await call('POST', `/v1/gangs/${gA}/join`, { token: soldA.token })).code, 200);
    assert.equal((await call('POST', '/v1/gangs/tribute', { token: bossA.token, body: { amount: 300_000 } })).code, 200);
    const decl = await call('POST', `/v1/gangs/war/${gB}`, { token: bossA.token, body: { mode: 'skirmish' } });
    assert.equal(decl.code, 200, JSON.stringify(decl.body));
    const poolId = decl.body.warBookPoolId;

    // Soldier leaves Gang A mid-war -> STILL blocked from betting on either side of the war!
    assert.equal((await call('POST', '/v1/gangs/leave', { token: soldA.token })).code, 200);
    const betAfterLeave = await call('POST', `/v1/casino/war-book/${poolId}/bet`, {
      token: soldA.token,
      body: { side: gB, amount: 50_000 },
    });
    assert.equal(betAfterLeave.code, 400);
    assert.equal(betAfterLeave.body.error, 'conflict', 'R4-H2-004: former belligerent soldier blocked after leaveGang');

    // R4-H3-010: strict-int validation on placeWarBookBet (route + direct domain call)
    for (const bad of [true, false, 5000.5, [5000], '0x100', '']) {
      const rBad = await call('POST', `/v1/casino/war-book/${poolId}/bet`, {
        token: spec.token,
        body: { side: gA, amount: bad },
      });
      assert.equal(rBad.code, 400, `route rejects bad amount ${JSON.stringify(bad)}`);
      let directErr = null;
      try {
        await withCharacter(pool, spec.aid, (ch, client, h) => placeWarBookBet(ch, poolId, gA, bad, client, h));
      } catch (e) { directErr = e?.code; }
      assert.equal(directErr, 'amount', `R4-H3-010: direct placeWarBookBet rejects ${JSON.stringify(bad)} with 'amount'`);
    }

    // Neutral spectator places valid bet -> hasOpenWarBookConflict returns true for gA & gB, false for unrelated gang
    assert.equal((await call('POST', `/v1/casino/war-book/${poolId}/bet`, { token: spec.token, body: { side: gA, amount: 10_000 } })).code, 200);
    assert.equal(await hasOpenWarBookConflict(pool, spec.aid, gA), true, 'hasOpenWarBookConflict detects side_a');
    assert.equal(await hasOpenWarBookConflict(pool, spec.aid, gB), true, 'hasOpenWarBookConflict detects side_b');
    assert.equal(await hasOpenWarBookConflict(pool, spec.aid, 'other_gang'), false, 'hasOpenWarBookConflict false for unrelated gang');
    console.log('✓ R4-H2-004 + R4-H3-010 verified');
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 5. R4-H2-006 + R4-H2-010 + R4-H9-002: Port piracy shields, rendezvous gates & law unwind
  // ═══════════════════════════════════════════════════════════════════════════
  {
    const runner = await mk('Port Runner');
    const pirate = await mk('Port Pirate');
    const rookieRunner = await mk('Port Rookie');
    for (const p of [runner, pirate]) {
      await setLevel(p.id, 15);
      await grantCash(p.id, 3_000_000);
      await pool.query("UPDATE characters SET loc='docks', energy=200, ammo=100 WHERE id=$1", [p.id]);
    }
    await grantCash(rookieRunner.id, 1_000_000);
    await pool.query("UPDATE characters SET loc='docks', respect=0 WHERE id=$1", [rookieRunner.id]);

    const rBoat = (await call('POST', '/v1/port/boat/skiff', { token: runner.token })).body.boat.id;
    const rDockBoat = (await call('POST', '/v1/port/boat/skiff', { token: runner.token })).body.boat.id;
    const pBoat = (await call('POST', '/v1/port/boat/cutter', { token: pirate.token })).body.boat.id;
    assert.equal((await call('POST', `/v1/port/run/${rBoat}`, { token: runner.token, body: { route: 'coastal' } })).code, 200);

    // R4-H2-006: safehouse, sleeping, witpro, rookie, and dead/banned block interceptRun & portBoard().seas
    const shields = [
      { sql: "safe_until = now() + interval '2 hours'", err: 'safe' },
      { sql: "safe_until = NULL, sleep_until = now() + interval '2 hours'", err: 'sleeping' },
      { sql: "sleep_until = NULL, witpro_until = now() + interval '2 hours'", err: 'witpro' },
    ];
    for (const sh of shields) {
      await pool.query(`UPDATE characters SET ${sh.sql} WHERE id=$1`, [runner.id]);
      const ir = await call('POST', `/v1/port/intercept/${rBoat}`, { token: pirate.token });
      assert.equal(ir.body.error, sh.err, `R4-H2-006: interceptRun blocks ${sh.err}`);
      const seas = (await call('GET', '/v1/port', { token: pirate.token })).body.seas;
      assert.equal(seas.some((s) => s.boatId === rBoat), false, `R4-H2-006: portBoard().seas hides ${sh.err} boat`);
    }
    await pool.query('UPDATE characters SET witpro_until = NULL WHERE id=$1', [runner.id]);

    // Rookie-shielded runner boat
    const rkBoatId = crypto.randomUUID();
    await pool.query(
      "INSERT INTO boats (id, character_id, kind, run_until, run_route, run_hold, run_cost) VALUES ($1,$2,'skiff', now() + interval '1 hour', 'coastal', 10, 5000)",
      [rkBoatId, rookieRunner.id],
    );
    assert.equal((await call('POST', `/v1/port/intercept/${rkBoatId}`, { token: pirate.token })).body.error, 'rookie', 'R4-H2-006: blocks rookie-shielded runner');
    assert.equal((await call('GET', '/v1/port', { token: pirate.token })).body.seas.some((s) => s.boatId === rkBoatId), false, 'R4-H2-006: seas hides rookie boat');

    // Dead/banned runner boat
    const deadRunner = await mk('Port DeadRunner');
    await setLevel(deadRunner.id, 15);
    const deadBoatId = crypto.randomUUID();
    await pool.query(
      "INSERT INTO boats (id, character_id, kind, run_until, run_route, run_hold, run_cost) VALUES ($1,$2,'skiff', now() + interval '1 hour', 'coastal', 10, 5000)",
      [deadBoatId, deadRunner.id],
    );
    await pool.query('UPDATE characters SET alive=false WHERE id=$1', [deadRunner.id]);
    assert.equal((await call('POST', `/v1/port/intercept/${deadBoatId}`, { token: pirate.token })).body.error, 'no_target', 'R4-H2-006: blocks dead/banned runner boat');

    // R4-H2-010 + R4-H9-002: setRendezvous blocks hospitalized, indicted, and non-strict ints
    await pool.query("UPDATE characters SET hosp_until = now() + interval '1 hour' WHERE id=$1", [runner.id]);
    assert.equal((await call('POST', `/v1/port/boat/${rDockBoat}/rendezvous`, { token: runner.token, body: { open: true, fee: 10_000 } })).body.error,
      'hosp', 'R4-H2-010: hospitalized captain cannot setRendezvous');
    await pool.query('UPDATE characters SET hosp_until = NULL, indicted_at = now() WHERE id=$1', [runner.id]);
    assert.equal((await call('POST', `/v1/port/boat/${rDockBoat}/rendezvous`, { token: runner.token, body: { open: true, fee: 10_000 } })).body.error,
      'indicted', 'R4-H9-002: indicted captain cannot create port_rendezvous_offers');
    await pool.query('UPDATE characters SET indicted_at = NULL WHERE id=$1', [runner.id]);

    for (const badBody of [
      { open: true, fee: [10_000] },
      { open: true, fee: '0x2710' },
      { open: true, fee: 10_000.5 },
      { open: true, minHold: '0x05' },
      { open: true, minHold: [5] },
    ]) {
      const rb = await call('POST', `/v1/port/boat/${rDockBoat}/rendezvous`, { token: runner.token, body: badBody });
      assert.equal(rb.body.error, 'amount', `R4-H2-010: setRendezvous rejects ${JSON.stringify(badBody)}`);
    }

    // Open clean rendezvous beacon on pirate's docked boat; test partner state gates on rendezvous()
    assert.equal((await call('POST', `/v1/port/boat/${pBoat}/rendezvous`, { token: pirate.token, body: { open: true, fee: 10_000 } })).code, 200);
    for (const pGate of [
      { sql: "jail_until = now() + interval '1 hour'", err: 'unavailable' },
      { sql: "jail_until = NULL, hosp_until = now() + interval '1 hour'", err: 'unavailable' },
      { sql: "hosp_until = NULL, safe_until = now() + interval '1 hour'", err: 'safe' },
      { sql: "safe_until = NULL, witpro_until = now() + interval '1 hour'", err: 'witpro' },
      { sql: "witpro_until = NULL, sleep_until = now() + interval '1 hour'", err: 'sleeping' },
      { sql: "sleep_until = NULL, loc = 'neon'", err: 'district' },
    ]) {
      await pool.query(`UPDATE characters SET ${pGate.sql} WHERE id=$1`, [pirate.id]);
      const rv = await call('POST', `/v1/port/rendezvous/${rBoat}`, { token: runner.token, body: { to: pBoat } });
      assert.equal(rv.body.error, pGate.err, `R4-H2-010: rendezvous rejects partner gate ${pGate.err}`);
    }
    await pool.query("UPDATE characters SET loc = 'docks' WHERE id=$1", [pirate.id]);

    // R4-H9-002: unwindPortRendezvousOffersForLaw cleans offer & refunds cleanly with balanced ledger row
    const cLaw = await pool.connect();
    try {
      await cLaw.query('BEGIN');
      const released = await unwindPortRendezvousOffersForLaw(cLaw, pirate.id);
      assert.equal(released.length, 1);
      assert.equal(released[0].amount, 10_000);
      await cLaw.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [pirate.id, 10_000]);
      await cLaw.query(
        "INSERT INTO transactions (id, character_id, currency, amount, reason, counterparty) VALUES ($1,$2,'cash',10000,'port:rendezvous:refund',$3)",
        [crypto.randomUUID(), pirate.id, pBoat],
      );
      await cLaw.query('COMMIT');
    } finally { cLaw.release(); }
    assert.equal((await pool.query('SELECT rendezvous FROM boats WHERE id=$1', [pBoat])).rows[0].rendezvous, false);
    console.log('✓ R4-H2-006 + R4-H2-010 + R4-H9-002 verified');
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 6. R4-H2-007: sleepWindowActive on pvpDice, playPoker, breedWithStud + boards
  // ═══════════════════════════════════════════════════════════════════════════
  {
    const host = await mk('Sleep Host');
    const guest = await mk('Sleep Guest');
    for (const p of [host, guest]) {
      await setLevel(p.id, 15);
      await grantCash(p.id, 1_000_000);
      await pool.query("UPDATE characters SET loc='neon', nerve=50 WHERE id=$1", [p.id]);
    }
    assert.equal((await call('POST', '/v1/casino/fade', { token: host.token, body: { limit: 100_000 } })).code, 200);
    assert.equal((await call('POST', '/v1/casino/poker/deal', { token: host.token, body: { limit: 100_000 } })).code, 200);
    const hDog = (await call('POST', '/v1/stable/buy', { token: host.token, body: { kind: 'dog', name: 'Sleepy Sire' } })).body.id;
    const gDog = (await call('POST', '/v1/stable/buy', { token: guest.token, body: { kind: 'dog', name: 'Awake Dam' } })).body.id;
    assert.equal((await call('POST', `/v1/stable/stud/${hDog}`, { token: host.token, body: { fee: 20_000 } })).code, 200);

    await pool.query("UPDATE characters SET sleep_until = now() + interval '4 hours' WHERE id=$1", [host.id]);
    assert.equal((await call('POST', `/v1/casino/dice/${host.id}`, { token: guest.token, body: { amount: 10_000 } })).body.error,
      'sleeping', 'R4-H2-007: pvpDice blocks sleeping host');
    assert.equal((await call('POST', `/v1/casino/poker/${host.id}`, { token: guest.token, body: { amount: 10_000 } })).body.error,
      'sleeping', 'R4-H2-007: playPoker blocks sleeping host');
    assert.equal((await call('POST', `/v1/stable/stud/${host.id}/breed`, { token: guest.token, body: { dam: gDog, sire: hDog, name: 'Sleep Foal' } })).body.error,
      'sleeping', 'R4-H2-007: breedWithStud blocks sleeping host');

    const den = (await call('GET', '/v1/casino', { token: guest.token })).body;
    assert.equal(den.backroom.faders.some((f) => f.id === host.id), false, 'R4-H2-007: denInfo hides sleeping fader');
    assert.equal(den.poker.tables.some((f) => f.id === host.id), false, 'R4-H2-007: denInfo hides sleeping poker dealer');
    const stB = (await call('GET', '/v1/stable', { token: guest.token })).body;
    assert.equal(stB.studMarket.find((s) => s.racerId === hDog).available, false, 'R4-H2-007: stableBoard marks sleeping stud unavailable');
    console.log('✓ R4-H2-007 verified');
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 7. R4-H2-008: Crewmate & Married Spouse anti-collusion parity across all routes
  // ═══════════════════════════════════════════════════════════════════════════
  {
    const p1 = await mk('Collude One');
    const p2 = await mk('Collude Two');
    for (const p of [p1, p2]) {
      await setLevel(p.id, 15);
      await grantCash(p.id, 2_000_000);
      await pool.query("UPDATE characters SET loc='neon', nerve=50 WHERE id=$1", [p.id]);
    }
    const c1 = await giveCar(p1.id);
    const c2 = await giveCar(p2.id);
    assert.equal((await call('POST', `/v1/races/list/${c2}`, { token: p2.token, body: { limit: 50_000 } })).code, 200);
    assert.equal((await call('POST', `/v1/races/pinkslip/${c2}`, { token: p2.token, body: { on: true } })).code, 200);
    const f1 = (await call('POST', '/v1/boxing/recruit', { token: p1.token, body: { name: 'Collude BoxA' } })).body.id;
    const f2 = (await call('POST', '/v1/boxing/recruit', { token: p2.token, body: { name: 'Collude BoxB' } })).body.id;
    await pool.query('UPDATE fighters SET wins=5 WHERE id IN ($1,$2)', [f1, f2]);
    assert.equal((await call('POST', '/v1/boxing/list', { token: p2.token, body: { fighter: f2, stake: 20_000 } })).code, 200);
    const r1 = (await call('POST', '/v1/stable/buy', { token: p1.token, body: { kind: 'dog', name: 'Collude DogA' } })).body.id;
    const r2 = (await call('POST', '/v1/stable/buy', { token: p2.token, body: { kind: 'dog', name: 'Collude DogB' } })).body.id;
    assert.equal((await call('POST', `/v1/stable/list/${r2}`, { token: p2.token, body: { limit: 20_000 } })).code, 200);
    assert.equal((await call('POST', '/v1/duels/list', { token: p2.token, body: { limit: 20_000 } })).code, 200);
    assert.equal((await call('POST', '/v1/casino/fade', { token: p2.token, body: { limit: 20_000 } })).code, 200);
    assert.equal((await call('POST', '/v1/casino/poker/deal', { token: p2.token, body: { limit: 20_000 } })).code, 200);

    // Put p1 & p2 in the same crew
    const cr = await call('POST', '/v1/crew', { token: p1.token, body: { name: 'Collude Crew' } });
    const crewId = cr.body.crew?.id || cr.body.crewId || cr.body.id;
    await pool.query('INSERT INTO crew_members (crew_id, account_id, name) VALUES ($1,$2,$3)', [crewId, p2.aid, p2.name]);

    const assertAllBlocked = async (expectedErr, label) => {
      assert.equal((await call('POST', `/v1/races/challenge/${p2.id}`, { token: p1.token, body: { myCar: c1, theirCar: c2, wager: 5000 } })).body.error, expectedErr, `${label}: raceChallenge`);
      assert.equal((await call('POST', `/v1/races/pinks/${p2.id}`, { token: p1.token, body: { myCar: c1, theirCar: c2 } })).body.error, expectedErr, `${label}: pinkSlipRace`);
      assert.equal((await call('POST', `/v1/boxing/fight/${p2.id}`, { token: p1.token, body: { myFighter: f1, theirFighter: f2, stake: 10_000 } })).body.error, expectedErr, `${label}: fightBout`);
      assert.equal((await call('POST', `/v1/boxing/announce/${p2.id}`, { token: p1.token, body: { myFighter: f1, theirFighter: f2 } })).body.error, expectedErr, `${label}: announceMainEvent`);
      assert.equal((await call('POST', `/v1/stable/match/${p2.id}`, { token: p1.token, body: { myRacer: r1, theirRacer: r2, stake: 10_000 } })).body.error, expectedErr, `${label}: matchRace`);
      assert.equal((await call('POST', `/v1/duels/${p2.id}`, { token: p1.token, body: { amount: 5000 } })).body.error, expectedErr, `${label}: duels.challenge`);
      assert.equal((await call('POST', `/v1/casino/dice/${p2.id}`, { token: p1.token, body: { amount: 5000 } })).body.error, expectedErr, `${label}: pvpDice`);
      assert.equal((await call('POST', `/v1/casino/poker/${p2.id}`, { token: p1.token, body: { amount: 5000 } })).body.error, expectedErr, `${label}: playPoker`);
      await pool.query(
        "UPDATE boxing_title SET holder_fighter=$1, holder_char=$2, holder_name='Collude BoxB', since=now(), last_defense=now(), callout_fighter=NULL, callout_char=NULL, callout_deadline=NULL WHERE id=1",
        [f2, p2.id],
      );
      assert.equal((await call('POST', `/v1/boxing/callout/${f1}`, { token: p1.token })).body.error, expectedErr, `${label}: callOutChamp`);
    };

    await assertAllBlocked('crew', 'R4-H2-008 crewmate');

    // Leave crew and marry p1 & p2 -> all routes blocked with 'spouse'
    await pool.query('DELETE FROM crew_members WHERE crew_id=$1', [crewId]);
    await marry(p1.aid, p2.aid);
    await assertAllBlocked('spouse', 'R4-H2-008 spouse');

    // Spouse callout already pending gets voided on acceptCallout and enforceBeltDefense
    await pool.query(
      "UPDATE boxing_title SET holder_fighter=$1, holder_char=$2, holder_name='Collude BoxB', callout_fighter=$3, callout_char=$4, callout_deadline=now() + interval '1 hour' WHERE id=1",
      [f2, p2.id, f1, p1.id],
    );
    const accSp = await call('POST', '/v1/boxing/callout/accept', { token: p2.token });
    assert.equal(accSp.body.voided, true);
    assert.equal(accSp.body.reason, 'spouse', 'R4-H2-008: acceptCallout voids married callout');

    await pool.query(
      "UPDATE boxing_title SET holder_fighter=$1, holder_char=$2, holder_name='Collude BoxB', callout_fighter=$3, callout_char=$4, callout_deadline=now() - interval '1 hour' WHERE id=1",
      [f2, p2.id, f1, p1.id],
    );
    const enfSp = await enforceBeltDefense(pool);
    assert.equal(enfSp.voided, true);
    assert.equal(enfSp.reason, 'spouse', 'R4-H2-008: enforceBeltDefense voids expired married callout');
    await divorce(p1.aid, p2.aid);
    await pool.query('UPDATE boxing_title SET holder_fighter=NULL, holder_char=NULL, holder_name=NULL WHERE id=1');
    console.log('✓ R4-H2-008 verified');
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 8. R4-H2-009 + R4-H7-006: Ring Poker cohort block (exempting house_agent:*) & dead-seat reap
  // ═══════════════════════════════════════════════════════════════════════════
  {
    const human = await mk('Ring Human');
    const extAgent = await mk('Ring ExtAgent', { agent: true });
    const houseAgent = await mk('Ring HouseConti', { agent: true, houseSubject: 'house_agent:conti_r4test' });
    for (const p of [human, extAgent, houseAgent]) {
      await setLevel(p.id, 15);
      await grantCash(p.id, 3_000_000);
      await pool.query("UPDATE characters SET loc='neon' WHERE id=$1", [p.id]);
    }
    const open = await call('POST', '/v1/casino/ring/open', { token: human.token, body: { bb: 1000, buyin: 50_000 } });
    assert.equal(open.code, 200);
    const tid = open.body.tableId;

    // External user-owned agent blocked from sitting with Human
    const sitExt = await call('POST', `/v1/casino/ring/${tid}/sit`, { token: extAgent.token, body: { buyin: 50_000 } });
    assert.equal(sitExt.code, 400);
    assert.equal(sitExt.body.error, 'agent_market', 'R4-H7-006: external agent blocked from sitting at human Ring table');

    // house_agent:* EXEMPTED — can sit and deal with Human!
    const sitHouse = await call('POST', `/v1/casino/ring/${tid}/sit`, { token: houseAgent.token, body: { buyin: 50_000 } });
    assert.equal(sitHouse.code, 200, 'R4-H7-006: house_agent:* exempted to sit with human');

    // R4-H2-009: Dead/banned seated player reaped immediately by sweepRingTables without waiting IDLE_MS
    await pool.query('UPDATE characters SET alive=false WHERE id=$1', [houseAgent.id]);
    const swRing = await sweepRingTables(pool);
    assert.ok(swRing.resolvedStalls >= 1, 'R4-H2-009: sweepRingTables immediately reaped dead seat');
    const remSeats = (await pool.query('SELECT character_id FROM poker_ring_seats WHERE table_id=$1', [tid])).rows;
    assert.equal(remSeats.length, 1);
    assert.equal(remSeats[0].character_id, human.id);
    assert.equal((await call('POST', `/v1/casino/ring/${tid}/leave`, { token: human.token })).code, 200);
    console.log('✓ R4-H2-009 + R4-H7-006 verified');
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 9. R4-H2-011: Shipment commissionPiece blocks hosp, safe, witpro
  // ═══════════════════════════════════════════════════════════════════════════
  {
    const smith = await mk('Steel Smith');
    await grantCash(smith.id, 1_000_000);
    await pool.query('UPDATE characters SET shipment = 50 WHERE id=$1', [smith.id]);
    for (const st of [
      { sql: "hosp_until = now() + interval '1 hour'", err: 'hosp' },
      { sql: "hosp_until = NULL, safe_until = now() + interval '1 hour'", err: 'safe' },
      { sql: "safe_until = NULL, witpro_until = now() + interval '1 hour'", err: 'witpro' },
    ]) {
      await pool.query(`UPDATE characters SET ${st.sql} WHERE id=$1`, [smith.id]);
      const cm = await call('POST', '/v1/shipment/commission/case', { token: smith.token });
      assert.equal(cm.code, 400);
      assert.equal(cm.body.error, st.err, `R4-H2-011: commissionPiece blocks ${st.err}`);
    }
    await pool.query('UPDATE characters SET witpro_until = NULL WHERE id=$1', [smith.id]);
    console.log('✓ R4-H2-011 verified');
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 10. R4-H2-012: weeklyPeerRivalOf never leaks unmet / sheltered live district
  // ═══════════════════════════════════════════════════════════════════════════
  {
    const spy = await mk('Intel Spy');
    const mark = await mk('Hidden Mark');
    // Put spy & mark in an isolated high-level bracket so mark is guaranteed to be chosen as spy's weeklyRival
    await setLevel(spy.id, 95);
    await setLevel(mark.id, 96);
    await pool.query("UPDATE characters SET loc='cathedral', safe_until = now() + interval '4 hours', witpro_until = now() + interval '4 hours' WHERE id=$1", [mark.id]);

    const day0 = await call('GET', '/v1/day', { token: spy.token });
    assert.equal(day0.code, 200);
    assert.ok(day0.body.tonight.weeklyRival, 'weeklyRival populated');
    assert.equal(day0.body.tonight.weeklyRival.district, null, 'R4-H2-012: unmet/sheltered weeklyRival district is null');

    const pickedId = day0.body.tonight.weeklyRival.characterId;
    // Even if spy has player_intel on the picked rival, safe/witpro hides district
    await pool.query(
      `INSERT INTO player_intel (owner_account, target_character, facts, source, observed_at, learned_at)
       VALUES ($1,$2,$3,'encounter',now(),now())
       ON CONFLICT (owner_account, target_character) DO UPDATE SET facts=EXCLUDED.facts`,
      [spy.aid, pickedId, JSON.stringify({ id: pickedId, name: day0.body.tonight.weeklyRival.name, loc: 'cathedral' })],
    );
    await pool.query("UPDATE characters SET safe_until = now() + interval '2 hours' WHERE id=$1", [pickedId]);
    const daySheltered = await call('GET', '/v1/day', { token: spy.token });
    assert.equal(daySheltered.body.tonight.weeklyRival.district, null, 'R4-H2-012: safehoused rival hides district even with intel');

    await pool.query('UPDATE characters SET safe_until = NULL, witpro_until = NULL WHERE id=$1', [pickedId]);
    const dayKnown = await call('GET', '/v1/day', { token: spy.token });
    assert.equal(dayKnown.body.tonight.weeklyRival.district, 'cathedral', 'R4-H2-012: unsheltered rival with player_intel returns observed intel loc');
    console.log('✓ R4-H2-012 verified');
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 11. R4-H2-013: Convoy lead cars & open Grand Prix cars locked in raceNpc, buyNos, tuneCar, enterGrandPrix
  // ═══════════════════════════════════════════════════════════════════════════
  {
    const drv = await mk('Locked Driver');
    await setLevel(drv.id, 30);
    await grantCash(drv.id, 1_000_000);
    const car = await giveCar(drv.id, 'pigeon');

    // Lock car on an active transit convoy
    const convId = crypto.randomUUID();
    await pool.query(
      "INSERT INTO convoys (id, owner_character, origin, destination, status, arrives_at) VALUES ($1,$2,'docks','neon','transit', now() + interval '1 hour')",
      [convId, drv.id],
    );
    await pool.query('INSERT INTO convoy_contracts (convoy_id, shipper_id, lead_car_id, escort_reward) VALUES ($1,$2,$3,0)', [convId, drv.id, car]);

    assert.equal((await call('POST', '/v1/races/npc', { token: drv.token, body: { car, tier: 'backalley' } })).body.error, 'convoy_locked', 'R4-H2-013: raceNpc blocks convoy lead car');
    assert.equal((await call('POST', `/v1/races/tune/${car}`, { token: drv.token })).body.error, 'convoy_locked', 'R4-H2-013: tuneCar blocks convoy lead car');
    assert.equal((await call('POST', `/v1/races/nos/${car}`, { token: drv.token })).body.error, 'convoy_locked', 'R4-H2-013: buyNos blocks convoy lead car');

    await pool.query('DELETE FROM convoy_contracts WHERE convoy_id=$1', [convId]);
    await pool.query('DELETE FROM convoys WHERE id=$1', [convId]);

    // List car on strip -> enterGrandPrix must reject while race_limit is set
    assert.equal((await call('POST', `/v1/races/list/${car}`, { token: drv.token, body: { limit: 10_000 } })).code, 200);
    assert.equal((await call('POST', '/v1/races/gp', { token: drv.token, body: { car } })).body.error, 'unavailable', 'R4-H2-013: enterGrandPrix blocks car with active race_limit');
    assert.equal((await call('POST', `/v1/races/unlist/${car}`, { token: drv.token })).code, 200);

    // Enter GP -> raceNpc, tuneCar, buyNos must reject while GP is open
    assert.equal((await call('POST', '/v1/races/gp', { token: drv.token, body: { car } })).code, 200);
    assert.equal((await call('POST', '/v1/races/npc', { token: drv.token, body: { car, tier: 'backalley' } })).body.error, 'unavailable', 'R4-H2-013: raceNpc blocks GP-locked car');
    assert.equal((await call('POST', `/v1/races/tune/${car}`, { token: drv.token })).body.error, 'unavailable', 'R4-H2-013: tuneCar blocks GP-locked car');
    assert.equal((await call('POST', `/v1/races/nos/${car}`, { token: drv.token })).body.error, 'unavailable', 'R4-H2-013: buyNos blocks GP-locked car');
    console.log('✓ R4-H2-013 verified');
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 12. R4-H7-005 + R4-H7-007: Human <-> Agent cohort isolation across Duels, Boxing, Races, Stable, Speakeasy
  // ═══════════════════════════════════════════════════════════════════════════
  {
    const hum = await mk('Cohort Human');
    const agt = await mk('Cohort Agent', { agent: true });
    for (const p of [hum, agt]) {
      await setLevel(p.id, 25);
      await grantCash(p.id, 5_000_000);
      await grantOmr(p.aid, 2_000);
      await pool.query("UPDATE account_persistent SET made_until = now() + interval '30 days' WHERE account_id=$1", [p.aid]);
      await pool.query("UPDATE characters SET loc='neon' WHERE id=$1", [p.id]);
    }

    // R4-H7-005: Duels cap at $500k + Human <-> Agent blocked + board cohort-filtered
    assert.equal((await call('POST', '/v1/duels/list', { token: agt.token, body: { limit: 10_000_000 } })).body.error,
      'amount', 'R4-H7-005: duel limit capped well below $10M');
    assert.equal((await call('POST', '/v1/duels/list', { token: agt.token, body: { limit: 500_000 } })).code, 200);
    assert.equal((await call('POST', `/v1/duels/${agt.id}`, { token: hum.token, body: { amount: 50_000 } })).body.error,
      'agent_market', 'R4-H7-005: Human blocked from dueling Agent');
    const dBoardH = (await call('GET', '/v1/duels', { token: hum.token })).body;
    assert.equal(dBoardH.duelists.some((d) => d.id === agt.id), false, 'R4-H7-005: duelBoard hides Agent from Human');

    // R4-H7-007 (1): Boxing PvP, Main Event, Callout blocked cross-cohort
    const fH = (await call('POST', '/v1/boxing/recruit', { token: hum.token, body: { name: 'Hum Champ' } })).body.id;
    const fA = (await call('POST', '/v1/boxing/recruit', { token: agt.token, body: { name: 'Bot Glass' } })).body.id;
    await pool.query('UPDATE fighters SET wins=20 WHERE id IN ($1,$2)', [fH, fA]);
    assert.equal((await call('POST', '/v1/boxing/list', { token: agt.token, body: { fighter: fA, stake: 100_000 } })).code, 200);
    assert.equal((await call('POST', `/v1/boxing/fight/${agt.id}`, { token: hum.token, body: { myFighter: fH, theirFighter: fA, stake: 50_000 } })).body.error,
      'agent_market', 'R4-H7-007: Boxing fightBout blocks cross-cohort');
    assert.equal((await call('POST', `/v1/boxing/announce/${agt.id}`, { token: hum.token, body: { myFighter: fH, theirFighter: fA } })).body.error,
      'agent_market', 'R4-H7-007: Boxing announceMainEvent blocks cross-cohort');
    await pool.query(
      "UPDATE boxing_title SET holder_fighter=$1, holder_char=$2, holder_name='Bot Glass', since=now(), last_defense=now(), callout_fighter=NULL, callout_char=NULL, callout_deadline=NULL WHERE id=1",
      [fA, agt.id],
    );
    assert.equal((await call('POST', `/v1/boxing/callout/${fH}`, { token: hum.token })).body.error,
      'agent_market', 'R4-H7-007: Boxing callOutChamp blocks cross-cohort');
    await pool.query('UPDATE boxing_title SET holder_fighter=NULL, holder_char=NULL, holder_name=NULL WHERE id=1');

    // R4-H7-007 (2): Street Races Pink Slips & Wager Challenge blocked cross-cohort
    const carH = await giveCar(hum.id, 'pigeon');
    const carA = await giveCar(agt.id, 'exotic');
    assert.equal((await call('POST', `/v1/races/list/${carA}`, { token: agt.token, body: { limit: 50_000 } })).code, 200);
    assert.equal((await call('POST', `/v1/races/pinkslip/${carA}`, { token: agt.token, body: { on: true } })).code, 200);
    assert.equal((await call('POST', `/v1/races/pinks/${agt.id}`, { token: hum.token, body: { myCar: carH, theirCar: carA } })).body.error,
      'agent_market', 'R4-H7-007: Street Races pinkSlipRace blocks cross-cohort');
    assert.equal((await call('POST', `/v1/races/challenge/${agt.id}`, { token: hum.token, body: { myCar: carH, theirCar: carA, wager: 10_000 } })).body.error,
      'agent_market', 'R4-H7-007: Street Races raceChallenge blocks cross-cohort');
    const rBoardH = (await call('GET', '/v1/races', { token: hum.token })).body;
    assert.equal(rBoardH.strip.some((s) => s.carId === carA), false, 'R4-H7-007: raceBoard hides Agent strip cars from Human');

    // R4-H7-007 (3): Stable Stud & Match Race blocked cross-cohort
    const dogH = (await call('POST', '/v1/stable/buy', { token: hum.token, body: { kind: 'dog', name: 'Hum Hound' } })).body.id;
    const dogA = (await call('POST', '/v1/stable/buy', { token: agt.token, body: { kind: 'dog', name: 'Bot Hound' } })).body.id;
    assert.equal((await call('POST', `/v1/stable/stud/${dogH}`, { token: hum.token, body: { fee: 200_000 } })).code, 200);
    assert.equal((await call('POST', `/v1/stable/list/${dogA}`, { token: agt.token, body: { limit: 50_000 } })).code, 200);
    assert.equal((await call('POST', `/v1/stable/stud/${hum.id}/breed`, { token: agt.token, body: { dam: dogA, sire: dogH, name: 'Bot Foal' } })).body.error,
      'agent_market', 'R4-H7-007: Stable breedWithStud blocks cross-cohort');
    assert.equal((await call('POST', `/v1/stable/match/${agt.id}`, { token: hum.token, body: { myRacer: dogH, theirRacer: dogA, stake: 10_000 } })).body.error,
      'agent_market', 'R4-H7-007: Stable matchRace blocks cross-cohort');

    // R4-H7-007 (4): Speakeasy $OMR bottle service blocked cross-cohort (zero prestige pump, zero $OMR burned)
    assert.equal((await call('POST', '/v1/speakeasy/neon/open', { token: hum.token })).code, 200);
    const prePrestige = Number((await pool.query("SELECT prestige FROM speakeasies WHERE district_id='neon'")).rows[0].prestige);
    const agtOmrPre = (await meOf(agt.token)).omr;
    const botBottle = await call('POST', '/v1/speakeasy/neon/bottle', { token: agt.token, body: { bottle: 'reserve' } });
    assert.equal(botBottle.code, 400);
    assert.equal(botBottle.body.error, 'agent_market', 'R4-H7-007: Speakeasy bottleService blocks cross-cohort');
    assert.equal(Number((await pool.query("SELECT prestige FROM speakeasies WHERE district_id='neon'")).rows[0].prestige), prePrestige, 'club prestige unchanged');
    assert.equal((await meOf(agt.token)).omr, agtOmrPre, 'agent $OMR unspent');
    console.log('✓ R4-H7-005 + R4-H7-007 verified');
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 13. R4-H5-008: recordDeedBenefitEligibility called after GP & Stakes respect grants
  // ═══════════════════════════════════════════════════════════════════════════
  {
    // Grand Prix: winner crosses L24 -> L25 via resolveGrandPrix direct-SQL respect update
    const l25Rep = PACING.LEVEL_DIVISOR * 24 * 24;
    const gpChamp = await mk('GP DeedWinner');
    const gpO1 = await mk('GP Runner2');
    const gpO2 = await mk('GP Runner3');
    const gpO3 = await mk('GP Runner4');
    // Close any open GP left from section 11
    await pool.query("UPDATE grand_prix SET status='resolved' WHERE status='open'");
    await pool.query('UPDATE grand_prix_state SET current=NULL WHERE id=1');

    for (const p of [gpChamp, gpO1, gpO2, gpO3]) {
      await grantCash(p.id, 500_000);
    }
    await pool.query('UPDATE characters SET respect=$2, speed=500 WHERE id=$1', [gpChamp.id, l25Rep - 20]);
    for (const o of [gpO1, gpO2, gpO3]) {
      await pool.query('UPDATE characters SET respect=$2, speed=5 WHERE id=$1', [o.id, PACING.LEVEL_DIVISOR * 15 * 15]);
    }
    await pool.query('DELETE FROM street_deed_benefit_eligibility WHERE character_id=$1', [gpChamp.id]);
    for (const p of [gpChamp, gpO1, gpO2, gpO3]) {
      const car = await giveCar(p.id, p === gpChamp ? 'exotic' : 'junker');
      assert.equal((await call('POST', '/v1/races/gp', { token: p.token, body: { car } })).code, 200);
    }
    const gpId = (await pool.query("SELECT id FROM grand_prix WHERE status='open'")).rows[0].id;
    const cGp = await pool.connect();
    try {
      await cGp.query('BEGIN');
      await resolveGrandPrix(cGp, gpId);
      await cGp.query('COMMIT');
    } finally { cGp.release(); }
    const gpElig = (await pool.query('SELECT eligible_at FROM street_deed_benefit_eligibility WHERE character_id=$1', [gpChamp.id])).rows[0];
    assert.ok(gpElig?.eligible_at, 'R4-H5-008: resolveGrandPrix stamps street_deed_benefit_eligibility on crossing L25');

    // Stable Stakes: winner crosses L24 -> L25 via resolveStakes direct-SQL respect update
    const stChamp = await mk('Stakes DeedWinner');
    const stO1 = await mk('Stakes Runner2');
    const stO2 = await mk('Stakes Runner3');
    for (const p of [stChamp, stO1, stO2]) {
      await grantCash(p.id, 2_000_000);
      await setLevel(p.id, 15);
    }
    await pool.query('UPDATE characters SET respect=$2 WHERE id=$1', [stChamp.id, l25Rep - 20]);
    await pool.query('DELETE FROM street_deed_benefit_eligibility WHERE character_id=$1', [stChamp.id]);
    for (const p of [stChamp, stO1, stO2]) {
      const dog = (await call('POST', '/v1/stable/buy', { token: p.token, body: { kind: 'dog', name: `Dog ${p.name.slice(0, 8)}` } })).body.id;
      if (p === stChamp) await pool.query('UPDATE racers SET speed=25, stamina=25, heart=25 WHERE id=$1', [dog]);
      else await pool.query('UPDATE racers SET speed=5, stamina=5, heart=5 WHERE id=$1', [dog]);
      assert.equal((await call('POST', `/v1/stable/stakes/${dog}`, { token: p.token })).code, 200);
    }
    const stId = (await pool.query("SELECT id FROM stakes_races WHERE status='open'")).rows[0].id;
    const cSt = await pool.connect();
    try {
      await cSt.query('BEGIN');
      await resolveStakes(cSt, stId);
      await cSt.query('COMMIT');
    } finally { cSt.release(); }
    const stElig = (await pool.query('SELECT eligible_at FROM street_deed_benefit_eligibility WHERE character_id=$1', [stChamp.id])).rows[0];
    assert.ok(stElig?.eligible_at, 'R4-H5-008: resolveStakes stamps street_deed_benefit_eligibility on crossing L25');
    console.log('✓ R4-H5-008 (races + stable) verified');
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 14. Full §10.4 Zero-Drift Invariants
  // ═══════════════════════════════════════════════════════════════════════════
  {
    const inv = await runLedgerInvariants(pool, { alert: false });
    const checkOf = (name) => inv.checks.find((c) => c.name === name);
    assert.ok(checkOf('reason vocabulary').ok, 'reason vocabulary closed');
    assert.equal(checkOf('character cash').drift, cashDrift, 'character cash drift equals exact test grants');
    assert.equal(checkOf('$OMR conservation').drift, omrDrift, '$OMR conservation drift equals exact test grants');
    for (const name of ['den profit', 'den distributions', 'ring poker escrow', 'boxing bet escrow', 'war book escrow', 'stakes escrow']) {
      const c = checkOf(name);
      assert.equal(c.drift, 0, `§10.4 zero-drift check failed for ${name}: drift=${c.drift}`);
    }
    console.log('✓ §10.4 zero-drift ledger & escrow invariants verified');
  }

  console.log('✅ audit-r4-f3: ALL Round 4 F3 fixes verified with 0 §10.4 drift');
} finally {
  await app.close();
}
