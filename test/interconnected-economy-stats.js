// Interconnected Economy & Character Stats Overhaul Suite:
// 1) Two-Sided Conserved Material Order Book (wg_material_orders) + autonomous agent wg_market_fill
// 2) Family Material Locker & War Foundry (donate, forge ammo, -35% locker war action & +2h/-35% fortify)
// 3) Nightlife <-> Sports <-> Fronts Bridges (double cellar charge via courage/stash, House Corner Bonus, sport tonics)
// 4) Dynamic Economy Feedback (Megaproject Material Bricks, Clue Casket material drops, bounded Pulse/Blockade goods pricing)
// 5) Character Stats (Muscle / Cunning / Speed) Matter Throughout the Game (statPerksOf + live API verification)
// 6) Unified Live P2P Demand Feed & §10.4 zero-drift ledger invariants
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { buildServer } from './server-fixture.js';
import { runLedgerInvariants } from '../src/invariants.ts';
import { ledger, rngLog } from '../src/game.ts';
import { grantMaterial, inventoryBoard } from '../src/items.ts';
import { goodsBuyQuote, goodsSellQuote } from '../src/goodsquote.ts';
import { cluePuzzleOf } from '../src/clue-puzzles.ts';
import { PACING, RACES, priceBlock, statPerksOf } from '../src/rules.ts';

process.env.CONVOY_MS = '600000';
process.env.PORT_RUN_MS = '600000';
process.env.PORT_INTERDICT_P = '0';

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

const giveGangTreasury = async (gangId, amount) => {
  await pool.query('UPDATE gangs SET treasury = treasury + $2 WHERE id=$1', [gangId, amount]);
  await ledger(pool, { currency: 'cash', amount, reason: 'family:tribute', counterparty: gangId });
};

const setLevel = async (charId, lvl) => {
  const respect = Math.max(100, PACING.LEVEL_DIVISOR * (lvl - 1) * (lvl - 1) + 50);
  await pool.query('UPDATE characters SET respect = $2, energy = 100, nerve = 100 WHERE id=$1', [charId, respect]);
};

// ═══════════════════════════════════════════════════════════════════════════════
// 1. TWO-SIDED CONSERVED MATERIAL ORDER BOOK + AGENT WG_MARKET_FILL + P2P DEMAND
// ═══════════════════════════════════════════════════════════════════════════════
const buyer = await mk('MatBidBuyer');
const seller = await mk('MatBidSeller');
const agentBot = await mk('MatBidAgent', { agent: true });
await giveCash(buyer.id, 500_000);
await setLevel(buyer.id, 10);
await setLevel(seller.id, 10);
await setLevel(agentBot.id, 10);
await grantMaterial(pool, { scope: 'account', id: seller.accountId }, 'mat:wire', 5);
await grantMaterial(pool, { scope: 'account', id: agentBot.accountId }, 'mat:wire', 5);

const postBid = await call('POST', '/v1/market/wg/order', {
  token: buyer.token,
  body: { templateId: 'mat:wire', qty: 5, unitPrice: 3000 },
});
assert.equal(postBid.code, 200, `post wg order: ${JSON.stringify(postBid.body)}`);
assert.equal(postBid.body.op, 'market_wg_order');
assert.equal(postBid.body.escrow, 15000);
const orderId = postBid.body.id;

const wgBoard1 = (await call('GET', '/v1/market/wg', { token: seller.token })).body;
assert.ok(wgBoard1.orders.some((o) => o.id === orderId && o.remainingQty === 5), 'order listed on /v1/market/wg');

const opp1 = (await call('GET', '/v1/opportunities', { token: seller.token })).body;
assert.ok(opp1.counts.wgMaterialOrders >= 1, 'opportunity counts track wgMaterialOrders');
assert.ok(
  (opp1.p2pDemand || []).some((d) => d.kind === 'wg_material_order' && d.id === orderId),
  'unified p2pDemand includes open wg_material_order',
);

// Seller fills 2 units partially
const fill1 = await call('POST', `/v1/market/wg/orders/${orderId}/fill`, {
  token: seller.token,
  body: { qty: 2 },
});
assert.equal(fill1.code, 200, `fill1: ${JSON.stringify(fill1.body)}`);
assert.equal(fill1.body.op, 'market_wg_fill');
assert.equal(fill1.body.qty, 2);
assert.equal(fill1.body.remaining, 3);
assert.equal(fill1.body.status, 'open');

// Autonomous agent fills remaining 3 units via /v1/agent/turn -> /v1/agent/act
const turn1 = (await call('GET', '/v1/agent/turn', { token: agentBot.token })).body;
const fillAct = (turn1.actions || []).find((a) => a.kind === 'wg_market_fill');
assert.ok(fillAct, `agent turn should offer wg_market_fill: ${JSON.stringify((turn1.actions || []).map((a) => a.kind))}`);
const actRes = await call('POST', '/v1/agent/act', {
  token: agentBot.token,
  body: { turnId: turn1.turnId, actionId: fillAct.id },
});
assert.equal(actRes.code, 200, `agent wg_market_fill act: ${JSON.stringify(actRes.body)}`);
assert.equal(actRes.body.result.status, 'filled');

const buyerInv = await inventoryBoard(pool, { scope: 'account', id: buyer.accountId });
const buyerWire = buyerInv.stacks.find((s) => s.templateId === 'mat:wire')?.qty || 0;
assert.equal(buyerWire, 5, 'buyer received all 5 mat:wire from human + agent fills');

// Post and cancel a second order to verify full escrow refund
const postBid2 = await call('POST', '/v1/market/wg/order', {
  token: buyer.token,
  body: { templateId: 'mat:scrap_steel', qty: 4, unitPrice: 2000 },
});
assert.equal(postBid2.code, 200);
const cancelBid2 = await call('POST', `/v1/market/wg/orders/${postBid2.body.id}/cancel`, {
  token: buyer.token,
  body: {},
});
assert.equal(cancelBid2.code, 200, `cancel bid2: ${JSON.stringify(cancelBid2.body)}`);
assert.equal(cancelBid2.body.op, 'market_wg_order_cancel');
assert.equal(cancelBid2.body.refund, 8000);

// ═══════════════════════════════════════════════════════════════════════════════
// 2. FAMILY MATERIAL LOCKER & WAR FOUNDRY
// ═══════════════════════════════════════════════════════════════════════════════
const famBoss = await mk('LockerBoss');
const famMember = await mk('LockerSoldier');
await setLevel(famBoss.id, 20);
await setLevel(famMember.id, 12);
await giveCash(famBoss.id, 2_000_000);
await giveCash(famMember.id, 100_000);

const cg = await call('POST', '/v1/gangs', { token: famBoss.token, body: { name: 'Ironworks Syndicate', tag: 'IRNW' } });
assert.equal(cg.code, 200, `create gang: ${JSON.stringify(cg.body)}`);
const gangId = cg.body.gangId || cg.body.gang?.id || cg.body.id;
await giveGangTreasury(gangId, 5_000_000);
const jg = await call('POST', `/v1/gangs/${gangId}/join`, { token: famMember.token, body: {} });
assert.equal(jg.code, 200, `join gang: ${JSON.stringify(jg.body)}`);

await grantMaterial(pool, { scope: 'account', id: famMember.accountId }, 'mat:scrap_steel', 12);
await grantMaterial(pool, { scope: 'account', id: famMember.accountId }, 'mat:wire', 10);
await grantMaterial(pool, { scope: 'account', id: famMember.accountId }, 'material:hardened_steel', 4);

const don1 = await call('POST', '/v1/gangs/locker/donate', {
  token: famMember.token,
  body: { templateId: 'mat:scrap_steel', qty: 10 },
});
assert.equal(don1.code, 200, `donate steel: ${JSON.stringify(don1.body)}`);
assert.equal(don1.body.op, 'gang_locker_donate');
assert.equal(don1.body.locker.stocks['mat:scrap_steel'], 10);

const don2 = await call('POST', '/v1/gangs/locker/donate', {
  token: famMember.token,
  body: { templateId: 'mat:wire', qty: 8 },
});
assert.equal(don2.code, 200);
assert.equal(don2.body.locker.stocks['mat:wire'], 8);

const don3 = await call('POST', '/v1/gangs/locker/donate', {
  token: famMember.token,
  body: { templateId: 'material:hardened_steel', qty: 3 },
});
assert.equal(don3.code, 200, `donate hardened steel: ${JSON.stringify(don3.body)}`);
assert.equal(don3.body.locker.stocks['material:hardened_steel'], 3);

// Regular member cannot run war foundry
const badForge = await call('POST', '/v1/gangs/locker/forge-ammo', { token: famMember.token, body: { steelQty: 2 } });
assert.equal(badForge.code, 400);
assert.equal(badForge.body.error, 'rank');

// Boss forges 2 steel -> 80 rounds into Family Ammo Bank
const forge1 = await call('POST', '/v1/gangs/locker/forge-ammo', { token: famBoss.token, body: { steelQty: 2 } });
assert.equal(forge1.code, 200, `forge ammo: ${JSON.stringify(forge1.body)}`);
assert.equal(forge1.body.op, 'gang_foundry_ammo');
assert.equal(forge1.body.roundsForged, 80);
assert.equal(forge1.body.ammoBank, 80);

// Seize district & build stronghold, then fortify WITH locker (-35% cost, 8h duration)
await pool.query('UPDATE districts SET holder_gang=$1, garrison=350000 WHERE id=$2', [gangId, 'foundry']);
const buildSov = await call('POST', '/v1/sov/foundry/build', { token: famBoss.token, body: { windowHour: 12 } });
assert.equal(buildSov.code, 200, `build sov: ${JSON.stringify(buildSov.body)}`);
const fortLocker = await call('POST', '/v1/sov/foundry/fortify', {
  token: famBoss.token,
  body: { useLocker: true },
});
assert.equal(fortLocker.code, 200, `fortify w/ locker: ${JSON.stringify(fortLocker.body)}`);
assert.equal(fortLocker.body.lockerReinforced, true);
assert.ok(fortLocker.body.costSaved > 0, 'locker fortify saves treasury cash');
assert.ok(fortLocker.body.fortifiedSeconds >= 7 * 3600, `locker fortify extends duration (+2h -> 8h), got ${fortLocker.body.fortifiedSeconds}s`);

// Declare cartel war & execute war action WITH locker (-35% treasury cost)
const cw = await call('POST', '/v1/gangs/war/cartel', { token: famBoss.token, body: { factionId: 'los_muertos' } });
assert.equal(cw.code, 200, `declare cartel war: ${JSON.stringify(cw.body)}`);
const waLocker = await call('POST', '/v1/gangs/war/action', {
  token: famBoss.token,
  body: { actionId: 'precinct_tipoff', useLocker: true },
});
assert.equal(waLocker.code, 200, `war action w/ locker: ${JSON.stringify(waLocker.body)}`);
assert.equal(waLocker.body.lockerUsed, true);
assert.ok(waLocker.body.costSaved > 0, 'locker war action saves 35% treasury');

// ═══════════════════════════════════════════════════════════════════════════════
// 3. NIGHTLIFE <-> SPORTS <-> FRONTS BRIDGES
// ═══════════════════════════════════════════════════════════════════════════════
const sportBoss = await mk('SportClubBoss');
await setLevel(sportBoss.id, 25);
await giveCash(sportBoss.id, 3_000_000);
await pool.query("UPDATE account_persistent SET made_until = now() + interval '7 days' WHERE account_id=$1", [sportBoss.accountId]);
await pool.query("UPDATE characters SET loc='neon', muscle=100, cunning=100, speed=100 WHERE id=$1", [sportBoss.id]);

// Open speakeasy in neon & stock with Liquid Courage (2x charge = +20 units) and Kitchen stash (+20 units)
const openClub = await call('POST', '/v1/speakeasy/neon/open', { token: sportBoss.token, body: {} });
assert.equal(openClub.code, 200, `open club: ${JSON.stringify(openClub.body)}`);
await pool.query("INSERT INTO character_items (character_id, item_id, qty) VALUES ($1, 'courage', 3), ($1, 'blueplate', 3)", [sportBoss.id]);
await pool.query("INSERT INTO stash (character_id, drug_id, qty, quality) VALUES ($1, 'vim', 4, 1.25)", [sportBoss.id]);

const stockFront = await call('POST', '/v1/speakeasy/neon/stock', {
  token: sportBoss.token,
  body: { goodId: 'courage' },
});
assert.equal(stockFront.code, 200, `stock courage: ${JSON.stringify(stockFront.body)}`);
assert.equal(stockFront.body.unitsAdded, 20, 'Liquid Courage grants double cellar charge (+20)');
assert.equal(stockFront.body.cellarUnits, 20);

const stockStash = await call('POST', '/v1/speakeasy/neon/stock', {
  token: sportBoss.token,
  body: { goodId: 'stash' },
});
assert.equal(stockStash.code, 200, `stock stash: ${JSON.stringify(stockStash.body)}`);
assert.equal(stockStash.body.unitsAdded, 20, 'Kitchen stash grants double cellar charge (+20)');
assert.equal(stockStash.body.cellarUnits, 40);

const prestigeBefore = Number((await pool.query("SELECT prestige FROM speakeasies WHERE district_id='neon'")).rows[0].prestige);

// Boxing exhibition with useTonic + stocked Speakeasy House Corner + Muscle coachMult
const recF = await call('POST', '/v1/boxing/recruit', { token: sportBoss.token, body: { name: 'Iron Jaw' } });
assert.equal(recF.code, 200, `recruit fighter: ${JSON.stringify(recF.body)}`);
const exhib = await call('POST', '/v1/boxing/exhibition', {
  token: sportBoss.token,
  body: { fighter: recF.body.id, tier: 'clubfighter', style: 'brawler', useTonic: true },
});
assert.equal(exhib.code, 200, `boxing exhib: ${JSON.stringify(exhib.body)}`);
assert.equal(exhib.body.houseCorner?.active, true, 'boxing gets Speakeasy House Corner bonus');
assert.equal(exhib.body.houseCorner?.powerMult, 1.08, 'own club gives 1.08x House Corner bonus');
assert.ok(exhib.body.tonicUsed, 'boxing consumed conditioning tonic');
assert.ok(exhib.body.coachMult > 1.05, `high Muscle grants boxing coachMult > 1.05, got ${exhib.body.coachMult}`);

// Stable circuit with useTonic + stocked Speakeasy House Corner + Cunning stableCraftMult
const buyR = await call('POST', '/v1/stable/buy', { token: sportBoss.token, body: { kind: 'dog', name: 'Midnight Run' } });
assert.equal(buyR.code, 200, `buy racer: ${JSON.stringify(buyR.body)}`);
const circ = await call('POST', `/v1/stable/circuit/${buyR.body.id}`, {
  token: sportBoss.token,
  body: { meet: 'maiden', tactic: 'front_run', useTonic: true },
});
assert.equal(circ.code, 200, `stable circuit: ${JSON.stringify(circ.body)}`);
assert.equal(circ.body.houseCorner?.active, true, 'stable gets Speakeasy House Corner bonus');
assert.ok(circ.body.tonicUsed, 'stable consumed conditioning tonic');
assert.ok(circ.body.stableCraftMult > 1.05, `high Cunning grants stableCraftMult > 1.05, got ${circ.body.stableCraftMult}`);

// Street Race with stocked Speakeasy House Corner + Speed wheelmanMult
const carId = crypto.randomUUID();
await pool.query("INSERT INTO cars (id, character_id, model_id, trim_id, dmg) VALUES ($1, $2, 'sedan', 'stock', 0)", [carId, sportBoss.id]);
await rngLog(pool, sportBoss.id, 'npc:car', 0, 'grant');
const race = await call('POST', '/v1/races/npc', {
  token: sportBoss.token,
  body: { car: carId, tier: RACES.TIERS[0].id, nos: false },
});
assert.equal(race.code, 200, `street race: ${JSON.stringify(race.body)}`);
assert.equal(race.body.houseCorner?.active, true, 'street race gets Speakeasy House Corner bonus');
assert.ok(race.body.wheelmanMult > 1.05, `high Speed grants wheelmanMult > 1.05, got ${race.body.wheelmanMult}`);

const prestigeAfter = Number((await pool.query("SELECT prestige FROM speakeasies WHERE district_id='neon'")).rows[0].prestige);
assert.ok(prestigeAfter > prestigeBefore, `sports patronage grew Speakeasy prestige (${prestigeBefore} -> ${prestigeAfter})`);

// ═══════════════════════════════════════════════════════════════════════════════
// 4. DYNAMIC ECONOMY: MEGAPROJECT MATERIALS, CLUE CASKETS, PULSE/BLOCKADE PRICING
// ═══════════════════════════════════════════════════════════════════════════════
await grantMaterial(pool, { scope: 'account', id: sportBoss.accountId }, 'material:hardened_steel', 3);
const megaMat = await call('POST', '/v1/megaproject/materials', {
  token: sportBoss.token,
  body: { templateId: 'material:hardened_steel', qty: 2 },
});
assert.equal(megaMat.code, 200, `megaproject materials: ${JSON.stringify(megaMat.body)}`);
assert.equal(megaMat.body.op, 'megaproject_materials');
assert.equal(megaMat.body.credited, 10000, '2x Hardened Steel credits $10,000 monument bricks');

// Clue casket conserved material drop (master tier -> hardened_steel + salvage_parts)
const cluePlayer = await mk('ClueMatHunter');
await setLevel(cluePlayer.id, 15);
const clueSalt = 'test-master-salt-001';
const step1 = cluePuzzleOf(clueSalt, 1);
await pool.query('UPDATE characters SET loc=$2, energy=100 WHERE id=$1', [cluePlayer.id, step1.district]);
await pool.query(
  "INSERT INTO clue_scrolls (character_id, tier, step, steps, salt) VALUES ($1, 'master', 1, 1, $2)",
  [cluePlayer.id, clueSalt],
);
const clueRes = step1.version === 2
  ? await call('POST', '/v1/clues/answer', { token: cluePlayer.token, body: { step: 1, answerId: step1.answerId } })
  : await call('POST', '/v1/clues/dig', { token: cluePlayer.token, body: {} });
assert.equal(clueRes.code, 200, `clue casket: ${JSON.stringify(clueRes.body)}`);
assert.equal(clueRes.body.casket, true);
assert.ok(
  (clueRes.body.materialsGained || []).some((m) => m.templateId === 'material:hardened_steel'),
  'master clue casket drops conserved Hardened Steel',
);
const clueInv = await inventoryBoard(pool, { scope: 'account', id: cluePlayer.accountId });
assert.ok(
  (clueInv.stacks.find((s) => s.templateId === 'material:hardened_steel')?.qty || 0) >= 1,
  'clue casket material persisted in item_stacks',
);

// Bounded Pulse & Blockade Goods Pricing (invariant: same-district round-trip strictly negative-EV)
const blk = priceBlock();
const buyQ = goodsBuyQuote('gin', 'docks', 1, { held: ['docks'] }, blk, { pulseBuyMult: 0.97 });
const sellQ = goodsSellQuote('gin', 'docks', 1, { held: ['docks'] }, {}, blk, { blockadeSellMult: 1.03 });
assert.ok(sellQ.unit < buyQ.unit, `same-district round trip must stay negative-EV: sell ${sellQ.unit} < buy ${buyQ.unit}`);

const trader = await mk('PulseBlockadeTrader');
await setLevel(trader.id, 15);
await giveCash(trader.id, 200_000);
await pool.query(
  `INSERT INTO district_pulse (district, price_block, freight_landed, updated_at)
   VALUES ('docks', $1, 2, now())
   ON CONFLICT (district, price_block) DO UPDATE SET freight_landed = 2`,
  [blk],
);
await pool.query(
  "UPDATE districts SET holder_gang=$1, customs_blockade_until = now() + interval '2 hours' WHERE id='docks'",
  [gangId],
);
const bPulse = await call('POST', '/v1/goods/buy', { token: trader.token, body: { goodId: 'gin', qty: 2 } });
assert.equal(bPulse.code, 200, `buy under freight_surge: ${JSON.stringify(bPulse.body)}`);
assert.equal(bPulse.body.freightSurgeDiscount, true, 'active freight_surge discounts local buy');
const sBlock = await call('POST', '/v1/goods/sell', { token: trader.token, body: { goodId: 'gin', qty: 2 } });
assert.equal(sBlock.code, 200, `sell under rival blockade: ${JSON.stringify(sBlock.body)}`);
assert.equal(sBlock.body.blockadePremium, true, 'active rival blockade lifts local smuggling sell');
assert.ok(sBlock.body.earned < bPulse.body.spent, 'same-district buy->sell stays strictly net negative');

// ═══════════════════════════════════════════════════════════════════════════════
// 5. CHARACTER STATS (MUSCLE / CUNNING / SPEED) MATTER THROUGHOUT THE GAME
// ═══════════════════════════════════════════════════════════════════════════════
const basePerks = statPerksOf(10, 10, 10);
assert.equal(basePerks.convoyGuardBonus, 0);
assert.equal(basePerks.meltAmmoMult, 1);
assert.equal(basePerks.scrutinyCutMult, 1);
assert.equal(basePerks.marketFeeCutMult, 1);
assert.equal(basePerks.workshopDiscountMult, 1);
assert.equal(basePerks.convoyTimeMult, 1);
assert.equal(basePerks.portTimeMult, 1);
assert.equal(basePerks.dealHeatCutMult, 1);

const highPerks = statPerksOf(100, 100, 100);
assert.ok(highPerks.convoyGuardBonus >= 6 && highPerks.convoyGuardBonus <= 12);
assert.ok(highPerks.meltAmmoMult > 1.10 && highPerks.meltAmmoMult <= 1.20);
assert.ok(highPerks.frontDefenseBonus >= 8 && highPerks.frontDefenseBonus <= 15);
assert.ok(highPerks.scrutinyCutMult < 0.90 && highPerks.scrutinyCutMult >= 0.82);
assert.ok(highPerks.marketFeeCutMult < 0.88 && highPerks.marketFeeCutMult >= 0.80);
assert.ok(highPerks.workshopDiscountMult < 0.92 && highPerks.workshopDiscountMult >= 0.85);
assert.ok(highPerks.convoyTimeMult < 0.85 && highPerks.convoyTimeMult >= 0.75);
assert.ok(highPerks.portTimeMult < 0.85 && highPerks.portTimeMult >= 0.75);
assert.ok(highPerks.dealHeatCutMult < 0.90 && highPerks.dealHeatCutMult >= 0.82);

const baseChar = await mk('BaselineStatGuy');
const highChar = await mk('MaxedStatBoss');
await setLevel(baseChar.id, 15);
await setLevel(highChar.id, 15);
await giveCash(baseChar.id, 500_000);
await giveCash(highChar.id, 500_000);
await pool.query('UPDATE characters SET muscle=10, cunning=10, speed=10, cb=5 WHERE id=$1', [baseChar.id]);
await pool.query('UPDATE characters SET muscle=100, cunning=100, speed=100, cb=5 WHERE id=$1', [highChar.id]);
await ledger(pool, { characterId: baseChar.id, currency: 'cb', amount: 5, reason: 'crime:test_seed' });
await ledger(pool, { characterId: highChar.id, currency: 'cb', amount: 5, reason: 'crime:test_seed' });

const meBase = (await call('GET', '/v1/me', { token: baseChar.token })).body.character;
const meHigh = (await call('GET', '/v1/me', { token: highChar.token })).body.character;
assert.equal(meBase.statPerks.convoyGuardBonus, 0);
assert.ok(meHigh.statPerks.convoyGuardBonus >= 6, 'Muscle=100 exposes convoyGuardBonus on /v1/me');

// Muscle -> Melt Car ammo bonus
const c1 = crypto.randomUUID();
const c2 = crypto.randomUUID();
await pool.query("INSERT INTO cars (id, character_id, model_id, trim_id, dmg) VALUES ($1,$2,'coupe','stock',0), ($3,$4,'coupe','stock',0)", [c1, baseChar.id, c2, highChar.id]);
await rngLog(pool, baseChar.id, 'npc:car', 0, 'grant');
await rngLog(pool, highChar.id, 'npc:car', 0, 'grant');
const meltBase = await call('POST', `/v1/garage/${c1}/melt`, { token: baseChar.token, body: {} });
const meltHigh = await call('POST', `/v1/garage/${c2}/melt`, { token: highChar.token, body: {} });
assert.equal(meltBase.code, 200);
assert.equal(meltHigh.code, 200);
assert.ok(meltHigh.body.rounds > meltBase.body.rounds, `Muscle=100 melts more ammo (${meltHigh.body.rounds} > ${meltBase.body.rounds})`);
assert.ok(meltHigh.body.muscleBonusRounds > 0);

// Cunning -> Workshop craft discount
const craftBase = await call('POST', '/v1/workshop/craft/medkit', { token: baseChar.token, body: {} });
const craftHigh = await call('POST', '/v1/workshop/craft/medkit', { token: highChar.token, body: {} });
assert.equal(craftBase.code, 200, `craftBase: ${JSON.stringify(craftBase.body)}`);
assert.equal(craftHigh.code, 200, `craftHigh: ${JSON.stringify(craftHigh.body)}`);
assert.ok(craftHigh.body.cost < craftBase.body.cost, `Cunning=100 cuts Workshop craft cost (${craftHigh.body.cost} < ${craftBase.body.cost})`);

// Speed -> Convoy transit speed + Kitchen deal heat reduction
await pool.query("INSERT INTO character_cargo (character_id, good_id, qty) VALUES ($1, 'gin', 5), ($2, 'gin', 5)", [baseChar.id, highChar.id]);
const cv1 = await call('POST', '/v1/convoy', { token: baseChar.token, body: { to: 'foundry', goodId: 'gin', qty: 5 } });
assert.equal(cv1.code, 200, `cv1: ${JSON.stringify(cv1.body)}`);
const dep1 = await call('POST', '/v1/convoy/depart', { token: baseChar.token, body: { guards: 'none' } });
assert.equal(dep1.code, 200, `dep1: ${JSON.stringify(dep1.body)}`);

const cv2 = await call('POST', '/v1/convoy', { token: highChar.token, body: { to: 'foundry', goodId: 'gin', qty: 5 } });
assert.equal(cv2.code, 200, `cv2: ${JSON.stringify(cv2.body)}`);
const dep2 = await call('POST', '/v1/convoy/depart', { token: highChar.token, body: { guards: 'none' } });
assert.equal(dep2.code, 200, `dep2: ${JSON.stringify(dep2.body)}`);
assert.ok(dep2.body.arrivesSeconds < dep1.body.arrivesSeconds, `Speed=100 cuts convoy transit (${dep2.body.arrivesSeconds}s < ${dep1.body.arrivesSeconds}s)`);
const gBase = Number((await pool.query('SELECT guards FROM convoys WHERE id=$1', [dep1.body.id])).rows[0].guards);
const gHigh = Number((await pool.query('SELECT guards FROM convoys WHERE id=$1', [dep2.body.id])).rows[0].guards);
assert.ok(gHigh > gBase, `Muscle=100 boosts convoy guards (${gHigh} > ${gBase})`);

await pool.query("INSERT INTO stash (character_id, drug_id, qty, quality) VALUES ($1, 'vim', 5, 1.0), ($2, 'vim', 5, 1.0)", [baseChar.id, highChar.id]);
const dBase = await call('POST', '/v1/kitchen/deal', { token: baseChar.token, body: { drugId: 'vim', qty: 5 } });
const dHigh = await call('POST', '/v1/kitchen/deal', { token: highChar.token, body: { drugId: 'vim', qty: 5 } });
assert.equal(dBase.code, 200, `dBase: ${JSON.stringify(dBase.body)}`);
assert.equal(dHigh.code, 200, `dHigh: ${JSON.stringify(dHigh.body)}`);
const heatBase = Number((await pool.query('SELECT heat FROM characters WHERE id=$1', [baseChar.id])).rows[0].heat);
const heatHigh = Number((await pool.query('SELECT heat FROM characters WHERE id=$1', [highChar.id])).rows[0].heat);
assert.ok(heatHigh < heatBase, `Speed=100 cuts Kitchen deal heat (${heatHigh} < ${heatBase})`);

// ═══════════════════════════════════════════════════════════════════════════════
// 6. §10.4 ZERO-DRIFT LEDGER INVARIANTS
// ═══════════════════════════════════════════════════════════════════════════════
const inv = await runLedgerInvariants(pool, { alert: false });
assert.equal(inv.ok, true, `§10.4 ledger invariants failed: ${JSON.stringify(inv)}`);

await app.close();
console.log('interconnected-economy-stats OK');
