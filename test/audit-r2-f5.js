// Round 2 Audit Remediation Regression Suite — Fixer F5
// Covers: R2-H1-015, R2-H1-016, R2-H1-020, R2-H3-008, R2-H3-009, R2-H3-012,
//         R2-H4-005, R2-H4-006, R2-H4-008, R2-H4-013, R2-H5-006, R2-H5-012,
//         R2-H5-014, R2-H5-015, R2-H6-005 (bodyguard), R2-H6-010 (stealCar),
//         R2-H6-011 (secrets/law), plus §10.4 zero-drift invariants.
process.env.MOD_KEY = 'test-mod-key';
process.env.RATE_LIMIT = 'off';
process.env.SEARCH_MS = '0';
process.env.SHOOT_CD_MS = '0';
process.env.BLEED_OUT_MS = '90000';
process.env.DUEL_CD_MS = '0';
process.env.DUEL_STYLE_CD_MS = '0';
process.env.PEN_YARD_EVENT = 'quiet';
process.env.SEASON_MOD = 'dead_quiet';

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { buildServer } from './server-fixture.js';
import { runLedgerInvariants } from '../src/invariants.ts';
import { recordPlayerIntel } from '../src/playerintel.ts';
import { dayOf, PACING, LAW } from '../src/rules.ts';
import { dailyCaperSeedOf } from '../src/caper.ts';
import { grantMaterial, mintItem, transferMaterial } from '../src/items.ts';
import { activeHomePrepBuffOf, completeWorldGraphOperation, sweepStaleWorldGraphOperations } from '../src/worldgraph.ts';
import { maxBodyguardPriceOf, MAX_BODYGUARD_PRICE } from '../src/social/defense.ts';
import { refundTargetedSabotage } from '../src/social/contracts.ts';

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

const seedGang = async (boss, name, tag) => {
  await grantCash(boss.id, 100_000);
  await pool.query('UPDATE characters SET respect = GREATEST(respect, 2500) WHERE id=$1', [boss.id]);
  const r = await call('POST', '/v1/gangs', boss.token, { name, tag });
  assert.equal(r.code, 200, JSON.stringify(r.body));
  return r.body.gangId || r.body.gang?.id || r.body.id;
};

// ════════════════════════════════════════════════════════════════════════════
// 1. R2-H1-015: pen.smuggleCutkit lockdown/toss, hosp/witpro, cooldown & cap
// ════════════════════════════════════════════════════════════════════════════
{
  const helper = await mk('F5 SmugHelper');
  const inmate = await mk('F5 SmugInmate');
  const gid = await seedGang(helper, 'SmuggleFam', 'SMG');
  assert.equal((await call('POST', `/v1/gangs/${gid}/join`, inmate.token, {})).code, 200);
  await grantCash(helper.id, 20_000);
  await grantMaterial(pool, { scope: 'account', id: helper.accountId }, 'mat:wire', 5);
  await pool.query("UPDATE characters SET retainer_until = now() + interval '1 hour' WHERE id=$1", [helper.id]);
  await pool.query("UPDATE characters SET jail_until = now() + interval '5 minutes' WHERE id=$1", [inmate.id]);

  // Block during toss & lockdown
  process.env.PEN_YARD_EVENT = 'toss';
  const rToss = await call('POST', `/v1/pen/smuggle/${inmate.id}`, helper.token, {});
  assert.equal(rToss.code, 400);
  assert.equal(rToss.body.error, 'toss', 'smuggleCutkit blocked during Cell Toss');

  process.env.PEN_YARD_EVENT = 'lockdown';
  const rLock = await call('POST', `/v1/pen/smuggle/${inmate.id}`, helper.token, {});
  assert.equal(rLock.code, 400);
  assert.equal(rLock.body.error, 'lockdown', 'smuggleCutkit blocked during Lockdown');
  process.env.PEN_YARD_EVENT = 'quiet';

  // Block hospitalized & witpro inmates
  await pool.query("UPDATE characters SET hosp_until = now() + interval '10 minutes' WHERE id=$1", [inmate.id]);
  const rHosp = await call('POST', `/v1/pen/smuggle/${inmate.id}`, helper.token, {});
  assert.equal(rHosp.code, 400);
  assert.equal(rHosp.body.error, 'hosp', 'smuggleCutkit rejects hospitalized inmate');
  await pool.query('UPDATE characters SET hosp_until = NULL WHERE id=$1', [inmate.id]);

  await pool.query("UPDATE characters SET witpro_until = now() + interval '10 minutes' WHERE id=$1", [inmate.id]);
  const rWit = await call('POST', `/v1/pen/smuggle/${inmate.id}`, helper.token, {});
  assert.equal(rWit.code, 400);
  assert.equal(rWit.body.error, 'witpro', 'smuggleCutkit rejects witpro inmate');
  await pool.query('UPDATE characters SET witpro_until = NULL WHERE id=$1', [inmate.id]);

  // First valid drop succeeds with lawyer 60s trim
  const r1 = await call('POST', `/v1/pen/smuggle/${inmate.id}`, helper.token, {});
  assert.equal(r1.code, 200, JSON.stringify(r1.body));
  assert.equal(r1.body.cost, 750);
  assert.equal(r1.body.legalCutSeconds, 60);

  // Immediate chained drop rejected by cooldown
  const r2 = await call('POST', `/v1/pen/smuggle/${inmate.id}`, helper.token, {});
  assert.equal(r2.code, 400);
  assert.equal(r2.body.error, 'cooldown', 'smuggleCutkit enforces cooldown against chained jailbreak');

  // Even after cooldown expires on the SAME sentence, lawyer 60s trim does not repeat
  const cdRow = (await pool.query('SELECT props FROM telemetry WHERE id=$1', [`pen_smuggle_cd:${inmate.id}`])).rows[0];
  const cdProps = JSON.parse(String(cdRow.props));
  cdProps.until = Date.now() - 1000;
  await pool.query('UPDATE telemetry SET props=$2 WHERE id=$1', [`pen_smuggle_cd:${inmate.id}`, JSON.stringify(cdProps)]);
  const r3 = await call('POST', `/v1/pen/smuggle/${inmate.id}`, helper.token, {});
  assert.equal(r3.code, 200, JSON.stringify(r3.body));
  assert.equal(r3.body.legalCutSeconds, 0, 'lawyer 60s trim capped to once per sentence');

  // Third drop hits cutkit stack cap (max 2)
  const cdRow2 = (await pool.query('SELECT props FROM telemetry WHERE id=$1', [`pen_smuggle_cd:${inmate.id}`])).rows[0];
  const cdProps2 = JSON.parse(String(cdRow2.props));
  cdProps2.until = Date.now() - 1000;
  await pool.query('UPDATE telemetry SET props=$2 WHERE id=$1', [`pen_smuggle_cd:${inmate.id}`, JSON.stringify(cdProps2)]);
  const r4 = await call('POST', `/v1/pen/smuggle/${inmate.id}`, helper.token, {});
  assert.equal(r4.code, 400);
  assert.equal(r4.body.error, 'max_cutkit', 'cutkit stacking capped at 2');
  console.log('✓ R2-H1-015 smuggleCutkit guards, cooldown & caps');
}

// ════════════════════════════════════════════════════════════════════════════
// 2. R2-H1-016: city_home_prep_buffs cleared on deed sale + snapshot + MAX level
// ════════════════════════════════════════════════════════════════════════════
{
  const seller = await mk('F5 DeedSeller');
  const guest = await mk('F5 DeedGuest');
  const buyer = await mk('F5 DeedBuyer');
  await pool.query("UPDATE characters SET loc='docks', respect=5000 WHERE id IN ($1,$2,$3)", [seller.id, guest.id, buyer.id]);
  await grantCash(buyer.id, 300_000);

  const authTok = crypto.randomUUID();
  const streetName = 'F5 Harbor Lane';
  const streetLc = streetName.toLowerCase();
  await pool.query(
    `INSERT INTO street_deeds (account_id, name, name_lc, district, corner_at, home_authority_token)
     VALUES ($1, $2, $3, 'docks', now(), $4)`,
    [seller.accountId, streetName, streetLc, authTok],
  );
  // Activate room, invite guest, host & solve at Lv0
  assert.equal((await call('POST', '/v1/city/home/activate', seller.token, { homeKey: streetLc, furnishings: ['cipher_desk', 'map_table'] })).code, 200);
  const invRes = await call('POST', '/v1/city/home/invitations', seller.token, { homeKey: streetLc, guestCharacterId: guest.id });
  assert.equal(invRes.code, 200, JSON.stringify(invRes.body));
  const invId = invRes.body.invitation?.id || invRes.body.id;
  assert.equal((await call('POST', `/v1/city/home/invitations/${invId}/respond`, guest.token, { accept: true })).code, 200);
  const hostRes = await call('POST', '/v1/city/home/host', seller.token, { homeKey: streetLc, puzzleId: 'evening-notebook' });
  assert.equal(hostRes.code, 200, JSON.stringify(hostRes.body));
  const actId = hostRes.body.activity?.id || hostRes.body.activityId;
  const solveRes = await call('POST', `/v1/city/home/activities/${actId}/solve`, guest.token, { answer: 'cipher_desk' });
  assert.equal(solveRes.code, 200, JSON.stringify(solveRes.body));

  const beforeSale = await activeHomePrepBuffOf(pool, guest.id, guest.accountId);
  assert.equal(beforeSale.active, true);
  assert.equal(beforeSale.deedBuildingLevel, 0);
  assert.equal(beforeSale.crimeOddsBonus, 0.05);

  // Even if seller installs Lv1 and Lv5 upgrades AFTER guest solved, guest's snapshotted buff stays Lv0
  await pool.query(
    `INSERT INTO deed_upgrades (deed_name, level, bonus_bps, cost_omr, account_id, effective_from_day)
     VALUES ($1, 1, 500, 100, $2, $3), ($1, 5, 2500, 500, $2, $3)`,
    [streetName, seller.accountId, dayOf()],
  );
  const afterSameOwnerUpgrade = await activeHomePrepBuffOf(pool, guest.id, guest.accountId);
  assert.equal(afterSameOwnerUpgrade.deedBuildingLevel, 0, 'snapshotted buff does not retroactively inherit post-solve upgrade');

  // A fresh direct buff row without snapshot picks deterministic MAX(level)=5 (not arbitrary LIMIT 1 = 1)
  await pool.query('DELETE FROM telemetry WHERE id=$1', [`home_prep_snap:${guest.id}:${actId}`]);
  const multiLevelBuff = await activeHomePrepBuffOf(pool, guest.id, guest.accountId);
  assert.equal(multiLevelBuff.active, true);
  assert.equal(multiLevelBuff.deedBuildingLevel, 5, 'multi-level deed_upgrades resolves deterministic MAX(level)=5');
  assert.equal(multiLevelBuff.deedPrepBonus, 0.025);

  // Seller lists & Buyer buys deed -> old guest's city_home_prep_buffs is deleted and authority token mismatch blocks it
  assert.equal((await call('POST', '/v1/deeds/list', seller.token, { price: 100_000 })).code, 200);
  const buyRes = await call('POST', `/v1/deeds/buy/${seller.id}`, buyer.token, {});
  assert.equal(buyRes.code, 200, JSON.stringify(buyRes.body));

  const buffRowsAfterSale = (await pool.query('SELECT * FROM city_home_prep_buffs WHERE character_id=$1', [guest.id])).rows;
  assert.equal(buffRowsAfterSale.length, 0, 'buyDeed deletes old city_home_prep_buffs');
  const afterSale = await activeHomePrepBuffOf(pool, guest.id, guest.accountId);
  assert.equal(afterSale.active, false, 'old guest retains no active home prep buff after deed sale');
  assert.equal(afterSale.deedBuildingLevel, 0);

  // Even if a stale buff row is manually re-inserted pointing at seller's old activity, authority_token JOIN rejects it
  await pool.query(
    `INSERT INTO city_home_prep_buffs (character_id, activity_id, puzzle_id, expires_at)
     VALUES ($1, $2, 'evening-notebook', now() + interval '2 hours')`,
    [guest.id, actId],
  );
  const staleCheck = await activeHomePrepBuffOf(pool, guest.id, guest.accountId);
  assert.equal(staleCheck.active, false, 'authority_token JOIN blocks stale buff rows post-sale');
  await pool.query('DELETE FROM city_home_prep_buffs WHERE character_id=$1', [guest.id]);
  console.log('✓ R2-H1-016 home prep buffs invalidated on deed sale, snapshotted, and deterministic MAX level');
}

// ════════════════════════════════════════════════════════════════════════════
// 3. R2-H1-020 & R2-H3-012: Daily Caper old-seed gating + Gen-2 heir binding
// ════════════════════════════════════════════════════════════════════════════
{
  const runner = await mk('F5 CaperRunner');
  const ghostOwner = await mk('F5 OldGhost');
  const oldDay = dayOf() - 10;
  const oldSeed = dailyCaperSeedOf(oldDay);
  // Seed a weak 10-pt ghost on the 10-day-old seed
  await pool.query(
    `INSERT INTO daily_caper_runs
       (id, day, seed_code, account_id, character_id, character_name, is_agent, status, stop_index, score, heat, nerve_left, finished_at)
     VALUES ($1, $2, $3, $4, $5, $6, false, 'completed', 2, 10, 10, 3, now() - interval '10 days')`,
    [crypto.randomUUID(), oldDay, oldSeed, ghostOwner.accountId, ghostOwner.id, ghostOwner.name],
  );

  // Play the 10-day-old seed and cash out after 2 stops
  const startOld = await call('POST', '/v1/caper/start', runner.token, { seedCode: oldSeed });
  assert.equal(startOld.code, 200, JSON.stringify(startOld.body));
  let run = startOld.body.run;
  let oldSummary = null;
  for (let i = 0; i < 3 && run.status === 'active'; i++) {
    if (run.pendingDraft?.length) {
      const pk = await call('POST', '/v1/caper/perk', runner.token, { runId: run.id, perkId: run.pendingDraft[0].id });
      assert.equal(pk.code, 200, JSON.stringify(pk.body));
      run = pk.body.run;
    }
    if (run.stopIndex >= 2) {
      const co = await call('POST', '/v1/caper/cashout', runner.token, { runId: run.id });
      assert.equal(co.code, 200, JSON.stringify(co.body));
      oldSummary = co.body.summary;
      run = co.body.run;
      break;
    }
    const pl = await call('POST', '/v1/caper/play', runner.token, { runId: run.id, play: 'quiet' });
    assert.equal(pl.code, 200, JSON.stringify(pl.body));
    run = pl.body.run;
    if (pl.body.summary) oldSummary = pl.body.summary;
  }
  assert.ok(oldSummary, 'old-seed run finalized');
  assert.equal(oldSummary.practiceReplay, true, 'old seed marked as practiceReplay');
  assert.equal(oldSummary.respectGained, 0, 'old seed awards 0 respect');
  assert.equal(oldSummary.ghostBusterPrestige, 0, 'old seed awards 0 Ghost-Buster prestige');
  assert.equal(oldSummary.caperStreak, 0, 'old seed does not advance caper_streak');
  assert.equal(oldSummary.handoff.materialsDropped.length, 0, 'old seed drops 0 materials');

  const todayBoard = await call('GET', '/v1/caper', runner.token);
  assert.equal(todayBoard.code, 200);
  assert.equal(todayBoard.body.profile.playedToday, false, 'old seed does not mark playedToday');
  assert.equal(todayBoard.body.profile.streak, 0, 'old seed keeps streak at 0');
  assert.equal(todayBoard.body.ghostBusterClaimed, false, 'old seed does not claim daily_caper_ghost');

  // R2-H3-012: Gen-1 starts today's Caper, clears 2 stops, dies -> Gen-2 heir CANNOT play/perk/cashout Gen-1's run
  const gen1 = await mk('F5 CaperGen1');
  const s1 = await call('POST', '/v1/caper/start', gen1.token, {});
  assert.equal(s1.code, 200, JSON.stringify(s1.body));
  let g1Run = s1.body.run;
  for (let i = 0; i < 2 && g1Run.status === 'active'; i++) {
    const pl = await call('POST', '/v1/caper/play', gen1.token, { runId: g1Run.id, play: 'quiet' });
    assert.equal(pl.code, 200, JSON.stringify(pl.body));
    g1Run = pl.body.run;
    if (g1Run.status === 'active' && g1Run.pendingDraft?.length) {
      const pk = await call('POST', '/v1/caper/perk', gen1.token, { runId: g1Run.id, perkId: g1Run.pendingDraft[0].id });
      assert.equal(pk.code, 200, JSON.stringify(pk.body));
      g1Run = pk.body.run;
    }
  }
  assert.equal(g1Run.status, 'active');

  // Kill Gen-1 in SQL & spawn Gen-2 heir on same account
  await pool.query('UPDATE characters SET alive=false WHERE id=$1', [gen1.id]);
  const gen2Create = await call('POST', '/v1/character', gen1.token, { name: 'F5 CaperGen2' });
  assert.equal(gen2Create.code, 200, JSON.stringify(gen2Create.body));

  const g2Board = await call('GET', '/v1/caper', gen1.token);
  assert.equal(g2Board.code, 200);
  assert.equal(g2Board.body.activeRun, null, 'Gen-2 does not inherit Gen-1 activeRun on board');

  const g2CashoutExplicit = await call('POST', '/v1/caper/cashout', gen1.token, { runId: g1Run.id });
  assert.equal(g2CashoutExplicit.code, 400);
  assert.equal(g2CashoutExplicit.body.error, 'no_caper', 'Gen-2 cannot cash out Gen-1 runId');

  const g2CashoutImplicit = await call('POST', '/v1/caper/cashout', gen1.token, {});
  assert.equal(g2CashoutImplicit.code, 400);
  assert.equal(g2CashoutImplicit.body.error, 'no_caper', 'Gen-2 cannot implicitly cash out Gen-1 run');

  const g2Play = await call('POST', '/v1/caper/play', gen1.token, { runId: g1Run.id, play: 'quiet' });
  assert.equal(g2Play.code, 400);
  assert.equal(g2Play.body.error, 'no_caper', 'Gen-2 cannot play Gen-1 run');

  // Gen-2 can start its own fresh run (resumed=false)
  const g2Start = await call('POST', '/v1/caper/start', gen1.token, {});
  assert.equal(g2Start.code, 200, JSON.stringify(g2Start.body));
  assert.equal(g2Start.body.resumed, false, 'Gen-2 starts fresh run rather than resuming Gen-1');
  console.log('✓ R2-H1-020 & R2-H3-012 Daily Caper old-seed gating + Gen-2 heir isolation');
}

// ════════════════════════════════════════════════════════════════════════════
// 4. R2-H3-008: Bleed-out rescuer snapshot blocks mid-bleed marriage/gang joins
//    (while preserving cross-district rescue for snapshotted allies!)
// ════════════════════════════════════════════════════════════════════════════
{
  const killer = await mk('F5 BleedKiller');
  const victim = await mk('F5 BleedVictim');
  const realAlly = await mk('F5 BleedAlly');
  const marryStranger = await mk('F5 MarryStrgr');
  const gangStranger = await mk('F5 GangStrgr');

  const vGangId = await seedGang(victim, 'BleedFam', 'BLD');
  assert.equal((await call('POST', `/v1/gangs/${vGangId}/join`, realAlly.token, {})).code, 200);
  // Put realAlly in a DIFFERENT district (uptown) to verify cross-district rescue still works!
  await pool.query("UPDATE characters SET loc='uptown' WHERE id=$1", [realAlly.id]);
  await pool.query("UPDATE characters SET loc='docks', respect=2500, energy=100, gun='lastresort' WHERE id=$1", [killer.id]);
  await pool.query("UPDATE characters SET loc='docks', respect=2500, health=100 WHERE id=$1", [victim.id]);
  await grantAmmo(killer.id, 5000);
  await grantCash(victim.id, 1_000_000);
  await grantCash(marryStranger.id, 1_000_000);
  await call('POST', `/v1/streets/${victim.id}/meet`, killer.token, {});

  // Standing marriage proposal BEFORE bleed-out
  const propRes = await call('POST', `/v1/dynasty/propose/${marryStranger.id}`, victim.token, {});
  assert.equal(propRes.code, 200, JSON.stringify(propRes.body));

  // Killer searches & shoots Victim into bleed_outs
  const searchRes = await call('POST', `/v1/streets/${victim.id}/search`, killer.token, {});
  assert.equal(searchRes.code, 200, JSON.stringify(searchRes.body));
  const fRes = await call('POST', `/v1/streets/${victim.id}/fire`, killer.token, { rounds: 4000 });
  assert.equal(fRes.code, 200, JSON.stringify(fRes.body));
  assert.equal(fRes.body.bleeding, true, 'victim enters bleed_outs');

  // Mid-bleed marriage acceptance: either rejected at acceptMarriage OR accepted -> in either case rescue() MUST reject with not_ally!
  const accRes = await call('POST', `/v1/dynasty/accept/${victim.accountId}`, marryStranger.token, {});
  if (accRes.code !== 200) {
    // Also simulate a mid-bleed accepted marriage directly in DB to prove combat.ts rescue() snapshot rejects it independently
    const [ma, mb] = [victim.accountId, marryStranger.accountId].sort();
    await pool.query('UPDATE dynasty_marriages SET accepted=true WHERE account_a=$1 AND account_b=$2', [ma, mb]);
  }
  const mRescue = await call('POST', `/v1/streets/${victim.id}/rescue`, marryStranger.token, {});
  assert.equal(mRescue.code, 400);
  assert.equal(mRescue.body.error, 'not_ally', 'mid-bleed spouse cannot retroactively rescue');

  // Mid-bleed open gang join: either rejected at joinGang OR joined -> in either case rescue() MUST reject with not_ally!
  const joinRes = await call('POST', `/v1/gangs/${vGangId}/join`, gangStranger.token, {});
  if (joinRes.code !== 200) {
    await pool.query('INSERT INTO gang_members (gang_id, character_id, role, joined_at) VALUES ($1,$2,$3,now())', [vGangId, gangStranger.id, 'soldier']);
  }
  const gRescue = await call('POST', `/v1/streets/${victim.id}/rescue`, gangStranger.token, {});
  assert.equal(gRescue.code, 400);
  assert.equal(gRescue.body.error, 'not_ally', 'mid-bleed gang joiner cannot retroactively rescue');

  // Real ally (snapshotted at bleed start) rescues CROSS-DISTRICT (uptown -> docks)!
  const okRescue = await call('POST', `/v1/streets/${victim.id}/rescue`, realAlly.token, {});
  assert.equal(okRescue.code, 200, JSON.stringify(okRescue.body));
  assert.equal(okRescue.body.rescued, true, 'cross-district snapshotted ally rescue succeeds');
  console.log('✓ R2-H3-008 bleed-out rescuer snapshot blocks mid-bleed joins while keeping cross-district rescue');
}

// ════════════════════════════════════════════════════════════════════════════
// 5. R2-H3-009 & R2-H4-008: world_operations orphan recovery + lock order
// ════════════════════════════════════════════════════════════════════════════
{
  const boss = await mk('F5 OpBoss');
  const opener = await mk('F5 OpOpener');
  const mate = await mk('F5 OpMate');
  const outsider = await mk('F5 OpOutsider');
  const gid = await seedGang(boss, 'PierFam', 'PIR');
  assert.equal((await call('POST', `/v1/gangs/${gid}/join`, opener.token, {})).code, 200);
  assert.equal((await call('POST', `/v1/gangs/${gid}/join`, mate.token, {})).code, 200);
  await pool.query("UPDATE characters SET loc='docks' WHERE id IN ($1,$2,$3,$4)", [boss.id, opener.id, mate.id, outsider.id]);

  // Opener opens family operation
  const open1 = await call('POST', '/v1/worldgraph/operations/quiet-pier-run/open', opener.token, { roleId: 'lookout', scope: 'family' });
  assert.equal(open1.code, 200, JSON.stringify(open1.body));
  const opId1 = open1.body.operationId;

  // Escrow a character-owned item into operation_escrow
  const escItem = await mintItem(pool, { scope: 'character', id: opener.id }, 'tool:precision_lockpick');
  await pool.query("UPDATE item_instances SET owner_scope='operation', owner_id=$2, state='escrowed' WHERE id=$1", [escItem.id, opId1]);
  await pool.query(
    `INSERT INTO operation_escrow (item_id, operation_id, item_state, depositor_scope, depositor_id)
     VALUES ($1, $2, 'escrowed', 'character', $3)`,
    [escItem.id, opId1, opener.id],
  );

  // While opener is active in family, ordinary mate cannot cancel (and outsider cannot)
  assert.equal((await call('POST', `/v1/worldgraph/operations/${opId1}/cancel`, mate.token, {})).body.error, 'operation_unavailable');
  assert.equal((await call('POST', `/v1/worldgraph/operations/${opId1}/cancel`, outsider.token, {})).body.error, 'operation_unavailable');

  // Opener leaves the family -> operation is orphaned!
  assert.equal((await call('POST', '/v1/gangs/leave', opener.token, {})).code, 200);

  // Trace SQL lock order on /cancel to prove R2-H4-008: characters FOR UPDATE BEFORE world_operations FOR UPDATE!
  const origConnect = pool.connect.bind(pool);
  const lockTrace = [];
  pool.connect = async (...args) => {
    const client = await origConnect(...args);
    const origQuery = client.query.bind(client);
    client.query = async (sql, params) => {
      const s = String(typeof sql === 'string' ? sql : sql?.text || '');
      if (/FOR UPDATE|FOR SHARE/i.test(s)) {
        if (/FROM characters/i.test(s)) lockTrace.push(`char:${/FOR SHARE/i.test(s) ? 'SHARE' : 'UPDATE'}:${params?.[0] || ''}`);
        if (/FROM world_operations/i.test(s)) lockTrace.push(`op:${params?.[0] || ''}`);
        if (/FROM operation_escrow/i.test(s)) lockTrace.push(`escrow:${params?.[0] || ''}`);
      }
      return origQuery(sql, params);
    };
    return client;
  };
  let cancelAfterLeave;
  try {
    cancelAfterLeave = await call('POST', `/v1/worldgraph/operations/${opId1}/cancel`, mate.token, {});
  } finally {
    pool.connect = origConnect;
  }
  assert.equal(cancelAfterLeave.code, 200, `mate recovers orphaned op: ${JSON.stringify(cancelAfterLeave.body)}`);
  assert.equal(cancelAfterLeave.body.status, 'canceled');
  assert.equal(cancelAfterLeave.body.releasedItems?.[0]?.id, escItem.id, 'escrowed item returned to depositor');

  // Verify lock ordering: all characters locks occur BEFORE world_operations, and zero FOR SHARE after world_operations!
  const firstOpIdx = lockTrace.findIndex((x) => x.startsWith('op:'));
  const lastCharIdx = lockTrace.reduce((acc, x, i) => (x.startsWith('char:') ? i : acc), -1);
  assert.ok(firstOpIdx > 0, `expected world_operations lock after characters lock, trace=${JSON.stringify(lockTrace)}`);
  assert.ok(lastCharIdx < firstOpIdx, `R2-H4-008: characters must be locked BEFORE world_operations, trace=${JSON.stringify(lockTrace)}`);
  assert.ok(!lockTrace.some((x) => x.includes('SHARE')), `no FOR SHARE on characters after world_operations: ${JSON.stringify(lockTrace)}`);

  const restored = (await pool.query('SELECT owner_scope, owner_id, state FROM item_instances WHERE id=$1', [escItem.id])).rows[0];
  assert.equal(restored.owner_scope, 'character');
  assert.equal(restored.owner_id, opener.id);
  assert.equal(restored.state, 'active');

  // Gang Boss can cancel even while opener is still active in family
  assert.equal((await call('POST', `/v1/gangs/${gid}/join`, opener.token, {})).code, 200);
  const open2 = await call('POST', '/v1/worldgraph/operations/quiet-pier-run/open', opener.token, { roleId: 'lookout', scope: 'family' });
  assert.equal(open2.code, 200);
  const bossCancel = await call('POST', `/v1/worldgraph/operations/${open2.body.operationId}/cancel`, boss.token, {});
  assert.equal(bossCancel.code, 200, 'gang boss can cancel family operation');

  // sweepStaleWorldGraphOperations cancels stale ops and releases escrowed items
  const open3 = await call('POST', '/v1/worldgraph/operations/quiet-pier-run/open', opener.token, { roleId: 'lookout', scope: 'family' });
  assert.equal(open3.code, 200);
  const opId3 = open3.body.operationId;
  await pool.query("UPDATE item_instances SET owner_scope='operation', owner_id=$2, state='escrowed' WHERE id=$1", [escItem.id, opId3]);
  await pool.query(
    `INSERT INTO operation_escrow (item_id, operation_id, item_state, depositor_scope, depositor_id)
     VALUES ($1, $2, 'escrowed', 'character', $3)`,
    [escItem.id, opId3, opener.id],
  );
  await pool.query("UPDATE world_operations SET updated_at = now() - interval '30 hours' WHERE id=$1", [opId3]);
  const sweepRes = await sweepStaleWorldGraphOperations(pool);
  assert.equal(sweepRes.swept, 1, 'stale operation swept');
  assert.equal(sweepRes.releasedItems, 1, 'stale escrow item released');

  // R2-H4-008: completeWorldGraphOperation rejects un-prelocked role holder with 'contention'
  const open4 = await call('POST', '/v1/worldgraph/operations/quiet-pier-run/open', opener.token, { roleId: 'lookout', scope: 'family' });
  const opId4 = open4.body.operationId;
  assert.equal((await call('POST', `/v1/worldgraph/operations/${opId4}/roles/dockhand/claim`, mate.token, {})).code, 200);
  assert.equal((await call('POST', `/v1/worldgraph/operations/${opId4}/roles/wheelman/claim`, boss.token, {})).code, 200);
  assert.equal((await call('POST', `/v1/worldgraph/operations/${opId4}/steps/plan/contribute`, opener.token, {})).code, 200);
  assert.equal((await call('POST', `/v1/worldgraph/operations/${opId4}/steps/watch/contribute`, opener.token, {})).code, 200);
  assert.equal((await call('POST', `/v1/worldgraph/operations/${opId4}/steps/execute/contribute`, mate.token, {})).code, 200);
  assert.equal((await call('POST', `/v1/worldgraph/operations/${opId4}/steps/escape/contribute`, boss.token, {})).code, 200);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const openerRow = (await client.query('SELECT * FROM characters WHERE id=$1 FOR UPDATE', [opener.id])).rows[0];
    await assert.rejects(
      () => completeWorldGraphOperation(client, opener.accountId, openerRow, { acct: { agent_flag: false } }, opId4, {
        prelockedCharIds: new Set([opener.id]), // intentionally missing mate & boss
      }),
      (e) => e?.code === 'contention',
      'completeWorldGraphOperation rejects un-prelocked role holder with contention',
    );
    await client.query('ROLLBACK');
  } finally {
    client.release();
  }
  // Cleanly cancel op4
  assert.equal((await call('POST', `/v1/worldgraph/operations/${opId4}/cancel`, opener.token, {})).code, 200);
  console.log('✓ R2-H3-009 & R2-H4-008 world_operations orphan recovery, sweep, and canonical lock ordering');
}

// ════════════════════════════════════════════════════════════════════════════
// 6. R2-H4-005: Pre-lock victim death external characters on pen/shank & streets/fire
// ════════════════════════════════════════════════════════════════════════════
{
  const shanker = await mk('F5 Shanker');
  const victim = await mk('F5 ShankVictim');
  const bidder = await mk('F5 MktBidder');
  await pool.query("UPDATE characters SET jail_until = now() + interval '10 minutes', respect=5000, energy=100 WHERE id IN ($1,$2)", [shanker.id, victim.id]);
  await pool.query("INSERT INTO pen_contraband (character_id, item, qty) VALUES ($1,'shiv',1)", [shanker.id]);
  // Give victim an EXPIRED market_listing with bidder so collectVictimDeathExternalCharIds includes bidder!
  await grantCash(bidder.id, 10_000);
  const carId = crypto.randomUUID();
  await pool.query("INSERT INTO cars (id, character_id, model_id, trim_id, dmg, listed) VALUES ($1,$2,'sedan','clean',0,true)", [carId, victim.id]);
  await pool.query("INSERT INTO rng_audit (id, character_id, action, roll, outcome) VALUES ($1,$2,'gta',0,'success')", [crypto.randomUUID(), victim.id]);
  await pool.query(
    `INSERT INTO market_listings (id, seller_character, kind, car_id, price, bid, bidder, expires_at, status)
     VALUES ($1,$2,'car',$3,5000,5000,$4,now() - interval '1 minute','expired')`,
    [crypto.randomUUID(), victim.id, carId, bidder.id],
  );
  await pool.query('UPDATE characters SET cash = cash - 5000 WHERE id=$1', [bidder.id]);
  await pool.query(
    "INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1,$2,'cash',-5000,'market:bid')",
    [crypto.randomUUID(), bidder.id],
  );

  process.env.SHANK_P = '1';
  const origConnect = pool.connect.bind(pool);
  const lockedCharBatches = [];
  let lockedMarketListings = false;
  let charLockedAfterMarket = false;
  pool.connect = async (...args) => {
    const client = await origConnect(...args);
    const origQuery = client.query.bind(client);
    client.query = async (sql, params) => {
      const s = String(typeof sql === 'string' ? sql : sql?.text || '');
      if (/FROM market_listings.*FOR UPDATE/i.test(s)) lockedMarketListings = true;
      if (/FROM characters.*FOR UPDATE/i.test(s)) {
        if (lockedMarketListings) charLockedAfterMarket = true;
        lockedCharBatches.push(params?.[0]);
      }
      return origQuery(sql, params);
    };
    return client;
  };
  let shankRes;
  try {
    shankRes = await call('POST', `/v1/pen/shank/${victim.id}`, shanker.token, {});
  } finally {
    pool.connect = origConnect;
    delete process.env.SHANK_P;
  }
  assert.equal(shankRes.code, 200, JSON.stringify(shankRes.body));
  assert.equal(shankRes.body.kill, true);
  assert.equal(charLockedAfterMarket, false, 'R2-H4-005: no characters FOR UPDATE after market_listings');
  assert.ok(
    lockedCharBatches.some((b) => Array.isArray(b) && b.includes(bidder.id) && b.includes(victim.id) && b.includes(shanker.id)),
    `R2-H4-005: shank pre-locked expired bidder in sorted batch: ${JSON.stringify(lockedCharBatches)}`,
  );
  console.log('✓ R2-H4-005 pen/shank pre-locks death external characters in sorted order');
}

// ════════════════════════════════════════════════════════════════════════════
// 7. R2-H4-006: items.ts transferMaterial locks item_stacks in owner_id ASC order
// ════════════════════════════════════════════════════════════════════════════
{
  const accA = await mk('F5 StackA');
  const accB = await mk('F5 StackB');
  await grantMaterial(pool, { scope: 'account', id: accA.accountId }, 'mat:wire', 10);
  await grantMaterial(pool, { scope: 'account', id: accB.accountId }, 'mat:wire', 10);
  const expectedOrder = [accA.accountId, accB.accountId].sort();

  const traceTransfer = async (fromId, toId) => {
    const client = await pool.connect();
    const order = [];
    const origQuery = client.query.bind(client);
    client.query = async (sql, params) => {
      const s = String(typeof sql === 'string' ? sql : sql?.text || '');
      if (/FROM item_stacks[\s\S]*FOR UPDATE/i.test(s)) {
        order.push(String(params?.[1] || ''));
      }
      return origQuery(sql, params);
    };
    try {
      await client.query('BEGIN');
      await transferMaterial(client, { scope: 'account', id: fromId }, { scope: 'account', id: toId }, 'mat:wire', 3);
      await client.query('COMMIT');
    } finally {
      client.release();
    }
    return order;
  };

  const orderAB = await traceTransfer(accA.accountId, accB.accountId);
  const orderBA = await traceTransfer(accB.accountId, accA.accountId);
  assert.deepEqual(orderAB, expectedOrder, 'A->B locks item_stacks in sorted owner_id ASC order');
  assert.deepEqual(orderBA, expectedOrder, 'B->A locks item_stacks in identical sorted owner_id ASC order');
  console.log('✓ R2-H4-006 transferMaterial canonical sorted item_stacks locking');
}

// ════════════════════════════════════════════════════════════════════════════
// 8. R2-H4-013: refundTargetedSabotage never locks gangs after sabotage_contracts
// ════════════════════════════════════════════════════════════════════════════
{
  const sabBoss = await mk('F5 SabBoss');
  const targetOwner = await mk('F5 SabTarget');
  const sabGangId = await seedGang(sabBoss, 'SabPosterFam', 'SBP');
  await grantCash(sabBoss.id, 50_000);
  assert.equal((await call('POST', '/v1/gangs/tribute', sabBoss.token, { amount: 50_000 })).code, 200);
  const bizId = crypto.randomUUID();
  await pool.query(
    `INSERT INTO businesses (id, character_id, kind, district, tier, last_collect_at, upkeep_at)
     VALUES ($1, $2, 'diner', 'docks', 1, now(), now())`,
    [bizId, targetOwner.id],
  );
  const postSab = await call('POST', '/v1/contracts/sabotage', sabBoss.token, {
    targetKind: 'front',
    targetId: bizId,
    reward: 25000,
    fromTreasury: true,
  });
  assert.equal(postSab.code, 200, JSON.stringify(postSab.body));

  const client = await pool.connect();
  let sawSabLock = false;
  let sawGangLockAfterSab = false;
  const origQuery = client.query.bind(client);
  client.query = async (sql, params) => {
    const s = String(typeof sql === 'string' ? sql : sql?.text || '');
    if (/FROM sabotage_contracts[\s\S]*FOR UPDATE/i.test(s)) sawSabLock = true;
    if (/FROM gangs[\s\S]*FOR UPDATE/i.test(s) && sawSabLock) sawGangLockAfterSab = true;
    return origQuery(sql, params);
  };
  try {
    await client.query('BEGIN');
    const r = await refundTargetedSabotage(client, 'front', bizId);
    assert.equal(r.cancelled, 1);
    assert.equal(r.refunded, 25000);
    await client.query('COMMIT');
  } finally {
    client.release();
  }
  assert.equal(sawGangLockAfterSab, false, 'R2-H4-013: no gangs FOR UPDATE after sabotage_contracts');
  console.log('✓ R2-H4-013 refundTargetedSabotage lock ordering verified');
}

// ════════════════════════════════════════════════════════════════════════════
// 9. R2-H5-006, R2-H5-012, R2-H5-014, R2-H5-015, R2-H6-005 (bodyguard)
// ════════════════════════════════════════════════════════════════════════════
{
  const p = await mk('F5 GuardTest');
  const mark = await mk('F5 BountyMark');
  await pool.query('UPDATE characters SET respect=5000 WHERE id IN ($1,$2)', [p.id, mark.id]);
  await grantCash(p.id, 500_000);
  await grantOmr(p.accountId, 100);
  await call('POST', `/v1/streets/${mark.id}/meet`, p.token, {});

  // R2-H5-006: inHole blocks peekContracts, callOffSearch, offerBodyguard
  await pool.query("UPDATE characters SET jail_until = now() + interval '10 minutes', hole_until = now() + interval '5 minutes' WHERE id=$1", [p.id]);
  assert.equal((await call('POST', '/v1/contracts/peek', p.token, {})).body.error, 'hole');
  assert.equal((await call('DELETE', '/v1/streets/search', p.token)).body.error, 'hole');
  assert.equal((await call('POST', '/v1/bodyguard/offer', p.token, { price: 15000 })).body.error, 'hole');
  assert.equal((await call('POST', '/v1/bodyguard/offer', p.token, { price: 0 })).body.error, 'hole');

  // R2-H5-015: pen.bribeGuard rejects boolean/array/float, preserves undefined/'' sentinel
  await pool.query('UPDATE characters SET hole_until = NULL WHERE id=$1', [p.id]);
  assert.equal((await call('POST', '/v1/pen/bribe', p.token, { seconds: true })).body.error, 'seconds');
  assert.equal((await call('POST', '/v1/pen/bribe', p.token, { seconds: [10] })).body.error, 'seconds');
  assert.equal((await call('POST', '/v1/pen/bribe', p.token, { seconds: 10.5 })).body.error, 'seconds');
  // Valid full-sentence sentinel (seconds omitted -> frees inmate)
  await pool.query("UPDATE characters SET jail_until = now() + interval '5 seconds' WHERE id=$1", [p.id]);
  const bribeOk = await call('POST', '/v1/pen/bribe', p.token, {});
  assert.equal(bribeOk.code, 200, JSON.stringify(bribeOk.body));

  // R2-H5-012: law.bribe & law.payEnvelope state gates (keep retainer callable from jail/hosp)
  await pool.query("UPDATE characters SET heat_exposure=500, witpro_until = now() + interval '10 minutes' WHERE id=$1", [p.id]);
  assert.equal((await call('POST', '/v1/law/bribe', p.token, {})).body.error, 'witpro');
  assert.equal((await call('POST', '/v1/law/envelope', p.token, {})).body.error, 'witpro');
  await pool.query("UPDATE characters SET witpro_until=NULL, safe_until = now() + interval '10 minutes' WHERE id=$1", [p.id]);
  assert.equal((await call('POST', '/v1/law/envelope', p.token, {})).body.error, 'safe');
  await pool.query("UPDATE characters SET safe_until=NULL, hosp_until = now() + interval '10 minutes' WHERE id=$1", [p.id]);
  assert.equal((await call('POST', '/v1/law/envelope', p.token, {})).body.error, 'hosp');
  assert.equal((await call('POST', '/v1/law/retainer', p.token, {})).code, 200, 'retainer remains callable from hospital');
  await pool.query('UPDATE characters SET hosp_until=NULL WHERE id=$1', [p.id]);

  // R2-H5-014 & R2-H5-015: duels.pickStyle state gates + duels.listDuel strict int & false sentinel
  await pool.query("UPDATE characters SET safe_until = now() + interval '10 minutes' WHERE id=$1", [p.id]);
  assert.equal((await call('POST', '/v1/duels/style', p.token, { style: 'brawler' })).body.error, 'safe');
  await pool.query("UPDATE characters SET safe_until=NULL, witpro_until = now() + interval '10 minutes' WHERE id=$1", [p.id]);
  assert.equal((await call('POST', '/v1/duels/style', p.token, { style: 'brawler' })).body.error, 'witpro');
  await pool.query('UPDATE characters SET witpro_until=NULL WHERE id=$1', [p.id]);

  assert.equal((await call('POST', '/v1/duels/list', p.token, { limit: true })).body.error, 'amount');
  assert.equal((await call('POST', '/v1/duels/list', p.token, { limit: [5000.9] })).body.error, 'amount');
  assert.equal((await call('POST', '/v1/duels/list', p.token, { limit: 5000.5 })).body.error, 'amount');
  assert.equal((await call('POST', '/v1/duels/list', p.token, { limit: 5000 })).code, 200);
  const unlistDuel = await call('POST', '/v1/duels/list', p.token, { limit: false });
  assert.equal(unlistDuel.code, 200);
  assert.equal(unlistDuel.body.listed, false, 'duels/list preserves limit:false unlist sentinel');

  // R2-H5-015 & R2-H6-005: bodyguard offer strict int, actor gate, unlist sentinel, & scaled max price
  const rookieGuard = await mk('F5 RookieGuard');
  await pool.query("UPDATE characters SET safe_until = now() + interval '10 minutes' WHERE id=$1", [rookieGuard.id]);
  assert.equal((await call('POST', '/v1/bodyguard/offer', rookieGuard.token, { price: 15000 })).body.error, 'safe');
  assert.equal((await call('POST', '/v1/bodyguard/offer', rookieGuard.token, { price: 0 })).code, 200, 'unlist allowed while safehoused outside hole');
  await pool.query('UPDATE characters SET safe_until=NULL WHERE id=$1', [rookieGuard.id]);

  assert.equal((await call('POST', '/v1/bodyguard/offer', rookieGuard.token, { price: true })).body.error, 'price');
  assert.equal((await call('POST', '/v1/bodyguard/offer', rookieGuard.token, { price: [15000.9] })).body.error, 'price');
  assert.equal((await call('POST', '/v1/bodyguard/offer', rookieGuard.token, { price: 15000.5 })).body.error, 'price');
  assert.equal((await call('POST', '/v1/bodyguard/offer', rookieGuard.token, { price: 10_000_000 })).body.error, 'price', 'R2-H6-005 blocks $10M laundering offer');
  assert.equal((await call('POST', '/v1/bodyguard/offer', rookieGuard.token, { price: 15000 })).code, 200, 'normal $15k offer works');
  const unlistBg = await call('POST', '/v1/bodyguard/offer', rookieGuard.token, { price: '' });
  assert.equal(unlistBg.code, 200);
  assert.equal(unlistBg.body.offering, false, 'bodyguard/offer preserves empty-string unlist sentinel');

  // Verify maxBodyguardPriceOf scales with level/enforcer and caps at MAX_BODYGUARD_PRICE ($1M)
  const lv1Cap = maxBodyguardPriceOf({ respect: 0, muscle: 5, speed: 5, path: null, is_npc: false });
  const lv25Cap = maxBodyguardPriceOf({ respect: PACING.LEVEL_DIVISOR * 25 * 25, muscle: 50, speed: 50, path: 'gun', is_npc: false });
  const lv99Cap = maxBodyguardPriceOf({ respect: PACING.LEVEL_DIVISOR * 99 * 99, muscle: 500, speed: 500, path: 'gun', is_npc: false });
  assert.ok(lv1Cap >= 50_000 && lv1Cap <= 100_000, `lv1Cap=${lv1Cap}`);
  assert.ok(lv25Cap > lv1Cap + 200_000, `lv25Cap=${lv25Cap}`);
  assert.equal(lv99Cap, MAX_BODYGUARD_PRICE);

  // R2-H5-015: postBounty strict int for amount & hours
  assert.equal((await call('POST', `/v1/streets/${mark.id}/bounty`, p.token, { amount: [1000.9] })).body.error, 'amount');
  assert.equal((await call('POST', `/v1/streets/${mark.id}/bounty`, p.token, { amount: 1000.5 })).body.error, 'amount');
  assert.equal((await call('POST', `/v1/streets/${mark.id}/bounty`, p.token, { amount: true })).body.error, 'amount');
  assert.equal((await call('POST', `/v1/streets/${mark.id}/bounty`, p.token, { amount: 1000, hours: true })).body.error, 'hours');
  assert.equal((await call('POST', `/v1/streets/${mark.id}/bounty`, p.token, { amount: 1000, hours: [24] })).body.error, 'hours');
  assert.equal((await call('POST', `/v1/streets/${mark.id}/bounty`, p.token, { amount: 1000, hours: 12 })).code, 200);
  console.log('✓ R2-H5-006/012/014/015 & R2-H6-005 state gates, strict int parsing, and bodyguard caps');
}

// ════════════════════════════════════════════════════════════════════════════
// 10. R2-H6-010 (stealCar GP + convoy lock) & R2-H6-011 (secrets/expose & law/flip sleep)
// ════════════════════════════════════════════════════════════════════════════
{
  const thief = await mk('F5 CarThief');
  const mark = await mk('F5 CarMark');
  await pool.query("UPDATE characters SET respect=5000, energy=100, loc='docks' WHERE id IN ($1,$2)", [thief.id, mark.id]);
  await call('POST', `/v1/streets/${mark.id}/meet`, thief.token, {});

  // Case A: Mark's only car is a convoy lead_car_id in transit
  const convoyCarId = crypto.randomUUID();
  const convoyId = crypto.randomUUID();
  await pool.query("INSERT INTO cars (id, character_id, model_id, trim_id, dmg) VALUES ($1,$2,'sedan','clean',0)", [convoyCarId, mark.id]);
  await pool.query("INSERT INTO rng_audit (id, character_id, action, roll, outcome) VALUES ($1,$2,'gta',0,'success')", [crypto.randomUUID(), mark.id]);
  await pool.query(
    `INSERT INTO convoys (id, owner_character, origin, destination, status, arrives_at)
     VALUES ($1,$2,'docks','uptown','transit', now() + interval '1 hour')`,
    [convoyId, mark.id],
  );
  await pool.query(
    `INSERT INTO convoy_contracts (convoy_id, shipper_id, lead_car_id, escort_reward)
     VALUES ($1, $2, $3, 0)`,
    [convoyId, mark.id, convoyCarId],
  );
  const stealConvoy = await call('POST', `/v1/streets/${mark.id}/steal`, thief.token, {});
  assert.equal(stealConvoy.code, 400);
  assert.equal(stealConvoy.body.error, 'no_car', 'R2-H6-010: cannot steal convoy lead car');

  // Remove convoy lock, enter car in open Grand Prix -> still cannot steal!
  await pool.query("UPDATE convoys SET status='done' WHERE id=$1", [convoyId]);
  const gpId = crypto.randomUUID();
  await pool.query(
    `INSERT INTO grand_prix (id, opened_at, resolves_at, status)
     VALUES ($1, now() - interval '1 minute', now() + interval '1 hour', 'open')`,
    [gpId],
  );
  await pool.query(
    `INSERT INTO grand_prix_state (id, current) VALUES (1, $1)
     ON CONFLICT (id) DO UPDATE SET current = EXCLUDED.current`,
    [gpId],
  );
  await pool.query(
    `INSERT INTO telemetry (id, account_id, event, props) VALUES ($1, $2, 'gp_car', '{}')`,
    [`gp_car:${gpId}:${convoyCarId}`, mark.accountId],
  );
  const stealGp = await call('POST', `/v1/streets/${mark.id}/steal`, thief.token, {});
  assert.equal(stealGp.code, 400);
  assert.equal(stealGp.body.error, 'no_car', 'R2-H6-010: cannot steal car entered in open Grand Prix');

  // R2-H6-011: secrets/expose and law/flip blocked while target is sleeping!
  const sleeper = await mk('F5 Sleeper');
  const rat = await mk('F5 RatActor');
  await pool.query("UPDATE characters SET respect=5000, loc='docks' WHERE id=$1", [sleeper.id]);
  await pool.query("UPDATE characters SET respect=5000, loc='docks', heat_exposure=$2, indicted_at=now() WHERE id=$1", [rat.id, LAW.INDICT_AT + 100]);
  await call('POST', `/v1/streets/${sleeper.id}/meet`, rat.token, {});

  // Give rat a secret on sleeper
  const secretId = crypto.randomUUID();
  await pool.query(
    `INSERT INTO secrets (id, holder_character, target_account, target_name, kind, dig_currency, expires_at)
     VALUES ($1, $2, $3, $4, 'moneybags', 'omr', now() + interval '24 hours')`,
    [secretId, rat.id, sleeper.accountId, sleeper.name],
  );

  // Put sleeper Off-the-Clock
  const sleepRes = await call('POST', '/v1/streets/sleep', sleeper.token, {});
  assert.equal(sleepRes.code, 200, JSON.stringify(sleepRes.body));

  const expRes = await call('POST', `/v1/secrets/${secretId}/expose`, rat.token, {});
  assert.equal(expRes.code, 400);
  assert.equal(expRes.body.error, 'sleeping', 'R2-H6-011: secrets/expose blocked against sleeping target');

  const flipRes = await call('POST', `/v1/law/flip/${sleeper.id}`, rat.token, {});
  assert.equal(flipRes.code, 400);
  assert.equal(flipRes.body.error, 'sleeping', 'R2-H6-011: law/flip blocked against sleeping target');
  console.log('✓ R2-H6-010 (stealCar convoy/GP lock) & R2-H6-011 (secrets/expose + law/flip sleep guard)');
}

// ════════════════════════════════════════════════════════════════════════════
// 11. §10.4 Ledger & Conservation Invariants
// ════════════════════════════════════════════════════════════════════════════
{
  const inv = await runLedgerInvariants(pool);
  const failed = inv.checks.filter((c) => !c.ok);
  assert.equal(inv.ok, true, `§10.4 invariant drift: ${JSON.stringify(failed, null, 2)}`);
  console.log('✓ §10.4 zero-drift invariants passed');
}

console.log('✅ audit-r2-f5 (all F5 Round 2 audit fixes + invariants) passed');
await app.close();
