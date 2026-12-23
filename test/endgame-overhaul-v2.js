// Mid/Late-Game Endgame Overhaul Suite:
// 1) Estate Cash Dual-Rail (Tiers 1-3, Features, Staff, Wages, Naming; Tier 4+ stays $OMR-only)
// 2) dynasty_crown & season_crowns mechanical perks (Market slots, Front upkeep, Commission weight/standing, Sov upkeep, Retire carry)
// 3) War -> Citadel Siege Breach, Coalition Siege Assist & Agent Endgame Parity (sov_upkeep, sov_fortify, commission_vote, commission_ordinance, world_raid_join, heist_standby)
// 4) Foundry Steel Smelt Bridge (2/day cap) & Saved Loadout Presets (grind / war)
// 5) Consolidated City Politics Desk & §10.4 zero-drift ledger invariants
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { buildServer } from './server-fixture.js';
import { runLedgerInvariants } from '../src/invariants.ts';
import { ledger } from '../src/game.ts';
import { grantMaterial } from '../src/items.ts';
import { grantHotLootItem } from '../src/hotloot.ts';
import { settleWars } from '../src/social/gangs.ts';
import { BLACK_MARKET, COMMISSION, DISTRICTS, ESTATE, GUNS, PACING, SOV, WORLD_NPCS, cityHourOf, dynastyCrownPerksOf, endgameMilestonesOf, hotLootItemOf } from '../src/rules.ts';

process.env.SOV_SIEGE_P = '1';
delete process.env.SOV_WINDOW_OPEN;

const app = await buildServer();
const pool = app.pool;

const call = async (method, url, { token, body } = {}) => {
  const headers = token ? { authorization: `Bearer ${token}` } : {};
  if (method !== 'GET') headers['idempotency-key'] = crypto.randomUUID();
  const res = await app.inject({ method, url, headers, payload: body });
  let parsed = null;
  try { parsed = res.json(); } catch { parsed = res.body; }
  return { code: res.statusCode, body: parsed };
};

const mk = async (name, { agent = false } = {}) => {
  let token;
  if (agent) {
    const secret = crypto.randomBytes(32).toString('base64url');
    token = (await call('POST', '/v1/auth/agent', { body: { bootstrapSecret: secret } })).body.token;
  } else {
    token = (await call('POST', '/v1/auth/guest')).body.token;
  }
  const cr = await call('POST', '/v1/character', { token, body: { name } });
  assert.equal(cr.code, 200, `create ${name}: ${JSON.stringify(cr.body)}`);
  const me = (await call('GET', '/v1/me', { token })).body.character;
  const acct = (await pool.query('SELECT account_id FROM characters WHERE id=$1', [me.id])).rows[0].account_id;
  return { token, id: me.id, accountId: acct, name };
};

const giveCash = async (charId, amount) => {
  await pool.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [charId, amount]);
  await ledger(pool, { characterId: charId, currency: 'cash', amount, reason: 'crime:test_seed' });
};

const giveAmmo = async (charId, amount) => {
  await pool.query('UPDATE characters SET ammo = ammo + $2 WHERE id=$1', [charId, amount]);
  await ledger(pool, { characterId: charId, currency: 'ammo', amount, reason: 'ammo:buy' });
};

const giveGangTreasury = async (gangId, amount) => {
  await pool.query('UPDATE gangs SET treasury = treasury + $2 WHERE id=$1', [gangId, amount]);
  await ledger(pool, { currency: 'cash', amount, reason: 'family:tribute', counterparty: gangId });
};

const setLevel = async (charId, lvl) => {
  const respect = Math.max(100, PACING.LEVEL_DIVISOR * (lvl - 1) * (lvl - 1) + 50);
  await pool.query('UPDATE characters SET respect = $2, energy = 100, nerve = 100 WHERE id=$1', [charId, respect]);
};

// ═══════════════════════════════════════════════════════════════════════════════
// 1. ESTATE CASH DUAL-RAIL (TIERS 1-3, FEATURES, STAFF, WAGES, NAMING)
// ═══════════════════════════════════════════════════════════════════════════════
const cashDon = await mk('CashEstDon');
await giveCash(cashDon.id, 40_000_000);

const est0 = (await call('GET', '/v1/estate', { token: cashDon.token })).body;
assert.equal(est0.nextTier.cashAllowed, true, 'Tier 1 estate allows cash');
assert.equal(est0.nextTier.cashCost, ESTATE.TIERS[0].cashCost, 'Tier 1 cashCost exposed');

for (let t = 1; t <= 3; t++) {
  const up = await call('POST', '/v1/estate/upgrade', { token: cashDon.token, body: { currency: 'cash' } });
  assert.equal(up.code, 200, `Tier ${t} cash upgrade: ${JSON.stringify(up.body)}`);
  assert.equal(up.body.tier, t);
  assert.equal(up.body.currency, 'cash');
  assert.equal(up.body.omr, 0, 'cash upgrade burns 0 $OMR');
  assert.equal(up.body.spent, 0, 'cash upgrade does not inflate $OMR Collector spent');
}

// Tier 4 must reject cash even for a Made Man with cash
await pool.query("UPDATE account_persistent SET made_until = now() + interval '7 days' WHERE account_id=$1", [cashDon.accountId]);
const t4Cash = await call('POST', '/v1/estate/upgrade', { token: cashDon.token, body: { currency: 'cash' } });
assert.equal(t4Cash.code, 400);
assert.equal(t4Cash.body.error, 'omr_only', 'Tier 4 estate stays $OMR-exclusive');

// Tier 2 feature via cash works; Tier 4 feature rejects cash (tier gate or omr_only)
const featCash = await call('POST', '/v1/estate/feature/wine_cellar', { token: cashDon.token, body: { currency: 'cash' } });
assert.equal(featCash.code, 200, `wine_cellar cash: ${JSON.stringify(featCash.body)}`);
assert.equal(featCash.body.currency, 'cash');
assert.equal(featCash.body.omr, 0);

// Naming via cash
const nameCash = await call('POST', '/v1/estate/name', { token: cashDon.token, body: { name: 'Casa Contanti', currency: 'cash' } });
assert.equal(nameCash.code, 200, `name cash: ${JSON.stringify(nameCash.body)}`);
assert.equal(nameCash.body.currency, 'cash');
assert.equal(nameCash.body.cash, ESTATE.NAME_CASH);

// Hire Tier 1 & Tier 2 staff via cash
const hireGk = await call('POST', '/v1/estate/staff/groundskeeper', { token: cashDon.token, body: { currency: 'cash' } });
assert.equal(hireGk.code, 200, `hire groundskeeper cash: ${JSON.stringify(hireGk.body)}`);
const hireButler = await call('POST', '/v1/estate/staff/butler', { token: cashDon.token, body: { currency: 'cash' } });
assert.equal(hireButler.code, 200, `hire butler cash: ${JSON.stringify(hireButler.body)}`);

const estAfter = (await call('GET', '/v1/estate', { token: cashDon.token })).body;
assert.equal(estAfter.activeBonuses.kitchenAndSpeakeasyMult, 1.1, 'cash-bought Wine Cellar activates mechanical perk');
assert.equal(estAfter.activeBonuses.energyCapBonus, 2, 'cash-hired Butler activates +2 max energy perk');
assert.equal(estAfter.spent, 0, '$OMR spent remains 0 after pure-cash Estate progression');

// Settle household wages in cash
await pool.query("UPDATE estates SET staff_paid_at = now() - interval '6 hours' WHERE account_id=$1", [cashDon.accountId]);
const wageCash = await call('POST', '/v1/estate/wages', { token: cashDon.token, body: { currency: 'cash' } });
assert.equal(wageCash.code, 200, `wages cash: ${JSON.stringify(wageCash.body)}`);
assert.equal(wageCash.body.currency, 'cash');
assert(wageCash.body.paid > 0, 'cash wages settled cleanly');
console.log('  ✓ 1. Estate Cash Dual-Rail (Tiers 1-3, features, staff, naming, wages; Tier 4+ OMR-only)');

// ═══════════════════════════════════════════════════════════════════════════════
// 2. DYNASTY CROWN & SEASON CROWN MECHANICAL PERKS
// ═══════════════════════════════════════════════════════════════════════════════
const crownDon = await mk('CrownPatriarch');
await setLevel(crownDon.id, 45);
await giveCash(crownDon.id, 100_000_000);

for (let i = 1; i <= 3; i++) {
  const cr = await call('POST', '/v1/dynasty/crown', { token: crownDon.token });
  assert.equal(cr.code, 200, `crown ${i}: ${JSON.stringify(cr.body)}`);
  assert.equal(cr.body.tier, i);
  assert(cr.body.perks, 'crownDynasty returns mechanical perks');
}
const crownMe = (await call('GET', '/v1/me', { token: crownDon.token })).body.character;
assert.equal(crownMe.dynastyCrown.perks.extraMarketSlots, 1, 'Crown T3 grants +1 Market listing slot');
assert.equal(crownMe.dynastyCrown.perks.upkeepDiscountMult, 0.94, 'Crown T3 grants -6% Front upkeep');
assert.equal(crownMe.dynastyCrown.perks.commissionVoteBonus, 1, 'Crown T3 grants +1 Commission vote weight');
assert.equal(crownMe.dynastyCrown.perks.retireCarryBonusBps, 150, 'Crown T3 grants +1.5% retire carry');
assert.equal(crownMe.dynastyCrown.perks.heirloomPatinaBonus, 0.015, 'Crown T3 grants +1.5% heirloom patina');

// Verify Market listing slot expansion (BLACK_MARKET.MAX_LISTINGS + 1 from Crown T3!)
const baseMax = BLACK_MARKET.MAX_LISTINGS;
for (let i = 1; i <= baseMax + 1; i++) {
  const buyGin = await call('POST', '/v1/goods/buy', { token: crownDon.token, body: { goodId: 'gin', qty: 1 } });
  assert.equal(buyGin.code, 200, `buy gin #${i}: ${JSON.stringify(buyGin.body)}`);
  const lst = await call('POST', '/v1/market', {
    token: crownDon.token,
    body: { kind: 'good', goodId: 'gin', qty: 1, price: 2000 },
  });
  assert.equal(lst.code, 200, `Crown T3 market listing #${i}/${baseMax + 1}: ${JSON.stringify(lst.body)}`);
}
assert.equal((await call('POST', '/v1/goods/buy', { token: crownDon.token, body: { goodId: 'gin', qty: 1 } })).code, 200);
const lstOver = await call('POST', '/v1/market', {
  token: crownDon.token,
  body: { kind: 'good', goodId: 'gin', qty: 1, price: 2000 },
});
assert.equal(lstOver.code, 400);
assert.equal(lstOver.body.error, 'max_listings', `listing #${baseMax + 2} capped at ${baseMax + 1} slots`);

// Verify Business Front upkeep discount vs uncrowned peer
const plainDon = await mk('PlainFrontDon');
await setLevel(plainDon.id, 45);
await giveCash(plainDon.id, 5_000_000);
const bCrown = await call('POST', '/v1/business/laundromat/buy', { token: crownDon.token });
const bPlain = await call('POST', '/v1/business/laundromat/buy', { token: plainDon.token });
assert.equal(bCrown.code, 200);
assert.equal(bPlain.code, 200);
await pool.query("UPDATE businesses SET upkeep_at = now() - interval '6 hours' WHERE character_id IN ($1, $2)", [crownDon.id, plainDon.id]);
const upCrown = await call('POST', '/v1/business/upkeep', { token: crownDon.token });
const upPlain = await call('POST', '/v1/business/upkeep', { token: plainDon.token });
assert.equal(upCrown.code, 200);
assert.equal(upPlain.code, 200);
assert(upCrown.body.paid < upPlain.body.paid, `Crowned front upkeep (${upCrown.body.paid}) < uncrowned (${upPlain.body.paid})`);

// Verify Commission weight bonus (+1 from Crown T3) & Season Champion standing (+15%) + Sov upkeep (-10%)
const famC = await call('POST', '/v1/gangs', { token: crownDon.token, body: { name: 'Crown Family', tag: 'CRWN' } });
assert.equal(famC.code, 200, `found Crown Family: ${JSON.stringify(famC.body)}`);
const gangC = famC.body.gangId;
await pool.query('UPDATE gangs SET season_tribute = 100000, season_crowns = 1 WHERE id=$1', [gangC]);
await giveGangTreasury(gangC, 5_000_000);

const comBoard = (await call('GET', '/v1/commission')).body;
const seatC = comBoard.seats.find((s) => s.name === 'Crown Family');
assert(seatC, 'Crown Family seated on Commission');
assert.equal(seatC.championStandingBonus, true, 'Season Champion family standing flag active');
assert.equal(seatC.standing, 115000, 'Season Champion +15% standing boost applied (100k -> 115k)');
assert.equal(seatC.crownVoteBonus, 1, 'Boss Crown T3 adds +1 vote weight');
assert.equal(seatC.weight, COMMISSION.SEATS + 1, 'Seat #1 base weight + 1 Crown bonus');

const voteDec = await call('POST', '/v1/commission/vote', { token: crownDon.token, body: { decree: COMMISSION.DECREES[0].id } });
assert.equal(voteDec.code, 200);
assert.equal(voteDec.body.weight, COMMISSION.SEATS + 1, 'castVote reflects Crown vote bonus');

// Season Champion -10% Sov stronghold upkeep
const distC = DISTRICTS[0].id;
await pool.query('UPDATE districts SET holder_gang=$1 WHERE id=$2', [gangC, distC]);
const closedHour = (cityHourOf(Date.now()).hour + 12) % 24;
const bSovC = await call('POST', `/v1/sov/${distC}/build`, { token: crownDon.token, body: { windowHour: closedHour } });
assert.equal(bSovC.code, 200, `build Crown sov: ${JSON.stringify(bSovC.body)}`);
const sovBoardC = (await call('GET', '/v1/sov', { token: crownDon.token })).body;
assert.equal(sovBoardC.championUpkeepDiscountPct, 10, 'Season Champion gets 10% stronghold upkeep discount');

// Retire Elder carry boost check (L42 endgame milestone + Crown T4 pushes above old 0.80 cap to 0.82!)
const retireDon = await mk('RetireCrownDon');
await setLevel(retireDon.id, 42);
await giveCash(retireDon.id, 2_000_000);
await pool.query('UPDATE account_persistent SET dynasty_crown = 4 WHERE account_id=$1', [retireDon.accountId]);
const retRes = await call('POST', '/v1/dynasty/retire', { token: retireDon.token, body: {} });
assert.equal(retRes.code, 200, `retire elder: ${JSON.stringify(retRes.body)}`);
const expectedRate = Math.min(0.85, 0.65 + ((endgameMilestonesOf(retRes.body.retiredLevel).retireCarryBonusBps || 0) + dynastyCrownPerksOf(4).retireCarryBonusBps) / 10000);
assert(Math.abs(retRes.body.carry / retRes.body.totalEstate - expectedRate) < 0.005,
  `Elder retire carry (${retRes.body.carry}/${retRes.body.totalEstate}) reflects Crown T4 bonus (expected ${expectedRate})`);
console.log('  ✓ 2. dynasty_crown & season_crowns mechanical perks (Market, Fronts, Commission, Sov, Retire)');

// ═══════════════════════════════════════════════════════════════════════════════
// 3. WAR -> CITADEL BREACH, COALITION SIEGE ASSIST & AGENT ENDGAME PARITY
// ═══════════════════════════════════════════════════════════════════════════════
const distWar = DISTRICTS[1].id;
const bossWin = await mk('WarVictorBoss');
const bossLose = await mk('WarLoserBoss');
const bossAlly = await mk('CoalitionAllyBoss');
const bossOut = await mk('OutsiderBoss');
for (const u of [bossWin, bossLose, bossAlly, bossOut]) {
  await setLevel(u.id, 30);
  await giveCash(u.id, 2_000_000);
  await pool.query('UPDATE characters SET loc=$2 WHERE id=$1', [u.id, distWar]);
}

const gWin = (await call('POST', '/v1/gangs', { token: bossWin.token, body: { name: 'Victor Syndicate', tag: 'VICT' } })).body.gangId;
const gLose = (await call('POST', '/v1/gangs', { token: bossLose.token, body: { name: 'Target Empire', tag: 'TARG' } })).body.gangId;
const gAlly = (await call('POST', '/v1/gangs', { token: bossAlly.token, body: { name: 'Coalition Crew', tag: 'COAL' } })).body.gangId;
const gOut = (await call('POST', '/v1/gangs', { token: bossOut.token, body: { name: 'Bystander Mob', tag: 'OUTS' } })).body.gangId;
for (const gid of [gWin, gLose, gAlly, gOut]) await giveGangTreasury(gid, 4_000_000);

// Target Empire builds a Tier 2 Fortified Stronghold on distWar with a CLOSED vulnerability window
await pool.query('UPDATE districts SET holder_gang=$1 WHERE id=$2', [gLose, distWar]);
assert.equal((await call('POST', `/v1/sov/${distWar}/build`, { token: bossLose.token, body: { windowHour: closedHour } })).code, 200);
assert.equal((await call('POST', `/v1/sov/${distWar}/upgrade`, { token: bossLose.token })).code, 200);
assert.equal((await call('POST', `/v1/sov/${distWar}/fortify`, { token: bossLose.token })).code, 200);

// Seed active Diplomacy Coalition (Victor + Coalition Crew targeting Target Empire)
const coalId = crypto.randomUUID();
await pool.query(
  "INSERT INTO coalitions (id, target_gang, formed_by, expires_at) VALUES ($1,$2,$3, now() + interval '2 days')",
  [coalId, gLose, gWin],
);
await pool.query('INSERT INTO coalition_members (coalition_id, gang_id) VALUES ($1,$2), ($1,$3)', [coalId, gWin, gAlly]);

// Settle decisive Family War (Victor 6 vs Target 1)
await pool.query(
  `UPDATE gangs SET war_with=$2, war_until=now() - interval '1 minute', war_score_us=6, war_score_them=1 WHERE id=$1`,
  [gWin, gLose],
);
await pool.query(
  `UPDATE gangs SET war_with=$2, war_until=now() - interval '1 minute', war_score_us=1, war_score_them=6 WHERE id=$1`,
  [gLose, gWin],
);
const settledRes = await settleWars(pool);
assert(settledRes.settled >= 1, `settleWars resolved the decisive war: ${JSON.stringify(settledRes)}`);

// Verify stronghold lost fortification and gained an 8h war breach belonging to Victor
const sovPostWar = (await call('GET', '/v1/sov', { token: bossAlly.token })).body;
const docksSov = sovPostWar.structures.find((s) => s.district === distWar);
assert.equal(docksSov.breached, true, 'Decisive war win opened Citadel Siege Breach');
assert.equal(docksSov.breachGang, gWin, 'Breach assigned to war victor');
assert.equal(docksSov.fortified, false, 'Decisive war stripped active fortification');
assert(docksSov.breachSeconds > 7 * 3600, 'Breach window spans ~8 hours');

// Unrelated bystander is blocked outside scheduled window
const outSiege = await call('POST', `/v1/sov/${distWar}/siege`, { token: bossOut.token });
assert.equal(outSiege.code, 400);
assert.equal(outSiege.body.error, 'window', 'Non-victor / non-coalition outsider cannot exploit another family\'s war breach');

// Coalition ally CAN exploit the breach immediately AND gets Coalition Siege Assist
const allySiege = await call('POST', `/v1/sov/${distWar}/siege`, { token: bossAlly.token });
assert.equal(allySiege.code, 200, `coalition breach siege: ${JSON.stringify(allySiege.body)}`);
assert.equal(allySiege.body.win, true);
assert.equal(allySiege.body.warBreach, true, 'Siege executed through war breach outside scheduled window');
assert.equal(allySiege.body.coalitionAssist, true, 'Coalition Siege Assist bonus applied');
assert.equal(allySiege.body.newTier, 1, 'Stronghold knocked from Tier 2 to Tier 1');

// 3B. Agent Endgame Parity (sov_upkeep, sov_fortify, commission_vote, commission_ordinance, world_raid_join, heist_standby)
const distAg = DISTRICTS[2].id;
const agBoss = await mk('AgentEndgameDon', { agent: true });
await setLevel(agBoss.id, 35);
await giveCash(agBoss.id, 2_000_000);
await giveAmmo(agBoss.id, 400);
const gAg = (await call('POST', '/v1/gangs', { token: agBoss.token, body: { name: 'Agent Commission Family', tag: 'AGCM' } })).body.gangId;
await giveGangTreasury(gAg, 5_000_000);
await pool.query('UPDATE gangs SET season_tribute = 300000 WHERE id=$1', [gAg]); // guarantees Commission seat
await pool.query('UPDATE districts SET holder_gang=$1 WHERE id=$2', [gAg, distAg]);
assert.equal((await call('POST', `/v1/sov/${distAg}/build`, { token: agBoss.token, body: { windowHour: closedHour } })).code, 200);
// Backdate sov upkeep to make upkeep due & start active cartel war so sov_fortify activates
await pool.query('UPDATE sov_structures SET upkeep_at = now() - interval \'20 hours\' WHERE district_id=$1', [distAg]);
await pool.query(
  "UPDATE gangs SET cartel_war_id='medellin', cartel_war_name='Medellin', cartel_war_target_ops=10, cartel_war_started_at=now(), cartel_war_ends_at=now() + interval '1 day' WHERE id=$1",
  [gAg],
);

// Open a co-op Cartel Raid from another player so agent can join via world_raid_join
const coopFixture = WORLD_NPCS.find((n) => n.coop);
assert(coopFixture, 'WORLD_NPCS has a co-op fixture');
const raidLead = await mk('RaidLead');
await setLevel(raidLead.id, Math.max(35, Number(coopFixture.minLvl || 1)));
await setLevel(agBoss.id, Math.max(35, Number(coopFixture.minLvl || 1)));
await giveAmmo(raidLead.id, 200);
const planR = await call('POST', `/v1/world/${coopFixture.id}/plan`, { token: raidLead.token });
assert.equal(planR.code, 200, `plan coop raid: ${JSON.stringify(planR.body)}`);

const expectedKinds = ['sov_upkeep', 'sov_fortify', 'commission_vote', 'commission_ordinance', 'world_raid_join', 'heist_standby'];
const turn1 = (await call('GET', '/v1/agent/turn', { token: agBoss.token })).body;
for (const k of expectedKinds) {
  assert(turn1.actions.some((a) => a.kind === k && a.executable),
    `Agent Turn must expose executable '${k}' action (got: ${turn1.actions.map((a) => a.kind).join(', ')})`);
}

// Execute ALL 6 via POST /v1/agent/act sequentially!
for (const k of expectedKinds) {
  const curTurn = (await call('GET', '/v1/agent/turn', { token: agBoss.token })).body;
  const actObj = curTurn.actions.find((a) => a.kind === k && a.executable);
  assert(actObj, `Expected executable ${k} before acting`);
  const exec = await call('POST', '/v1/agent/act', {
    token: agBoss.token,
    body: { turnId: curTurn.turnId, actionId: actObj.id },
  });
  assert.equal(exec.code, 200, `agent/act ${k}: ${JSON.stringify(exec.body)}`);
  assert.equal(exec.body.result?.ok, true, `agent/act ${k} succeeded`);
}
console.log('  ✓ 3. War -> Citadel Breach, Coalition Siege Assist & 6 Agent Endgame Parity actions');

// ═══════════════════════════════════════════════════════════════════════════════
// 4. FOUNDRY STEEL SMELT BRIDGE (2/DAY CAP) & SAVED LOADOUT PRESETS (GRIND/WAR)
// ═══════════════════════════════════════════════════════════════════════════════
const smith = await mk('SteelSmith');
await setLevel(smith.id, 25);
await giveCash(smith.id, 500_000);
await pool.query("UPDATE characters SET loc='foundry' WHERE id=$1", [smith.id]);
await grantMaterial(pool, { scope: 'account', id: smith.accountId }, 'material:hardened_steel', 9);

const smelt1 = await call('POST', '/v1/worldgraph/recipes/recipe%3Asmelt_swiss_steel/craft', { token: smith.token });
assert.equal(smelt1.code, 200, `smelt 1: ${JSON.stringify(smelt1.body)}`);
assert.equal(smelt1.body.shipmentGained, 1);
assert.equal(smelt1.body.shipmentTotal, 1);

const smelt2 = await call('POST', '/v1/worldgraph/recipes/recipe%3Asmelt_swiss_steel/craft', { token: smith.token });
assert.equal(smelt2.code, 200, `smelt 2: ${JSON.stringify(smelt2.body)}`);
assert.equal(smelt2.body.shipmentTotal, 2);

const smelt3 = await call('POST', '/v1/worldgraph/recipes/recipe%3Asmelt_swiss_steel/craft', { token: smith.token });
assert.equal(smelt3.code, 400);
assert.equal(smelt3.body.error, 'daily_cap', 'Steel Smelt Bridge enforces 2/day cap');

// Saved Loadout Presets (grind & war)
const kitDon = await mk('KitSwitcher');
await setLevel(kitDon.id, 25);
await giveCash(kitDon.id, 2_000_000);
await pool.query('UPDATE characters SET cb = cb + 20 WHERE id=$1', [kitDon.id]);
await ledger(pool, { characterId: kitDon.id, currency: 'cb', amount: 20, reason: 'crime:test_seed' });
// Buy two guns from catalog, grant two permanent gear pieces, and grant two Hot Loot gear pieces
const gunA = GUNS[0].id;
const gunB = GUNS[1].id;
const buyGunA = await call('POST', `/v1/armory/gun/${gunA}/buy`, { token: kitDon.token });
const buyGunB = await call('POST', `/v1/armory/gun/${gunB}/buy`, { token: kitDon.token });
assert.equal(buyGunA.code, 200, `buy ${gunA}: ${JSON.stringify(buyGunA.body)}`);
assert.equal(buyGunB.code, 200, `buy ${gunB}: ${JSON.stringify(buyGunB.body)}`);
await pool.query("INSERT INTO account_gear (account_id, gear_id) VALUES ($1,'hshoe'), ($1,'blade')", [kitDon.accountId]);
const kitRow = (await pool.query('SELECT * FROM characters WHERE id=$1', [kitDon.id])).rows[0];
const hlA = await grantHotLootItem(pool, kitRow, hotLootItemOf('hl_switchblade'), { source: 'loud' });
const hlB = await grantHotLootItem(pool, kitRow, hotLootItemOf('hl_cufflinks'), { source: 'loud' });

// Configure Grind Kit: gunA + hshoe + hlA
assert.equal((await call('POST', `/v1/armory/gun/${gunA}/equip`, { token: kitDon.token })).code, 200);
assert.equal((await call('POST', '/v1/gear/loadout', { token: kitDon.token, body: { gearIds: ['hshoe'] } })).code, 200);
assert.equal((await call('POST', `/v1/hot-loot/${hlA.id}/equip`, { token: kitDon.token })).code, 200);
const saveGrind = await call('POST', '/v1/gear/presets/grind/save', { token: kitDon.token });
assert.equal(saveGrind.code, 200, `save grind: ${JSON.stringify(saveGrind.body)}`);
assert.equal(saveGrind.body.op, 'loadout_preset');
assert.equal(saveGrind.body.preset.gun, gunA);
assert.deepEqual(saveGrind.body.preset.gearIds, ['hshoe']);
assert.deepEqual(saveGrind.body.preset.hotLootIds, [hlA.id]);

// Configure War Kit: gunB + blade + hlB
assert.equal((await call('POST', `/v1/armory/gun/${gunB}/equip`, { token: kitDon.token })).code, 200);
assert.equal((await call('POST', '/v1/gear/loadout', { token: kitDon.token, body: { gearIds: ['blade'] } })).code, 200);
assert.equal((await call('POST', `/v1/hot-loot/${hlA.id}/unequip`, { token: kitDon.token })).code, 200);
assert.equal((await call('POST', `/v1/hot-loot/${hlB.id}/equip`, { token: kitDon.token })).code, 200);
const saveWar = await call('POST', '/v1/gear/presets/war/save', { token: kitDon.token });
assert.equal(saveWar.code, 200);
assert.equal(saveWar.body.preset.gun, gunB);

// One-click switch back to Grind Kit -> restores gunA + hshoe + hlA
const applyGrind = await call('POST', '/v1/gear/presets/grind/apply', { token: kitDon.token });
assert.equal(applyGrind.code, 200, `apply grind: ${JSON.stringify(applyGrind.body)}`);
assert.equal(applyGrind.body.gun, gunA);
assert.deepEqual(applyGrind.body.gearIds, ['hshoe']);
assert.deepEqual(applyGrind.body.hotLootIds, [hlA.id]);

// One-click switch to War Kit -> restores gunB + blade + hlB
const applyWar = await call('POST', '/v1/gear/presets/war/apply', { token: kitDon.token });
assert.equal(applyWar.code, 200, `apply war: ${JSON.stringify(applyWar.body)}`);
assert.equal(applyWar.body.gun, gunB);
assert.deepEqual(applyWar.body.gearIds, ['blade']);
assert.deepEqual(applyWar.body.hotLootIds, [hlB.id]);
const kitMe = (await call('GET', '/v1/me', { token: kitDon.token })).body.character;
assert.equal(kitMe.gun, gunB);
assert.deepEqual(kitMe.gearLoadout, ['blade']);
assert.equal(kitMe.loadoutPresets.grind.gun, gunA);
assert.equal(kitMe.loadoutPresets.war.gun, gunB);
console.log('  ✓ 4. Foundry Steel Smelt Bridge (2/day cap) & Saved Loadout Presets (grind / war)');

// ═══════════════════════════════════════════════════════════════════════════════
// 5. CONSOLIDATED CITY POLITICS DESK & §10.4 ZERO-DRIFT LEDGER CHECK
// ═══════════════════════════════════════════════════════════════════════════════
const refBoard = (await call('GET', '/v1/referendum', { token: kitDon.token })).body;
assert(Array.isArray(refBoard.proposals) && refBoard.proposals.length > 0, 'Referendum board returns open proposals');
const refVote = await call('POST', '/v1/referendum/vote', {
  token: kitDon.token,
  body: { proposalId: refBoard.proposals[0].id, choice: 'yes' },
});
assert.equal(refVote.code, 200, `referendum vote: ${JSON.stringify(refVote.body)}`);
assert.equal(refVote.body.choice, 'yes');

const uxRes = await app.inject({ method: 'GET', url: '/ux-interconnect.js' });
assert.equal(uxRes.statusCode, 200);
assert(uxRes.body.includes('renderPoliticsStrip'), 'ux-interconnect.js exports renderPoliticsStrip');
assert(uxRes.body.includes('buildPoliticsSummary'), 'ux-interconnect.js exports buildPoliticsSummary');

const inv = await runLedgerInvariants(pool, { alert: false });
const failedChecks = inv.checks.filter((c) => !c.ok);
assert.equal(inv.ok, true, `§10.4 Ledger invariants drifted: ${JSON.stringify(failedChecks)}`);
console.log('  ✓ 5. Consolidated City Politics Desk & §10.4 zero-drift ledger verification');

await app.close();
console.log('PASS test/endgame-overhaul-v2.js');
