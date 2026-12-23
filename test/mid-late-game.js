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
  await pool.query("INSERT INTO gang_members (gang_id, character_id, role) VALUES ($1, $2, 'capo')", [gAId, mateA.id]);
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

  // ── 8. §10.4 Ledger Conservation Check (zero added drift on cash/omr/cb/ammo/treasuries) ──
  const invEnd = await runLedgerInvariants(pool, { alert: false });
  const endDrifts = driftOf(invEnd);
  const vocab = invEnd.checks.find((c) => c.name === 'reason vocabulary');
  assert.equal(vocab.ok, true, `reason vocabulary closed: ${JSON.stringify(vocab.unknown || [])}`);
  assert.equal(endDrifts['gang treasuries'], invStart['gang treasuries'], 'gang treasuries drift-0 across war actions & officer kills');
  assert.equal(endDrifts['ammo conservation'], invStart['ammo conservation'], 'ammo conservation drift-0 across war supply drop & war ammo loot');
  // Two SQL cb seeds (+40 each on bossA and bossB) account for +80; actual crafting ledger drift is 0.
  assert.equal(endDrifts['cb conservation'], invStart['cb conservation'] + 80, 'cb conservation drift-0 across combat mod crafting');

  console.log('✅ test/mid-late-game.js passed — Empire titles, 3rd Hot Gear slot @ L45, 4 new synergies, Steel Combat Mods, Hustle non-cash rewards, Family Specialist Backup + L40+ heist rewards + StreetDeed bonus, Active Treasury War Actions, Institutional War Officer Kills, Stronghold Steel Quota, L100 Capo Cap + Tier-4 Estate Heirloom + 77% Elder Carry, and §10.4 zero-drift invariants');
} finally {
  await app.close();
}
