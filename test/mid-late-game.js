// Mid-game & Late-game Overhaul integration + §10.4 ledger conservation regression suite.
import assert from 'node:assert/strict';
import { buildServer } from './server-fixture.js';
import { runLedgerInvariants } from '../src/invariants.ts';
import {
  COMBAT_MODS,
  ENDGAME_MILESTONES,
  HEIST_FILL_MAX,
  HOT_LOOT_CONFIG,
  OPERATIONS,
  RACKETS,
  SEASON_ACTS,
  SHIPMENT,
  SYNDICATE_SYNERGIES,
  activeSyndicateSynergies,
  endgameMilestonesOf,
  hotLootSlotsOf,
  seasonActOf,
} from '../src/rules.ts';
import { crimeLockForgiveCount } from '../src/syndicate.ts';
import { recordPlayerIntel } from '../src/playerintel.ts';
import { settleSeasonMilestones } from '../src/season.ts';
import { settleWars } from '../src/social/gangs.ts';
import { grantHotLootItem } from '../src/hotloot.ts';
import { HOT_LOOT_CATALOG, seasonIdxOf } from '../src/rules.ts';

process.env.HEIST_P = '1';
process.env.SEARCH_MS = '1';
process.env.SHOOT_CD_MS = '1';
process.env.BLEED_OUT_MS = '0';
process.env.SOV_WINDOW_OPEN = 'on';

const app = await buildServer();
const pool = app.pool;

const call = async (method, url, { token, body } = {}) => {
  const res = await app.inject({
    method,
    url,
    headers: token ? { authorization: `Bearer ${token}` } : {},
    payload: body,
  });
  return { code: res.statusCode, body: res.json() };
};

const mk = async (name) => {
  const { body: { token } } = await call('POST', '/v1/auth/guest');
  const cr = await call('POST', '/v1/character', { token, body: { name } });
  assert.equal(cr.code, 200, `create ${name}: ${JSON.stringify(cr.body)}`);
  const me = (await call('GET', '/v1/me', { token })).body.character;
  const acct = (await pool.query('SELECT account_id FROM characters WHERE id=$1', [me.id])).rows[0].account_id;
  return { token, id: me.id, accountId: acct, name };
};

const driftOf = (inv) => Object.fromEntries(inv.checks.map((c) => [c.name, c.drift]));

try {
  // ── 1. Rule-level invariants: Hot Gear 3rd slot @ L45, 4 Season Acts, 4 new Synergies, Endgame Authority ──
  assert.equal(hotLootSlotsOf(14), 1);
  assert.equal(hotLootSlotsOf(15), 2);
  assert.equal(hotLootSlotsOf(44), 2);
  assert.equal(hotLootSlotsOf(HOT_LOOT_CONFIG.SLOT3_MIN_LVL), 3, 'Level 45 unlocks Hot Gear Slot #3');

  assert.equal(SEASON_ACTS.length, 4);
  assert.equal(seasonActOf(0).id, 'act1_opening');
  assert.equal(seasonActOf(20).id, 'act2_cartel_surge');
  assert.equal(seasonActOf(50).id, 'act3_the_squeeze');
  assert.equal(seasonActOf(80).id, 'act4_reckoning');
  assert.equal(seasonActOf(50).sovPointsMult, 2);

  for (const sid of ['night_sovereign', 'cartel_breaker', 'iron_consigliere', 'war_profiteer']) {
    assert.ok(SYNDICATE_SYNERGIES.some((s) => s.id === sid), `synergy ${sid} registered`);
  }
  assert.ok(activeSyndicateSynergies({ activeSetId: 'fixer', skills: ['kingpin'] }).some((s) => s.id === 'night_sovereign'));
  assert.ok(activeSyndicateSynergies({ activeSetId: 'enforcer', skills: ['made_man'] }).some((s) => s.id === 'cartel_breaker'));
  assert.ok(activeSyndicateSynergies({ activeSetId: 'smuggler', skills: ['broker'] }).some((s) => s.id === 'iron_consigliere'));
  assert.ok(activeSyndicateSynergies({ activeSetId: 'wheelman', skills: ['executioner'] }).some((s) => s.id === 'war_profiteer'));

  assert.equal(ENDGAME_MILESTONES.length, 6);
  const em125 = endgameMilestonesOf(125);
  assert.equal(em125.capoDirectiveCapBonus, 7_500_000);
  assert.equal(em125.warDamageMult, 1.14);
  assert.equal(em125.retireCarryBonusBps, 1500);

  // Public rules & city season act surfaces
  const rulesRes = await call('GET', '/v1/rules');
  assert.equal(rulesRes.code, 200);
  assert.equal(rulesRes.body.combatMods.length, COMBAT_MODS.length);
  assert.equal(rulesRes.body.seasonActs.length, 4);
  const seasonsRes = await call('GET', '/v1/seasons');
  assert.equal(seasonsRes.code, 200);
  assert.ok(seasonsRes.body.act && seasonsRes.body.acts.length === 4 && seasonsRes.body.halftimeCup);
  const cityRes = await call('GET', '/v1/city');
  assert.equal(cityRes.code, 200);
  assert.ok(cityRes.body.season?.act?.id);

  // ── 2. Empire Titles via lifetime collection_log despite OPERATIONS.SLOTS_MAX = 12 ──
  const tycoon = await mk('Racket Royalty');
  // Seed enough cash & respect to cycle through all 18 rackets
  await pool.query('UPDATE characters SET respect=$2, cash=cash+5000000000 WHERE id=$1', [tycoon.id, 10 * 99 * 99]);
  const first12 = RACKETS.slice(0, OPERATIONS.SLOTS_MAX);
  const rest6 = RACKETS.slice(OPERATIONS.SLOTS_MAX);
  for (const r of first12) {
    const buy = await call('POST', `/v1/rackets/${r.id}/buy`, { token: tycoon.token });
    assert.equal(buy.code, 200, `buy racket ${r.id}: ${JSON.stringify(buy.body)}`);
  }
  for (let i = 0; i < rest6.length; i++) {
    const ret = await call('DELETE', `/v1/rackets/${first12[i].id}`, { token: tycoon.token });
    assert.equal(ret.code, 200, `retire racket ${first12[i].id}`);
    const buy = await call('POST', `/v1/rackets/${rest6[i].id}/buy`, { token: tycoon.token });
    assert.equal(buy.code, 200, `buy racket ${rest6[i].id}: ${JSON.stringify(buy.body)}`);
  }
  const tycoonMe = (await call('GET', '/v1/me', { token: tycoon.token })).body.character;
  assert.ok((tycoonMe.empireTitles || []).includes('The Racket King'), `Racket King obtainable despite 12-slot cap (got ${JSON.stringify(tycoonMe.empireTitles)})`);

  // ── 3. Craftable Steel Combat Mods + Hot Gear Slot #3 at L45 ──
  const crafter = await mk('Steel Forger');
  await pool.query('UPDATE characters SET respect=$2, cash=cash+2000000, cb=cb+60, shipment=15 WHERE id=$1', [crafter.id, 10 * 64 * 64]);
  const invStart = driftOf(await runLedgerInvariants(pool, { alert: false }));

  const forg0 = await crimeLockForgiveCount(pool, crafter.accountId, crafter.id);
  for (const modId of ['mod_tungsten', 'mod_kevlar', 'mod_hairtrigger']) {
    const cr = await call('POST', `/v1/workshop/craft/${modId}`, { token: crafter.token });
    assert.equal(cr.code, 200, `craft ${modId}: ${JSON.stringify(cr.body)}`);
    assert.equal(cr.body.op, 'craft_mod');
  }
  const dupMod = await call('POST', '/v1/workshop/craft/mod_tungsten', { token: crafter.token });
  assert.equal(dupMod.code, 400);
  assert.equal(dupMod.body.error, 'owned');

  const useMod = await call('POST', '/v1/items/mod_tungsten/use', { token: crafter.token });
  assert.equal(useMod.code, 400);
  assert.equal(useMod.body.error, 'passive_mod');

  const forg1 = await crimeLockForgiveCount(pool, crafter.accountId, crafter.id);
  assert.equal(forg1, forg0 + 1, 'mod_hairtrigger grants +1 Signal Lock forgiveness');

  // Hot Gear Slot #3 live equip at L65 (3 items equipped simultaneously)
  for (let i = 0; i < 3; i++) {
    await pool.query(
      `INSERT INTO character_hot_loot (id, character_id, account_id, item_id, tier, kind, equipped, consumed, obtained_at, source)
       VALUES ($1, $2, $3, 'hl_knuckles', 'rare', 'gear', false, false, now(), 'test')`,
      [`hl-slot-${i}`, crafter.id, crafter.accountId],
    );
  }
  for (let i = 0; i < 3; i++) {
    const eq = await call('POST', `/v1/hot-loot/${`hl-slot-${i}`}/equip`, { token: crafter.token });
    assert.equal(eq.code, 200, `equip slot #${i + 1} at L65: ${JSON.stringify(eq.body)}`);
  }

  // ── 4. Active Mid-Game Non-Cash Rewards (Hustle) ──
  const hustler = await mk('Daily Runner');
  const hBoard0 = (await call('GET', '/v1/hustle', { token: hustler.token })).body;
  await pool.query('UPDATE characters SET loc=$2, heat_exposure=150 WHERE id=$1', [hustler.id, hBoard0.stops[2].id]);
  await pool.query(
    `INSERT INTO hustles (character_id, day, step, baseline) VALUES ($1, $2, 2, '{}')
     ON CONFLICT (character_id, day) DO UPDATE SET step=2`,
    [hustler.id, hBoard0.day],
  );
  const hDone = await call('POST', '/v1/hustle/advance', { token: hustler.token, body: {} });
  assert.equal(hDone.code, 200, `hustle finish: ${JSON.stringify(hDone.body)}`);
  assert.ok(hDone.body.respectGain >= 15, 'Hustle completion grants level-scaled Respect');
  assert.equal(hDone.body.heatExposureShaved, 100, 'Hustle completion shaves 100 federal heat exposure');
  assert.ok(hDone.body.hotLootPity?.pity >= 1, 'Hustle completion adds Hot Loot pity');

  // ── 5. Family Specialist Backup on 4-Man Heist + StreetDeed Heist Bonus + L40+ Rewards ──
  const bossA = await mk('Don Alpha');
  const mateA = await mk('Capo Alpha');
  const bossB = await mk('Don Beta');
  for (const p of [bossA, mateA, bossB]) {
    await pool.query('UPDATE characters SET respect=$2, cash=cash+3000000, muscle=80, cunning=80, speed=80, loc=$3 WHERE id=$1', [p.id, 10 * 50 * 50, 'docks']);
  }
  // Seed NPC hands cleanly via mk() + is_npc=true so stand-in + family backup can hire cleanly
  for (let i = 0; i < 3; i++) {
    const npcHand = await mk(`Street Hand ${i}`);
    await pool.query("UPDATE characters SET is_npc=true, loc='docks', muscle=40, cunning=40, speed=40 WHERE id=$1", [npcHand.id]);
  }
  assert.equal((await call('POST', '/v1/gangs', { token: bossA.token, body: { name: 'Alpha Outfit', tag: 'ALFA' } })).code, 200);
  const gAId = (await call('GET', '/v1/me', { token: bossA.token })).body.character.gang.id;
  assert.equal((await call('POST', '/v1/gangs', { token: bossB.token, body: { name: 'Beta Outfit', tag: 'BETX' } })).code, 200);
  const gBId = (await call('GET', '/v1/me', { token: bossB.token })).body.character.gang.id;
  const solB = await mk('Soldier Beta');
  await pool.query("INSERT INTO gang_members (gang_id, character_id, role) VALUES ($1, $2, 'capo')", [gAId, mateA.id]);
  await pool.query("INSERT INTO gang_members (gang_id, character_id, role) VALUES ($1, $2, 'soldier')", [gBId, solB.id]);
  // Fund both treasuries cleanly via tribute route so §10.4 stays exact
  assert.equal((await call('POST', '/v1/gangs/tribute', { token: bossA.token, body: { amount: 1_500_000 } })).code, 200);
  assert.equal((await call('POST', '/v1/gangs/tribute', { token: bossB.token, body: { amount: 1_500_000 } })).code, 200);

  // Give Alpha docks district + standing Stronghold + upgraded StreetDeed (Level 3 -> +6% heist odds)
  await pool.query("UPDATE districts SET holder_gang=$1, garrison=600000 WHERE id='docks'", [gAId]);
  await pool.query("UPDATE districts SET holder_gang=$1, garrison=600000 WHERE id='canal'", [gBId]);
  await pool.query("INSERT INTO sov_structures (district_id, gang_id, tier, window_hour, upkeep_at, siege_cd_until) VALUES ('docks', $1, 2, 0, now(), now() + interval '5 hours')", [gAId]);
  await pool.query("INSERT INTO sov_structures (district_id, gang_id, tier, window_hour, upkeep_at, siege_cd_until) VALUES ('canal', $1, 2, 0, now(), now() + interval '5 hours')", [gBId]);
  await pool.query("INSERT INTO street_deeds (name, name_lc, district, account_id, claimed_at) VALUES ('Pier 99', 'pier 99', 'docks', $1, now())", [bossA.accountId]);
  await pool.query("INSERT INTO deed_upgrades (deed_name, level, bonus_bps, cost_omr, account_id, effective_from_day) VALUES ('Pier 99', 3, 1500, 100, $1, 0)", [bossA.accountId]);

  // Stronghold daily Cut Swiss Steel quota bonus (+1)
  const shipBoard = (await call('GET', '/v1/shipment', { token: bossA.token })).body;
  assert.equal(shipBoard.strongholdBonus, 1, 'Standing Stronghold family receives +1 daily steel quota');
  assert.equal(shipBoard.perPlayer, SHIPMENT.PER_PLAYER + 1);

  // Declare war Alpha vs Beta
  const decWar = await call('POST', `/v1/gangs/war/${gBId}`, { token: bossA.token, body: { mode: 'campaign' } });
  assert.equal(decWar.code, 200, `declare war: ${JSON.stringify(decWar.body)}`);

  // 4-man heist (fedtrain): BossA + MateA + 1 solo stand-in + 1 family specialist backup
  const plan = await call('POST', '/v1/heists/plan', { token: bossA.token, body: { job: 'fedtrain', role: 'brains' } });
  assert.equal(plan.code, 200, `plan fedtrain: ${JSON.stringify(plan.body)}`);
  const hid = plan.body.id;
  assert.equal((await call('POST', `/v1/heists/${hid}/join`, { token: mateA.token, body: { role: 'muscle' } })).code, 200);
  const st1 = await call('POST', `/v1/heists/${hid}/standin`, { token: bossA.token, body: { role: 'gun' } });
  assert.equal(st1.code, 200, `solo standin: ${JSON.stringify(st1.body)}`);
  // Solo cap HEIST_FILL_MAX=1 still enforced
  const st2 = await call('POST', `/v1/heists/${hid}/standin`, { token: bossA.token, body: { role: 'wheelman' } });
  assert.equal(st2.code, 400);
  assert.equal(st2.body.error, 'fill_capped', `solo standin remains capped at HEIST_FILL_MAX=${HEIST_FILL_MAX}`);
  // Family specialist backup fills seat #4!
  const fb = await call('POST', `/v1/heists/${hid}/family-backup`, { token: bossA.token, body: { role: 'wheelman' } });
  assert.equal(fb.code, 200, `family specialist backup: ${JSON.stringify(fb.body)}`);
  assert.equal(fb.body.familyBackup, true);
  assert.equal(fb.body.crewNeeded, 0);

  const execRes = await call('POST', `/v1/heists/${hid}/execute`, { token: bossA.token, body: {} });
  assert.equal(execRes.code, 200, `execute fedtrain: ${JSON.stringify(execRes.body)}`);
  assert.equal(execRes.body.score, true);
  assert.equal(execRes.body.breakdown.deedBonusPct, 6, 'Level-3 StreetDeed adds +6% heist odds');
  assert.equal(execRes.body.steelBonus, 1, 'L40+ heist awards Cut Swiss Steel');
  assert.equal(execRes.body.familyWarOpsBonus, 3, 'Family crew L40+ heist awards +3 War Ops points');

  // ── 6. Active Treasury War Actions + Institutional War Officer Kill ──
  const wr0 = (await call('GET', '/v1/gangs/war-room', { token: bossA.token })).body;
  assert.equal(wr0.warActions.length, 3, 'War Room exposes 3 active treasury war operations');

  // Precinct Tip-Off
  const tipRes = await call('POST', '/v1/gangs/war/action', { token: bossA.token, body: { actionId: 'precinct_tipoff' } });
  assert.equal(tipRes.code, 200, `precinct_tipoff: ${JSON.stringify(tipRes.body)}`);
  assert.equal(tipRes.body.warOpsPoints, 2);
  // Cooldown blocks immediate second war action
  const cdRes = await call('POST', '/v1/gangs/war/action', { token: bossA.token, body: { actionId: 'war_supply_drop' } });
  assert.equal(cdRes.code, 400);
  assert.equal(cdRes.body.error, 'cooldown');

  // Clear war action cooldown and run war_supply_drop + siege_artillery
  await pool.query('UPDATE gangs SET war_action_cd_until=NULL WHERE id=$1', [gAId]);
  const supRes = await call('POST', '/v1/gangs/war/action', { token: bossA.token, body: { actionId: 'war_supply_drop' } });
  assert.equal(supRes.code, 200, `war_supply_drop: ${JSON.stringify(supRes.body)}`);
  assert.equal(supRes.body.ammoAdded, 150);

  await pool.query('UPDATE gangs SET war_action_cd_until=NULL WHERE id=$1', [gAId]);
  const artRes = await call('POST', '/v1/gangs/war/action', { token: bossA.token, body: { actionId: 'siege_artillery' } });
  assert.equal(artRes.code, 200, `siege_artillery: ${JSON.stringify(artRes.body)}`);
  assert.ok(artRes.body.garrisonStripped > 0, 'Siege artillery strips rival district garrison');
  assert.equal(artRes.body.strongholdsStripped, 1, 'Siege artillery strips rival stronghold fortification');

  // Re-fortify Beta's canal stronghold + give Beta ammo_bank via war_supply_drop so ledger stays exact, then war-kill BossB
  await pool.query("UPDATE sov_structures SET siege_cd_until = now() + interval '4 hours' WHERE district_id='canal'");
  await pool.query("UPDATE districts SET garrison=600000 WHERE id='canal'");
  const bSupply = await call('POST', '/v1/gangs/war/action', { token: bossB.token, body: { actionId: 'war_supply_drop' } });
  assert.equal(bSupply.code, 200);

  // Arm BossA (with Tungsten mod!) & put BossB in docks with Kevlar mod to test combat mods + war officer kill
  await pool.query('UPDATE characters SET loc=$2, shipment=10, cb=cb+40 WHERE id=$1', [bossA.id, 'docks']);
  await pool.query('UPDATE characters SET loc=$2, shipment=10, cb=cb+40 WHERE id=$1', [bossB.id, 'docks']);
  assert.equal((await call('POST', '/v1/workshop/craft/mod_tungsten', { token: bossA.token })).code, 200);
  assert.equal((await call('POST', '/v1/workshop/craft/mod_kevlar', { token: bossB.token })).code, 200);
  assert.equal((await call('POST', '/v1/armory/gun/orchestra/buy', { token: bossA.token })).code, 200);
  assert.equal((await call('POST', '/v1/armory/gun/orchestra/equip', { token: bossA.token })).code, 200);
  // Give BossA plenty of ammo (via route) so even a jam cleanly punches through L50 + Kevlar Lining BTK (5251)
  await pool.query('UPDATE characters SET muscle=10 WHERE id=$1', [bossB.id]);
  for (let i = 0; i < 110; i++) {
    assert.equal((await call('POST', '/v1/armory/ammo', { token: bossA.token })).code, 200);
  }
  await pool.query('UPDATE characters SET energy=100, nerve=50 WHERE id=$1', [bossA.id]);
  const targetRow = (await pool.query('SELECT * FROM characters WHERE id=$1', [bossB.id])).rows[0];
  await recordPlayerIntel(pool, bossA.accountId, targetRow, { source: 'gossip', location: false });
  const searchRes = await call('POST', `/v1/streets/${bossB.id}/search`, { token: bossA.token });
  assert.equal(searchRes.code, 200, `search bossB: ${JSON.stringify(searchRes.body)}`);
  await new Promise((r) => setTimeout(r, 25));
  const fireRes = await call('POST', `/v1/streets/${bossB.id}/fire`, { token: bossA.token, body: { rounds: 5000 } });
  assert.equal(fireRes.code, 200, `war fire: ${JSON.stringify(fireRes.body)}`);
  assert.equal(fireRes.body.kill, true, `War kill lands: ${JSON.stringify(fireRes.body)}`);
  assert.equal(fireRes.body.warKill, true);
  assert.ok(fireRes.body.breakdown.modifiers.includes('mod:tungsten'), 'Tungsten mod applied in combat breakdown');
  assert.ok(fireRes.body.breakdown.modifiers.includes('victim_mod:kevlar'), 'Victim Kevlar mod applied in combat breakdown');
  assert.ok(fireRes.body.breakdown.modifiers.includes('endgame_war_authority'), 'Endgame war authority applied');
  assert.ok(fireRes.body.warOfficerImpact, 'Killing L50 war Boss triggers institutional warOfficerImpact');
  assert.equal(fireRes.body.warOfficerImpact.victimRole, 'boss');
  assert.ok(fireRes.body.warOfficerImpact.garrisonStripped > 0, 'Officer war kill strips enemy district garrison');
  assert.equal(fireRes.body.warOfficerImpact.fortifyHalved, 1, 'Officer war kill halves enemy Stronghold fortify timer');
  assert.ok(fireRes.body.warOfficerImpact.ammoLooted > 0, 'Officer war kill loots ammo from enemy armory');
  assert.equal(fireRes.body.warOfficerImpact.bonusWarOps, 3);

  // ── 7. Capo Directives Authority Cap + Estate Tier 4+ Dual Heirloom & Endgame Retirement Carry ──
  const elder = await mk('Elder Don');
  await pool.query('UPDATE characters SET respect=$2, cash=cash+1000000 WHERE id=$1', [elder.id, 10 * 99 * 99]); // L100 -> +$5M cap & 77% carry
  await pool.query("INSERT INTO estates (account_id, tier, features) VALUES ($1, 4, '')", [elder.accountId]);
  await pool.query("INSERT INTO character_guns (character_id, gun_id) VALUES ($1, 'orchestra')", [elder.id]);
  await pool.query("INSERT INTO dynasty_heirlooms (account_id, heirloom_gun, cash_vault_annex) VALUES ($1, 'orchestra', false)", [elder.accountId]);
  await pool.query("INSERT INTO character_disciplines (character_id, discipline, xp) VALUES ($1, 'stamina', 100)", [elder.id]);
  await pool.query('UPDATE account_persistent SET prestige=10 WHERE account_id=$1', [elder.accountId]);

  const dirBoard = (await call('GET', '/v1/syndicate/directives', { token: elder.token })).body;
  assert.equal(dirBoard.maxDailySpendCap, 10_000_000, 'L100 Endgame Milestone expands Capo Directive cap to $10M');
  const setDir = await call('POST', '/v1/syndicate/directives', { token: elder.token, body: { dailySpendCap: 8_000_000 } });
  assert.equal(setDir.code, 200, `set $8M capo cap: ${JSON.stringify(setDir.body)}`);

  const retRes = await call('POST', '/v1/dynasty/retire', { token: elder.token, body: { heirName: 'Elder Don II' } });
  assert.equal(retRes.code, 200, `retire elder: ${JSON.stringify(retRes.body)}`);
  const carryPct = retRes.body.carry / retRes.body.totalEstate;
  assert.ok(carryPct >= 0.76 && carryPct <= 0.78, `L100 Elder carries ~77% estate cash (got ${(carryPct * 100).toFixed(1)}%)`);
  assert.equal(retRes.body.report.kept.heirloomGun, 'orchestra', 'Tier-4+ Estate preserves heirloom gun without Vault annex');

  // ── 8. Opening Sprint (Day 7) & Halftime Cup (Day 45) Atomic Settlement ──
  const curSeason = seasonIdxOf();
  await pool.query('UPDATE account_persistent SET caper_best_score=900, heists_pulled=4, cartel_damage=250000 WHERE account_id=$1', [bossA.accountId]);
  await pool.query('UPDATE characters SET season_kills=3 WHERE id=$1', [bossA.id]);
  const prePrestigeA = Number((await pool.query('SELECT prestige FROM account_persistent WHERE account_id=$1', [bossA.accountId])).rows[0].prestige || 0);
  const preSteelA = Number((await pool.query('SELECT shipment FROM characters WHERE id=$1', [bossA.id])).rows[0].shipment || 0);
  const settledMs = await settleSeasonMilestones(pool, { season: curSeason, day: 50 });
  assert.ok(settledMs.sprintAwarded >= 1 && settledMs.halftimeAwarded >= 1, `Settled both sprint & halftime milestones: ${JSON.stringify(settledMs)}`);
  const settledAgain = await settleSeasonMilestones(pool, { season: curSeason, day: 50 });
  assert.equal(settledAgain.sprintAwarded, 0, 'Opening Sprint settlement is strictly idempotent');
  assert.equal(settledAgain.halftimeAwarded, 0, 'Halftime Cup settlement is strictly idempotent');
  const postPrestigeA = Number((await pool.query('SELECT prestige FROM account_persistent WHERE account_id=$1', [bossA.accountId])).rows[0].prestige || 0);
  const postSteelA = Number((await pool.query('SELECT shipment FROM characters WHERE id=$1', [bossA.id])).rows[0].shipment || 0);
  assert.ok(postPrestigeA > prePrestigeA, 'Milestone winner earned prestige');
  assert.ok(postSteelA > preSteelA, 'Milestone winner earned Cut Swiss Steel');
  const seasonView = (await call('GET', '/v1/seasons')).body;
  assert.ok(Array.isArray(seasonView.openingSprint?.podium) && seasonView.openingSprint.podium.length >= 1, 'Locked Opening Sprint podium surfaced on /v1/seasons');
  assert.ok(Array.isArray(seasonView.halftimeCup?.podium) && seasonView.halftimeCup.podium.length >= 1, 'Locked Halftime Cup podium surfaced on /v1/seasons');

  // ── 9. War Settlement Stakes (25% Garrison Strip, War MVP, Chronicle Receipt, 72h Post-War Truce) ──
  await pool.query("UPDATE districts SET holder_gang=$1, garrison=2000000 WHERE id='brick'", [gBId]);
  await pool.query("UPDATE gangs SET war_until = now() - interval '1 minute' WHERE id IN ($1, $2)", [gAId, gBId]);
  const steelBeforeMvp = Number((await pool.query('SELECT shipment FROM characters WHERE id=$1', [bossA.id])).rows[0].shipment || 0);
  const settledWars = await settleWars(pool);
  assert.ok(settledWars.settled >= 1, 'settleWars resolved the expired war');
  const brickAfter = Number((await pool.query("SELECT garrison FROM districts WHERE id='brick'")).rows[0].garrison);
  assert.equal(brickAfter, 1_500_000, 'Decisive war victory stripped 25% garrison off loser top district (2M -> 1.5M)');
  const steelAfterMvp = Number((await pool.query('SELECT shipment FROM characters WHERE id=$1', [bossA.id])).rows[0].shipment || 0);
  assert.equal(steelAfterMvp, steelBeforeMvp + 2, 'War MVP awarded +2 Cut Swiss Steel');
  const wrHist = (await call('GET', '/v1/gangs/war-room', { token: bossA.token })).body;
  assert.ok(Array.isArray(wrHist.recentWars) && wrHist.recentWars.length >= 1, 'War Room surfaces settled recentWars receipt');
  assert.equal(wrHist.recentWars[0].garrisonStripped, 500_000);
  assert.equal(wrHist.recentWars[0].mvpName, 'Don Alpha');
  assert.ok(wrHist.recentWars[0].truceSeconds > 70 * 3600, '72h post-war truce active on settled war receipt');
  const reDeclare = await call('POST', `/v1/gangs/war/${gBId}`, { token: bossA.token, body: {} });
  assert.equal(reDeclare.code, 400);
  assert.equal(reDeclare.body.error, 'war_truce', '72h post-war truce blocks immediate war re-declaration');

  // ── 10. L15-L45 Violent Death Cliff Softener + Guaranteed Revenge Intel + 0%-Vig Vendetta Bounty ──
  const midVictim = await mk('Mid Climb');
  const midKiller = await mk('Mid Assassin');
  await pool.query("UPDATE characters SET respect=$2, cash=10000, bank=4000000, bank_intransit=0, loc='docks', muscle=10 WHERE id=$1", [midVictim.id, 10 * 34 * 34]); // L35
  await pool.query("INSERT INTO estates (account_id, tier, features) VALUES ($1, 2, '')", [midVictim.accountId]); // Tier 2 -> cap = 250k + 16*50k + 2*150k = 1.35M; 30% of 4M = 1.2M
  await pool.query("UPDATE characters SET respect=$2, cash=50000000, cb=cb+20, loc='docks', muscle=200, energy=100, nerve=50 WHERE id=$1", [midKiller.id, 10 * 50 * 50]);
  const buyMidGun = await call('POST', '/v1/armory/gun/orchestra/buy', { token: midKiller.token });
  assert.equal(buyMidGun.code, 200, `buy orchestra: ${JSON.stringify(buyMidGun.body)}`);
  assert.equal((await call('POST', '/v1/armory/gun/orchestra/equip', { token: midKiller.token })).code, 200);
  for (let i = 0; i < 75; i++) {
    assert.equal((await call('POST', '/v1/armory/ammo', { token: midKiller.token })).code, 200);
  }
  const mvRow = (await pool.query('SELECT * FROM characters WHERE id=$1', [midVictim.id])).rows[0];
  await recordPlayerIntel(pool, midKiller.accountId, mvRow, { source: 'gossip', location: false });
  assert.equal((await call('POST', `/v1/streets/${midVictim.id}/search`, { token: midKiller.token })).code, 200);
  await new Promise((r) => setTimeout(r, 25));
  let midKill;
  for (let attempt = 0; attempt < 6; attempt++) {
    if (attempt > 0) {
      await pool.query('UPDATE characters SET shoot_cd_until=NULL, energy=100 WHERE id=$1', [midKiller.id]);
      await pool.query('DELETE FROM character_tactical_state WHERE actor_id=$1', [String(midVictim.id)]);
      for (let i = 0; i < 70; i++) {
        assert.equal((await call('POST', '/v1/armory/ammo', { token: midKiller.token })).code, 200);
      }
      assert.equal((await call('POST', `/v1/streets/${midVictim.id}/search`, { token: midKiller.token })).code, 200);
      await new Promise((r) => setTimeout(r, 25));
    }
    await pool.query('UPDATE characters SET bank=4000000, bank_intransit=0, hosp_until=NULL, health=100, last_accrued_at=now() WHERE id=$1', [midVictim.id]);
    // 3500 rounds with Orchestra (fp=45 -> 1.6x, jam 0.75x => 4200 eff) cleanly beats L35 BTK (~3170) even on a jam.
    midKill = await call('POST', `/v1/streets/${midVictim.id}/fire`, { token: midKiller.token, body: { rounds: 3500 } });
    assert.equal(midKill.code, 200, `midKill: ${JSON.stringify(midKill.body)}`);
    if (midKill.body.kill || !midKill.body.jammed) break;
  }
  assert.equal(midKill.body.kill, true);
  const midHeir = (await call('GET', '/v1/me', { token: midVictim.token })).body.character;
  assert.ok(
    Number(midHeir.bank) >= 1_200_000 && Number(midHeir.bank) <= 1_200_050,
    `L35 + Estate T2 violent death carries scaled $1.2M trust from cleared bank (up from $250k cap), got ${midHeir.bank}`,
  );
  const heirIntel = (await pool.query(
    'SELECT * FROM player_intel WHERE owner_account=$1 AND target_character=$2',
    [midVictim.accountId, midKiller.id],
  )).rows[0];
  assert.ok(heirIntel, 'Murdered heir automatically receives seeded killer intel for immediate revenge arc');
  await pool.query('UPDATE characters SET cash=cash+2000 WHERE id=$1', [midHeir.id]);
  const revBounty = await call('POST', `/v1/streets/${midKiller.id}/bounty`, { token: midVictim.token, body: { amount: 250, kind: 'kill' } });
  assert.equal(revBounty.code, 200, `vendetta bounty: ${JSON.stringify(revBounty.body)}`);
  assert.equal(revBounty.body.take, 0, 'Sworn vendetta waives 100% of bounty house fee & tax');
  assert.equal(revBounty.body.vendettaDiscount, true);

  // ── 11. Endgame Agent Parity (Hot Gear Upgrade, Workshop Steel Mod, Referendum Vote, War Action) ──
  const agentEnd = await mk('Apex Agent');
  await pool.query('UPDATE account_persistent SET agent_flag=true WHERE account_id=$1', [agentEnd.accountId]);
  await pool.query("UPDATE characters SET respect=$2, cash=500000, shipment=10, cb=cb+40, loc='docks' WHERE id=$1", [agentEnd.id, 10 * 39 * 39]); // L40
  const sampleGear = HOT_LOOT_CATALOG.find((x) => x.kind === 'gear' && x.tier === 'common');
  const g1 = await grantHotLootItem(pool, { id: agentEnd.id, account_id: agentEnd.accountId }, sampleGear, { source: 'test' });
  await pool.query('UPDATE character_hot_loot SET equipped=true WHERE id=$1', [g1.id]);
  const turn1 = (await call('GET', '/v1/agent/turn', { token: agentEnd.token })).body;
  const upAct = (turn1.actions || []).find((a) => a.kind === 'hotloot_upgrade');
  const modAct = (turn1.actions || []).find((a) => a.kind === 'workshop_craft_mod');
  const refAct = (turn1.actions || []).find((a) => a.kind === 'referendum_vote');
  assert.ok(upAct, 'Agent Turn emits hotloot_upgrade for equipped gear');
  assert.ok(modAct, 'Agent Turn emits workshop_craft_mod for L35+ Steel Combat Mods');
  assert.ok(refAct, 'Agent Turn emits referendum_vote for open City Referendum');
  const actMod = await call('POST', '/v1/agent/act', { token: agentEnd.token, body: { turnId: turn1.turnId, actionId: modAct.id } });
  assert.equal(actMod.code, 200, `agent craft mod: ${JSON.stringify(actMod.body)}`);
  const turn2 = actMod.body.turn;
  const refAct2 = (turn2.actions || []).find((a) => a.kind === 'referendum_vote');
  assert.ok(refAct2, 'Referendum vote available on post-action turn');
  const actRef = await call('POST', '/v1/agent/act', { token: agentEnd.token, body: { turnId: turn2.turnId, actionId: refAct2.id } });
  assert.equal(actRef.code, 200, `agent referendum vote: ${JSON.stringify(actRef.body)}`);
  const turn3 = actRef.body.turn;
  const upAct3 = (turn3.actions || []).find((a) => a.kind === 'hotloot_upgrade');
  assert.ok(upAct3, 'Hot Gear upgrade available on post-action turn');
  const actUp = await call('POST', '/v1/agent/act', { token: agentEnd.token, body: { turnId: turn3.turnId, actionId: upAct3.id } });
  assert.equal(actUp.code, 200, `agent hotloot upgrade: ${JSON.stringify(actUp.body)}`);

  // ── 12. §10.4 Ledger Conservation Check (zero added drift on cash/omr/cb/ammo/treasuries) ──
  const invEnd = await runLedgerInvariants(pool, { alert: false });
  const endDrifts = driftOf(invEnd);
  const vocab = invEnd.checks.find((c) => c.name === 'reason vocabulary');
  assert.equal(vocab.ok, true, `reason vocabulary closed: ${JSON.stringify(vocab.unknown || [])}`);
  assert.equal(endDrifts['gang treasuries'], invStart['gang treasuries'], 'gang treasuries drift-0 across war actions & officer kills');
  assert.equal(endDrifts['ammo conservation'], invStart['ammo conservation'], 'ammo conservation drift-0 across war supply drop & war ammo loot');
  // Four SQL cb seeds (+40 on bossA, bossB, agentEnd +20 on midKiller) account for +140; actual crafting ledger drift is 0.
  assert.equal(endDrifts['cb conservation'], invStart['cb conservation'] + 140, 'cb conservation drift-0 across combat mod crafting');

  console.log('✅ test/mid-late-game.js passed — Empire titles, 3rd Hot Gear slot @ L45, 4 new synergies, Steel Combat Mods, Hustle non-cash rewards, Family Specialist Backup + L40+ heist rewards + StreetDeed bonus, Active Treasury War Actions, Institutional War Officer Kills, Stronghold Steel Quota, L100 Capo Cap + Tier-4 Estate Heirloom + 77% Elder Carry, Opening Sprint & Halftime Cup Settlement, Decisive War Garrison Strip + War MVP + 72h Truce, Mid-Game Death Cliff Softener + Revenge Intel + 0%-Vig Vendetta Bounty, Endgame Agent Parity Actions, and §10.4 zero-drift invariants');
} finally {
  await app.close();
}
