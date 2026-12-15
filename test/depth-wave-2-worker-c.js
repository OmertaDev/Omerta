// Depth Wave 2 Worker C tests — Citadels/Sovereignty, NPC Blood Wars, Territory Specialists/Raids, Diplomacy Alliances & OpenAPI.
process.env.NODE_ENV = 'test';
process.env.RATE_LIMIT = 'off';
process.env.SOV_WINDOW_OPEN = 'on';

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { buildServer } from './server-fixture.js';
import { FAMILY_WAR, HOT_LOOT_CATALOG, SOV, dayOf } from '../src/rules.ts';
import { runLedgerInvariants } from '../src/invariants.ts';
import { allianceActive, alliesOf, pactActive } from '../src/diplomacy.ts';
import { SOV_FORTIFY_RESIST_PCT, SOV_SIEGE_ENERGY, SOV_SIEGE_HEAT, sovGarrisonBonus } from '../src/sov.ts';

const app = await buildServer();
const pool = app.pool;

const call = async (method, url, { token, body } = {}) => {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (method !== 'GET') headers['idempotency-key'] = crypto.randomUUID();
  const res = await app.inject({ method, url, headers, ...(body !== undefined ? { payload: body } : {}) });
  let parsed = null;
  try { parsed = res.json(); } catch { parsed = res.body; }
  return { code: res.statusCode, body: parsed };
};

let seq = 0;
const mk = async (prefix) => {
  const name = `${prefix}${(++seq).toString(36)}`;
  const { body: { token } } = await call('POST', '/v1/auth/guest');
  const created = await call('POST', '/v1/character', { token, body: { name } });
  assert.equal(created.code, 200, `create ${name}: ${JSON.stringify(created.body)}`);
  const me = (await call('GET', '/v1/me', { token })).body.character;
  const acctRow = (await pool.query('SELECT account_id FROM characters WHERE id=$1', [me.id])).rows[0];
  return { token, id: me.id, accountId: acctRow.account_id, name };
};

const fundAndFound = async (user, name, tag, treasury = 2000000) => {
  await pool.query('UPDATE characters SET cash=5000000, respect=6000, muscle=40, cunning=30, speed=30, energy=100, ammo=200, heat=0 WHERE id=$1', [user.id]);
  const res = await call('POST', '/v1/gangs', { token: user.token, body: { name, tag } });
  assert.equal(res.code, 200, `found ${name}: ${JSON.stringify(res.body)}`);
  const gangId = res.body.gangId;
  if (treasury > 0) {
    const trib = await call('POST', '/v1/gangs/tribute', { token: user.token, body: { amount: treasury } });
    assert.equal(trib.code, 200, `tribute ${name}: ${JSON.stringify(trib.body)}`);
  }
  return gangId;
};

try {
  // ═══ 1. DIPLOMACY MUTUAL DEFENSE ALLIANCES & TELEMETRY ═══
  const bossA = await mk('AllyA');
  const bossB = await mk('AllyB');
  const bossC = await mk('AllyC');
  const bossD = await mk('AllyD');
  const mateB = await mk('MateB');
  const gA = await fundAndFound(bossA, 'House Alpha', 'ALP', 3000000);
  const gB = await fundAndFound(bossB, 'House Bravo', 'BRV', 3000000);
  const gC = await fundAndFound(bossC, 'House Charlie', 'CHR', 1000000);
  const gD = await fundAndFound(bossD, 'House Delta', 'DLT', 1000000);
  assert.equal((await call('POST', `/v1/gangs/${gB}/join`, { token: mateB.token })).code, 200);

  const txBeforeAlliance = Number((await pool.query('SELECT COUNT(*) AS c FROM transactions')).rows[0].c);

  // Self-alliance rejected
  assert.equal((await call('POST', `/v1/diplomacy/alliance/${gA}`, { token: bossA.token })).body.error, 'self');

  // Propose alliance A -> B
  const propAB = await call('POST', `/v1/diplomacy/alliance/${gB}`, { token: bossA.token });
  assert.equal(propAB.code, 200, `propose alliance: ${JSON.stringify(propAB.body)}`);
  assert.equal(propAB.body.kind, 'alliance');
  assert.equal(propAB.body.pending, true);
  assert.equal(await allianceActive(pool, gA, gB), false, 'pending alliance is not yet active');
  assert.equal(await pactActive(pool, gA, gB), false, 'pending alliance does not activate NAP yet');

  // Duplicate proposal by same side rejected
  assert.equal((await call('POST', `/v1/diplomacy/alliance/${gB}`, { token: bossA.token })).body.error, 'pending');
  // Cannot accept an alliance via pact accept endpoint
  assert.equal((await call('POST', `/v1/diplomacy/pact/${gA}/accept`, { token: bossB.token })).body.error, 'no_offer');

  // Accept alliance B -> A via same endpoint
  const accBA = await call('POST', `/v1/diplomacy/alliance/${gA}`, { token: bossB.token });
  assert.equal(accBA.code, 200, `accept alliance: ${JSON.stringify(accBA.body)}`);
  assert.equal(accBA.body.kind, 'alliance');
  assert.equal(accBA.body.accepted, true);
  assert.equal(accBA.body.active, true);
  assert.equal(accBA.body.defenseBonusPct, 10);

  assert.equal(await allianceActive(pool, gA, gB), true, 'allianceActive returns true');
  assert.equal(await pactActive(pool, gA, gB), true, 'pactActive returns true for active alliance');
  const alliesA = await alliesOf(pool, gA);
  assert.equal(alliesA.length, 1);
  assert.equal(alliesA[0].gangId, gB);

  const dipBoardA = (await call('GET', '/v1/diplomacy', { token: bossA.token })).body;
  assert.equal(dipBoardA.alliances.length, 1, 'diplomacyBoard exposes active alliances');
  assert.equal(dipBoardA.alliances[0].gangId, gB);
  assert.equal(dipBoardA.alliances[0].defenseBonusPct, 10);
  assert.equal(dipBoardA.levers.allianceMax, 2);
  assert.equal(dipBoardA.levers.allianceDefenseBonusPct, 10);

  // Full NAP enforcement via alliance: war, sov siege, territory raid all blocked
  assert.equal((await call('POST', `/v1/gangs/war/${gB}`, { token: bossA.token })).body.error, 'pact', 'alliance blocks family war');
  await pool.query('UPDATE districts SET holder_gang=$1 WHERE id=$2', [gB, 'docks']);
  await pool.query("UPDATE characters SET loc='docks' WHERE id IN ($1,$2)", [bossA.id, bossB.id]);
  assert.equal((await call('POST', '/v1/sov/docks/build', { token: bossB.token, body: { windowHour: 0 } })).code, 200);
  assert.equal((await call('POST', '/v1/territory/docks/establish', { token: bossB.token, body: { kind: 'numbers' } })).code, 200);
  await pool.query("UPDATE territory_rackets SET last_income_at = now() - interval '6 hours' WHERE district_id='docks'");
  assert.equal((await call('POST', '/v1/sov/docks/siege', { token: bossA.token })).body.error, 'pact', 'alliance blocks sov siege');
  assert.equal((await call('POST', '/v1/territory/docks/raid', { token: bossA.token })).body.error, 'pact', 'alliance blocks territory raid');

  // Max 2 alliances cap: A allies with C (2nd), then cannot ally with D (3rd)
  assert.equal((await call('POST', `/v1/diplomacy/alliance/${gC}`, { token: bossA.token })).code, 200);
  assert.equal((await call('POST', `/v1/diplomacy/alliance/${gA}`, { token: bossC.token })).code, 200);
  assert.equal((await call('POST', `/v1/diplomacy/alliance/${gD}`, { token: bossA.token })).body.error, 'alliance_cap', 'max 2 active alliances enforced');

  // Breaking pact route rejects alliance
  assert.equal((await call('DELETE', `/v1/diplomacy/pact/${gC}`, { token: bossA.token })).body.error, 'not_pact');

  // Clean break alliance A-C: no oathbreak mark, notice sent to ally
  const brkAC = await call('POST', `/v1/diplomacy/alliance/${gC}/break`, { token: bossA.token });
  assert.equal(brkAC.code, 200, `break alliance: ${JSON.stringify(brkAC.body)}`);
  assert.equal(brkAC.body.broken, true);
  assert.equal(brkAC.body.wasActive, true);
  assert.equal(await allianceActive(pool, gA, gC), false);
  const dipBoardAfterBreak = (await call('GET', '/v1/diplomacy', { token: bossA.token })).body;
  assert.equal(dipBoardAfterBreak.oathbreaker, null, 'breaking alliance cleanly sets no oathbreaker mark');
  const breakNotif = (await pool.query(
    "SELECT 1 FROM notifications WHERE character_id=$1 AND type='alliance_broken'",
    [bossC.id],
  )).rows[0];
  assert.ok(breakNotif, 'ally notified when alliance is broken');

  // Diplomacy alliance flow is §10.4-neutral (zero ledger rows outside sov/territory setup — check pure alliance C<->D)
  const txBeforePureAlly = Number((await pool.query('SELECT COUNT(*) AS c FROM transactions')).rows[0].c);
  assert.equal((await call('POST', `/v1/diplomacy/alliance/${gD}`, { token: bossC.token })).code, 200);
  assert.equal((await call('POST', `/v1/diplomacy/alliance/${gC}`, { token: bossD.token })).code, 200);
  assert.equal((await call('POST', `/v1/diplomacy/alliance/${gD}/break`, { token: bossC.token })).code, 200);
  assert.equal(Number((await pool.query('SELECT COUNT(*) AS c FROM transactions')).rows[0].c), txBeforePureAlly, 'alliance propose/accept/break is §10.4-neutral');
  assert.ok(txBeforeAlliance >= 0);

  // Telemetry recorded for diplomacy events
  const dipEvents = (await pool.query(
    "SELECT DISTINCT event FROM telemetry WHERE event LIKE 'diplomacy_%'",
  )).rows.map((r) => r.event);
  for (const ev of ['diplomacy_alliance_propose', 'diplomacy_alliance_accept', 'diplomacy_alliance_break']) {
    assert.ok(dipEvents.includes(ev), `expected telemetry event ${ev}, got ${JSON.stringify(dipEvents)}`);
  }

  // ═══ 2. CITADELS / SOVEREIGNTY: FORTIFY, EFFECTIVE STAT, ENERGY/HEAT, ALLY ALERTS, HOT LOOT ═══
  // Upgrade docks to Tier 2 Fort so breach downgrades instead of razing on first hit
  assert.equal((await call('POST', '/v1/sov/docks/upgrade', { token: bossB.token })).code, 200);

  // Non-command role cannot fortify
  assert.equal((await call('POST', '/v1/sov/docks/fortify', { token: mateB.token })).body.error, 'rank');

  const gBTreasuryBeforeFort = Number((await pool.query('SELECT treasury FROM gangs WHERE id=$1', [gB])).rows[0].treasury);
  const expectedFortCost = Math.round(SOV.TIERS[1].upkeepPerDay * 0.5);
  const fortRes = await call('POST', '/v1/sov/docks/fortify', { token: bossB.token });
  assert.equal(fortRes.code, 200, `fortify sov: ${JSON.stringify(fortRes.body)}`);
  assert.equal(fortRes.body.fortified, true);
  assert.equal(fortRes.body.cost, expectedFortCost);
  assert.equal(fortRes.body.resistPct, SOV_FORTIFY_RESIST_PCT);
  assert.ok(fortRes.body.fortifiedSeconds > 20000);

  const gBTreasuryAfterFort = Number((await pool.query('SELECT treasury FROM gangs WHERE id=$1', [gB])).rows[0].treasury);
  assert.equal(gBTreasuryAfterFort, gBTreasuryBeforeFort - expectedFortCost, 'fortify debited family treasury accurately');

  // Re-fortifying within 6h hits cooldown
  assert.equal((await call('POST', '/v1/sov/docks/fortify', { token: bossB.token })).body.error, 'cooldown');

  // Garrison bonus reflects +25% fortification
  const boostedGar = await sovGarrisonBonus(pool, 'docks');
  assert.equal(boostedGar, Math.round(SOV.TIERS[1].garrison * 1.25), 'fortified stronghold boosts garrison by +25%');

  const sovBoardB = (await call('GET', '/v1/sov', { token: bossB.token })).body;
  const docksSov = sovBoardB.structures.find((s) => s.district === 'docks');
  assert.equal(docksSov.fortified, true);
  assert.equal(docksSov.resistPct, 25);
  assert.equal(docksSov.garrison, boostedGar);

  // Siege by non-allied attacker bossC:
  // First verify low energy is rejected without debiting treasury
  await pool.query("UPDATE characters SET loc='docks', energy=5, heat=10, muscle=40, cunning=30 WHERE id=$1", [bossC.id]);
  const cTreasPre = Number((await pool.query('SELECT treasury FROM gangs WHERE id=$1', [gC])).rows[0].treasury);
  assert.equal((await call('POST', '/v1/sov/docks/siege', { token: bossC.token })).body.error, 'energy', 'siege requires 10 energy');
  assert.equal(Number((await pool.query('SELECT treasury FROM gangs WHERE id=$1', [gC])).rows[0].treasury), cTreasPre, 'energy failure leaves treasury untouched');

  // Verify effectiveStat + fortification + alliance defense alter siege P in rng_audit
  // Give bossC a real equipped Hot Loot gear item with muscle/cunning bonus from HOT_LOOT_CATALOG
  const statHl = HOT_LOOT_CATALOG.find((it) => it.kind === 'gear' && (Number(it.fx?.muscle || 0) > 0 || Number(it.fx?.cunning || 0) > 0));
  assert.ok(statHl, 'HOT_LOOT_CATALOG has a stat-boosting gear item');
  const hlMuscle = Number(statHl.fx?.muscle || 0);
  const hlCunning = Number(statHl.fx?.cunning || 0);
  await pool.query("UPDATE characters SET loc='docks', energy=50, heat=10, muscle=40, cunning=30 WHERE id=$1", [bossC.id]);
  await pool.query(
    `INSERT INTO character_hot_loot (id, character_id, account_id, item_id, tier, kind, equipped, consumed, source)
     VALUES ($1,$2,$3,$4,$5,'gear',true,false,'test')`,
    [crypto.randomUUID(), bossC.id, bossC.accountId, statHl.id, statHl.tier],
  );
  delete process.env.SOV_SIEGE_P;
  const siegeProbe = await call('POST', '/v1/sov/docks/siege', { token: bossC.token });
  assert.equal(siegeProbe.code, 200, `siege probe: ${JSON.stringify(siegeProbe.body)}`);
  const cAfterProbe = (await pool.query('SELECT energy, heat FROM characters WHERE id=$1', [bossC.id])).rows[0];
  assert.ok(Math.abs(Number(cAfterProbe.energy) - (50 - SOV_SIEGE_ENERGY)) < 0.5, `siege deducted 10 energy (got ${cAfterProbe.energy})`);
  assert.ok(Math.abs(Number(cAfterProbe.heat) - (10 + SOV_SIEGE_HEAT)) < 0.5, `siege added +8 heat (got ${cAfterProbe.heat})`);

  // Check rng_audit recorded effectiveStat + fortified + allied resistance
  const rngRow = (await pool.query(
    "SELECT outcome FROM rng_audit WHERE character_id=$1 AND action='sov:siege:docks' ORDER BY at DESC LIMIT 1",
    [bossC.id],
  )).rows[0];
  assert.ok(rngRow, 'siege wrote rng_audit');
  const pMatch = rngRow.outcome.match(/P ([0-9.]+)/);
  assert.ok(pMatch, `rng_audit outcome contains P: ${rngRow.outcome}`);
  const effAtk = (40 + hlMuscle) + (30 + hlCunning) * 0.5;
  const rawExpectedP = SOV.SIEGE_BASE_P + effAtk / SOV.SIEGE_STAT_SCALE - SOV.SIEGE_TIER_P;
  const expectedP = Math.max(SOV.SIEGE_MIN_P, Math.min(SOV.SIEGE_MAX_P, rawExpectedP * 0.75 * 0.90));
  assert.ok(Math.abs(Number(pMatch[1]) - expectedP) < 0.002, `expected P ~${expectedP.toFixed(3)}, got ${pMatch[1]}`);

  // Defender family members AND allied family A received notifications!
  const defNotifs = (await pool.query(
    "SELECT character_id FROM notifications WHERE type='sov_sieged' AND character_id IN ($1,$2)",
    [bossB.id, mateB.id],
  )).rows;
  assert.equal(defNotifs.length, 2, 'defending family members notified of Citadel siege');
  const allyNotif = (await pool.query(
    "SELECT character_id FROM notifications WHERE type='ally_sov_sieged' AND character_id=$1",
    [bossA.id],
  )).rows[0];
  assert.ok(allyNotif, 'allied family notified when ally Citadel is sieged');

  // Force a successful Citadel breach -> awards hot loot (`source: 'sov_siege'`)
  await pool.query("UPDATE sov_structures SET tier=2 WHERE district_id='docks'");
  await pool.query("DELETE FROM sov_siege_cooldowns WHERE district_id='docks'");
  await pool.query("UPDATE characters SET energy=50, health=100, loc='docks' WHERE id=$1", [bossC.id]);
  process.env.SOV_SIEGE_P = '1';
  process.env.HOT_LOOT_ACTIVITY_DROP_P = '1';
  const siegeWin = await call('POST', '/v1/sov/docks/siege', { token: bossC.token });
  delete process.env.SOV_SIEGE_P;
  delete process.env.HOT_LOOT_ACTIVITY_DROP_P;
  assert.equal(siegeWin.code, 200, `siege win: ${JSON.stringify(siegeWin.body)}`);
  assert.equal(siegeWin.body.win, true);
  assert.ok(siegeWin.body.hotLootDrop, 'successful Citadel breach awards hot loot drop');

  // Verify sov telemetry events
  const sovEvents = (await pool.query(
    "SELECT DISTINCT event FROM telemetry WHERE event LIKE 'sov_%'",
  )).rows.map((r) => r.event);
  for (const ev of ['sov_build', 'sov_upgrade', 'sov_fortify', 'sov_siege']) {
    assert.ok(sovEvents.includes(ev), `expected telemetry event ${ev}, got ${JSON.stringify(sovEvents)}`);
  }

  // ═══ 3. TERRITORY SPECIALIST EFFECTIVE STAT + ALLY DEFENSE + RAID HOT LOOT + DAILY BUMP ═══
  // Verify territoryOf surfaces alliedDefenseBonusPct = 10 for allied gang gB
  const terrB = (await call('GET', '/v1/territory', { token: bossB.token })).body.territory;
  const docksTerr = terrB.find((t) => t.district === 'docks');
  assert.equal(docksTerr.alliedDefenseBonusPct, 10, 'territoryOf exposes +10% allied defense bonus');
  assert.ok(docksTerr.allies.some((a) => a.gangId === gA));

  // Give mateB raw muscle=20, cunning=12 PLUS high-stat equipped Hot Loot item -> fortBonus strictly exceeds raw floor(32/8)=4
  const bigStatHl = HOT_LOOT_CATALOG
    .filter((it) => it.kind === 'gear' && (Number(it.fx?.muscle || 0) + Number(it.fx?.cunning || 0)) >= 8)
    .sort((a, b) => (Number(b.fx?.muscle || 0) + Number(b.fx?.cunning || 0)) - (Number(a.fx?.muscle || 0) + Number(a.fx?.cunning || 0)))[0];
  assert.ok(bigStatHl, 'HOT_LOOT_CATALOG has a gear item with >= 8 combined muscle+cunning');
  const specBonus = Number(bigStatHl.fx?.muscle || 0) + Number(bigStatHl.fx?.cunning || 0);
  await pool.query('UPDATE characters SET muscle=20, cunning=12, respect=1000 WHERE id=$1', [mateB.id]);
  await pool.query(
    `INSERT INTO character_hot_loot (id, character_id, account_id, item_id, tier, kind, equipped, consumed, source)
     VALUES ($1,$2,$3,$4,$5,'gear',true,false,'test')`,
    [crypto.randomUUID(), mateB.id, mateB.accountId, bigStatHl.id, bigStatHl.tier],
  );
  const assignSpec = await call('POST', '/v1/territory/docks/specialist', {
    token: bossB.token,
    body: { memberId: mateB.id },
  });
  assert.equal(assignSpec.code, 200, `assign specialist: ${JSON.stringify(assignSpec.body)}`);
  assert.equal(assignSpec.body.fortBonus, Math.floor((20 + 12 + specBonus) / 8), 'assignSpecialist snapshots effectiveStat including hot loot');
  assert.ok(assignSpec.body.fortBonus > 4, 'specialist fortBonus strictly reflects effectiveStat boost');

  // Territory op bumps daily counter 'territory'
  const opRes = await call('POST', '/v1/territory/docks/op', { token: bossB.token });
  assert.equal(opRes.code, 200, `territory op: ${JSON.stringify(opRes.body)}`);
  const dailyB = (await pool.query('SELECT counters FROM daily_progress WHERE character_id=$1 AND day=$2', [bossB.id, dayOf()])).rows[0];
  assert.equal(JSON.parse(dailyB.counters).territory, 1, 'runTerritoryOp bumps daily territory counter');

  // Territory rival raid win: hot loot (`source: 'territory_raid'`) + daily counter 'territory'
  await pool.query("UPDATE territory_rackets SET last_income_at = now() - interval '6 hours', raid_cd_until=NULL WHERE district_id='docks'");
  await pool.query("UPDATE characters SET loc='docks', energy=100, respect=5000, health=100 WHERE id=$1", [bossC.id]);
  process.env.TERRITORY_RIVAL_RAID_P = '1';
  process.env.HOT_LOOT_ACTIVITY_DROP_P = '1';
  const terrRaid = await call('POST', '/v1/territory/docks/raid', { token: bossC.token });
  delete process.env.TERRITORY_RIVAL_RAID_P;
  delete process.env.HOT_LOOT_ACTIVITY_DROP_P;
  assert.equal(terrRaid.code, 200, `territory raid: ${JSON.stringify(terrRaid.body)}`);
  assert.equal(terrRaid.body.win, true);
  assert.ok(terrRaid.body.hotLootDrop, 'successful territory raid awards hot loot drop');
  const dailyC = (await pool.query('SELECT counters FROM daily_progress WHERE character_id=$1 AND day=$2', [bossC.id, dayOf()])).rows[0];
  assert.equal(JSON.parse(dailyC.counters).territory, 1, 'raidRivalRacket win bumps daily territory counter');

  // ═══ 4. NPC BLOOD WARS: EFFECTIVE STAT, MULTI-MEMBER VICTORY REWARDS, RARE+ HOT LOOT, TELEMETRY ═══
  const npcFounder = await mk('NpcDon');
  const npcGangId = await fundAndFound(npcFounder, 'The Brass Ring', 'BRS', 0);
  await pool.query('UPDATE gangs SET npc_flag=true, war_pool=$2, war_pool_at=now(), held_by_gang=NULL WHERE id=$1', [npcGangId, FAMILY_WAR.POOL_MAX]);

  // Build a 4-member player family: bossD (declarer), raider1 (raids 1-4), raider2 (winning raid 5), idler (never raided)
  const raider1 = await mk('WarR1');
  const raider2 = await mk('WarR2');
  const idler = await mk('WarIdl');
  for (const m of [raider1, raider2, idler]) {
    await pool.query('UPDATE characters SET respect=6000, muscle=40, cunning=30, energy=100, ammo=200 WHERE id=$1', [m.id]);
    assert.equal((await call('POST', `/v1/gangs/${gD}/join`, { token: m.token })).code, 200);
  }
  const repBossPre = Number((await pool.query('SELECT respect FROM characters WHERE id=$1', [bossD.id])).rows[0].respect);
  const repR1Pre = Number((await pool.query('SELECT respect FROM characters WHERE id=$1', [raider1.id])).rows[0].respect);
  const repR2Pre = Number((await pool.query('SELECT respect FROM characters WHERE id=$1', [raider2.id])).rows[0].respect);
  const repIdlerPre = Number((await pool.query('SELECT respect FROM characters WHERE id=$1', [idler.id])).rows[0].respect);

  // Declare formal Blood War
  const declRes = await call('POST', `/v1/npcfamily/${npcGangId}/war`, { token: bossD.token });
  assert.equal(declRes.code, 200, `declare npc war: ${JSON.stringify(declRes.body)}`);
  const declTel = (await pool.query(
    "SELECT 1 FROM telemetry WHERE account_id=$1 AND event='family_war_declare'",
    [bossD.accountId],
  )).rows[0];
  assert.ok(declTel, 'declareNpcWar records telemetry');

  // Raider 1 lands raids 1..(WIN_SCORE - 1)
  process.env.FAMILY_RAID_P = '1';
  for (let i = 0; i < FAMILY_WAR.WAR.WIN_SCORE - 1; i++) {
    await pool.query('UPDATE characters SET family_raid_at=NULL, energy=100, ammo=100, hosp_until=NULL WHERE id=$1', [raider1.id]);
    await pool.query('UPDATE gangs SET war_pool=$2, war_pool_at=now() WHERE id=$1', [npcGangId, FAMILY_WAR.POOL_MAX]);
    const rr = await call('POST', `/v1/npcfamily/${npcGangId}/raid`, { token: raider1.token });
    assert.equal(rr.code, 200, `war raid ${i + 1}: ${JSON.stringify(rr.body)}`);
    assert.equal(rr.body.warWon, false);
  }

  // Raider 2 lands the winning raid -> Blood War victory!
  await pool.query('UPDATE characters SET family_raid_at=NULL, energy=100, ammo=100, hosp_until=NULL WHERE id=$1', [raider2.id]);
  await pool.query('UPDATE gangs SET war_pool=$2, war_pool_at=now() WHERE id=$1', [npcGangId, FAMILY_WAR.POOL_MAX]);
  const winRaid = await call('POST', `/v1/npcfamily/${npcGangId}/raid`, { token: raider2.token });
  delete process.env.FAMILY_RAID_P;
  assert.equal(winRaid.code, 200, `winning blood war raid: ${JSON.stringify(winRaid.body)}`);
  assert.equal(winRaid.body.warWon, true);
  assert.equal(winRaid.body.warParticipants, 3, 'declarer + raider1 + raider2 credited (not idler)');
  assert.ok(winRaid.body.hotLootDrop, 'blood war victory grants rare+ hot loot drop');
  assert.ok(['rare', 'epic', 'legendary', 'immortal'].includes(winRaid.body.hotLootDrop.tier),
    `blood war drop respects rare tier floor, got ${winRaid.body.hotLootDrop.tier}`);

  const winsOf = async (aid) => Number((await pool.query('SELECT family_wars_won FROM account_persistent WHERE account_id=$1', [aid])).rows[0].family_wars_won);
  assert.equal(await winsOf(bossD.accountId), 1, 'declarer credited family_wars_won');
  assert.equal(await winsOf(raider1.accountId), 1, 'participating raider1 credited family_wars_won');
  assert.equal(await winsOf(raider2.accountId), 1, 'winning raider2 credited family_wars_won');
  assert.equal(await winsOf(idler.accountId), 0, 'non-participating member not credited');

  const repOf = async (cid) => Number((await pool.query('SELECT respect FROM characters WHERE id=$1', [cid])).rows[0].respect);
  assert.equal(await repOf(bossD.id), repBossPre + 100, 'declarer participant awarded +100 respect');
  assert.equal(await repOf(raider1.id), repR1Pre + 100, 'raider1 participant awarded +100 respect');
  assert.ok(await repOf(raider2.id) >= repR2Pre + 250, 'winning raider2 awarded +250 respect');
  assert.equal(await repOf(idler.id), repIdlerPre, 'non-participating member gets no war respect');

  // ═══ 5. OPENAPI CONTRACTS & §10.4 LEDGER INVARIANTS ═══
  const oapi = (await call('GET', '/openapi.json')).body;
  assert.equal(oapi.paths['/v1/sov/{district}/fortify']?.post?.operationId, 'fortifySovStronghold');
  assert.equal(oapi.paths['/v1/diplomacy/alliance/{gangId}']?.post?.operationId, 'proposeOrAcceptFamilyAlliance');
  assert.equal(oapi.paths['/v1/diplomacy/alliance/{gangId}/break']?.post?.operationId, 'breakFamilyAlliance');

  const inv = await runLedgerInvariants(pool, { alert: false });
  const treasCheck = inv.checks.find((c) => c.name === 'gang treasuries');
  const vocabCheck = inv.checks.find((c) => c.name === 'reason vocabulary');
  assert.equal(treasCheck.ok, true, `gang treasuries §10.4 invariant drifted: ${JSON.stringify(treasCheck)}`);
  assert.equal(vocabCheck.ok, true, `reason vocabulary §10.4 invariant failed: ${JSON.stringify(vocabCheck)}`);

  console.log('✅ Depth Wave 2 Worker C test passed — diplomacy mutual defense alliances (NAP/cap/clean break/telemetry/§10.4-neutral), sov fortify/effectiveStat/energy+heat/ally alerts/breach hot loot, territory effectiveStat specialist/ally defense/raid loot/daily bump, NPC blood war multi-member credit/respect/rare+ hot loot/telemetry, OpenAPI contracts & §10.4 invariants');
} finally {
  await app.close();
}
