// Wave 1 Worker A verification suite:
//   1. Convoy Rig sell, trade-up, status guards, active-convoy blocks, and ledger conservation
//   2. Diplomacy NAP (pactActive) enforced across all 20 bypassed hostile actions
//   3. Targeted correctness fixes: npcHit bleeding guard, shank war-kill scoring,
//      buyBusiness jailed guard, businessesOf launderHeadroom=0, durable city_district_favors
//      scrutiny bonus, solo raidNpc routUnits, races car response fields, stable stud breed
//      tracking, standing laundered_lifetime removal, serviceGangWarBonds 5% vig parity,
//      and invariants cleanup (0 drift).
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { buildServer } from './server-fixture.js';
import { CONVOY, M3, SHIPMENT, WORLD, worldNpcOf } from '../src/rules.ts';
import { runLedgerInvariants } from '../src/invariants.ts';
import { STANDING_PILLARS } from '../src/standing.ts';

process.env.CONVOY_MS = '600000';
process.env.SOV_WINDOW_OPEN = 'on';
process.env.RACE_CD_MS = '0';
process.env.PEN_YARD_EVENT = 'quiet';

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

const meOf = async (token) => (await call('GET', '/v1/me', { token })).body.character;
const mk = async (name) => {
  const { body: { token } } = await call('POST', '/v1/auth/guest');
  const cr = await call('POST', '/v1/character', { token, body: { name } });
  assert.equal(cr.code, 200, `character ${name}: ${JSON.stringify(cr.body)}`);
  const ch = await meOf(token);
  const aid = (await pool.query('SELECT account_id FROM characters WHERE id=$1', [ch.id])).rows[0].account_id;
  return { token, id: ch.id, aid };
};

const grantCash = async (charId, amount, reason = 'crime:test') => {
  await pool.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [charId, amount]);
  await pool.query(
    'INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1,$2,$3,$4,$5)',
    [crypto.randomUUID(), charId, 'cash', amount, reason],
  );
};

const grantAmmo = async (charId, amount, reason = 'ammo:buy') => {
  await pool.query('UPDATE characters SET ammo = ammo + $2 WHERE id=$1', [charId, amount]);
  await pool.query(
    'INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1,$2,$3,$4,$5)',
    [crypto.randomUUID(), charId, 'ammo', amount, reason],
  );
};

const makeKnown = async (observerAcctId, targetCharId, district = 'docks') => {
  await pool.query(
    `INSERT INTO player_intel (owner_account, target_character, facts, source, observed_at, learned_at)
     VALUES ($1,$2,$3::jsonb,'district',now(),now())
     ON CONFLICT (owner_account, target_character) DO UPDATE SET facts=$3::jsonb, observed_at=now()`,
    [observerAcctId, targetCharId, JSON.stringify({ loc: district })],
  );
};

try {
  // ── 1. CONVOY RIG SELL & TRADE-UP + STATUS GUARDS ──
  {
    const trucker = await mk('Rig Runner');
    await pool.query("UPDATE characters SET respect=200000, loc='docks' WHERE id=$1", [trucker.id]);
    await grantCash(trucker.id, 1000000);

    // Status guards on buyRig
    await pool.query("UPDATE characters SET hosp_until = now() + interval '10 minutes' WHERE id=$1", [trucker.id]);
    assert.equal((await call('POST', '/v1/convoy/rig/van', { token: trucker.token })).body.error, 'hosp');
    await pool.query("UPDATE characters SET hosp_until=NULL, safe_until = now() + interval '10 minutes' WHERE id=$1", [trucker.id]);
    assert.equal((await call('POST', '/v1/convoy/rig/van', { token: trucker.token })).body.error, 'safe');
    await pool.query("UPDATE characters SET safe_until=NULL, witpro_until = now() + interval '10 minutes' WHERE id=$1", [trucker.id]);
    assert.equal((await call('POST', '/v1/convoy/rig/van', { token: trucker.token })).body.error, 'witpro');
    await pool.query('UPDATE characters SET witpro_until=NULL WHERE id=$1', [trucker.id]);

    // Sell before owning fails with no_rig
    assert.equal((await call('POST', '/v1/convoy/rig/sell', { token: trucker.token })).body.error, 'no_rig');

    // Buy Panel Van ($40,000) and upgrade both tracks
    const buyVan = await call('POST', '/v1/convoy/rig/van', { token: trucker.token });
    assert.equal(buyVan.code, 200, JSON.stringify(buyVan.body));
    assert.equal(buyVan.body.rig, 'van');

    // Status guards on upgradeRig & sellRig
    await pool.query("UPDATE characters SET hosp_until = now() + interval '10 minutes' WHERE id=$1", [trucker.id]);
    assert.equal((await call('POST', '/v1/convoy/rig/upgrade', { token: trucker.token, body: { track: 'armor' } })).body.error, 'hosp');
    assert.equal((await call('POST', '/v1/convoy/rig/sell', { token: trucker.token })).body.error, 'hosp');
    await pool.query("UPDATE characters SET hosp_until=NULL, safe_until = now() + interval '10 minutes' WHERE id=$1", [trucker.id]);
    assert.equal((await call('POST', '/v1/convoy/rig/upgrade', { token: trucker.token, body: { track: 'armor' } })).body.error, 'safe');
    assert.equal((await call('POST', '/v1/convoy/rig/sell', { token: trucker.token })).body.error, 'safe');
    await pool.query("UPDATE characters SET safe_until=NULL, witpro_until = now() + interval '10 minutes' WHERE id=$1", [trucker.id]);
    assert.equal((await call('POST', '/v1/convoy/rig/upgrade', { token: trucker.token, body: { track: 'armor' } })).body.error, 'witpro');
    assert.equal((await call('POST', '/v1/convoy/rig/sell', { token: trucker.token })).body.error, 'witpro');
    await pool.query('UPDATE characters SET witpro_until=NULL WHERE id=$1', [trucker.id]);

    assert.equal((await call('POST', '/v1/convoy/rig/upgrade', { token: trucker.token, body: { track: 'armor' } })).code, 200);
    assert.equal((await call('POST', '/v1/convoy/rig/upgrade', { token: trucker.token, body: { track: 'engine' } })).code, 200);

    // Active convoy blocks trade-up and sell
    assert.equal((await call('POST', '/v1/goods/buy', { token: trucker.token, body: { goodId: 'gin', qty: 5 } })).code, 200);
    assert.equal((await call('POST', '/v1/convoy', { token: trucker.token, body: { to: 'neon', goodId: 'gin', qty: 5 } })).code, 200);
    assert.equal((await call('POST', '/v1/convoy/rig/box', { token: trucker.token })).body.error, 'busy', 'active convoy blocks trade-up');
    assert.equal((await call('POST', '/v1/convoy/rig/sell', { token: trucker.token })).body.error, 'busy', 'active convoy blocks sell');
    assert.equal((await call('POST', '/v1/convoy/cancel', { token: trucker.token })).code, 200);

    // Rebuy same rig rejected with already
    assert.equal((await call('POST', '/v1/convoy/rig/van', { token: trucker.token })).body.error, 'already');

    // Trade up Panel Van ($40k -> $20k trade-in) to Box Truck ($180k -> $160k net)
    const cashBeforeTrade = (await meOf(trucker.token)).cash;
    const trade = await call('POST', '/v1/convoy/rig/box', { token: trucker.token });
    assert.equal(trade.code, 200, JSON.stringify(trade.body));
    assert.equal(trade.body.rig, 'box');
    assert.equal(trade.body.tradeIn, 20000);
    assert.equal(trade.body.cost, 160000);
    assert.equal((await meOf(trucker.token)).cash, cashBeforeTrade - 160000);
    const rigRow = (await pool.query('SELECT kind, armor_lvl, engine_lvl FROM rigs WHERE character_id=$1', [trucker.id])).rows[0];
    assert.equal(rigRow.kind, 'box');
    assert.equal(Number(rigRow.armor_lvl), 0, 'trade-up resets armor_lvl');
    assert.equal(Number(rigRow.engine_lvl), 0, 'trade-up resets engine_lvl');

    // Downgrade rejected with already
    assert.equal((await call('POST', '/v1/convoy/rig/van', { token: trucker.token })).body.error, 'already');

    // Sell Box Truck -> 50% refund ($90k), deletes row
    const cashBeforeSell = (await meOf(trucker.token)).cash;
    const sold = await call('POST', '/v1/convoy/rig/sell', { token: trucker.token });
    assert.equal(sold.code, 200, JSON.stringify(sold.body));
    assert.equal(sold.body.op, 'rig:sell');
    assert.equal(sold.body.sold, 'box');
    assert.equal(sold.body.name, 'Box Truck');
    assert.equal(sold.body.refund, 90000);
    assert.equal((await meOf(trucker.token)).cash, cashBeforeSell + 90000);
    assert.equal((await pool.query('SELECT 1 FROM rigs WHERE character_id=$1', [trucker.id])).rows.length, 0);
    console.log('  ✓ 1. Convoy rig sell, trade-up, status guards, and active-convoy blocks');
  }

  // ── 2. DIPLOMACY NAP (pactActive) ACROSS ALL 20 BYPASSED HOSTILE ACTIONS ──
  {
    const bossA = await mk('Pact Boss A');
    const mateA = await mk('Pact Mate A');
    const bossB = await mk('Pact Boss B');
    for (const u of [bossA, mateA, bossB]) {
      await pool.query(
        "UPDATE characters SET respect=150000, muscle=120, cunning=120, speed=120, energy=500, nerve=200, loc='docks' WHERE id=$1",
        [u.id],
      );
      await pool.query("UPDATE account_persistent SET made_until = now() + interval '7 days' WHERE account_id=$1", [u.aid]);
      await grantCash(u.id, 5000000);
      await grantAmmo(u.id, 1000);
    }
    await makeKnown(bossA.aid, bossB.id, 'docks');

    const gA = (await call('POST', '/v1/gangs', { token: bossA.token, body: { name: 'Pact House A', tag: 'PHA' } })).body.gangId;
    const gB = (await call('POST', '/v1/gangs', { token: bossB.token, body: { name: 'Pact House B', tag: 'PHB' } })).body.gangId;
    assert(gA && gB);
    assert.equal((await call('POST', '/v1/gangs/tribute', { token: bossA.token, body: { amount: 2000000 } })).code, 200);
    assert.equal((await call('POST', '/v1/gangs/tribute', { token: bossB.token, body: { amount: 2000000 } })).code, 200);

    // Sign a mutual NAP between gA and gB
    assert.equal((await call('POST', `/v1/diplomacy/pact/${gB}`, { token: bossA.token })).code, 200);
    assert.equal((await call('POST', `/v1/diplomacy/pact/${gA}/accept`, { token: bossB.token })).code, 200);

    // Crew for sapHegemonTurf (2 members)
    const crewRes = await call('POST', '/v1/crew', { token: bossA.token, body: { name: 'Pact Sappers' } });
    assert.equal(crewRes.code, 200);
    assert.equal((await call('POST', '/v1/crew/invite', { token: bossA.token, body: { name: 'Pact Mate A' } })).code, 200);
    assert.equal((await call('POST', `/v1/crew/accept/${crewRes.body.id}`, { token: mateA.token })).code, 200);

    // Give bossB a front, speakeasy, district racket, sov stronghold, frontier outpost, boat at sea, convoy in transit
    const bizB = (await call('POST', '/v1/business/laundromat/buy', { token: bossB.token })).body;
    assert.equal(bizB.ok, true);
    assert.equal((await call('POST', '/v1/speakeasy/docks/open', { token: bossB.token })).code, 200);
    await pool.query("UPDATE districts SET holder_gang=$1, garrison=500000 WHERE id IN ('docks','neon','cathedral')", [gB]);
    assert.equal((await call('POST', '/v1/territory/docks/establish', { token: bossB.token, body: { kind: 'numbers' } })).code, 200);
    await pool.query("UPDATE territory_rackets SET last_income_at = now() - interval '6 hours' WHERE district_id='docks'");
    assert.equal((await call('POST', '/v1/sov/docks/build', { token: bossB.token, body: { windowHour: 0 } })).code, 200);
    await pool.query(
      "INSERT INTO world_npcs (npc_id, strength, strength_at, held_by_gang, garrison, tribute_at) VALUES ('zappa', 100000, now(), $1, 50000, now()) ON CONFLICT (npc_id) DO UPDATE SET held_by_gang=$1, garrison=50000",
      [gB],
    );

    const boatA = (await call('POST', '/v1/port/boat/skiff', { token: bossA.token })).body;
    assert.equal(boatA.ok, true);
    const boatB = (await call('POST', '/v1/port/boat/skiff', { token: bossB.token })).body;
    assert.equal(boatB.ok, true);
    assert.equal((await call('POST', `/v1/port/run/${boatB.boat.id}`, { token: bossB.token, body: { route: 'coastal' } })).code, 200);

    assert.equal((await call('POST', '/v1/goods/buy', { token: bossB.token, body: { goodId: 'gin', qty: 10 } })).code, 200);
    assert.equal((await call('POST', '/v1/convoy', { token: bossB.token, body: { to: 'neon', goodId: 'gin', qty: 10 } })).code, 200);
    const depB = await call('POST', '/v1/convoy/depart', { token: bossB.token, body: { guards: 'none' } });
    assert.equal(depB.code, 200);
    const convoyIdB = depB.body.id;

    // Street-level hostile actions under NAP
    assert.equal((await call('POST', `/v1/streets/${bossB.id}/npchit`, { token: bossA.token, body: { tier: 'legbreaker' } })).body.error, 'pact', 'npcHit NAP');
    assert.equal((await call('POST', `/v1/streets/${bossB.id}/steal`, { token: bossA.token })).body.error, 'pact', 'stealCar NAP');
    assert.equal((await call('POST', `/v1/streets/${bossB.id}/trunk`, { token: bossA.token })).body.error, 'pact', 'robTrunk NAP');
    assert.equal((await call('POST', `/v1/streets/${bossB.id}/boat`, { token: bossA.token })).body.error, 'pact', 'stealBoat NAP');
    assert.equal((await call('POST', `/v1/streets/${bossB.id}/sabotage`, { token: bossA.token })).body.error, 'pact', 'sabotage NAP');

    // Contracts under NAP
    assert.equal((await call('POST', `/v1/streets/${bossB.id}/bounty`, { token: bossA.token, body: { amount: 25000, kind: 'kill' } })).body.error, 'pact', 'postBounty NAP');
    assert.equal((await call('POST', `/v1/gangs/contract/${bossB.id}`, { token: bossA.token, body: { amount: 25000, kind: 'kill' } })).body.error, 'pact', 'postFamilyContract NAP');
    assert.equal((await call('POST', '/v1/contracts/sabotage', { token: bossA.token, body: { targetKind: 'front', targetId: bizB.id, reward: 50000 } })).body.error, 'pact', 'postSabotageContract(front) NAP');
    assert.equal((await call('POST', '/v1/contracts/sabotage', { token: bossA.token, body: { targetKind: 'racket', targetId: 'docks', reward: 50000 } })).body.error, 'pact', 'postSabotageContract(racket) NAP');

    // Business / Speakeasy / Territory / Sov / World / Port / Convoy / Crew under NAP
    assert.equal((await call('POST', `/v1/business/${bizB.id}/shakedown`, { token: bossA.token })).body.error, 'pact', 'shakedownBusiness NAP');
    assert.equal((await call('POST', `/v1/business/${bizB.id}/rob`, { token: bossA.token })).body.error, 'pact', 'robBusiness NAP');
    assert.equal((await call('POST', `/v1/business/${bizB.id}/torch`, { token: bossA.token })).body.error, 'pact', 'torchBusiness NAP');
    assert.equal((await call('POST', `/v1/business/${bizB.id}/takeover`, { token: bossA.token })).body.error, 'pact', 'takeoverBusiness NAP');
    assert.equal((await call('POST', '/v1/speakeasy/docks/standover', { token: bossA.token })).body.error, 'pact', 'standoverSpeakeasy NAP');
    assert.equal((await call('POST', '/v1/territory/docks/raid', { token: bossA.token })).body.error, 'pact', 'raidRivalRacket NAP');
    assert.equal((await call('POST', '/v1/sov/docks/siege', { token: bossA.token })).body.error, 'pact', 'siegeSov NAP');
    assert.equal((await call('POST', '/v1/world/zappa/invade', { token: bossA.token })).body.error, 'pact', 'invadeOutpost NAP');
    assert.equal((await call('POST', `/v1/port/intercept/${boatB.boat.id}`, { token: bossA.token })).body.error, 'pact', 'interceptRun NAP');
    assert.equal((await call('POST', `/v1/convoy/${convoyIdB}/ambush`, { token: bossA.token })).body.error, 'pact', 'ambushConvoy NAP');
    assert.equal((await call('POST', '/v1/crew/sap/docks', { token: bossA.token })).body.error, 'pact', 'sapHegemonTurf NAP');

    // Prison shank & burnerHit under NAP
    await pool.query("UPDATE characters SET jail_until = now() + interval '1 hour' WHERE id IN ($1,$2)", [bossA.id, bossB.id]);
    await pool.query("INSERT INTO pen_contraband (character_id, item, qty) VALUES ($1,'shiv',1),($1,'burner',1) ON CONFLICT (character_id,item) DO UPDATE SET qty=1", [bossA.id]);
    assert.equal((await call('POST', `/v1/pen/shank/${bossB.id}`, { token: bossA.token })).body.error, 'pact', 'shank NAP');
    await pool.query('UPDATE characters SET jail_until=NULL WHERE id=$1', [bossB.id]);
    assert.equal((await call('POST', `/v1/pen/burner/${bossB.id}`, { token: bossA.token, body: { tier: 'legbreaker' } })).body.error, 'pact', 'burnerHit NAP');
    await pool.query('UPDATE characters SET jail_until=NULL WHERE id=$1', [bossA.id]);
    console.log('  ✓ 2. Diplomacy NAP enforced across all 20 bypassed hostile actions');
  }

  // ── 3. TARGETED CORRECTNESS FIXES ──
  {
    // 3a. npcHit blocks bleeding-out victim
    const killer = await mk('Bleed Killer');
    const mark = await mk('Bleed Mark');
    await pool.query("UPDATE characters SET respect=100000, loc='docks' WHERE id IN ($1,$2)", [killer.id, mark.id]);
    await grantCash(killer.id, 500000);
    await makeKnown(killer.aid, mark.id, 'docks');
    await pool.query(
      `INSERT INTO bleed_outs (victim_id, victim_account, killer_id, killer_account, killer_name, ctx, status, expires_at)
       VALUES ($1,$2,$3,$4,'Other','{}','bleeding',now() + interval '5 minutes')`,
      [mark.id, mark.aid, killer.id, killer.aid],
    );
    const hitBleed = await call('POST', `/v1/streets/${mark.id}/npchit`, { token: killer.token, body: { tier: 'legbreaker' } });
    assert.equal(hitBleed.body.error, 'bleeding', 'npcHit blocks bleeding-out victim');
    await pool.query('DELETE FROM bleed_outs WHERE victim_id=$1', [mark.id]);

    // 3b. Prison shank during active family war credits war points
    const warA = await mk('Shank War A');
    const warB = await mk('Shank War B');
    await pool.query("UPDATE characters SET respect=100000, energy=200, muscle=120, loc='docks' WHERE id IN ($1,$2)", [warA.id, warB.id]);
    await grantCash(warA.id, 500000);
    await grantCash(warB.id, 500000);
    const wgA = (await call('POST', '/v1/gangs', { token: warA.token, body: { name: 'Yard War A', tag: 'YWA' } })).body.gangId;
    const wgB = (await call('POST', '/v1/gangs', { token: warB.token, body: { name: 'Yard War B', tag: 'YWB' } })).body.gangId;
    assert.equal((await call('POST', '/v1/gangs/tribute', { token: warA.token, body: { amount: 200000 } })).code, 200);
    assert.equal((await call('POST', `/v1/gangs/war/${wgB}`, { token: warA.token })).code, 200);
    await pool.query("UPDATE characters SET jail_until = now() + interval '1 hour' WHERE id IN ($1,$2)", [warA.id, warB.id]);
    await pool.query("INSERT INTO pen_contraband (character_id, item, qty) VALUES ($1,'shiv',1)", [warA.id]);
    process.env.SHANK_P = '1';
    const sh = await call('POST', `/v1/pen/shank/${warB.id}`, { token: warA.token });
    delete process.env.SHANK_P;
    assert.equal(sh.code, 200, JSON.stringify(sh.body));
    assert.equal(sh.body.kill, true);
    assert.equal(sh.body.warKill, true, 'shank returns warKill: true during active family war');
    const scoreA = Number((await pool.query('SELECT war_score_us FROM gangs WHERE id=$1', [wgA])).rows[0].war_score_us);
    assert.equal(scoreA, M3.WAR_KILL_POINTS, 'shank credits M3.WAR_KILL_POINTS to active family war');

    // 3c. buyBusiness rejects jailed player + launderHeadroom=0 + durable city_district_favors scrutiny reduction
    const bizOwner = await mk('Front Owner');
    await pool.query("UPDATE characters SET respect=100000, loc='docks', jail_until = now() + interval '1 hour' WHERE id=$1", [bizOwner.id]);
    await grantCash(bizOwner.id, 2000000);
    assert.equal((await call('POST', '/v1/business/laundromat/buy', { token: bizOwner.token })).body.error, 'jailed', 'buyBusiness rejects jailed');
    await pool.query('UPDATE characters SET jail_until=NULL WHERE id=$1', [bizOwner.id]);
    const boughtFront = await call('POST', '/v1/business/laundromat/buy', { token: bizOwner.token });
    assert.equal(boughtFront.code, 200);
    const bizView = (await meOf(bizOwner.token)).businesses.find((b) => b.id === boughtFront.body.id);
    assert.equal(bizView.launderHeadroom, 0, 'businessesOf returns launderHeadroom: 0');

    // Durable city_district_favors reduces scrutiny on collect
    await pool.query(
      "UPDATE businesses SET last_collect_at = now() - interval '12 hours', scrutiny=0, scrutiny_at=now() WHERE id=$1",
      [boughtFront.body.id],
    );
    await call('POST', '/v1/business/collect', { token: bizOwner.token });
    const scrNoFavor = Number((await pool.query('SELECT scrutiny FROM businesses WHERE id=$1', [boughtFront.body.id])).rows[0].scrutiny);
    await pool.query(
      `INSERT INTO city_district_favors (owner_character_id, owner_generation, district, favor, updated_at)
       VALUES ($1, 1, 'docks', 3, now())`,
      [bizOwner.id],
    );
    await pool.query(
      "UPDATE businesses SET last_collect_at = now() - interval '12 hours', scrutiny=0, scrutiny_at=now() WHERE id=$1",
      [boughtFront.body.id],
    );
    await call('POST', '/v1/business/collect', { token: bizOwner.token });
    const scrWithFavor = Number((await pool.query('SELECT scrutiny FROM businesses WHERE id=$1', [boughtFront.body.id])).rows[0].scrutiny);
    assert(scrNoFavor > 0 && scrWithFavor > 0 && scrWithFavor < scrNoFavor,
      `durable city_district_favors cuts income scrutiny (${scrWithFavor} < ${scrNoFavor})`);

    // 3d. Solo raidNpc rout awards routUnits & material
    const soloRaider = await mk('Solo Raider');
    await pool.query("UPDATE characters SET respect=50000, muscle=200, speed=100, energy=200 WHERE id=$1", [soloRaider.id]);
    await grantAmmo(soloRaider.id, 100);
    const zFloor = worldNpcOf('zappa').max * WORLD.ROUT_FLOOR_BPS / 10000;
    await pool.query(
      "INSERT INTO world_npcs (npc_id, strength, strength_at) VALUES ('zappa', $1, now()) ON CONFLICT (npc_id) DO UPDATE SET strength=$1, strength_at=now(), enraged_until=NULL",
      [Math.round(zFloor + 100)],
    );
    process.env.WORLD_RAID_P = '1';
    const soloRout = await call('POST', '/v1/world/zappa/raid', { token: soloRaider.token });
    delete process.env.WORLD_RAID_P;
    assert.equal(soloRout.code, 200, JSON.stringify(soloRout.body));
    assert.equal(soloRout.body.routed, true);
    const expectSoloUnits = Math.max(1, Math.floor((SHIPMENT.ROUT_UNITS || 2) / 2));
    assert.equal(soloRout.body.routUnits, expectSoloUnits, 'solo rout grants solo routUnits');
    assert.equal(soloRout.body.material, SHIPMENT.MATERIAL);
    assert.equal(Number((await pool.query('SELECT shipment FROM characters WHERE id=$1', [soloRaider.id])).rows[0].shipment), expectSoloUnits);

    // 3e. Races PvP car fields (loss case verifies you.car !== them.car and winnerCar === them.car)
    const rFast = await mk('Fast Driver');
    const rSlow = await mk('Slow Driver');
    await pool.query('UPDATE characters SET respect=10000, speed=250 WHERE id=$1', [rFast.id]);
    await pool.query('UPDATE characters SET respect=10000, speed=5 WHERE id=$1', [rSlow.id]);
    await grantCash(rFast.id, 100000);
    await grantCash(rSlow.id, 100000);
    const fastCar = crypto.randomUUID();
    const slowCar = crypto.randomUUID();
    await pool.query("INSERT INTO cars (id, character_id, model_id, trim_id, dmg) VALUES ($1,$2,'pigeon','stock',0),($3,$4,'junker','stock',0)",
      [fastCar, rFast.id, slowCar, rSlow.id]);
    await pool.query("INSERT INTO rng_audit (id, character_id, action, roll, outcome) VALUES ($1,$2,'gta',0,'success'),($3,$4,'gta',0,'success')",
      [crypto.randomUUID(), rFast.id, crypto.randomUUID(), rSlow.id]);
    assert.equal((await call('POST', `/v1/races/list/${fastCar}`, { token: rFast.token, body: { limit: 20000 } })).code, 200);
    const raceLoss = await call('POST', `/v1/races/challenge/${rFast.id}`, {
      token: rSlow.token, body: { myCar: slowCar, theirCar: fastCar, wager: 10000 },
    });
    assert.equal(raceLoss.code, 200, JSON.stringify(raceLoss.body));
    assert.equal(raceLoss.body.win, false);
    assert.equal(raceLoss.body.you.car, 'junker');
    assert.equal(raceLoss.body.them.car, 'pigeon');
    assert.equal(raceLoss.body.winnerCar, 'pigeon');

    // 3f. breedWithStud tracks 'stable_breed' telemetry
    const stOwner = await mk('Stud Owner');
    const stBuyer = await mk('Stud Buyer');
    await pool.query('UPDATE characters SET respect=50000 WHERE id IN ($1,$2)', [stOwner.id, stBuyer.id]);
    await grantCash(stOwner.id, 500000);
    await grantCash(stBuyer.id, 500000);
    const sire = (await call('POST', '/v1/stable/buy', { token: stOwner.token, body: { kind: 'horse', name: 'King Stud' } })).body;
    const dam = (await call('POST', '/v1/stable/buy', { token: stBuyer.token, body: { kind: 'horse', name: 'Queen Mare' } })).body;
    assert.equal((await call('POST', `/v1/stable/stud/${sire.id}`, { token: stOwner.token, body: { fee: 20000 } })).code, 200);
    const bred = await call('POST', `/v1/stable/stud/${stOwner.id}/breed`, {
      token: stBuyer.token, body: { sire: sire.id, dam: dam.id, name: 'Prince Foal' },
    });
    assert.equal(bred.code, 200, JSON.stringify(bred.body));
    const breedTrack = (await pool.query("SELECT props FROM telemetry WHERE account_id=$1 AND event='stable_breed'", [stBuyer.aid])).rows;
    assert.equal(breedTrack.length, 1, 'breedWithStud tracks stable_breed telemetry');

    // 3g. STANDING_PILLARS excludes laundered_lifetime
    const empireCols = STANDING_PILLARS.find((p) => p.key === 'empire')?.cols || [];
    assert(!empireCols.includes('laundered_lifetime'), 'empire pillar excludes frozen laundered_lifetime');

    // 3h. serviceGangWarBonds deducts 5% vig matching repayWarBond with 0 invariant drift
    const bondBoss = await mk('Bond Issuer');
    const bondHolder = await mk('Bond Buyer');
    await pool.query("UPDATE characters SET respect=100000, loc='foundry' WHERE id IN ($1,$2)", [bondBoss.id, bondHolder.id]);
    await grantCash(bondBoss.id, 2000000);
    await grantCash(bondHolder.id, 2000000);
    const bgId = (await call('POST', '/v1/gangs', { token: bondBoss.token, body: { name: 'Bond Syndicate', tag: 'BND' } })).body.gangId;
    assert.equal((await call('POST', '/v1/gangs/tribute', { token: bondBoss.token, body: { amount: 500000 } })).code, 200);
    const issued = await call('POST', '/v1/gangs/bonds', { token: bondBoss.token, body: { principal: 100000, yieldBps: 2000, revShareBps: 2000 } });
    assert.equal(issued.code, 200);
    assert.equal((await call('POST', `/v1/gangs/bonds/${issued.body.bondId}/buy`, { token: bondHolder.token })).code, 200);
    await pool.query("UPDATE districts SET holder_gang=$1 WHERE id='foundry'", [bgId]);
    assert.equal((await call('POST', '/v1/territory/foundry/establish', { token: bondBoss.token, body: { kind: 'numbers' } })).code, 200);
    await pool.query("UPDATE territory_rackets SET last_income_at = now() - interval '6 hours' WHERE district_id='foundry'");
    const holderCashPre = (await meOf(bondHolder.token)).cash;
    const colRes = await call('POST', '/v1/territory/collect', { token: bondBoss.token });
    assert.equal(colRes.code, 200, JSON.stringify(colRes.body));
    const couponGross = colRes.body.bondServiced;
    assert(couponGross > 0, `expected bondServiced > 0, got ${couponGross}`);
    const expectedVig = Math.ceil(couponGross * 0.05);
    const holderCashPost = (await meOf(bondHolder.token)).cash;
    assert.equal(holderCashPost - holderCashPre, couponGross - expectedVig, 'serviceGangWarBonds applies 5% vig parity');

    // Final §10.4 ledger invariants check: ZERO drift across all checks
    const inv = await runLedgerInvariants(pool, { alert: false });
    const bad = inv.checks.filter((c) => !c.ok);
    assert.deepEqual(bad, [], `§10.4 invariant drift: ${JSON.stringify(bad)}`);
    console.log('  ✓ 3. Targeted correctness fixes + §10.4 zero-drift invariants verified');
  }

  console.log('✅ Wave 1 Worker A verification suite passed.');
} finally {
  await app.close();
}
