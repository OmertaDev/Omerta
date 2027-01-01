// Audit remediation regression suite — Fixer G5 (G5_COMBAT_PEN_LAW_WIRE).
// Verifies all 20 findings in fix-packet-G5_COMBAT_PEN_LAW_WIRE.json and §10.4 zero-drift invariants.
process.env.MOD_KEY = 'test-mod-key';
process.env.RATE_LIMIT = 'off';
process.env.SEARCH_MS = '0';
process.env.SHOOT_CD_MS = '0';
process.env.BLEED_OUT_MS = '0';
process.env.DUEL_CD_MS = '1';
process.env.PEN_YARD_EVENT = 'quiet';
process.env.SEASON_MOD = 'dead_quiet';

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { buildServer } from './server-fixture.js';
import { runLedgerInvariants } from '../src/invariants.ts';
import { recordPlayerIntel, readPlayerIntel } from '../src/playerintel.ts';
import { M3, PACING, WIRE } from '../src/rules.ts';

const app = await buildServer();
const pool = app.pool;

const call = async (method, url, token, body) => {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (method !== 'GET' && method !== 'HEAD') {
    headers['idempotency-key'] = crypto.randomUUID();
    if (body !== undefined) headers['content-type'] = 'application/json';
  }
  const res = await app.inject({ method, url, headers, payload: body });
  let json = null;
  try { json = res.json(); } catch { json = null; }
  return { code: res.statusCode, body: json };
};

const mk = async (name) => {
  const g = await call('POST', '/v1/auth/guest', null, { bootstrapSecret: crypto.randomBytes(32).toString('base64url') });
  assert.equal(g.code, 200, JSON.stringify(g.body));
  const token = g.body.token;
  const c = await call('POST', '/v1/character', token, { name });
  assert.equal(c.code, 200, JSON.stringify(c.body));
  const me = (await call('GET', '/v1/me', token)).body.character;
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

const grantCb = async (charId, crates) => {
  await pool.query('UPDATE characters SET cb = cb + $2 WHERE id=$1', [charId, crates]);
  await pool.query(
    "INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1,$2,'cb',$3,'crime:pick')",
    [crypto.randomUUID(), charId, crates],
  );
};

const know = async (viewer, target) => {
  const row = (await pool.query('SELECT * FROM characters WHERE id=$1', [target.id])).rows[0];
  await recordPlayerIntel(pool, viewer.accountId, row, { source: 'gossip', location: false });
};

const lvlRespect = (lvl) => PACING.LEVEL_DIVISOR * lvl * lvl;

try {
  // ── D5-001 & D5-024: Bounty fog-of-war bypass & GET /v1/feud unknown player leak ──
  {
    const attacker = await mk('G5 FogAttacker');
    const hunter = await mk('G5 BountyHunter');
    const target = await mk('G5 HiddenMark');
    await grantCash(attacker.id, 100_000);
    await grantOmr(attacker.accountId, 1000);
    await pool.query("UPDATE characters SET respect=$2, loc='docks' WHERE id=$1", [attacker.id, lvlRespect(12)]);
    await pool.query("UPDATE characters SET respect=$2, loc='neon' WHERE id=$1", [target.id, lvlRespect(12)]);
    await pool.query("UPDATE characters SET respect=$2, loc='canal' WHERE id=$1", [hunter.id, lvlRespect(12)]);

    // Before bounty: unknown_player on search, wire, feud, rescue-quote
    assert.equal((await call('POST', `/v1/streets/${target.id}/search`, attacker.token, {})).body.error, 'unknown_player');
    const feud0 = await call('GET', `/v1/feud/${target.id}`, attacker.token);
    assert.equal(feud0.body.error, 'unknown_player', 'D5-024: /v1/feud rejects unknown target');
    assert(!JSON.stringify(feud0.body).includes(target.name), 'D5-024: /v1/feud leaks no name');

    // Attacker posts $1,000 bounty (allowed for legacy test compatibility)
    const pb = await call('POST', `/v1/streets/${target.id}/bounty`, attacker.token, { amount: 1000, kind: 'kill' });
    assert.equal(pb.code, 200, JSON.stringify(pb.body));

    // Self-posted bounty MUST NOT unlock target for the poster across search, wire, dig, npchit, feud, rescue-quote
    assert.equal((await call('POST', `/v1/streets/${target.id}/search`, attacker.token, {})).body.error, 'unknown_player', 'D5-001: own bounty does not unlock search');
    assert.equal((await call('POST', `/v1/wire/tap/${target.id}`, attacker.token, {})).body.error, 'unknown_player', 'D5-001: own bounty does not unlock tap');
    assert.equal((await call('POST', `/v1/wire/dossier/${target.id}`, attacker.token, {})).body.error, 'unknown_player', 'D5-001: own bounty does not unlock dossier');
    assert.equal((await call('POST', `/v1/wire/dig/${target.id}`, attacker.token, {})).body.error, 'unknown_player', 'D5-001: own bounty does not unlock dig');
    assert.equal((await call('POST', `/v1/streets/${target.id}/npchit`, attacker.token, { tier: 'legbreaker' })).body.error, 'unknown_player', 'D5-001: own bounty does not unlock npchit');
    assert.equal((await call('GET', `/v1/streets/${target.id}/rescue-quote`, attacker.token)).body.error, 'unknown_player', 'D5-001: own bounty does not unlock rescue-quote');
    assert.equal((await call('GET', `/v1/feud/${target.id}`, attacker.token)).body.error, 'unknown_player', 'D5-001/D5-024: own bounty does not unlock feud');

    // Legitimate third-party bounty hunter CAN search the active bounty mark
    const thirdPartySearch = await call('POST', `/v1/streets/${target.id}/search`, hunter.token, {});
    assert.equal(thirdPartySearch.code, 200, `D5-001: legitimate bounty hunter still searches active bounty: ${JSON.stringify(thirdPartySearch.body)}`);
    await call('DELETE', '/v1/streets/search', hunter.token);

    // Poster cancels their bounty cleanly
    const cb = await call('POST', `/v1/contracts/${target.id}/kill/cancel`, attacker.token, {});
    assert.equal(cb.code, 200);
    assert.equal(cb.body.refunded, 1000);
  }

  // ── D5-004: Fire blocked during final <= 3m of hospitalization ──
  {
    const shooter = await mk('G5 Shooter');
    const patient = await mk('G5 Patient');
    await grantCash(shooter.id, 100_000);
    await grantAmmo(shooter.id, 5000);
    await grantCb(shooter.id, 10);
    await pool.query("UPDATE characters SET respect=$2, energy=200, muscle=120, loc='docks' WHERE id=$1", [shooter.id, lvlRespect(15)]);
    await pool.query("UPDATE characters SET respect=$2, loc='docks', hosp_until = now() + interval '2 minutes' WHERE id=$1", [patient.id, lvlRespect(10)]);
    assert.equal((await call('POST', '/v1/armory/gun/lastresort/buy', shooter.token, {})).code, 200);
    await know(shooter, patient);
    assert.equal((await call('POST', `/v1/streets/${patient.id}/search`, shooter.token, {})).code, 200);
    const fireHosp = await call('POST', `/v1/streets/${patient.id}/fire`, shooter.token, { rounds: 1000 });
    assert.equal(fireHosp.code, 400);
    assert.equal(fireHosp.body.error, 'hosp', 'D5-004: fire blocked on hospitalized victim with <= 3m remaining');
    await call('DELETE', '/v1/streets/search', shooter.token);
  }

  // ── D5-006: Bodyguard dismissal & replacing unavailable guard ──
  {
    const boss = await mk('G5 Principal');
    const guardA = await mk('G5 GuardA');
    const guardB = await mk('G5 GuardB');
    await grantCash(boss.id, 250_000);
    assert.equal((await call('POST', '/v1/bodyguard/offer', guardA.token, { price: 15_000 })).code, 200);
    assert.equal((await call('POST', '/v1/bodyguard/offer', guardB.token, { price: 15_000 })).code, 200);

    const h1 = await call('POST', `/v1/bodyguard/hire/${guardA.id}`, boss.token, { hazardBonus: 10_000 });
    assert.equal(h1.code, 200, JSON.stringify(h1.body));

    // While Guard A is healthy & available, hiring Guard B is still rejected with 'guarded'
    const hBlocked = await call('POST', `/v1/bodyguard/hire/${guardB.id}`, boss.token, {});
    assert.equal(hBlocked.body.error, 'guarded', 'healthy active guard still blocks duplicate hire');

    // Guard A gets jailed -> Principal can replace directly without 24h soft-lock (and gets A's escrow refunded!)
    await pool.query("UPDATE characters SET jail_until = now() + interval '1 hour' WHERE id=$1", [guardA.id]);
    const cashPreReplace = (await call('GET', '/v1/me', boss.token)).body.character.cash;
    const hReplace = await call('POST', `/v1/bodyguard/hire/${guardB.id}`, boss.token, { hazardBonus: 5_000 });
    assert.equal(hReplace.code, 200, `D5-006: replacing jailed guard succeeds: ${JSON.stringify(hReplace.body)}`);
    assert.equal((await call('GET', '/v1/me', boss.token)).body.character.cash, cashPreReplace + 10_000 - 15_000 - 5_000, 'D5-006: prior escrow refunded on replacement');

    // Explicit dismissal via DELETE /v1/bodyguard clears healthy Guard B and refunds hazard escrow
    const cashPreDismiss = (await call('GET', '/v1/me', boss.token)).body.character.cash;
    const dis = await call('DELETE', '/v1/bodyguard', boss.token);
    assert.equal(dis.code, 200, JSON.stringify(dis.body));
    assert.equal(dis.body.op, 'bodyguard_dismiss');
    assert.equal(dis.body.releasedGuard, guardB.id);
    assert.equal(dis.body.escrowRefunded, 5_000);
    assert.equal(dis.body.dismissed, undefined, 'must not return bare dismissed key (client.js wave-43 invariant)');
    assert.equal((await call('GET', '/v1/me', boss.token)).body.character.cash, cashPreDismiss + 5_000);
    assert.equal((await call('DELETE', '/v1/bodyguard', boss.token)).body.error, 'no_guard');
  }

  // ── D5-007: POST /v1/pen/cards forwards req.body (high_stakes & bad_risk) ──
  {
    const inmate = await mk('G5 CardShark');
    await pool.query("UPDATE characters SET jail_until = now() + interval '30 minutes', energy=200 WHERE id=$1", [inmate.id]);
    const bad = await call('POST', '/v1/pen/cards', inmate.token, { risk: 'invalid_mode' });
    assert.equal(bad.code, 400);
    assert.equal(bad.body.error, 'bad_risk', 'D5-007: invalid yardCards risk rejected');
    process.env.PEN_CARDS_WIN_P = '1';
    const hs = await call('POST', '/v1/pen/cards', inmate.token, { risk: 'high_stakes' });
    delete process.env.PEN_CARDS_WIN_P;
    assert.equal(hs.code, 200, JSON.stringify(hs.body));
    assert.equal(hs.body.risk, 'high_stakes', 'D5-007: high_stakes mode reachable over HTTP');
    assert.equal(hs.body.won, true);
    assert.ok(hs.body.contrabandWon === 'shiv' || hs.body.contrabandWon === 'cutkit');
  }

  // ── D5-008 & D5-010: Sleep window across jump/rivals/duels, safehouse non-stacking, DM wake, & cross-district jump ──
  {
    const sleeper = await mk('G5 Sleeper');
    const raider = await mk('G5 Raider');
    await grantCash(sleeper.id, 100_000);
    await grantCash(raider.id, 100_000);
    await grantAmmo(raider.id, 500);
    await pool.query("UPDATE characters SET respect=$2, energy=200, health=100, loc='docks' WHERE id=$1", [sleeper.id, lvlRespect(12)]);
    await pool.query("UPDATE characters SET respect=$2, energy=200, health=100, loc='docks' WHERE id=$1", [raider.id, lvlRespect(12)]);
    await know(raider, sleeper);

    // Seed sleeper with a car (via real boost route for §10.4 car conservation), cargo, boat, racer, and duel listing
    const origRand = Math.random;
    try {
      Math.random = () => 0;
      const bst = await call('POST', '/v1/garage/boost', sleeper.token, {});
      assert.equal(bst.code, 200, JSON.stringify(bst.body));
    } finally {
      Math.random = origRand;
    }
    await pool.query('UPDATE characters SET jail_until=NULL, energy=200, nerve=50 WHERE id=$1', [sleeper.id]);
    await pool.query("INSERT INTO character_cargo (character_id, good_id, qty) VALUES ($1,'gin',2)", [sleeper.id]);
    await pool.query("INSERT INTO boats (id, character_id, kind) VALUES ($1,$2,'skiff')", [crypto.randomUUID(), sleeper.id]);
    assert.equal((await call('POST', '/v1/stable/buy', sleeper.token, { kind: 'dog', name: 'SleepDog' })).code, 200);
    assert.equal((await call('POST', '/v1/duels/list', sleeper.token, { limit: 10_000 })).code, 200);

    // Cannot stack sleep while already safehoused
    await pool.query("UPDATE characters SET safe_until = now() + interval '1 hour' WHERE id=$1", [sleeper.id]);
    assert.equal((await call('POST', '/v1/streets/sleep', sleeper.token, {})).body.error, 'safe', 'D5-008: sleep rejected while safehoused');
    await pool.query('UPDATE characters SET safe_until = NULL WHERE id=$1', [sleeper.id]);

    // Enter sleep window
    assert.equal((await call('POST', '/v1/streets/sleep', sleeper.token, {})).code, 200);

    // Raider blocked by 'sleeping' across jump, steal, trunk, boat, sabotage, and duels
    assert.equal((await call('POST', `/v1/streets/${sleeper.id}/jump`, raider.token, {})).body.error, 'sleeping', 'D5-008: jump blocked on sleeper');
    assert.equal((await call('POST', `/v1/streets/${sleeper.id}/steal`, raider.token, {})).body.error, 'sleeping', 'D5-008: stealCar blocked on sleeper');
    assert.equal((await call('POST', `/v1/streets/${sleeper.id}/trunk`, raider.token, {})).body.error, 'sleeping', 'D5-008: robTrunk blocked on sleeper');
    assert.equal((await call('POST', `/v1/streets/${sleeper.id}/boat`, raider.token, {})).body.error, 'sleeping', 'D5-008: stealBoat blocked on sleeper');
    assert.equal((await call('POST', `/v1/streets/${sleeper.id}/sabotage`, raider.token, {})).body.error, 'sleeping', 'D5-008: sabotage blocked on sleeper');
    assert.equal((await call('POST', `/v1/duels/${sleeper.id}`, raider.token, { amount: 1000 })).body.error, 'sleeping', 'D5-008: duel blocked on sleeper');
    const dBoard = (await call('GET', '/v1/duels', raider.token)).body;
    const sleepDuelRow = dBoard.duelists.find((d) => d.id === sleeper.id);
    assert.equal(sleepDuelRow?.available, false, 'D5-008/D5-017: sleeping duelist flagged unavailable on duelBoard');
    assert.equal(sleepDuelRow?.unavailableReason, 'sleeping');

    // Sending a DM wakes the sleeper
    await pool.query("INSERT INTO contacts (owner_account, contact_account, how) VALUES ($1,$2,'met') ON CONFLICT DO NOTHING", [sleeper.accountId, raider.accountId]);
    assert.equal((await call('POST', `/v1/phone/dm/${raider.id}`, sleeper.token, { text: 'awake now' })).code, 200);
    assert.equal((await call('GET', '/v1/me', sleeper.token)).body.character.sleepSeconds, 0, 'D5-008: sending DM wakes sleeper');

    // D5-010: Cross-district jump blocked
    await pool.query("UPDATE characters SET loc='neon' WHERE id=$1", [sleeper.id]);
    const xJump = await call('POST', `/v1/streets/${sleeper.id}/jump`, raider.token, {});
    assert.equal(xJump.code, 400);
    assert.equal(xJump.body.error, 'district', 'D5-010: cross-district jump rejected');
  }

  // ── D5-009 & D5-021: Directed bounty partial cancel & top-up expiry extension ──
  {
    const pA = await mk('G5 PosterA');
    const pD = await mk('G5 PosterD');
    const hm = await mk('G5 HitmanC');
    const mkTarget = await mk('G5 BountyTarget');
    await grantCash(pA.id, 100_000);
    await grantCash(pD.id, 100_000);
    await pool.query('UPDATE characters SET respect=$2 WHERE id=$1', [mkTarget.id, lvlRespect(10)]);

    // D5-009: $10k directed hospitalize + $1k top-up -> A cancels -> exclusivity MUST clear
    assert.equal((await call('POST', `/v1/streets/${mkTarget.id}/bounty`, pA.token, { amount: M3.DIRECTED_MIN, kind: 'hospitalize', hitman: hm.id })).code, 200);
    assert.equal((await call('POST', `/v1/streets/${mkTarget.id}/bounty`, pD.token, { amount: 1000, kind: 'hospitalize' })).code, 200);
    assert.equal((await call('POST', `/v1/contracts/${mkTarget.id}/hospitalize/cancel`, pA.token, {})).code, 200);
    const list1 = (await call('GET', '/v1/contracts', pD.token)).body.contracts;
    const row1 = list1.find((c) => c.target.id === mkTarget.id && c.kind === 'hospitalize');
    assert.equal(row1.pot, 1000);
    assert.equal(row1.directedTo, null, 'D5-009: hitman exclusivity cleared when pot drops below DIRECTED_MIN');
    assert.equal(row1.opensInSeconds, null);

    // D5-021: Near-expiry bounty top-up extends expires_at & reports accurate expiresHours
    assert.equal((await call('POST', `/v1/streets/${mkTarget.id}/bounty`, pA.token, { amount: 1000, kind: 'kill', hours: 1 })).code, 200);
    await pool.query("UPDATE bounties SET expires_at = now() + interval '5 seconds' WHERE target_character=$1 AND kind='kill'", [mkTarget.id]);
    const topup = await call('POST', `/v1/streets/${mkTarget.id}/bounty`, pD.token, { amount: 10_000, kind: 'kill', hours: 72 });
    assert.equal(topup.code, 200, JSON.stringify(topup.body));
    assert.equal(topup.body.expiresHours, 72);
    const list2 = (await call('GET', '/v1/contracts', pD.token)).body.contracts;
    const row2 = list2.find((c) => c.target.id === mkTarget.id && c.kind === 'kill');
    assert(row2.expiresInSeconds > 70 * 3600, `D5-021: top-up extended expires_at (got ${row2.expiresInSeconds}s)`);
  }

  // ── D5-012 & D5-023 (Law.flip rookie shield): Law plea/trial/flip clear safe_until & block inHole/rookie ──
  {
    const indicted = await mk('G5 Indicted');
    const yardVictim = await mk('G5 YardVic');
    const rookieL3 = await mk('G5 RookieL3');
    await grantCash(indicted.id, 100_000);
    await pool.query('UPDATE characters SET respect=$2 WHERE id=$1', [yardVictim.id, lvlRespect(10)]);
    await pool.query('UPDATE characters SET respect=$2 WHERE id=$1', [rookieL3.id, lvlRespect(3)]);
    await know(indicted, rookieL3);

    // Safehoused + indicted -> plea clears safe_until
    await pool.query("UPDATE characters SET indicted_at=now(), heat_exposure=4000, safe_until = now() + interval '2 hours' WHERE id=$1", [indicted.id]);
    assert.equal((await call('POST', '/v1/law/plea', indicted.token, {})).code, 200);
    const afterPlea = (await pool.query('SELECT jail_until, safe_until FROM characters WHERE id=$1', [indicted.id])).rows[0];
    assert(afterPlea.jail_until && new Date(afterPlea.jail_until) > new Date(), 'plea jails');
    assert.equal(afterPlea.safe_until, null, 'D5-012: plea clears safe_until');

    // Seeded simultaneous jailed+safehoused shanker still rejected by Pen.shank
    await pool.query("UPDATE characters SET jail_until = now() + interval '30 minutes', safe_until = now() + interval '30 minutes', energy=200 WHERE id=$1", [indicted.id]);
    await pool.query("UPDATE characters SET jail_until = now() + interval '30 minutes' WHERE id=$1", [yardVictim.id]);
    await pool.query("INSERT INTO pen_contraband (character_id, item, qty) VALUES ($1,'shiv',1)", [indicted.id]);
    assert.equal((await call('POST', `/v1/pen/shank/${yardVictim.id}`, indicted.token, {})).body.error, 'safe', 'D5-012: Pen.shank rejects safeHoused attacker');

    // Trial conviction clears safe_until
    await pool.query("UPDATE characters SET jail_until=NULL, indicted_at=now(), heat_exposure=4000, safe_until = now() + interval '2 hours' WHERE id=$1", [indicted.id]);
    process.env.LAW_BUST_P = '1';
    assert.equal((await call('POST', '/v1/law/trial', indicted.token, {})).code, 200);
    delete process.env.LAW_BUST_P;
    assert.equal((await pool.query('SELECT safe_until FROM characters WHERE id=$1', [indicted.id])).rows[0].safe_until, null, 'D5-012: trial conviction clears safe_until');

    // Law.flip rejected from solitary (inHole), safehouse, and against L3 rookie (D5-023)
    await pool.query("UPDATE characters SET indicted_at=now(), heat_exposure=4000, jail_until = now() + interval '30 minutes', hole_until = now() + interval '20 minutes', safe_until=NULL WHERE id=$1", [indicted.id]);
    assert.equal((await call('POST', `/v1/law/flip/${rookieL3.id}`, indicted.token, {})).body.error, 'hole', 'D5-012: Law.flip rejected in solitary');
    await pool.query("UPDATE characters SET jail_until=NULL, hole_until=NULL, safe_until = now() + interval '1 hour' WHERE id=$1", [indicted.id]);
    assert.equal((await call('POST', `/v1/law/flip/${rookieL3.id}`, indicted.token, {})).body.error, 'safe', 'D5-012: Law.flip rejected while safehoused');
    await pool.query('UPDATE characters SET safe_until=NULL WHERE id=$1', [indicted.id]);
    assert.equal((await call('POST', `/v1/law/flip/${rookieL3.id}`, indicted.token, {})).body.error, 'rookie_shield', 'D5-023: Law.flip respects L2-L4 rookie shield');
  }

  // ── D5-013, D5-014, D5-025: Secrets expired deadline, Wire dossier disinfo/witpro, inHole gates, currency validation & tap extension ──
  {
    const spy = await mk('G5 Spy');
    const mark = await mk('G5 WireMark');
    await grantOmr(spy.accountId, 5000);
    await grantCash(mark.id, 100_000);
    await know(spy, mark);
    await pool.query("UPDATE characters SET respect=400, season_kills=2, loc='docks', duel_style='fencer' WHERE id=$1", [mark.id]);

    // D5-025: invalid currency rejected without spending OMR
    const omr0 = (await call('GET', '/v1/me', spy.token)).body.character.omr;
    assert.equal((await call('POST', `/v1/wire/tap/${mark.id}`, spy.token, { currency: 'gold_coins' })).body.error, 'bad_currency', 'D5-025: tap rejects invalid currency');
    assert.equal((await call('POST', `/v1/wire/tap/${mark.id}`, spy.token, { currency: 'CASH' })).body.error, 'bad_currency', 'D5-025: tap rejects uppercase CASH');
    assert.equal((await call('POST', '/v1/wire/sweep', spy.token, { currency: 'gold_coins' })).body.error, 'bad_currency', 'D5-025: sweep rejects invalid currency');
    assert.equal((await call('POST', `/v1/wire/dig/${mark.id}`, spy.token, { currency: 'gold_coins' })).body.error, 'bad_currency', 'D5-025: dig rejects invalid currency');
    assert.equal((await call('GET', '/v1/me', spy.token)).body.character.omr, omr0, 'D5-025: invalid currency burns zero $OMR');

    // D5-025: re-tapping extends expires_at instead of overwriting
    const tap1 = await call('POST', `/v1/wire/tap/${mark.id}`, spy.token, {});
    assert.equal(tap1.code, 200);
    const tap2 = await call('POST', `/v1/wire/tap/${mark.id}`, spy.token, {});
    assert.equal(tap2.code, 200);
    const expectedSingleSec = Math.ceil(WIRE.TAP_MS / 1000);
    assert(tap2.body.expiresSeconds > expectedSingleSec + 3600, `D5-025: re-tap extends duration (got ${tap2.body.expiresSeconds}s vs single ${expectedSingleSec}s)`);

    // D5-014: pullDossier respects target disinfo and witpro
    await pool.query("UPDATE characters SET disinfo_until = now() + interval '1 hour' WHERE id=$1", [mark.id]);
    const dosDisinfo = await call('POST', `/v1/wire/dossier/${mark.id}`, spy.token, {});
    assert.equal(dosDisinfo.code, 200, JSON.stringify(dosDisinfo.body));
    assert.notEqual(dosDisinfo.body.dossier.loc, 'docks', 'D5-014: dossier scrambles loc under disinfo');
    assert.notEqual(dosDisinfo.body.dossier.duelStyle, 'fencer', 'D5-014: dossier scrambles duelStyle under disinfo');

    await pool.query("UPDATE characters SET witpro_until = now() + interval '1 hour' WHERE id=$1", [mark.id]);
    const omrPreWitpro = (await call('GET', '/v1/me', spy.token)).body.character.omr;
    const dosWitpro = await call('POST', `/v1/wire/dossier/${mark.id}`, spy.token, {});
    assert.equal(dosWitpro.body.error, 'witpro', 'D5-014: dossier blocked on witpro target');
    assert.equal((await call('GET', '/v1/me', spy.token)).body.character.omr, omrPreWitpro, 'D5-014: blocked witpro dossier spends zero $OMR');
    await pool.query('UPDATE characters SET disinfo_until=NULL, witpro_until=NULL WHERE id=$1', [mark.id]);

    // D5-013: Dig secret, extort, expire extort_deadline -> payHush MUST reject with 'expired'
    const dig = await call('POST', `/v1/wire/dig/${mark.id}`, spy.token, {});
    assert.equal(dig.code, 200);
    assert.equal(dig.body.found, true);
    const sid = dig.body.id;
    assert.equal((await call('POST', `/v1/secrets/${sid}/extort`, spy.token, { demand: 15_000 })).code, 200);
    await pool.query("UPDATE secrets SET extort_deadline = now() - interval '2 hours' WHERE id=$1", [sid]);
    const payExp = await call('POST', `/v1/secrets/${sid}/pay`, mark.token, {});
    assert.equal(payExp.code, 400);
    assert.equal(payExp.body.error, 'expired', 'D5-013: payHush rejects expired extort_deadline');
    assert.equal((await call('GET', '/v1/secrets', mark.token)).body.onMe.length, 0, 'D5-013: expired demand hidden from onMe');

    // D5-014: Solitary confinement (inHole) blocks Wire and Secrets actions
    await pool.query("UPDATE characters SET jail_until = now() + interval '1 hour', hole_until = now() + interval '30 minutes' WHERE id=$1", [spy.id]);
    assert.equal((await call('POST', `/v1/wire/tap/${mark.id}`, spy.token, {})).body.error, 'hole');
    assert.equal((await call('POST', '/v1/wire/sweep', spy.token, {})).body.error, 'hole');
    assert.equal((await call('POST', '/v1/wire/disinfo', spy.token, {})).body.error, 'hole');
    assert.equal((await call('POST', `/v1/wire/informant/${mark.id}`, spy.token, {})).body.error, 'hole');
    assert.equal((await call('POST', '/v1/wire/trace', spy.token, {})).body.error, 'hole');
    assert.equal((await call('POST', `/v1/wire/dossier/${mark.id}`, spy.token, {})).body.error, 'hole');
    assert.equal((await call('POST', `/v1/wire/dig/${mark.id}`, spy.token, {})).body.error, 'hole');
    assert.equal((await call('POST', `/v1/secrets/${sid}/extort`, spy.token, { demand: 15_000 })).body.error, 'hole');
    assert.equal((await call('POST', `/v1/secrets/${sid}/expose`, spy.token, {})).body.error, 'hole');
    assert.equal((await call('POST', `/v1/secrets/${sid}/sell`, spy.token, {})).body.error, 'hole');
  }

  // ── D5-015: Soldier actor state gates (inHole / hospitalized) ──
  {
    const cmdr = await mk('G5 Commander');
    await grantCash(cmdr.id, 200_000);
    const hired = await call('POST', '/v1/soldiers/hire', cmdr.token, {});
    assert.equal(hired.code, 200);
    const soldId = hired.body.id;

    await pool.query("UPDATE characters SET jail_until = now() + interval '1 hour', hole_until = now() + interval '30 minutes', hosp_until = now() + interval '30 minutes' WHERE id=$1", [cmdr.id]);
    assert.equal((await call('POST', '/v1/soldiers/hire', cmdr.token, {})).body.error, 'hole', 'D5-015: hireSoldier blocked in hole');
    assert.equal((await call('POST', `/v1/soldiers/${soldId}/assign`, cmdr.token, { duty: 'guard' })).body.error, 'hole', 'D5-015: assignSoldier blocked in hole');
    assert.equal((await call('POST', '/v1/soldiers/unassign', cmdr.token, { duty: 'guard' })).body.error, 'hole', 'D5-015: unassignSoldier blocked in hole');
    assert.equal((await call('DELETE', `/v1/soldiers/${soldId}`, cmdr.token)).body.error, 'hole', 'D5-015: dismissSoldier blocked in hole');

    await pool.query('UPDATE characters SET jail_until=NULL, hole_until=NULL WHERE id=$1', [cmdr.id]);
    assert.equal((await call('POST', '/v1/soldiers/hire', cmdr.token, {})).body.error, 'hosp', 'D5-015: hireSoldier blocked while hospitalized');
    assert.equal((await call('POST', `/v1/soldiers/${soldId}/assign`, cmdr.token, { duty: 'guard' })).body.error, 'hosp', 'D5-015: assignSoldier blocked while hospitalized');
    assert.equal((await call('POST', '/v1/soldiers/unassign', cmdr.token, { duty: 'guard' })).body.error, 'hosp', 'D5-015: unassignSoldier blocked while hospitalized');
    assert.equal((await call('DELETE', `/v1/soldiers/${soldId}`, cmdr.token)).body.error, 'hosp', 'D5-015: dismissSoldier blocked while hospitalized');
  }

  // ── D5-016: Systemic missing hosp/witpro/safe/inHole gates across Defense, Contracts, Law, Wire Rig ──
  {
    const actor = await mk('G5 StateActor');
    const bg = await mk('G5 StateGuard');
    const mark = await mk('G5 StateMark');
    await grantCash(actor.id, 300_000);
    await pool.query('UPDATE characters SET respect=$2 WHERE id=$1', [mark.id, lvlRespect(10)]);
    assert.equal((await call('POST', '/v1/bodyguard/offer', bg.token, { price: 15_000 })).code, 200);
    // Post a bounty on mark before hospitalizing so we can test cancelBounty in hole
    assert.equal((await call('POST', `/v1/streets/${mark.id}/bounty`, actor.token, { amount: 1000, kind: 'kill' })).code, 200);

    // Hospitalized blocks safehouse, bodyguard hire, postBounty, buyoutContract, postSabotageContract, enterWitpro, craftWireBypassRig
    await pool.query('UPDATE account_persistent SET rat=true WHERE account_id=$1', [actor.accountId]);
    await pool.query("UPDATE characters SET hosp_until = now() + interval '1 hour' WHERE id=$1", [actor.id]);
    assert.equal((await call('POST', '/v1/safehouse', actor.token, {})).body.error, 'hosp', 'D5-016: enterSafehouse rejects hosp');
    assert.equal((await call('POST', `/v1/bodyguard/hire/${bg.id}`, actor.token, {})).body.error, 'hosp', 'D5-016: hireBodyguard rejects hosp');
    assert.equal((await call('POST', `/v1/streets/${mark.id}/bounty`, actor.token, { amount: 1000, kind: 'kill' })).body.error, 'hosp', 'D5-016: postBounty rejects hosp');
    assert.equal((await call('POST', '/v1/contracts/kill/buyout', actor.token, {})).body.error, 'hosp', 'D5-016: buyoutContract rejects hosp');
    assert.equal((await call('POST', '/v1/contracts/sabotage', actor.token, { targetKind: 'front', targetId: 'x', reward: 30_000 })).body.error, 'hosp', 'D5-016: postSabotageContract rejects hosp');
    assert.equal((await call('POST', '/v1/law/witpro', actor.token, {})).body.error, 'hosp', 'D5-016: enterWitpro rejects hosp');
    assert.equal((await call('POST', '/v1/wire/rig', actor.token, {})).body.error, 'hosp', 'D5-016: craftWireBypassRig rejects hosp');

    // Cannot stack safehouse + witpro in either order
    await pool.query("UPDATE characters SET hosp_until=NULL, safe_until = now() + interval '1 hour' WHERE id=$1", [actor.id]);
    assert.equal((await call('POST', '/v1/law/witpro', actor.token, {})).body.error, 'safe', 'D5-016: enterWitpro rejects safeHoused');
    assert.equal((await call('POST', '/v1/wire/rig', actor.token, {})).body.error, 'safe', 'D5-016: craftWireBypassRig rejects safeHoused');
    await pool.query('UPDATE characters SET safe_until=NULL WHERE id=$1', [actor.id]);
    assert.equal((await call('POST', '/v1/law/witpro', actor.token, {})).code, 200);
    assert.equal((await call('POST', '/v1/safehouse', actor.token, {})).body.error, 'witpro', 'D5-016: enterSafehouse rejects witproActive');
    assert.equal((await call('POST', '/v1/wire/rig', actor.token, {})).body.error, 'witpro', 'D5-016: craftWireBypassRig rejects witproActive');

    // cancelBounty blocked in solitary (inHole)
    await pool.query("UPDATE characters SET witpro_until=NULL, jail_until = now() + interval '1 hour', hole_until = now() + interval '30 minutes' WHERE id=$1", [actor.id]);
    assert.equal((await call('POST', `/v1/contracts/${mark.id}/kill/cancel`, actor.token, {})).body.error, 'hole', 'D5-016: cancelBounty blocked in solitary');
  }

  // ── D5-017 & D5-023 (crew sabotage + HOUSE buyout intact): Duels & Crew Sabotage ──
  {
    const cA = await mk('G5 CrewA');
    const cB = await mk('G5 CrewB');
    await grantCash(cA.id, 300_000);
    await grantCash(cB.id, 300_000);
    await pool.query('UPDATE characters SET respect=$2 WHERE id=$1', [cA.id, lvlRespect(12)]);
    await pool.query('UPDATE characters SET respect=$2 WHERE id=$1', [cB.id, lvlRespect(12)]);
    assert.equal((await call('POST', '/v1/crew', cA.token, { name: 'G5 CrewTest' })).code, 200);
    assert.equal((await call('POST', '/v1/crew/invite', cA.token, { name: cB.name })).code, 200);
    const crewId = (await call('GET', '/v1/crew', cA.token)).body.crew.id;
    assert.equal((await call('POST', `/v1/crew/accept/${crewId}`, cB.token, {})).code, 200);

    // D5-017: jailed/hosp cannot list or change style; unavailable players excluded from duelBoard
    await pool.query("UPDATE characters SET jail_until = now() + interval '30 minutes' WHERE id=$1", [cB.id]);
    assert.equal((await call('POST', '/v1/duels/list', cB.token, { limit: 10_000 })).body.error, 'jailed', 'D5-017: listDuel blocks jailed');
    assert.equal((await call('POST', '/v1/duels/style', cB.token, { style: 'brawler' })).body.error, 'jailed', 'D5-017: pickStyle blocks jailed');
    await pool.query("UPDATE characters SET jail_until=NULL, hosp_until = now() + interval '30 minutes' WHERE id=$1", [cB.id]);
    assert.equal((await call('POST', '/v1/duels/list', cB.token, { limit: 10_000 })).body.error, 'hosp', 'D5-017: listDuel blocks hospitalized');
    await pool.query('UPDATE characters SET hosp_until=NULL WHERE id=$1', [cB.id]);

    assert.equal((await call('POST', '/v1/duels/list', cB.token, { limit: 10_000 })).code, 200);
    // Jailed player who was already listed is flagged unavailable on duelBoard
    await pool.query("UPDATE characters SET jail_until = now() + interval '30 minutes' WHERE id=$1", [cB.id]);
    const jailedDuelRow = (await call('GET', '/v1/duels', cA.token)).body.duelists.find((d) => d.id === cB.id);
    assert.equal(jailedDuelRow?.available, false, 'D5-017: jailed duelist flagged unavailable on duelBoard');
    assert.equal(jailedDuelRow?.unavailableReason, 'jailed');
    await pool.query('UPDATE characters SET jail_until=NULL WHERE id=$1', [cB.id]);

    // Same-crew duel rejected with 'crew'
    assert.equal((await call('POST', `/v1/duels/${cB.id}`, cA.token, { amount: 1000 })).body.error, 'crew', 'D5-017: same-crew duel blocked');

    // D5-023: Crewmate sabotage contract rejected with 'crew'
    assert.equal((await call('POST', '/v1/business/newsstand/buy', cB.token, {})).code, 200);
    const bBiz = (await call('GET', '/v1/business', cB.token)).body.businesses[0];
    const sabCrew = await call('POST', '/v1/contracts/sabotage', cA.token, { targetKind: 'front', targetId: bBiz.id, reward: 30_000 });
    assert.equal(sabCrew.body.error, 'crew', 'D5-023: sabotage contract against crewmate front blocked');

    // D5-023: HOUSE bounty buyout remains intact (explicitly preserved per contracts.ts:624-628)
    await pool.query("INSERT INTO bounties (target_character, kind, amount, posted_by) VALUES ($1,'kill',5000,'HOUSE')", [cA.id]);
    await pool.query("INSERT INTO bounty_contributors (target_character, kind, contributor, amount, funder_gang) VALUES ($1,'kill','HOUSE',5000,false)", [cA.id]);
    await pool.query("INSERT INTO transactions (id, currency, amount, reason, counterparty) VALUES ($1,'cash',-5000,'bounty:wanted',$2)", [crypto.randomUUID(), cA.id]);
    await pool.query('UPDATE street_tax SET pool = pool + 5000 WHERE id=1');
    const houseBuyout = await call('POST', '/v1/contracts/kill/buyout', cA.token, {});
    assert.equal(houseBuyout.code, 200, `D5-023: HOUSE bounty buyout stays intact: ${JSON.stringify(houseBuyout.body)}`);
    assert.equal(houseBuyout.body.op, 'contract_buyout');
  }

  // ── D5-019 & D5-020: Co-op prison breakout pruning on bribe/bust/expiry & hospitalized inmate yard gates ──
  {
    const ld = await mk('G5 BreakLead');
    const m1 = await mk('G5 BreakM1');
    const m2 = await mk('G5 BreakM2');
    const outside = await mk('G5 Buster');
    await grantCash(ld.id, 300_000);
    await grantCash(m1.id, 300_000);
    await grantCash(m2.id, 300_000);
    await pool.query("UPDATE characters SET jail_until = now() + interval '10 minutes', energy=200 WHERE id=$1", [ld.id]);
    await pool.query("UPDATE characters SET jail_until = now() + interval '2 minutes', energy=200 WHERE id=$1", [m1.id]);
    await pool.query("UPDATE characters SET jail_until = now() + interval '10 minutes', energy=200 WHERE id=$1", [m2.id]);

    // D5-020: Hospitalized inmate blocked across all yard actions
    await pool.query("UPDATE characters SET hosp_until = now() + interval '10 minutes' WHERE id=$1", [ld.id]);
    assert.equal((await call('POST', '/v1/pen/work', ld.token, {})).body.error, 'hosp_self', 'D5-020: workYard blocks hosp');
    assert.equal((await call('POST', '/v1/pen/buy/shiv', ld.token, {})).body.error, 'hosp_self', 'D5-020: buyContraband blocks hosp');
    assert.equal((await call('POST', '/v1/pen/protection', ld.token, {})).body.error, 'hosp_self', 'D5-020: payProtection blocks hosp');
    assert.equal((await call('POST', '/v1/pen/bribe', ld.token, {})).body.error, 'hosp_self', 'D5-020: bribeGuard blocks hosp');
    assert.equal((await call('POST', '/v1/pen/cards', ld.token, {})).body.error, 'hosp_self', 'D5-020: yardCards blocks hosp');
    assert.equal((await call('POST', '/v1/pen/talk', ld.token, {})).body.error, 'hosp_self', 'D5-020: yardTalk blocks hosp');
    await pool.query('UPDATE characters SET hosp_until=NULL WHERE id=$1', [ld.id]);

    // D5-019: Plan break with ld, m1, m2; m1 bribes out -> pruned automatically -> break executes with crew=2
    assert.equal((await call('POST', '/v1/pen/buy/cutkit', ld.token, {})).code, 200);
    const plan = await call('POST', '/v1/pen/break/plan', ld.token, {});
    assert.equal(plan.code, 200);
    const bid = plan.body.id;
    assert.equal((await call('POST', `/v1/pen/break/${bid}/join`, m1.token, {})).code, 200);
    assert.equal((await call('POST', `/v1/pen/break/${bid}/join`, m2.token, {})).code, 200);

    // m1 bribes out full sentence -> automatically detached from pen_break_members
    assert.equal((await call('POST', '/v1/pen/bribe', m1.token, {})).code, 200);
    const stillAttached = (await pool.query('SELECT 1 FROM pen_break_members WHERE break_id=$1 AND character_id=$2', [bid, m1.id])).rows.length;
    assert.equal(stillAttached, 0, 'D5-019: bribeGuard prunes freed inmate from pen_break_members');

    // Execute break succeeds with remaining 2 jailed members (no 400 crew_free wedge!)
    process.env.PEN_BREAK_P = '1';
    const go = await call('POST', `/v1/pen/break/${bid}/go`, ld.token, {});
    delete process.env.PEN_BREAK_P;
    assert.equal(go.code, 200, `D5-019: executeBreak succeeds after member bribed out: ${JSON.stringify(go.body)}`);
    assert.equal(go.body.escaped, true);
    assert.equal(go.body.crew, 2);

    // Also test natural sentence expiry pruning inside executeBreak
    const m3 = await mk('G5 BreakM3');
    await pool.query("UPDATE characters SET jail_until = now() + interval '10 minutes', energy=200 WHERE id=$1", [ld.id]);
    await pool.query("UPDATE characters SET jail_until = now() + interval '10 minutes', energy=200 WHERE id=$1", [m2.id]);
    await pool.query("UPDATE characters SET jail_until = now() + interval '10 minutes', energy=200 WHERE id=$1", [m3.id]);
    assert.equal((await call('POST', '/v1/pen/buy/cutkit', ld.token, {})).code, 200);
    const bid2 = (await call('POST', '/v1/pen/break/plan', ld.token, {})).body.id;
    assert.equal((await call('POST', `/v1/pen/break/${bid2}/join`, m2.token, {})).code, 200);
    assert.equal((await call('POST', `/v1/pen/break/${bid2}/join`, m3.token, {})).code, 200);
    await pool.query('UPDATE characters SET jail_until = NULL WHERE id=$1', [m2.id]); // natural release
    process.env.PEN_BREAK_P = '1';
    const go2 = await call('POST', `/v1/pen/break/${bid2}/go`, ld.token, {});
    delete process.env.PEN_BREAK_P;
    assert.equal(go2.code, 200, `D5-019: executeBreak prunes naturally released member: ${JSON.stringify(go2.body)}`);
    assert.equal(go2.body.crew, 2);
    // Also test bust-out pruning via POST /v1/streets/:id/bust
    const m4 = await mk('G5 BreakM4');
    await grantCash(ld.id, 50_000);
    await pool.query("UPDATE characters SET jail_until = now() + interval '10 minutes', energy=200 WHERE id=$1", [ld.id]);
    await pool.query("UPDATE characters SET jail_until = now() + interval '10 minutes', energy=200 WHERE id=$1", [m3.id]);
    await pool.query("UPDATE characters SET jail_until = now() + interval '10 minutes', energy=200 WHERE id=$1", [m4.id]);
    await know(outside, m4);
    assert.equal((await call('POST', '/v1/pen/buy/cutkit', ld.token, {})).code, 200);
    const bid3 = (await call('POST', '/v1/pen/break/plan', ld.token, {})).body.id;
    assert.equal((await call('POST', `/v1/pen/break/${bid3}/join`, m3.token, {})).code, 200);
    assert.equal((await call('POST', `/v1/pen/break/${bid3}/join`, m4.token, {})).code, 200);
    const origRand2 = Math.random;
    try {
      Math.random = () => 0;
      const busted = await call('POST', `/v1/streets/${m4.id}/bust`, outside.token, {});
      assert.equal(busted.code, 200, JSON.stringify(busted.body));
      assert.equal(busted.body.success, true);
    } finally {
      Math.random = origRand2;
    }
    const stillAttachedBust = (await pool.query('SELECT 1 FROM pen_break_members WHERE break_id=$1 AND character_id=$2', [bid3, m4.id])).rows.length;
    assert.equal(stillAttachedBust, 0, 'D5-019: bust prunes freed inmate from pen_break_members');
    process.env.PEN_BREAK_P = '1';
    const go3 = await call('POST', `/v1/pen/break/${bid3}/go`, ld.token, {});
    delete process.env.PEN_BREAK_P;
    assert.equal(go3.code, 200, `D5-019: executeBreak succeeds after member busted out: ${JSON.stringify(go3.body)}`);
    assert.equal(go3.body.crew, 2);
  }

  // ── D5-022: Phone DM rejects solitary confinement (inHole) and NPC targets ──
  {
    const inmate = await mk('G5 HoleCaller');
    const friend = await mk('G5 Friend');
    const npc = await mk('G5 StreetNpc');
    await pool.query('UPDATE characters SET is_npc=true WHERE id=$1', [npc.id]);
    await pool.query("INSERT INTO contacts (owner_account, contact_account, how) VALUES ($1,$2,'met') ON CONFLICT DO NOTHING", [inmate.accountId, friend.accountId]);
    await pool.query("INSERT INTO contacts (owner_account, contact_account, how) VALUES ($1,$2,'met') ON CONFLICT DO NOTHING", [inmate.accountId, npc.accountId]);

    assert.equal((await call('POST', `/v1/phone/dm/${npc.id}`, inmate.token, { text: 'hey npc' })).body.error, 'npc', 'D5-022: sendDm rejects NPC targets');
    await pool.query("UPDATE characters SET jail_until = now() + interval '1 hour', hole_until = now() + interval '30 minutes' WHERE id=$1", [inmate.id]);
    assert.equal((await call('POST', `/v1/phone/dm/${friend.id}`, inmate.token, { text: 'from the hole' })).body.error, 'hole', 'D5-022: sendDm rejects solitary inmate');
  }

  // ── §10.4 FULL LEDGER INVARIANTS (ZERO DRIFT) ──
  const inv = await runLedgerInvariants(pool, { alert: false });
  const failed = inv.checks.filter((c) => !c.ok);
  assert.deepEqual(failed, [], `§10.4 ledger invariants drifted: ${JSON.stringify(failed)}`);
  console.log(`✅ audit-fix-g5: all 20 G5 fixes verified and all ${inv.checks.length} §10.4 invariants passed with 0 drift`);
} finally {
  await app.close();
}
