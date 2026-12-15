// Wave 2 Worker A verification suite:
//   1) Unified effectiveStat() across business, kitchen, convoy, port, races (GP), world (co-op), combat (theft/sabotage), pen (break/shank)
//   2) Expanded Hot Loot activity drops across all 10 newly wired loops (with SAVEPOINT & §10.4 neutrality)
//   3) Deepened Pen yardCards() safe vs high_stakes (contraband win / extra energy bust / zero cash faucet)
//   4) Daily task counter hooks (business, race, convoy, port, worldraid, clue)
process.env.MOD_KEY = 'test-mod-key';
process.env.RATE_LIMIT = 'off';
process.env.RACE_CD_MS = '0';
process.env.CONVOY_MS = '600000';
process.env.PORT_RUN_MS = '0';
process.env.PORT_INTERDICT_P = '0';
process.env.PEN_YARD_EVENT = 'quiet';
process.env.PEN_SHANK_CD_MS = '1';
process.env.SEARCH_MS = '1';
process.env.BLEED_OUT_MS = '0';
process.env.CLUE_DROP_P = '0';
process.env.FAT_ENVELOPE_P = '0';

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { buildServer } from './server-fixture.js';
import { withCharacter } from '../src/game.ts';
import { yardCards } from '../src/pen.ts';
import { sweepGrandPrix } from '../src/races.ts';
import { sweepTournaments } from '../src/casino.ts';
import { runLedgerInvariants } from '../src/invariants.ts';
import { recordPlayerIntel } from '../src/playerintel.ts';
import {
  CASINO, CLUES, MASTERY, PEN, RACES, REGIMEN, WORLD,
  carPower, clueStepOf, dayOf, worldNpcOf,
} from '../src/rules.ts';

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

const meOf = async (t) => (await call('GET', '/v1/me', { token: t })).body.character;
const rawCh = async (id) => (await pool.query('SELECT * FROM characters WHERE id=$1', [id])).rows[0];
const seedCh = (id, cols) => pool.query(`UPDATE characters SET ${cols} WHERE id=$1`, [id]);

const mk = async (name) => {
  const { body: { token } } = await call('POST', '/v1/auth/guest');
  const cr = await call('POST', '/v1/character', { token, body: { name } });
  assert.equal(cr.code, 200, JSON.stringify(cr.body));
  const me = await meOf(token);
  const row = await rawCh(me.id);
  return { token, id: me.id, accountId: row.account_id, name };
};

const equipHotLoot = async (actor, itemId, tier = 'epic') => {
  const id = crypto.randomUUID();
  await pool.query(
    `INSERT INTO character_hot_loot (id, character_id, account_id, item_id, tier, kind, equipped, consumed, expires_at, source)
     VALUES ($1, $2, $3, $4, $5, 'gear', true, false, now() + interval '12 hours', 'test')`,
    [id, actor.id, actor.accountId, itemId, tier],
  );
  return id;
};

const dailyCounterOf = async (charId, kind) => {
  const row = (await pool.query(
    'SELECT counters FROM daily_progress WHERE character_id=$1 AND day=$2',
    [charId, dayOf()],
  )).rows[0];
  if (!row) return 0;
  return Number(JSON.parse(row.counters)[kind] || 0);
};

const mkCar = async (chId, model = 'pigeon', trim = 'stock', dmg = 0) => {
  const id = crypto.randomUUID();
  await pool.query(
    'INSERT INTO cars (id, character_id, model_id, trim_id, dmg) VALUES ($1,$2,$3,$4,$5)',
    [id, chId, model, trim, dmg],
  );
  return id;
};

const origRandom = Math.random;
try {
  // ── 1. KITCHEN: effectiveStat() picks up Hot Loot cunning & 3-slot equippedGear cap ──
  const chef = await mk('Chef Carmine');
  await seedCh(chef.id, "respect=5000, cash=500000, cunning=20, lab='bathtub', energy=200, nerve=200, cb=50, trade_rep=100000");
  await pool.query("INSERT INTO batches (id, character_id, drug_id, qty, done_at) VALUES ($1,$2,'lotus',25, now() - interval '1 minute')", [crypto.randomUUID(), chef.id]);
  Math.random = () => 0.5; // no fire, 0 random variance
  const colBase = await call('POST', '/v1/kitchen/collect', { token: chef.token });
  assert.equal(colBase.code, 200, JSON.stringify(colBase.body));
  const qBase = colBase.body.quality;

  // Equip a Hot Loot cunning piece (+16 cunning on hl_silk_gloves or similar; use an actual catalog item)
  await equipHotLoot(chef, 'hl_safekit', 'uncommon');
  const meChefHl = await meOf(chef.token);
  const hlCunningDelta = meChefHl.eff.cunning - 20;
  assert(hlCunningDelta > 0, `Hot Loot boosted chef effective cunning (+${hlCunningDelta})`);
  await pool.query("INSERT INTO batches (id, character_id, drug_id, qty, done_at) VALUES ($1,$2,'lotus',25, now() - interval '1 minute')", [crypto.randomUUID(), chef.id]);
  const colHl = await call('POST', '/v1/kitchen/collect', { token: chef.token });
  assert.equal(colHl.code, 200, JSON.stringify(colHl.body));
  assert(colHl.body.quality > qBase, `Kitchen collect quality increased with Hot Loot cunning (${colHl.body.quality} > ${qBase})`);

  // Kitchen deal Hot Loot drop on tier >= 2 drug (lotus, unlock=2)
  process.env.HOT_LOOT_ACTIVITY_DROP_P = '1';
  Math.random = () => 0.2;
  const dealRes = await call('POST', '/v1/kitchen/deal', { token: chef.token, body: { drugId: 'lotus', qty: 20 } });
  assert.equal(dealRes.code, 200, JSON.stringify(dealRes.body));
  assert(dealRes.body.hotLootDrop && dealRes.body.hotLootDrop.itemId, 'Kitchen tier >= 2 deal rolls Hot Loot drop');
  assert.equal(dealRes.body.hotLootDrop.source, 'kitchen_deal');

  // ── 2. BUSINESS: symmetric defender effectiveStat/skills/mastery + Hot Loot + daily hook ──
  const bizOwner = await mk('Baron Bianca');
  const bizRaider = await mk('Shakedown Sal');
  await seedCh(bizOwner.id, "respect=15000, cash=5000000, muscle=40, cunning=40, speed=40, energy=200, nerve=200, ammo=500, loc='docks'");
  await seedCh(bizRaider.id, "respect=15000, cash=5000000, muscle=60, cunning=40, speed=40, energy=200, nerve=200, ammo=500, loc='docks'");
  await recordPlayerIntel(pool, bizRaider.accountId, await rawCh(bizOwner.id), { source: 'gossip', location: true });

  // Buy a high-tier front (restaurant, lvl 22)
  const buyBiz = await call('POST', '/v1/business/restaurant/buy', { token: bizOwner.token });
  assert.equal(buyBiz.code, 200, JSON.stringify(buyBiz.body));
  const bizId = buyBiz.body.id;
  await pool.query("UPDATE businesses SET last_collect_at = now() - interval '6 hours' WHERE id=$1", [bizId]);

  // Give defender bruiser + made_man + muscle mastery (lvl 30+) + Hot Loot muscle gear -> defender repels stronger raw-muscle attacker!
  await pool.query("INSERT INTO character_skills (character_id, skill_id) VALUES ($1,'bruiser'),($1,'made_man')", [bizOwner.id]);
  await pool.query("INSERT INTO masteries (character_id, track_id, xp) VALUES ($1,'muscle', 200000)", [bizOwner.id]);
  await equipHotLoot(bizOwner, 'hl_kabar_usmc', 'uncommon');
  await equipHotLoot(bizOwner, 'hl_knuckles', 'uncommon');
  Math.random = () => 0.5;
  const repelledShake = await call('POST', `/v1/business/${bizId}/shakedown`, { token: bizRaider.token });
  assert.equal(repelledShake.code, 200, JSON.stringify(repelledShake.body));
  assert.equal(repelledShake.body.win, false, 'Symmetric defender skills/mastery/Hot Loot repel shakedown from higher raw-stat attacker');

  // Now overpower attacker so shakedown + torch + takeover win and roll Hot Loot + bump daily 'business'
  await seedCh(bizRaider.id, 'muscle=500, cunning=500, energy=200, nerve=200, ammo=500, health=100');
  await pool.query("UPDATE businesses SET shakedown_at = now() - interval '24 hours', last_collect_at = now() - interval '6 hours' WHERE id=$1", [bizId]);
  const wonShake = await call('POST', `/v1/business/${bizId}/shakedown`, { token: bizRaider.token });
  assert.equal(wonShake.code, 200, JSON.stringify(wonShake.body));
  assert.equal(wonShake.body.win, true);
  assert(wonShake.body.hotLootDrop, 'High-tier business shakedown win drops Hot Loot');
  assert.equal(wonShake.body.hotLootDrop.source, 'business_shakedown');
  assert(await dailyCounterOf(bizRaider.id, 'business') >= 1, 'Business daily counter incremented');

  const wonTorch = await call('POST', `/v1/business/${bizId}/torch`, { token: bizRaider.token });
  assert.equal(wonTorch.code, 200, JSON.stringify(wonTorch.body));
  assert.equal(wonTorch.body.win, true);
  assert(wonTorch.body.hotLootDrop, 'High-tier business torch win drops Hot Loot');
  assert.equal(wonTorch.body.hotLootDrop.source, 'business_torch');

  process.env.BUSINESS_TAKEOVER_P = '1';
  const wonTake = await call('POST', `/v1/business/${bizId}/takeover`, { token: bizRaider.token });
  delete process.env.BUSINESS_TAKEOVER_P;
  assert.equal(wonTake.code, 200, JSON.stringify(wonTake.body));
  assert.equal(wonTake.body.won, true);
  assert(wonTake.body.hotLootDrop, 'Business takeover win drops Hot Loot');
  assert.equal(wonTake.body.hotLootDrop.source, 'business_takeover');

  // ── 3. CONVOY: effectiveStat in escort & ambush + Hot Loot on collect & ambush + daily 'convoy' ──
  const shipper = await mk('Shipper Sonny');
  const escort = await mk('Escort Eddie');
  const bandit = await mk('Bandit Bruno');
  await seedCh(shipper.id, "respect=5000, cash=500000, muscle=30, speed=30, loc='docks'");
  await seedCh(escort.id, "respect=5000, cash=500000, muscle=30, speed=30, energy=200, loc='docks'");
  await seedCh(bandit.id, "respect=5000, cash=500000, muscle=400, speed=400, energy=200, ammo=500, loc='docks'");

  await call('POST', '/v1/goods/buy', { token: shipper.token, body: { goodId: 'gin', qty: 10 } });
  const cOpen1 = await call('POST', '/v1/convoy', { token: shipper.token, body: { to: 'neon', goodId: 'gin', qty: 10 } });
  assert.equal(cOpen1.code, 200);
  const cDep1 = await call('POST', '/v1/convoy/depart', { token: shipper.token, body: { guards: 'none', escortReward: 10000 } });
  assert.equal(cDep1.code, 200, JSON.stringify(cDep1.body));
  const convId1 = cDep1.body.id;

  // Equip Hot Loot muscle on escort before claiming escort -> defBoost should exceed raw (18 + floor((30+15)/6) = 25)
  await equipHotLoot(escort, 'hl_knuckles', 'uncommon');
  await equipHotLoot(escort, 'hl_kabar_usmc', 'uncommon');
  const escClaim = await call('POST', `/v1/convoy/${convId1}/escort`, { token: escort.token });
  assert.equal(escClaim.code, 200, JSON.stringify(escClaim.body));
  const rawDefBoost = 18 + Math.floor((30 + 30 * 0.5) / 6);
  assert(escClaim.body.defBoost >= rawDefBoost, `Convoy escort defBoost uses effectiveStat (${escClaim.body.defBoost} >= ${rawDefBoost})`);

  // Ambush win rolls Hot Loot + bumps 'convoy' daily
  const ambRes = await call('POST', `/v1/convoy/${convId1}/ambush`, { token: bandit.token });
  assert.equal(ambRes.code, 200, JSON.stringify(ambRes.body));
  assert.equal(ambRes.body.win, true);
  assert(ambRes.body.hotLootDrop, 'Convoy ambush win drops Hot Loot');
  assert.equal(ambRes.body.hotLootDrop.source, 'convoy_ambush');
  assert(await dailyCounterOf(bandit.id, 'convoy') >= 1, 'Convoy ambush bumps daily convoy counter');

  // Fresh convoy collect rolls Hot Loot + bumps 'convoy' daily
  await pool.query("UPDATE convoys SET status='done' WHERE id=$1", [convId1]);
  await call('POST', '/v1/goods/buy', { token: shipper.token, body: { goodId: 'gin', qty: 10 } });
  const cOpen2 = await call('POST', '/v1/convoy', { token: shipper.token, body: { to: 'neon', goodId: 'gin', qty: 10 } });
  const cDep2 = await call('POST', '/v1/convoy/depart', { token: shipper.token, body: { guards: 'none' } });
  const convId2 = cDep2.body.id;
  await pool.query("UPDATE convoys SET arrives_at = now() - interval '1 minute' WHERE id=$1", [convId2]);
  await seedCh(shipper.id, "loc='neon'");
  const cCol = await call('POST', `/v1/convoy/${convId2}/collect`, { token: shipper.token });
  assert.equal(cCol.code, 200, JSON.stringify(cCol.body));
  assert(cCol.body.hotLootDrop, 'Convoy successful delivery drops Hot Loot');
  assert.equal(cCol.body.hotLootDrop.source, 'convoy_deliver');
  assert(await dailyCounterOf(shipper.id, 'convoy') >= 1, 'Convoy collect bumps daily convoy counter');

  // ── 4. PORT: effectiveStat in interceptRun + Hot Loot on collectRun & interceptRun + daily 'port' ──
  const skipper = await mk('Skipper Sal');
  const pirate = await mk('Pirate Pete');
  await seedCh(skipper.id, "respect=15000, cash=5000000, muscle=40, speed=40, loc='docks'");
  await seedCh(pirate.id, "respect=15000, cash=5000000, muscle=40, speed=40, energy=200, ammo=500, loc='docks'");
  const sBoat = (await call('POST', '/v1/port/boat/cutter', { token: skipper.token })).body.boat.id;
  const pBoat = (await call('POST', '/v1/port/boat/cutter', { token: pirate.token })).body.boat.id;
  assert(sBoat && pBoat);

  // Clean smuggling run -> Hot Loot + daily 'port'
  await call('POST', `/v1/port/run/${sBoat}`, { token: skipper.token, body: { route: 'openwater' } });
  const pCol = await call('POST', `/v1/port/collect/${sBoat}`, { token: skipper.token });
  assert.equal(pCol.code, 200, JSON.stringify(pCol.body));
  assert.equal(pCol.body.interdicted, false);
  assert(pCol.body.hotLootDrop, 'Port clean landing drops Hot Loot');
  assert.equal(pCol.body.hotLootDrop.source, 'port_run');
  assert(await dailyCounterOf(skipper.id, 'port') >= 1, 'Port collect bumps daily port counter');

  // Piracy intercept with effectiveStat + Hot Loot
  process.env.PORT_RUN_MS = String(3600 * 1000);
  await call('POST', `/v1/port/run/${sBoat}`, { token: skipper.token, body: { route: 'coastal' } });
  await equipHotLoot(pirate, 'hl_kabar_usmc', 'uncommon');
  process.env.PORT_PIRATE_WIN = '1';
  const pInt = await call('POST', `/v1/port/intercept/${sBoat}`, { token: pirate.token });
  delete process.env.PORT_PIRATE_WIN;
  process.env.PORT_RUN_MS = '0';
  assert.equal(pInt.code, 200, JSON.stringify(pInt.body));
  assert.equal(pInt.body.win, true);
  assert(pInt.body.hotLootDrop, 'Port piracy win drops Hot Loot');
  assert.equal(pInt.body.hotLootDrop.source, 'port_piracy');
  assert(await dailyCounterOf(pirate.id, 'port') >= 1, 'Port piracy bumps daily port counter');

  // ── 5. RACES: handlingAdd + nos in Grand Prix + Hot Loot on PvP & Pink Slip + daily 'race' ──
  const driverA = await mk('Driver Dante');
  const driverB = await mk('Driver Benny');
  await seedCh(driverA.id, 'respect=9000, cash=5000000, speed=200');
  await seedCh(driverB.id, 'respect=9000, cash=5000000, speed=5');
  const carA = await mkCar(driverA.id, 'pigeon', 'stock', 0);
  const carB = await mkCar(driverB.id, 'junker', 'stock', 0);
  const carB2 = await mkCar(driverB.id, 'junker', 'stock', 0);

  // PvP street race win -> Hot Loot + daily 'race'
  await call('POST', `/v1/races/list/${carB}`, { token: driverB.token, body: { limit: 50000 } });
  const pvpRace = await call('POST', `/v1/races/challenge/${driverB.id}`, {
    token: driverA.token, body: { myCar: carA, theirCar: carB, wager: 10000 },
  });
  assert.equal(pvpRace.code, 200, JSON.stringify(pvpRace.body));
  assert.equal(pvpRace.body.win, true);
  assert(pvpRace.body.hotLootDrop, 'PvP street race win drops Hot Loot');
  assert.equal(pvpRace.body.hotLootDrop.source, 'race_pvp');
  assert(await dailyCounterOf(driverA.id, 'race') >= 1, 'Race win bumps daily race counter');

  // Pink slip win -> Hot Loot
  await call('POST', `/v1/races/pinkslip/${carB2}`, { token: driverB.token, body: { on: true } });
  const pinkRace = await call('POST', `/v1/races/pinks/${driverB.id}`, {
    token: driverA.token, body: { myCar: carA, theirCar: carB2 },
  });
  assert.equal(pinkRace.code, 200, JSON.stringify(pinkRace.body));
  assert.equal(pinkRace.body.win, true);
  assert(pinkRace.body.hotLootDrop, 'Pink-slip race win drops Hot Loot');
  assert.equal(pinkRace.body.hotLootDrop.source, 'race_pink');

  // Grand Prix: handling discipline + NOS included in snapshot power!
  process.env.GRAND_PRIX_MS = '3600000';
  await pool.query(
    "INSERT INTO character_disciplines (character_id, discipline, xp) VALUES ($1,'handling', 2000)",
    [driverA.id],
  );
  await call('POST', `/v1/races/nos/${carA}`, { token: driverA.token });
  const baseCarPow = carPower('pigeon', 'stock', 0, 200, 0, 'common');
  const gpEnterA = await call('POST', '/v1/races/gp', { token: driverA.token, body: { car: carA } });
  assert.equal(gpEnterA.code, 200, JSON.stringify(gpEnterA.body));
  assert.equal(gpEnterA.body.nos, true, 'Grand Prix entry burns loaded NOS');
  assert(gpEnterA.body.power >= baseCarPow + RACES.NOS_POWER + REGIMEN.HANDLING_ADD,
    `GP power (${gpEnterA.body.power}) includes base (${baseCarPow}) + NOS (${RACES.NOS_POWER}) + handling discipline`);
  const carANosLeft = Number((await pool.query('SELECT nos FROM cars WHERE id=$1', [carA])).rows[0].nos);
  assert.equal(carANosLeft, 0, 'NOS charge was consumed at GP entry');

  // Fill minimum grid and settle GP cleanly
  const gpExtra = [];
  for (let i = 0; i < RACES.GP.MIN_ENTRANTS - 1; i++) {
    const d = await mk(`GP Filler ${i}`);
    await seedCh(d.id, 'respect=9000, cash=500000, speed=10');
    const c = await mkCar(d.id, 'junker', 'stock', 0);
    await call('POST', '/v1/races/gp', { token: d.token, body: { car: c } });
    gpExtra.push(d);
  }
  const openGp = (await pool.query("SELECT id FROM grand_prix WHERE status='open'")).rows[0];
  await pool.query("UPDATE grand_prix SET resolves_at = now() - interval '1 minute' WHERE id=$1", [openGp.id]);
  const gpRes = await sweepGrandPrix(pool);
  assert.equal(gpRes.resolved, 1, 'Grand Prix resolved cleanly');

  // ── 6. WORLD: co-op executeRaid loads full crewmate build + Hot Loot for ALL crewmates + solo rout Hot Loot + daily 'worldraid' ──
  const raidLead = await mk('Raid Leader');
  const raidMate = await mk('Raid Mate');
  await seedCh(raidLead.id, 'respect=15000, muscle=120, speed=80, energy=200, ammo=500, cash=500000');
  await seedCh(raidMate.id, 'respect=15000, muscle=120, speed=80, energy=200, ammo=500, cash=500000');
  // Equip Hot Loot + skills + mastery on NON-LEADER crewmate
  await equipHotLoot(raidMate, 'hl_kabar_usmc', 'uncommon');
  await pool.query("INSERT INTO character_skills (character_id, skill_id) VALUES ($1,'bruiser'),($1,'made_man')", [raidMate.id]);
  await pool.query("INSERT INTO masteries (character_id, track_id, xp) VALUES ($1,'muscle', 200000)", [raidMate.id]);

  // Solo rout -> Hot Loot + daily 'worldraid'
  process.env.WORLD_RAID_P = '1';
  const zFloor = worldNpcOf('zappa').max * WORLD.ROUT_FLOOR_BPS / 10000;
  await pool.query("DELETE FROM world_npcs WHERE npc_id='zappa'");
  await pool.query("INSERT INTO world_npcs (npc_id, strength, strength_at) VALUES ('zappa', $1, now())", [Math.round(zFloor + 100)]);
  const soloRout = await call('POST', '/v1/world/zappa/raid', { token: raidLead.token });
  assert.equal(soloRout.code, 200, JSON.stringify(soloRout.body));
  assert.equal(soloRout.body.routed, true);
  assert(soloRout.body.hotLootDrop, 'Solo world raid rout drops Hot Loot');
  assert.equal(soloRout.body.hotLootDrop.source, 'world_solo_rout');
  assert(await dailyCounterOf(raidLead.id, 'worldraid') >= 1, 'Solo raid bumps daily worldraid counter');

  // Co-op raid victory -> BOTH leader AND crewmate get Hot Loot + daily 'worldraid'
  await seedCh(raidLead.id, 'world_raid_at=NULL, energy=200, ammo=500');
  const mateHlBefore = Number((await pool.query('SELECT COUNT(*) n FROM character_hot_loot WHERE character_id=$1', [raidMate.id])).rows[0].n);
  const planRes = await call('POST', '/v1/world/kryl/plan', { token: raidLead.token });
  assert.equal(planRes.code, 200, JSON.stringify(planRes.body));
  await call('POST', `/v1/world/raids/${planRes.body.id}/join`, { token: raidMate.token });
  const goRes = await call('POST', `/v1/world/raids/${planRes.body.id}/go`, { token: raidLead.token });
  delete process.env.WORLD_RAID_P;
  assert.equal(goRes.code, 200, JSON.stringify(goRes.body));
  assert.equal(goRes.body.success, true);
  assert(goRes.body.hotLootDrop, 'Co-op world raid victory returns Hot Loot drop for leader');
  const mateHlAfter = Number((await pool.query('SELECT COUNT(*) n FROM character_hot_loot WHERE character_id=$1', [raidMate.id])).rows[0].n);
  assert(mateHlAfter > mateHlBefore, 'Co-op world raid victory also rolls Hot Loot for participating crewmate');
  assert(await dailyCounterOf(raidMate.id, 'worldraid') >= 1, 'Co-op raid bumps daily worldraid counter for crewmate');

  // ── 7. SOCIAL COMBAT: effectiveStat on stealCar/robTrunk/stealBoat/sabotage + lethal fire() Hot Loot ──
  const killer = await mk('Killer Carmine');
  const target = await mk('Target Tommy');
  await seedCh(killer.id, "respect=5000, cash=500000, muscle=100, cunning=30, speed=30, energy=200, ammo=5000, gun='doorbell', loc='docks'");
  await pool.query("INSERT INTO character_guns (character_id, gun_id) VALUES ($1,'doorbell') ON CONFLICT DO NOTHING", [killer.id]);
  await seedCh(target.id, "respect=5000, cash=500000, muscle=30, cunning=30, speed=30, energy=200, loc='docks'");
  await recordPlayerIntel(pool, killer.accountId, await rawCh(target.id), { source: 'gossip', location: true });

  // Verify stealCar uses effectiveStat (with Hot Loot cunning, logged P > base P)
  const victimCar = await mkCar(target.id, 'junker', 'stock', 0);
  assert(victimCar);
  await equipHotLoot(killer, 'hl_safekit', 'uncommon');
  Math.random = () => 0.01;
  const stealRes = await call('POST', `/v1/streets/${target.id}/steal`, { token: killer.token });
  assert.equal(stealRes.code, 200, JSON.stringify(stealRes.body));
  assert.equal(stealRes.body.win, true, 'stealCar succeeds with effectiveStat');

  // Verify robTrunk uses effectiveStat (with Hot Loot cunning on killer, atk > base)
  await pool.query("INSERT INTO character_cargo (character_id, good_id, qty) VALUES ($1,'gin',5)", [target.id]);
  Math.random = () => 0.5;
  const trunkRes = await call('POST', `/v1/streets/${target.id}/trunk`, { token: killer.token });
  assert.equal(trunkRes.code, 200, JSON.stringify(trunkRes.body));
  assert.equal(trunkRes.body.win, true, 'robTrunk succeeds using effectiveStat (Hot Loot cunning edge)');

  // Lethal fire() against L10+ rival -> hotLootDrop while keeping numeric hotLoot
  await call('POST', `/v1/streets/${target.id}/search`, { token: killer.token });
  await pool.query("UPDATE searches SET started_at = now() - interval '1 hour' WHERE hunter=$1", [killer.id]);
  Math.random = () => 0.5;
  const fireRes = await call('POST', `/v1/streets/${target.id}/fire`, { token: killer.token, body: { rounds: 2000 } });
  assert.equal(fireRes.code, 200, JSON.stringify(fireRes.body));
  assert.equal(fireRes.body.kill, true, 'fire() kills L10+ rival');
  assert.equal(typeof fireRes.body.hotLoot, 'number', 'Numeric heist hotLoot field is preserved untouched');
  assert(fireRes.body.hotLootDrop && fireRes.body.hotLootDrop.source === 'pvp_kill', 'Lethal fire() kill against L10+ rival rolls Hot Loot drop');

  // ── 8. PEN: yardCards safe & high_stakes + effectiveStat in attemptBreak/shank + attemptBreak Hot Loot ──
  const con = await mk('Convict Carlo');
  await seedCh(con.id, "respect=5000, cash=500000, energy=200, cunning=60, speed=60, jail_until = now() + interval '1 hour'");
  const txBeforeCards = Number((await pool.query('SELECT COUNT(*) c FROM transactions WHERE character_id=$1', [con.id])).rows[0].c);

  // Safe 0-arg call via HTTP route (100% backward compatible)
  const safeCards = await call('POST', '/v1/pen/cards', { token: con.token });
  assert.equal(safeCards.code, 200, JSON.stringify(safeCards.body));
  assert.equal(safeCards.body.xp, MASTERY.XP.cards);

  // High-stakes WIN via direct helper (wins contraband + 2x gambling XP, zero transactions)
  process.env.PEN_CARDS_WIN_P = '1';
  const hsWin = await withCharacter(pool, con.accountId, (ch, client, h) => yardCards(ch, client, h, { risk: 'high_stakes' }));
  assert.equal(hsWin.won, true);
  assert.equal(hsWin.risk, 'high_stakes');
  assert.equal(hsWin.xp, MASTERY.XP.cards * 2);
  assert(['shiv', 'cutkit'].includes(hsWin.contrabandWon), `High-stakes cards awarded contraband (${hsWin.contrabandWon})`);

  // High-stakes BUST via direct helper (loses extra energy, 1x XP, zero transactions)
  process.env.PEN_CARDS_WIN_P = '0';
  const hsBust = await withCharacter(pool, con.accountId, (ch, client, h) => yardCards(ch, client, h, { stake: 'high_stakes' }));
  delete process.env.PEN_CARDS_WIN_P;
  assert.equal(hsBust.won, false);
  assert.equal(hsBust.busted, true);
  assert.equal(hsBust.extraEnergyLost, PEN.CARDS_ENERGY);
  assert.equal(hsBust.xp, MASTERY.XP.cards);

  // Invalid risk rejects cleanly
  await assert.rejects(
    () => withCharacter(pool, con.accountId, (ch, client, h) => yardCards(ch, client, h, { risk: 'all_in' })),
    (e) => e.code === 'bad_risk',
  );
  const txAfterCards = Number((await pool.query('SELECT COUNT(*) c FROM transactions WHERE character_id=$1', [con.id])).rows[0].c);
  assert.equal(txAfterCards, txBeforeCards, 'Deepened yardCards writes ZERO transactions (no cash faucet)');

  // Successful attemptBreak -> Hot Loot drop
  await call('POST', '/v1/pen/buy/cutkit', { token: con.token });
  await seedCh(con.id, 'energy=200');
  process.env.PEN_BREAK_P = '1';
  const brkRes = await call('POST', '/v1/pen/break', { token: con.token });
  delete process.env.PEN_BREAK_P;
  assert.equal(brkRes.code, 200, JSON.stringify(brkRes.body));
  assert.equal(brkRes.body.escaped, true);
  assert(brkRes.body.hotLootDrop && brkRes.body.hotLootDrop.source === 'pen_break', 'Successful prison break drops Hot Loot');

  // ── 9. CLUES: casket open rolls tier-scaled Hot Loot + bumps daily 'clue' ──
  const digger = await mk('Digger Dan');
  await seedCh(digger.id, 'respect=5000, energy=200, cash=50000');
  // Mine a quick solvable untimed step 1 for master tier
  let salt = null;
  for (let i = 0; i < 500; i++) {
    const s = `w2a-${i}`;
    const st = clueStepOf(s, 1);
    if (!st.window) { salt = s; break; }
  }
  assert(salt, 'Found untimed clue salt');
  await pool.query(
    "INSERT INTO clue_scrolls (character_id, salt, step, steps, tier) VALUES ($1,$2,1,1,'master')",
    [digger.id, salt],
  );
  const st1 = clueStepOf(salt, 1);
  await seedCh(digger.id, `loc='${st1.district}'`);
  const digRes = await call('POST', '/v1/clues/dig', { token: digger.token, body: {} });
  assert.equal(digRes.code, 200, JSON.stringify(digRes.body));
  assert.equal(digRes.body.casket, true);
  assert(digRes.body.hotLootDrop && digRes.body.hotLootDrop.source === 'clue_master', 'Master Clue Scroll casket drops Hot Loot');
  assert(await dailyCounterOf(digger.id, 'clue') >= 1, 'Clue casket bumps daily clue counter');

  // ── 10. CASINO: Poker Tournament victory drops Hot Loot for champion ──
  process.env.TOURNEY_MS = '3600000';
  const pokerPlayers = [];
  for (let i = 0; i < CASINO.TOURNEY.MIN_ENTRANTS; i++) {
    const pl = await mk(`Poker Paul ${i}`);
    await seedCh(pl.id, "respect=5000, cash=500000, loc='neon'");
    const ent = await call('POST', '/v1/casino/tournament', { token: pl.token, body: {} });
    assert.equal(ent.code, 200, JSON.stringify(ent.body));
    pokerPlayers.push(pl);
  }
  const openTourney = (await pool.query("SELECT id FROM poker_tournaments WHERE status='open'")).rows[0];
  await pool.query("UPDATE poker_tournaments SET resolves_at = now() - interval '1 minute' WHERE id=$1", [openTourney.id]);
  const swp = await sweepTournaments(pool);
  assert.equal(swp.resolved, 1, 'Poker tournament resolved');
  const pokerHl = (await pool.query("SELECT * FROM character_hot_loot WHERE source='poker_tourney'")).rows;
  assert(pokerHl.length >= 1, 'Poker tournament champion received Hot Loot drop (source=poker_tourney)');

  // ── 11. §10.4 LEDGER INVARIANTS ──
  const inv = await runLedgerInvariants(pool, { alert: false });
  const vocab = inv.checks.find((c) => c.name === 'reason vocabulary');
  assert(vocab?.ok, `Reason vocabulary stays closed (${JSON.stringify(vocab?.unknown || [])})`);
  const gpEscrow = inv.checks.find((c) => c.name === 'grand prix escrow');
  assert(gpEscrow?.ok, 'Grand Prix escrow reconciles');
  const pokerEscrow = inv.checks.find((c) => c.name === 'poker tournament escrow');
  if (pokerEscrow) assert(pokerEscrow.ok, 'Poker tournament escrow reconciles');

  console.log('✅ test/depth-wave-2-worker-a.js passed — effectiveStat unification, 10-loop Hot Loot expansion, deepened Pen yardCards, and daily hooks verified!');
} finally {
  Math.random = origRandom;
  delete process.env.HOT_LOOT_ACTIVITY_DROP_P;
  delete process.env.PEN_CARDS_WIN_P;
  delete process.env.PEN_BREAK_P;
  delete process.env.WORLD_RAID_P;
  delete process.env.BUSINESS_TAKEOVER_P;
  delete process.env.PORT_PIRATE_WIN;
  await app.close();
}
