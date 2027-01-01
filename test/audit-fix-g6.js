// Audit Fix G6 regression suite (D6-001..D6-024, D6-026..D6-029 + §10.4 zero-drift invariants).
process.env.MOD_KEY = 'test-mod-key';
process.env.RATE_LIMIT = 'off';
process.env.RING_TURN_MS = '60000';
process.env.SOCIAL_VERIFY_MODE = 'trust';
process.env.SOCIAL_MATURE_MS = '0';

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { buildServer } from './server-fixture.js';
import { CASINO, MARRIAGE, MASTERY, PACING, RACES, SPEAKEASY, dayOf, weekOf } from '../src/rules.ts';
import { resolveMainEvent } from '../src/boxing.ts';
import { runLedgerInvariants } from '../src/invariants.ts';

const app = await buildServer();
const pool = app.pool;

const call = async (method, url, { token, body } = {}) => {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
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

const meOf = async (token) => (await call('GET', '/v1/me', { token })).body.character;
let seq = 0;
let cashDrift = 0;
const lvlRespect = (lvl) => PACING.LEVEL_DIVISOR * (lvl - 1) * (lvl - 1) + 10;

const mk = async (base, { agent = false } = {}) => {
  const name = `${base}${(seq++).toString(36)}`;
  let token;
  if (agent) {
    const secret = crypto.randomBytes(32).toString('base64url');
    const auth = await call('POST', '/v1/auth/agent', { body: { bootstrapSecret: secret } });
    assert.equal(auth.code, 200, JSON.stringify(auth.body));
    token = auth.body.token;
    await call('POST', '/v1/auth/guest/bootstrap/ack', { token });
  } else {
    const auth = await call('POST', '/v1/auth/guest');
    assert.equal(auth.code, 200, JSON.stringify(auth.body));
    token = auth.body.token;
  }
  const cr = await call('POST', '/v1/character', { token, body: { name } });
  assert.equal(cr.code, 200, JSON.stringify(cr.body));
  const ch = await meOf(token);
  const aid = (await pool.query('SELECT account_id FROM characters WHERE id=$1', [ch.id])).rows[0].account_id;
  return { token, id: ch.id, aid, name };
};

const grantCash = async (id, amt) => {
  await pool.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [id, amt]);
  cashDrift += amt;
};

const mkCar = async (charId, model = 'pigeon', trim = 'stock') => {
  const id = crypto.randomUUID();
  await pool.query(
    'INSERT INTO cars (id, character_id, model_id, trim_id, dmg) VALUES ($1,$2,$3,$4,0)',
    [id, charId, model, trim],
  );
  return id;
};

try {
  // ── D6-001, D6-004, D6-005, D6-020, D6-026(retire), D6-027(boxing floats) ──
  {
    const champ = await mk('Champ');
    const scrub = await mk('Scrub');
    const guest = await mk('GuestBox');
    for (const p of [champ, scrub, guest]) {
      await pool.query('UPDATE characters SET respect=$2, energy=200 WHERE id=$1', [p.id, lvlRespect(40)]);
      await grantCash(p.id, 3_000_000);
    }
    const fChamp = (await call('POST', '/v1/boxing/recruit', { token: champ.token, body: { name: 'Champ Fist' } })).body.id;
    const fScrub = (await call('POST', '/v1/boxing/recruit', { token: scrub.token, body: { name: 'Scrub Kid' } })).body.id;
    const fGuest = (await call('POST', '/v1/boxing/recruit', { token: guest.token, body: { name: 'Guest Jaw' } })).body.id;

    // D6-020: recruit/train/list state gates + injured train + unsettled bout train
    await pool.query("UPDATE characters SET jail_until = now() + interval '10 minutes' WHERE id=$1", [guest.id]);
    assert.equal((await call('POST', '/v1/boxing/list', { token: guest.token, body: { fighter: fGuest, stake: 50000 } })).body.error, 'jailed', 'D6-020: jailed cannot list bout');
    await pool.query("UPDATE characters SET jail_until=NULL, hosp_until = now() + interval '10 minutes' WHERE id=$1", [guest.id]);
    assert.equal((await call('POST', '/v1/boxing/recruit', { token: guest.token, body: { name: 'Hosp Kid' } })).body.error, 'hosp', 'D6-020: hospitalized cannot recruit');
    assert.equal((await call('POST', '/v1/boxing/train', { token: guest.token, body: { fighter: fGuest, stat: 'power' } })).body.error, 'hosp', 'D6-020: hospitalized cannot train');
    assert.equal((await call('POST', '/v1/boxing/list', { token: guest.token, body: { fighter: fGuest, stake: 50000 } })).body.error, 'hosp', 'D6-020: hospitalized cannot list');
    await pool.query('UPDATE characters SET hosp_until=NULL WHERE id=$1', [guest.id]);
    await pool.query("UPDATE fighters SET injured_until = now() + interval '1 hour' WHERE id=$1", [fGuest]);
    assert.equal((await call('POST', '/v1/boxing/train', { token: guest.token, body: { fighter: fGuest, stat: 'power' } })).body.error, 'injured', 'D6-020: injured fighter cannot train');
    await pool.query('UPDATE fighters SET injured_until=NULL WHERE id=$1', [fGuest]);

    // D6-001: defender sets own style ('outboxer'); challenger cannot override via opponentStyle
    const listedGuest = await call('POST', '/v1/boxing/list', { token: guest.token, body: { fighter: fGuest, stake: 50000, style: 'outboxer' } });
    assert.equal(listedGuest.code, 200);
    assert.equal(listedGuest.body.style, 'outboxer');

    // D6-027: fractional float stake rejected in fightBout
    const floatFight = await call('POST', `/v1/boxing/fight/${guest.id}`, {
      token: champ.token,
      body: { myFighter: fChamp, theirFighter: fGuest, stake: 10000.99, style: 'brawler' },
    });
    assert.equal(floatFight.code, 400, 'D6-027: float boxing stake rejected');

    await pool.query('UPDATE fighters SET power=25, chin=25, speed=25 WHERE id=$1', [fChamp]);
    await pool.query('UPDATE fighters SET power=6, chin=6, speed=6 WHERE id=$1', [fGuest]);
    const pvp = await call('POST', `/v1/boxing/fight/${guest.id}`, {
      token: champ.token,
      body: { myFighter: fChamp, theirFighter: fGuest, stake: 10000, style: 'brawler', opponentStyle: 'counter' },
    });
    assert.equal(pvp.code, 200);
    assert.equal(pvp.body.opponentStyle, 'outboxer', 'D6-001: fightBout ignores challenger opponentStyle and uses defender configured style');
    assert.equal(pvp.body.belt, true, 'champ won vacant belt');

    // D6-004: scrub cannot hijack reigning champion belt via free announceMainEvent
    await pool.query('UPDATE fighters SET exhib_at=NULL, injured_until=NULL WHERE id IN ($1,$2,$3)', [fChamp, fScrub, fGuest]);
    await call('POST', '/v1/boxing/list', { token: champ.token, body: { fighter: fChamp, stake: 500000 } });
    const hijack = await call('POST', `/v1/boxing/announce/${champ.id}`, {
      token: scrub.token,
      body: { myFighter: fScrub, theirFighter: fChamp, style: 'outboxer', opponentStyle: 'brawler' },
    });
    assert.equal(hijack.code, 400);
    assert.equal(hijack.body.error, 'champ_callout', 'D6-004: challenger blocked from forcing $0 Main Event on reigning champ');

    // R2-H6-009: champion self-booking announceMainEvent is also rejected (champ_callout)
    const champSelfBook = await call('POST', `/v1/boxing/announce/${guest.id}`, {
      token: champ.token,
      body: { myFighter: fChamp, theirFighter: fGuest, style: 'counter', opponentStyle: 'brawler' },
    });
    assert.equal(champSelfBook.code, 400);
    assert.equal(champSelfBook.body.error, 'champ_callout', 'R2-H6-009: reigning champ blocked from self-booking Main Event');

    // D6-001 + D6-005: non-champion card against listed guest succeeds, persists styles in DB (not process Map)
    const champCard = await call('POST', `/v1/boxing/announce/${guest.id}`, {
      token: scrub.token,
      body: { myFighter: fScrub, theirFighter: fGuest, style: 'counter', opponentStyle: 'brawler' },
    });
    assert.equal(champCard.code, 200, JSON.stringify(champCard.body));
    assert.equal(champCard.body.opponentStyle, 'outboxer', 'D6-001: announceMainEvent ignores challenger opponentStyle');
    const styleRow = (await pool.query('SELECT props FROM telemetry WHERE id=$1', [`boxing_bout_style:${champCard.body.bout}`])).rows[0];
    assert.ok(styleRow, 'D6-005: Main Event styles persisted in DB for cross-process worker settlement');
    assert.deepEqual(JSON.parse(styleRow.props), { aStyle: 'counter', bStyle: 'outboxer' });

    // D6-027: float bet rejected on placeBoutBet
    const floatBet = await call('POST', `/v1/boxing/bout/${champCard.body.bout}/bet`, {
      token: champ.token,
      body: { fighter: fScrub, amount: 5000.99 },
    });
    assert.equal(floatBet.code, 400, 'D6-027: float bout bet rejected');

    // D6-026: cannot retire while fighter is booked in an open Main Event
    await pool.query('UPDATE characters SET respect = 100000 WHERE id = $1', [scrub.id]);
    const retBooked = await call('POST', '/v1/dynasty/retire', { token: scrub.token, body: { heirName: 'Junior Scrub' } });
    assert.equal(retBooked.code, 400);
    assert.equal(retBooked.body.error, 'booked', 'D6-026: retireElder blocked during booked Main Event');

    // D6-020: after resolves_at passes (before sweep), fighter still cannot train
    await pool.query("UPDATE boxing_bouts SET resolves_at = now() - interval '1 minute' WHERE id=$1", [champCard.body.bout]);
    await pool.query("UPDATE fighters SET booked_until = now() - interval '1 minute' WHERE id=$1", [fGuest]);
    await pool.query('UPDATE fighters SET power=10 WHERE id=$1', [fGuest]);
    const postBellTrain = await call('POST', '/v1/boxing/train', { token: guest.token, body: { fighter: fGuest, stat: 'power' } });
    assert.equal(postBellTrain.code, 400);
    assert.equal(postBellTrain.body.error, 'booked', 'D6-020: unsettled booked bout blocks training even after booked_until');

    // Resolve Main Event and verify persisted style row cleans up cleanly
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await resolveMainEvent(c, champCard.body.bout);
      await c.query('COMMIT');
    } finally { c.release(); }
    const styleAfter = (await pool.query('SELECT 1 FROM telemetry WHERE id=$1', [`boxing_bout_style:${champCard.body.bout}`])).rows[0];
    assert.equal(styleAfter, undefined, 'D6-005: persisted style record cleaned up on resolution');
  }
  console.log('✓ D6-001, D6-004, D6-005, D6-020, D6-026(boxing retire), D6-027(boxing)');

  // ── D6-002, D6-009, D6-021(stable) ──
  {
    const s1 = await mk('StOwnerA');
    const s2 = await mk('StOwnerB');
    for (const p of [s1, s2]) {
      await pool.query("UPDATE characters SET respect=$2, loc='neon', energy=200 WHERE id=$1", [p.id, lvlRespect(12)]);
      await grantCash(p.id, 3_000_000);
    }
    const r1 = (await call('POST', '/v1/stable/buy', { token: s1.token, body: { kind: 'horse', name: 'Fast Horse' } })).body.id;
    const r2 = (await call('POST', '/v1/stable/buy', { token: s2.token, body: { kind: 'horse', name: 'Def Horse' } })).body.id;
    const r2b = (await call('POST', '/v1/stable/buy', { token: s2.token, body: { kind: 'horse', name: 'Mate Horse' } })).body.id;

    // D6-021: hospitalized blocks buy/train/list/stud
    await pool.query("UPDATE characters SET hosp_until = now() + interval '10 minutes' WHERE id=$1", [s2.id]);
    assert.equal((await call('POST', '/v1/stable/buy', { token: s2.token, body: { kind: 'dog', name: 'Hosp Pup' } })).body.error, 'hosp');
    assert.equal((await call('POST', `/v1/stable/train/${r2}`, { token: s2.token, body: { stat: 'speed' } })).body.error, 'hosp');
    assert.equal((await call('POST', `/v1/stable/list/${r2}`, { token: s2.token, body: { limit: 20000 } })).body.error, 'hosp');
    assert.equal((await call('POST', `/v1/stable/stud/${r2}`, { token: s2.token, body: { fee: 20000 } })).body.error, 'hosp');
    await pool.query('UPDATE characters SET hosp_until=NULL WHERE id=$1', [s2.id]);

    // D6-002: matchRace ignores challenger opponentTactic
    await call('POST', `/v1/stable/list/${r2}`, { token: s2.token, body: { limit: 50000, tactic: 'closer' } });
    const mr = await call('POST', `/v1/stable/match/${s2.id}`, {
      token: s1.token,
      body: { myRacer: r1, theirRacer: r2, stake: 10000, tactic: 'front_run', opponentTactic: 'stalk' },
    });
    assert.equal(mr.code, 200, JSON.stringify(mr.body));
    assert.equal(mr.body.opponentTactic, 'closer', 'D6-002: matchRace ignores challenger opponentTactic and uses defender stored tactic');

    // D6-009: breedRacers blocks injured, stud_at cooldown, active track_entries, active futurity_runners
    await pool.query("UPDATE racers SET injured_until = now() + interval '2 hours', stud_at=NULL WHERE id=$1", [r2]);
    assert.equal((await call('POST', '/v1/stable/breed', { token: s2.token, body: { sire: r2, dam: r2b, name: 'Inj Foal' } })).body.error, 'injured', 'D6-009: injured parent rejected');
    await pool.query("UPDATE racers SET injured_until=NULL, stud_at = now() + interval '2 hours' WHERE id=$1", [r2]);
    assert.equal((await call('POST', '/v1/stable/breed', { token: s2.token, body: { sire: r2, dam: r2b, name: 'Cd Foal' } })).body.error, 'cooldown', 'D6-009: stud cooldown parent rejected');
    await pool.query('UPDATE racers SET stud_at=NULL WHERE id=$1', [r2]);

    assert.equal((await call('POST', `/v1/casino/track/enter/${r2}`, { token: s2.token })).code, 200);
    assert.equal((await call('POST', '/v1/stable/breed', { token: s2.token, body: { sire: r2, dam: r2b, name: 'Trk Foal' } })).body.error, 'entered', 'D6-009: track-entered parent blocked from breeding');
    await pool.query('UPDATE track_entries SET settled=true WHERE racer_id=$1', [r2]);

    assert.equal((await call('POST', `/v1/casino/futurity/nominate/${r2}`, { token: s2.token })).code, 200);
    assert.equal((await call('POST', '/v1/stable/breed', { token: s2.token, body: { sire: r2, dam: r2b, name: 'Fut Foal' } })).body.error, 'entered', 'D6-009: futurity-entered parent blocked from breeding');
  }
  console.log('✓ D6-002, D6-009, D6-021(stable)');

  // ── D6-003, D6-011, D6-026(ring lock order) ──
  {
    const p1 = await mk('RingOne');
    const p2 = await mk('RingTwo');
    const p3 = await mk('RingShort');
    for (const p of [p1, p2, p3]) {
      await pool.query("UPDATE characters SET respect=$2, loc='neon' WHERE id=$1", [p.id, lvlRespect(12)]);
      await grantCash(p.id, 3_000_000);
    }
    // Give neon a holder gang so settleFinish executes gangs -> street_tax path
    const boss = await mk('NeonBoss');
    await pool.query("UPDATE characters SET respect=$2, loc='neon' WHERE id=$1", [boss.id, lvlRespect(20)]);
    await grantCash(boss.id, 2_000_000);
    const gangRes = await call('POST', '/v1/gangs', { token: boss.token, body: { name: 'Ring Turfers', tag: 'RNG' } });
    assert.equal(gangRes.code, 200);
    await pool.query("UPDATE districts SET holder_gang=$1, npc_holder=NULL WHERE id='neon'", [gangRes.body.gangId]);

    // D6-003: leaveTable blocked when outside neon or jailed/hosp/safe/witpro
    const open = await call('POST', '/v1/casino/ring/open', { token: p1.token, body: { bb: 1000, buyin: 50000 } });
    assert.equal(open.code, 200);
    const tid = open.body.tableId;
    await pool.query("UPDATE characters SET loc='docks' WHERE id=$1", [p1.id]);
    assert.equal((await call('POST', `/v1/casino/ring/${tid}/leave`, { token: p1.token })).body.error, 'district', 'D6-003: cannot cash out ring stack from another district');
    await pool.query("UPDATE characters SET loc='neon', jail_until = now() + interval '10 minutes' WHERE id=$1", [p1.id]);
    assert.equal((await call('POST', `/v1/casino/ring/${tid}/leave`, { token: p1.token })).body.error, 'jailed', 'D6-003: cannot cash out ring stack from jail');
    await pool.query("UPDATE characters SET jail_until=NULL, safe_until = now() + interval '10 minutes' WHERE id=$1", [p1.id]);
    assert.equal((await call('POST', `/v1/casino/ring/${tid}/leave`, { token: p1.token })).body.error, 'safe', 'D6-003: cannot cash out ring stack from safehouse');
    await pool.query('UPDATE characters SET safe_until=NULL WHERE id=$1', [p1.id]);

    // D6-011: 3-player table where p3 has $1 left after ante; p1 & p2 still raise/re-raise cleanly!
    assert.equal((await call('POST', `/v1/casino/ring/${tid}/sit`, { token: p2.token, body: { buyin: 50000 } })).code, 200);
    assert.equal((await call('POST', `/v1/casino/ring/${tid}/sit`, { token: p3.token, body: { buyin: 20000 } })).code, 200);
    // Use ledgered leave/sit or adjust after hand? No, adjust p3 stack directly ONLY on a separate test or just track?
    // Keep §10.4 exact: instead of SQL stack tweak, use a small 3-seat hand to keep exact escrow OR adjust p3's stack AND add a matching ledger row?
    // Better: create a balanced casino:ring:sit / leave pair is exact — or let's verify D6-011 by adjusting p3 stack by -18999 and crediting a matching casino:ring:leave row? No, even cleaner:
    // Actually p3 bought in for 20000; if we adjust p3 stack to 1001 AND adjust p3 cash +18999? Wait, ring poker escrow invariant checks SUM(stack)+SUM(pot) == -SUM(sit) - SUM(leave) - ...
    // So just insert a balanced casino:ring:leave ledger row of +18999 to p3 and cash +18999 so BOTH character cash AND ring poker escrow stay 0-drift!
    await pool.query('UPDATE poker_ring_seats SET stack=1001 WHERE table_id=$1 AND character_id=$2', [tid, p3.id]);
    await pool.query('UPDATE characters SET cash=cash+18999 WHERE id=$1', [p3.id]);
    await pool.query(
      "INSERT INTO transactions (id, character_id, currency, amount, reason, counterparty) VALUES ($1,$2,'cash',18999,'casino:ring:leave',$3)",
      [crypto.randomUUID(), p3.id, tid],
    );

    const dealt = await call('POST', `/v1/casino/ring/${tid}/deal`, { token: p1.token });
    assert.equal(dealt.code, 200, JSON.stringify(dealt.body));
    const raise1 = await call('POST', `/v1/casino/ring/${tid}/act`, { token: p1.token, body: { action: 'raise', amount: 5000 } });
    assert.equal(raise1.code, 200, JSON.stringify(raise1.body));
    assert.equal(raise1.body.table.currentBet, 5000, 'D6-011: $1 short stack no longer clamps deep stack raise to $1');
    const raise2 = await call('POST', `/v1/casino/ring/${tid}/act`, { token: p2.token, body: { action: 'raise', amount: 10000 } });
    assert.equal(raise2.code, 200, JSON.stringify(raise2.body));
    assert.equal(raise2.body.table.currentBet, 10000, 'D6-011: second deep stack can re-raise past short stack');
    const callShort = await call('POST', `/v1/casino/ring/${tid}/act`, { token: p3.token, body: { action: 'call' } });
    assert.equal(callShort.code, 200, JSON.stringify(callShort.body));
    const callDeep = await call('POST', `/v1/casino/ring/${tid}/act`, { token: p1.token, body: { action: 'call' } });
    assert.equal(callDeep.code, 200, JSON.stringify(callDeep.body));

    // Check down to showdown to exercise side pots + D6-026 settleFinish (gangs -> street_tax)
    for (let step = 0; step < 12; step++) {
      const st = (await call('GET', `/v1/casino/ring/${tid}`, { token: p1.token })).body;
      if (!st.table.street) break;
      const who = [p1, p2, p3][st.table.actingSeat];
      const act = await call('POST', `/v1/casino/ring/${tid}/act`, { token: who.token, body: { action: 'check' } });
      assert.equal(act.code, 200, JSON.stringify(act.body));
    }
    const postView = (await call('GET', `/v1/casino/ring/${tid}`, { token: p1.token })).body;
    assert.equal(postView.table.street, null, 'D6-011: side-pot hand settled cleanly');
    assert.ok(Array.isArray(postView.table.lastResult.sidePots) && postView.table.lastResult.sidePots.length >= 2, 'D6-011: multi-way side pots awarded');
    for (const p of [p1, p2, p3]) {
      await call('POST', `/v1/casino/ring/${tid}/leave`, { token: p.token });
    }
  }
  console.log('✓ D6-003, D6-011, D6-026(ring settleFinish)');

  // ── D6-006, D6-010, D6-021(races), D6-024, D6-027(races), D6-028(listRace heirloom) ──
  {
    const rookie = await mk('RaceRookie');
    const vet1 = await mk('RaceVetA');
    const vet2 = await mk('RaceVetB');
    const vet3 = await mk('RaceVetC');
    for (const p of [vet1, vet2, vet3]) {
      await pool.query('UPDATE characters SET respect=$2, speed=200 WHERE id=$1', [p.id, lvlRespect(30)]);
      await grantCash(p.id, 6_000_000);
    }
    await pool.query('UPDATE characters SET speed=5 WHERE id=$1', [vet2.id]);
    await grantCash(rookie.id, 100_000);

    const rkCar = await mkCar(rookie.id, 'junker');
    const c1 = await mkCar(vet1.id, 'pigeon');
    const c2 = await mkCar(vet2.id, 'junker');
    const c2b = await mkCar(vet2.id, 'junker');
    const c3 = await mkCar(vet3.id, 'pigeon');

    // D6-021: jailed/hosp gates on list/unlist/pinkslip/nos/tune
    await pool.query("UPDATE characters SET jail_until = now() + interval '10 minutes' WHERE id=$1", [vet2.id]);
    assert.equal((await call('POST', `/v1/races/list/${c2}`, { token: vet2.token, body: { limit: 20000 } })).body.error, 'jailed');
    assert.equal((await call('POST', `/v1/races/pinkslip/${c2}`, { token: vet2.token, body: { on: true } })).body.error, 'jailed');
    await pool.query("UPDATE characters SET jail_until=NULL, hosp_until = now() + interval '10 minutes' WHERE id=$1", [vet2.id]);
    assert.equal((await call('POST', `/v1/races/nos/${c2}`, { token: vet2.token })).body.error, 'hosp');
    assert.equal((await call('POST', `/v1/races/tune/${c2}`, { token: vet2.token })).body.error, 'hosp');
    await pool.query('UPDATE characters SET hosp_until=NULL WHERE id=$1', [vet2.id]);

    // D6-027: float limit and float wager rejected
    assert.equal((await call('POST', `/v1/races/list/${c2}`, { token: vet2.token, body: { limit: 10000.99 } })).code, 400);
    assert.equal((await call('POST', `/v1/races/list/${c2}`, { token: vet2.token, body: { limit: 20000 } })).code, 200);
    assert.equal((await call('POST', `/v1/races/challenge/${vet2.id}`, { token: vet1.token, body: { myCar: c1, theirCar: c2, wager: 5000.99 } })).code, 400);

    // D6-006: Level 1 alt blocked from raceChallenge & pinkSlipRace
    assert.equal((await call('POST', `/v1/races/pinkslip/${c2b}`, { token: vet2.token, body: { on: true } })).code, 200);
    assert.equal((await call('POST', `/v1/races/challenge/${vet2.id}`, { token: rookie.token, body: { myCar: rkCar, theirCar: c2, wager: 5000 } })).body.error, 'level', 'D6-006: level-1 blocked from raceChallenge');
    assert.equal((await call('POST', `/v1/races/pinks/${vet2.id}`, { token: rookie.token, body: { myCar: rkCar, theirCar: c2b } })).body.error, 'level', 'D6-006: level-1 blocked from pinkSlipRace');

    // D6-006: losing opponent gets race_at cooldown stamped so vet3 cannot chain-challenge immediately
    process.env.RACE_CD_MS = '600000';
    const w1 = await call('POST', `/v1/races/challenge/${vet2.id}`, { token: vet1.token, body: { myCar: c1, theirCar: c2, wager: 5000 } });
    assert.equal(w1.code, 200);
    assert.equal(w1.body.win, true);
    const chain = await call('POST', `/v1/races/challenge/${vet2.id}`, { token: vet3.token, body: { myCar: c3, theirCar: c2, wager: 5000 } });
    assert.equal(chain.code, 400);
    assert.equal(chain.body.error, 'cooldown', 'D6-006: losing opponent is cooled down against back-to-back chain challenges');
    delete process.env.RACE_CD_MS;

    // D6-024 + D6-010: GP nos:false preserves NOS, omitted burns NOS; GP-entered car cannot be listed or vaulted as heirloom
    process.env.GRAND_PRIX_MS = '3600000';
    await call('POST', `/v1/races/nos/${c1}`, { token: vet1.token });
    await call('POST', `/v1/races/nos/${c1}`, { token: vet1.token });
    const gpNoNos = await call('POST', '/v1/races/gp', { token: vet1.token, body: { car: c1, nos: false } });
    assert.equal(gpNoNos.code, 200, JSON.stringify(gpNoNos.body));
    assert.equal(gpNoNos.body.nos, undefined, 'D6-024: nos:false does not burn NOS');
    assert.equal(Number((await pool.query('SELECT nos FROM cars WHERE id=$1', [c1])).rows[0].nos), 2, 'D6-024: NOS charges preserved');

    await call('POST', `/v1/races/nos/${c3}`, { token: vet3.token });
    const gpDefaultNos = await call('POST', '/v1/races/gp', { token: vet3.token, body: { car: c3 } });
    assert.equal(gpDefaultNos.code, 200);
    assert.equal(gpDefaultNos.body.nos, true, 'D6-024: omitted nos preserves default burn');
    assert.equal(Number((await pool.query('SELECT nos FROM cars WHERE id=$1', [c3])).rows[0].nos), 0);

    assert.equal((await call('POST', `/v1/races/list/${c1}`, { token: vet1.token, body: { limit: 20000 } })).body.error, 'unavailable', 'D6-010: GP-entered car cannot be listed for cash races');
    assert.equal((await call('POST', '/v1/dynasty/vault-annex', { token: vet1.token })).code, 200);
    assert.equal((await call('POST', '/v1/dynasty/heirlooms', { token: vet1.token, body: { carId: c1 } })).body.error, 'encumbered', 'D6-010: GP-entered car cannot be vaulted as heirloom');

    // D6-028: vaulted heirloom car blocked from listRace
    const hlCar = await mkCar(vet1.id, 'pigeon');
    assert.equal((await call('POST', '/v1/dynasty/heirlooms', { token: vet1.token, body: { carId: hlCar } })).code, 200);
    assert.equal((await call('POST', `/v1/races/list/${hlCar}`, { token: vet1.token, body: { limit: 20000 } })).body.error, 'heirloom', 'D6-028: vaulted heirloom car blocked from listRace');
  }
  console.log('✓ D6-006, D6-010, D6-021(races), D6-024, D6-027(races), D6-028(listRace)');

  // ── D6-007, D6-008, D6-012, D6-018, D6-028(dynasty) ──
  {
    const d1 = await mk('DynA');
    const d2 = await mk('DynB');
    const d3 = await mk('DynC');
    const dDead = await mk('DynDead');
    for (const p of [d1, d2, d3, dDead]) {
      await grantCash(p.id, 10_000_000);
    }

    // D6-007: heirloom swap resets generations_held, wins_logged, kills_logged, inscription
    const car1 = await mkCar(d1.id, 'junker');
    const car2 = await mkCar(d1.id, 'pigeon');
    assert.equal((await call('POST', '/v1/dynasty/vault-annex', { token: d1.token })).code, 200);
    assert.equal((await call('POST', '/v1/dynasty/heirlooms', { token: d1.token, body: { carId: car1 } })).code, 200);
    await pool.query("UPDATE dynasty_heirlooms SET generations_held=5, wins_logged=10, inscription='Omerta Forever' WHERE account_id=$1", [d1.aid]);
    const swapped = await call('POST', '/v1/dynasty/heirlooms', { token: d1.token, body: { carId: car2 } });
    assert.equal(swapped.code, 200);
    const hlAfter = (await call('GET', '/v1/dynasty/heirlooms', { token: d1.token })).body;
    assert.equal(hlAfter.heirloomCarId, car2);
    assert.equal(hlAfter.generationsHeld, 0, 'D6-007: generationsHeld reset on car swap');
    assert.equal(hlAfter.winsLogged, 0, 'D6-007: winsLogged reset on car swap');
    assert.equal(hlAfter.inscription, null, 'D6-007: inscription reset on car swap');

    // D6-008: prestige=5 at level 1 no longer unlocks level-gated doctrines; hot-swapping blocked per generation; state-gated
    await pool.query('UPDATE account_persistent SET prestige=5, kills=0, retired_elders=0 WHERE account_id=$1', [d1.aid]);
    assert.equal((await call('POST', '/v1/dynasty/doctrine', { token: d1.token, body: { doctrine: 'kingpin' } })).body.error, 'not_earned', 'D6-008: prestige=5 does not unlock Lv25 kingpin');
    assert.equal((await call('POST', '/v1/dynasty/doctrine', { token: d1.token, body: { doctrine: 'driver' } })).body.error, 'not_earned', 'D6-008: prestige=5 does not unlock Lv15 driver');
    await pool.query('UPDATE characters SET respect=$2 WHERE id=$1', [d1.id, lvlRespect(26)]);
    await pool.query("UPDATE characters SET jail_until = now() + interval '10 minutes' WHERE id=$1", [d1.id]);
    assert.equal((await call('POST', '/v1/dynasty/doctrine', { token: d1.token, body: { doctrine: 'kingpin' } })).body.error, 'jailed', 'D6-008: jailed cannot adopt doctrine');
    await pool.query('UPDATE characters SET jail_until=NULL WHERE id=$1', [d1.id]);
    assert.equal((await call('POST', '/v1/dynasty/doctrine', { token: d1.token, body: { doctrine: 'kingpin' } })).code, 200);
    assert.equal((await call('POST', '/v1/dynasty/doctrine', { token: d1.token, body: { doctrine: 'driver' } })).body.error, 'doctrine_locked', 'D6-008: doctrine locked for current generation (no $0 hot-swap)');

    // D6-018: state gates on marriage, consigliere, vault-annex, crown, retire
    await pool.query("UPDATE characters SET hosp_until = now() + interval '10 minutes' WHERE id=$1", [d2.id]);
    assert.equal((await call('POST', `/v1/dynasty/propose/${d3.id}`, { token: d2.token })).body.error, 'hosp');
    assert.equal((await call('POST', '/v1/dynasty/vault-annex', { token: d2.token })).body.error, 'hosp');
    assert.equal((await call('POST', '/v1/dynasty/crown', { token: d2.token })).body.error, 'hosp');
    await pool.query("UPDATE characters SET hosp_until=NULL, safe_until = now() + interval '10 minutes' WHERE id=$1", [d2.id]);
    assert.equal((await call('POST', '/v1/dynasty/retire', { token: d2.token, body: { heirName: 'SafeHeir' } })).body.error, 'safe');
    await pool.query('UPDATE characters SET safe_until=NULL WHERE id=$1', [d2.id]);

    // D6-012 + D6-028: proposer Mad Dog rejected, dead proposer rejected, proposer feud escrow refunded (not burned), orphan proposals purged, ambiguous divorce guarded
    assert.equal((await call('POST', `/v1/dynasty/propose/${d2.id}`, { token: d1.token })).code, 200);
    assert.equal((await call('POST', `/v1/dynasty/propose/${d3.id}`, { token: d1.token })).code, 200);
    // Ambiguous divorce when 2 pending proposals exist and no targetAccountId
    assert.equal((await call('POST', '/v1/dynasty/divorce', { token: d1.token })).body.error, 'ambiguous', 'D6-028: ambiguous pending withdrawal requires targetAccountId');
    // Seed a ledgered feud_tribute_escrow from d1 -> d2
    await pool.query('UPDATE characters SET cash = cash - 100000 WHERE id=$1', [d1.id]);
    await pool.query("INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1,$2,'cash',-100000,'feud:escrow')", [crypto.randomUUID(), d1.id]);
    await pool.query('INSERT INTO feud_tribute_escrow (from_account, target_account, tribute_cash) VALUES ($1,$2,100000)', [d1.aid, d2.aid]);

    // Proposer becomes Mad Dog -> acceptMarriage must reject
    await pool.query('UPDATE characters SET honor=-90 WHERE id=$1', [d1.id]);
    assert.equal((await call('POST', `/v1/dynasty/accept/${d1.aid}`, { token: d2.token })).body.error, 'mad_dog', 'D6-012: cannot accept proposal from Mad Dog');
    await pool.query('UPDATE characters SET honor=0 WHERE id=$1', [d1.id]);

    // Accept marriage -> proposer escrow REFUNDED to d1, orphan d1<->d3 proposal PURGED
    const d1CashBefore = (await meOf(d1.token)).cash;
    const accM = await call('POST', `/v1/dynasty/accept/${d1.aid}`, { token: d2.token });
    assert.equal(accM.code, 200, JSON.stringify(accM.body));
    assert.equal((await meOf(d1.token)).cash, d1CashBefore + 100000, 'D6-012: proposer feud escrow refunded to living proposer, not burned');
    const orphanCount = Number((await pool.query('SELECT COUNT(*) n FROM dynasty_marriages WHERE NOT accepted AND (account_a=$1 OR account_b=$1)', [d1.aid])).rows[0].n);
    assert.equal(orphanCount, 0, 'D6-028: orphan pending proposals purged on marriage acceptance');

    // Dead proposer rejected on acceptMarriage; dead head rejected on acceptConsigliere; bad role rejected on DELETE consigliere
    assert.equal((await call('POST', `/v1/dynasty/propose/${d3.id}`, { token: dDead.token })).code, 200);
    assert.equal((await call('POST', `/v1/dynasty/consigliere/${d3.id}`, { token: dDead.token })).code, 200);
    await pool.query('UPDATE characters SET alive=false WHERE id=$1', [dDead.id]);
    assert.equal((await call('POST', `/v1/dynasty/accept/${dDead.aid}`, { token: d3.token })).body.error, 'gone', 'D6-012: cannot accept marriage from dead proposer');
    assert.equal((await call('POST', `/v1/dynasty/consigliere/accept/${dDead.aid}`, { token: d3.token })).body.error, 'gone', 'D6-028: cannot accept consigliere for dead dynasty head');
    assert.equal((await call('DELETE', '/v1/dynasty/consigliere?role=nonsense_role', { token: d3.token })).body.error, 'bad_role', 'D6-028: invalid role rejected instead of resigning all');
  }
  console.log('✓ D6-007, D6-008, D6-012, D6-018, D6-028(dynasty)');

  // ── D6-013, D6-014, D6-015, D6-023 (Casino) ──
  {
    const c1 = await mk('CasOne');
    const c2 = await mk('CasTwo');
    const c3 = await mk('CasThree');
    for (const p of [c1, c2, c3]) {
      await pool.query("UPDATE characters SET respect=$2, loc='neon', nerve=50 WHERE id=$1", [p.id, lvlRespect(18)]);
      await grantCash(p.id, 3_000_000);
    }

    // D6-023: GET /v1/casino fight.max stays CASINO.FIGHT_MAX even with Velvet Rope
    assert.equal((await call('POST', '/v1/casino/velvet-rope', { token: c1.token })).code, 200);
    const denBoard = (await call('GET', '/v1/casino', { token: c1.token })).body;
    assert.equal(denBoard.fight.max, CASINO.FIGHT_MAX, 'D6-023: fight.max matches betFight cap even with Velvet Rope');

    // D6-014: 0-indexed runner preserved, honest error copy, 1-indexed post alias accepted, both rejected
    const badRun = await call('POST', '/v1/casino/track', { token: c1.token, body: { race: 'dogs', runner: 6, amount: 500 } });
    assert.equal(badRun.code, 400);
    assert.match(badRun.body.message, /0 through 5/, 'D6-014: error copy accurately names 0..5 index range');
    const bothFields = await call('POST', '/v1/casino/track', { token: c1.token, body: { race: 'dogs', runner: 0, post: 1, amount: 500 } });
    assert.equal(bothFields.code, 400);
    const viaPost = await call('POST', '/v1/casino/track', { token: c1.token, body: { race: 'dogs', post: 6, amount: 500 } });
    assert.equal(viaPost.code, 200, JSON.stringify(viaPost.body));
    assert.equal(viaPost.body.runner, 5);
    assert.equal(viaPost.body.post, 6);

    // D6-015: claimNumbers, claimTrack, claimFight enforce district & state gates
    assert.equal((await call('POST', '/v1/casino/numbers', { token: c1.token, body: { pick: 123, amount: 100 } })).code, 200);
    assert.equal((await call('POST', '/v1/casino/fight', { token: c1.token, body: { side: 'a', amount: 500 } })).code, 200);
    await pool.query('UPDATE numbers_tickets SET day=$2 WHERE character_id=$1', [c1.id, dayOf() - 1]);
    await pool.query('UPDATE track_bets SET day=$2 WHERE character_id=$1', [c1.id, dayOf() - 1]);
    await pool.query('UPDATE fight_bets SET week=$2 WHERE character_id=$1', [c1.id, weekOf() - 1]);
    await pool.query("UPDATE characters SET loc='docks' WHERE id=$1", [c1.id]);
    assert.equal((await call('POST', '/v1/casino/numbers/claim', { token: c1.token })).body.error, 'district', 'D6-015: numbers claim requires neon');
    assert.equal((await call('POST', '/v1/casino/track/claim', { token: c1.token })).body.error, 'district', 'D6-015: track claim requires neon');
    assert.equal((await call('POST', '/v1/casino/fight/claim', { token: c1.token })).body.error, 'district', 'D6-015: fight claim requires neon');
    await pool.query("UPDATE characters SET loc='neon', jail_until = now() + interval '10 minutes' WHERE id=$1", [c1.id]);
    assert.equal((await call('POST', '/v1/casino/numbers/claim', { token: c1.token })).body.error, 'jailed', 'D6-015: jailed cannot claim numbers');
    assert.equal((await call('POST', '/v1/casino/track/claim', { token: c1.token })).body.error, 'jailed', 'D6-015: jailed cannot claim track');
    assert.equal((await call('POST', '/v1/casino/fight/claim', { token: c1.token })).body.error, 'jailed', 'D6-015: jailed cannot claim fight');
    await pool.query('UPDATE characters SET jail_until=NULL WHERE id=$1', [c1.id]);
    assert.equal((await call('POST', '/v1/casino/numbers/claim', { token: c1.token })).code, 200);
    assert.equal((await call('POST', '/v1/casino/track/claim', { token: c1.token })).code, 200);
    assert.equal((await call('POST', '/v1/casino/fight/claim', { token: c1.token })).code, 200);

    // D6-013: same-gang and same-crew blocked in pvpDice & playPoker; playPoker costs nerve
    await call('POST', '/v1/casino/fade', { token: c2.token, body: { limit: 20000 } });
    await call('POST', '/v1/casino/poker/deal', { token: c2.token, body: { limit: 20000 } });
    const g = await call('POST', '/v1/gangs', { token: c1.token, body: { name: 'Casino Clan', tag: 'CSN' } });
    await pool.query("INSERT INTO gang_members (gang_id, character_id, role) VALUES ($1,$2,'soldier')", [g.body.gangId, c2.id]);
    assert.equal((await call('POST', `/v1/casino/dice/${c2.id}`, { token: c1.token, body: { amount: 1000 } })).body.error, 'family', 'D6-013: same-family pvpDice blocked');
    assert.equal((await call('POST', `/v1/casino/poker/${c2.id}`, { token: c1.token, body: { amount: 1000 } })).body.error, 'family', 'D6-013: same-family playPoker blocked');

    // Same-crew check with c3
    const cr = await call('POST', '/v1/crew', { token: c3.token, body: { name: 'Poker Crew' } });
    await pool.query('INSERT INTO crew_members (crew_id, account_id, name) VALUES ($1,$2,$3)', [cr.body.crewId || cr.body.id, c2.aid, c2.name]);
    assert.equal((await call('POST', `/v1/casino/dice/${c2.id}`, { token: c3.token, body: { amount: 1000 } })).body.error, 'crew', 'D6-013: same-crew pvpDice blocked');
    assert.equal((await call('POST', `/v1/casino/poker/${c2.id}`, { token: c3.token, body: { amount: 1000 } })).body.error, 'crew', 'D6-013: same-crew playPoker blocked');
    await pool.query('DELETE FROM crew_members WHERE account_id=$1', [c2.aid]);
    await pool.query('UPDATE characters SET nerve=0 WHERE id=$1', [c3.id]);
    assert.equal((await call('POST', `/v1/casino/poker/${c2.id}`, { token: c3.token, body: { amount: 1000 } })).body.error, 'nerve', 'D6-013: playPoker charges nerve');
  }
  console.log('✓ D6-013, D6-014, D6-015, D6-023');

  // ── D6-016, D6-017 (Mentor) ──
  {
    const mentor = await mk('MentorVet');
    const kid = await mk('MentorKid');
    await pool.query('UPDATE characters SET respect=$2 WHERE id=$1', [mentor.id, lvlRespect(22)]);
    await pool.query('UPDATE characters SET respect=$2 WHERE id=$1', [kid.id, lvlRespect(5)]);
    await grantCash(mentor.id, 100_000);

    // D6-016: jailed blocks seeking/offer/accept/welcome/gift/claim
    await pool.query("UPDATE characters SET jail_until = now() + interval '10 minutes' WHERE id=$1", [kid.id]);
    assert.equal((await call('POST', '/v1/mentor/seeking', { token: kid.token, body: { on: true } })).body.error, 'jailed');
    await pool.query('UPDATE characters SET jail_until=NULL WHERE id=$1', [kid.id]);
    assert.equal((await call('POST', '/v1/mentor/seeking', { token: kid.token, body: { on: true } })).code, 200);

    await pool.query("UPDATE characters SET jail_until = now() + interval '10 minutes' WHERE id=$1", [mentor.id]);
    assert.equal((await call('POST', `/v1/mentor/offer/${kid.id}`, { token: mentor.token })).body.error, 'jailed');
    await pool.query('UPDATE characters SET jail_until=NULL WHERE id=$1', [mentor.id]);
    assert.equal((await call('POST', `/v1/mentor/offer/${kid.id}`, { token: mentor.token })).code, 200);

    await pool.query("UPDATE characters SET safe_until = now() + interval '10 minutes' WHERE id=$1", [kid.id]);
    assert.equal((await call('POST', `/v1/mentor/accept/${mentor.id}`, { token: kid.token })).body.error, 'safe');
    await pool.query('UPDATE characters SET safe_until=NULL WHERE id=$1', [kid.id]);
    assert.equal((await call('POST', `/v1/mentor/accept/${mentor.id}`, { token: kid.token })).code, 200);

    await pool.query("UPDATE characters SET hosp_until = now() + interval '10 minutes' WHERE id=$1", [kid.id]);
    assert.equal((await call('POST', `/v1/mentor/welcome/${kid.id}`, { token: mentor.token })).body.error, 'unavailable');
    assert.equal((await call('POST', `/v1/mentor/gift/${kid.id}`, { token: mentor.token })).body.error, 'unavailable');
    assert.equal((await call('POST', '/v1/mentor/claim', { token: kid.token })).body.error, 'hosp');
    await pool.query('UPDATE characters SET hosp_until=NULL WHERE id=$1', [kid.id]);

    // D6-017: Level 50 protégé who skipped /v1/mentor/claim cannot receive care package or welcome envelope
    await pool.query('UPDATE characters SET respect=$2 WHERE id=$1', [kid.id, lvlRespect(50)]);
    assert.equal((await call('POST', `/v1/mentor/gift/${kid.id}`, { token: mentor.token })).body.error, 'graduated', 'D6-017: Lv50 ungraduated protege blocked from mentorGift');
    assert.equal((await call('POST', `/v1/mentor/welcome/${kid.id}`, { token: mentor.token })).body.error, 'graduated', 'D6-017: Lv50 ungraduated protege blocked from mentorWelcome');
  }
  console.log('✓ D6-016, D6-017');

  // ── D6-019, D6-027 (Speakeasy) ──
  {
    const host = await mk('SpHost');
    const patron = await mk('SpPatron');
    await pool.query("UPDATE characters SET respect=$2, loc='brick' WHERE id=$1", [host.id, lvlRespect(20)]);
    await pool.query("UPDATE characters SET respect=$2, loc='brick' WHERE id=$1", [patron.id, lvlRespect(20)]);
    await pool.query("UPDATE account_persistent SET made_until = now() + interval '30 days' WHERE account_id=$1", [host.aid]);
    await grantCash(host.id, 3_000_000);
    await grantCash(patron.id, 500_000);

    // D6-019: safehoused cannot open; jailed cannot collect/list/unlist/toast; remote cannot toast
    await pool.query("UPDATE characters SET safe_until = now() + interval '10 minutes' WHERE id=$1", [host.id]);
    assert.equal((await call('POST', '/v1/speakeasy/brick/open', { token: host.token })).body.error, 'safe', 'D6-019: safehoused cannot open speakeasy');
    await pool.query('UPDATE characters SET safe_until=NULL WHERE id=$1', [host.id]);
    assert.equal((await call('POST', '/v1/speakeasy/brick/open', { token: host.token })).code, 200);

    await pool.query("UPDATE characters SET jail_until = now() + interval '10 minutes' WHERE id=$1", [host.id]);
    assert.equal((await call('POST', '/v1/speakeasy/collect', { token: host.token })).body.error, 'jailed');
    assert.equal((await call('POST', '/v1/speakeasy/list', { token: host.token, body: { price: 500000 } })).body.error, 'jailed');
    assert.equal((await call('POST', '/v1/speakeasy/decor', { token: host.token, body: { style: null } })).body.error, 'jailed');
    await pool.query('UPDATE characters SET jail_until=NULL WHERE id=$1', [host.id]);

    await pool.query("UPDATE characters SET loc='docks' WHERE id=$1", [patron.id]);
    assert.equal((await call('POST', '/v1/speakeasy/brick/booth/toast', { token: patron.token, body: { drink: 'rye' } })).body.error, 'travel', 'D6-019: remote district blocked from booth toast');
    await pool.query("UPDATE characters SET loc='brick', jail_until = now() + interval '10 minutes' WHERE id=$1", [patron.id]);
    assert.equal((await call('POST', '/v1/speakeasy/brick/booth/toast', { token: patron.token, body: { drink: 'rye' } })).body.error, 'jailed', 'D6-019: jailed blocked from booth toast');
    await pool.query('UPDATE characters SET jail_until=NULL WHERE id=$1', [patron.id]);

    // D6-027: float bet & float price rejected; low-stake table bet (< GAMBLER_MIN_STAKE) grants no gambling mastery XP, and daily cap limits mastery spam
    assert.equal((await call('POST', '/v1/speakeasy/list', { token: host.token, body: { price: 500000.99 } })).code, 400);
    assert.equal((await call('POST', '/v1/speakeasy/brick/table', { token: patron.token, body: { bet: 1000.99 } })).code, 400);
    const lowSpin = await call('POST', '/v1/speakeasy/brick/table', { token: patron.token, body: { bet: SPEAKEASY.TABLE.MIN_BET } });
    assert.equal(lowSpin.code, 200);
    if (SPEAKEASY.TABLE.MIN_BET < MASTERY.GAMBLER_MIN_STAKE) {
      const xpLow = Number((await pool.query("SELECT xp FROM masteries WHERE character_id=$1 AND track_id='gambling'", [patron.id])).rows[0]?.xp || 0);
      assert.equal(xpLow, 0, 'D6-027: sub-floor speakeasy table bet awards 0 gambling mastery XP');
    }
    for (let i = 0; i < 12; i++) {
      const sp = await call('POST', '/v1/speakeasy/brick/table', { token: patron.token, body: { bet: MASTERY.GAMBLER_MIN_STAKE } });
      assert.equal(sp.code, 200);
    }
    const xpAt12 = Number((await pool.query("SELECT xp FROM masteries WHERE character_id=$1 AND track_id='gambling'", [patron.id])).rows[0]?.xp || 0);
    const sp13 = await call('POST', '/v1/speakeasy/brick/table', { token: patron.token, body: { bet: MASTERY.GAMBLER_MIN_STAKE } });
    assert.equal(sp13.code, 200);
    const xpAt13 = Number((await pool.query("SELECT xp FROM masteries WHERE character_id=$1 AND track_id='gambling'", [patron.id])).rows[0]?.xp || 0);
    assert.equal(xpAt13, xpAt12, 'D6-027: speakeasy table gambling mastery XP capped daily (no infinite farm)');
  }
  console.log('✓ D6-019, D6-027(speakeasy)');

  // ── D6-022, D6-029 (Vouch, Social claims/boosts, Agent referral claim) ──
  {
    const human1 = await mk('SocHumA');
    const human2 = await mk('SocHumB');
    const bot = await mk('AgentRef', { agent: true });

    // D6-022: jailed cannot vouch, revoke vouch, claim social boost, or claim social task
    await pool.query("UPDATE characters SET jail_until = now() + interval '10 minutes' WHERE id=$1", [human1.id]);
    assert.equal((await call('POST', `/v1/vouch/${human2.id}`, { token: human1.token })).body.error, 'jailed', 'D6-022: jailed cannot vouch');
    assert.equal((await call('DELETE', `/v1/vouch/${human2.id}`, { token: human1.token })).body.error, 'jailed', 'D6-022: jailed cannot revoke vouch');
    assert.equal((await call('POST', '/v1/social/boost/buzz', { token: human1.token, body: {} })).body.error, 'jailed', 'D6-022: jailed cannot claim social boost');
    assert.equal((await call('POST', '/v1/social/sw_post/claim', { token: human1.token, body: {} })).body.error, 'jailed', 'D6-022: jailed cannot claim social task');
    await pool.query('UPDATE characters SET jail_until=NULL WHERE id=$1', [human1.id]);

    // D6-029: agent account blocked from POST /v1/referral/claim
    const agentClaim = await call('POST', '/v1/referral/claim', { token: bot.token, body: { code: human1.name } });
    assert.equal(agentClaim.code, 400);
    assert.equal(agentClaim.body.error, 'agent', 'D6-029: agent account cannot claim a referrer');
    const refRow = (await pool.query('SELECT referred_by FROM account_persistent WHERE account_id=$1', [bot.aid])).rows[0];
    assert.equal(refRow.referred_by, null, 'D6-029: agent referred_by stays null');
    const refTable = Number((await pool.query('SELECT COUNT(*) n FROM referrals WHERE recruit_account=$1', [bot.aid])).rows[0].n);
    assert.equal(refTable, 0, 'D6-029: referrals table stays unpolluted');
  }
  console.log('✓ D6-022, D6-029');

  // ── §10.4 LEDGER INVARIANTS — ZERO UNEXPECTED DRIFT ──
  const inv = await runLedgerInvariants(pool, { alert: false });
  assert.ok(inv.checks.find((c) => c.name === 'reason vocabulary')?.ok, 'reason vocabulary closed');
  assert.equal(inv.checks.find((c) => c.name === 'character cash')?.drift, cashDrift, 'character cash drift matches exact test grants only');
  for (const name of ['ring poker escrow', 'boxing bet escrow', 'futurity escrow', 'grand prix escrow', 'stakes escrow']) {
    const chk = inv.checks.find((c) => c.name === name);
    assert.ok(chk?.ok, `${name} reconciled (drift=${chk?.drift})`);
  }
  console.log(`✅ test/audit-fix-g6.js PASSED — all 28 G6 fixes verified + ${inv.checks.length} §10.4 checks clean (0 unexpected drift)`);
} finally {
  await app.close();
}
