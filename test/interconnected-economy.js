// Interconnected Economy, Crafting, Estate Bridges, Territory Auras & §10.4 Conservation Suite.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { buildServer } from './server-fixture.js';
import { runLedgerInvariants } from '../src/invariants.ts';
import { ledger } from '../src/game.ts';
import { grantMaterial } from '../src/items.ts';
import { grantHotLootItem } from '../src/hotloot.ts';
import { hotLootItemOf, priceBlock } from '../src/rules.ts';
import { activeDistrictRacketAura } from '../src/territory.ts';

process.env.RACE_CD_MS = '1';
process.env.CONVOY_MS = '60000';
process.env.PORT_RUN_MS = '1';
process.env.SEARCH_MS = '1';
process.env.SHOOT_CD_MS = '1';

const app = await buildServer();
const pool = app.pool;

const call = async (method, url, { token, body } = {}) => {
  const headers = token ? { authorization: `Bearer ${token}` } : {};
  if (method !== 'GET') headers['idempotency-key'] = crypto.randomUUID();
  const res = await app.inject({
    method,
    url,
    headers,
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

const giveCash = async (charId, amount) => {
  await pool.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [charId, amount]);
  await ledger(pool, { characterId: charId, currency: 'cash', amount, reason: 'crime:test_seed' });
};

const giveCrates = async (charId, amount) => {
  await pool.query('UPDATE characters SET cb = cb + $2 WHERE id=$1', [charId, amount]);
  await ledger(pool, { characterId: charId, currency: 'cb', amount, reason: 'crime:test_seed' });
};

const giveAmmo = async (charId, amount) => {
  await pool.query('UPDATE characters SET ammo = ammo + $2 WHERE id=$1', [charId, amount]);
  await ledger(pool, { characterId: charId, currency: 'ammo', amount, reason: 'ammo:buy' });
};

const giveCar = async (charId, modelId = 'sedan', dmg = 45) => {
  const id = `car-${Math.random().toString(36).slice(2, 10)}`;
  await pool.query(
    `INSERT INTO cars (id, character_id, model_id, trim_id, dmg, rarity)
     VALUES ($1, $2, $3, 'stock', $4, 'common')`,
    [id, charId, modelId, dmg],
  );
  await pool.query(
    `INSERT INTO rng_audit (id, character_id, action, roll, outcome)
     VALUES (gen_random_uuid()::text, $1, 'gta', 0.1, 'success')`,
    [charId],
  );
  return id;
};

const driftOf = (inv) => Object.fromEntries(inv.checks.map((c) => [c.name, c.drift]));

try {
  // ── 1. Steel Equivalence (mat:scrap_steel <-> material:salvaged_steel) + Lineage Metadata ──
  const smith = await mk('IronSmith');
  await giveCash(smith.id, 500_000);
  await pool.query("UPDATE characters SET loc='foundry' WHERE id=$1", [smith.id]);
  await grantMaterial(pool, { scope: 'account', id: smith.accountId }, 'mat:scrap_steel', 4);
  await grantMaterial(pool, { scope: 'account', id: smith.accountId }, 'mat:wire', 4);
  await grantMaterial(pool, { scope: 'account', id: smith.accountId }, 'mat:salvage_parts', 6);

  const recList = await call('GET', '/v1/worldgraph/recipes', { token: smith.token });
  assert.equal(recList.code, 200);
  const refineRec = recList.body.recipes.find((r) => r.id === 'recipe:refine_hardened_steel');
  assert.ok(refineRec?.available, 'mat:scrap_steel unlocks recipe:refine_hardened_steel via steel equivalence');

  const refCraft = await call('POST', '/v1/worldgraph/recipes/recipe:refine_hardened_steel/craft', { token: smith.token, body: {} });
  assert.equal(refCraft.code, 200, `refine steel failed: ${JSON.stringify(refCraft.body)}`);

  // Craft the 3 new durable tools
  const jamCraft = await call('POST', '/v1/worldgraph/recipes/recipe:signal_jammer/craft', { token: smith.token, body: {} });
  assert.equal(jamCraft.code, 200, `signal jammer craft: ${JSON.stringify(jamCraft.body)}`);
  assert.equal(jamCraft.body.items[0].templateId, 'item:signal_jammer');

  const tunerCraft = await call('POST', '/v1/worldgraph/recipes/recipe:tuner_rig/craft', { token: smith.token, body: {} });
  assert.equal(tunerCraft.code, 200, `tuner rig craft: ${JSON.stringify(tunerCraft.body)}`);
  assert.equal(tunerCraft.body.items[0].templateId, 'item:tuner_rig');

  await pool.query("UPDATE characters SET loc='docks' WHERE id=$1", [smith.id]);
  const kitCraft = await call('POST', '/v1/worldgraph/recipes/recipe:cornerman_kit/craft', { token: smith.token, body: {} });
  assert.equal(kitCraft.code, 200, `cornerman kit craft: ${JSON.stringify(kitCraft.body)}`);
  assert.equal(kitCraft.body.items[0].templateId, 'item:cornerman_kit');

  const invRes = await call('GET', '/v1/worldgraph/inventory', { token: smith.token });
  assert.equal(invRes.code, 200);
  const jamItem = invRes.body.items.find((i) => i.templateId === 'item:signal_jammer');
  assert.ok(Array.isArray(jamItem?.sources) && jamItem.sources.length > 0, 'inventory exposes sources lineage');
  assert.ok(Array.isArray(jamItem?.uses) && jamItem.uses.length > 0, 'inventory exposes uses lineage');

  // ── 2. Durable Tool Effects: Tuner Rig (Garage Repair + Street Race) & Cornerman Kit (Boxing + Stable) ──
  await pool.query('UPDATE characters SET respect=40000, energy=100, speed=40 WHERE id=$1', [smith.id]);
  const dmgCarId = await giveCar(smith.id, 'sedan', 50);
  const repRes = await call('POST', `/v1/garage/${dmgCarId}/repair`, { token: smith.token, body: {} });
  assert.equal(repRes.code, 200, `tuner repair: ${JSON.stringify(repRes.body)}`);
  assert.equal(repRes.body.fixed, true, 'Tuner Rig guarantees repair');
  assert.equal(repRes.body.tunerRigUsed, true);

  // Give Estate show_garage too so we verify both show_garage + tuner_rig in Street Races
  await pool.query("INSERT INTO estates (account_id, tier, features) VALUES ($1, 3, 'wine_cellar,show_garage,garden,gallery,observatory') ON CONFLICT (account_id) DO UPDATE SET tier=3, features='wine_cellar,show_garage,garden,gallery,observatory'", [smith.accountId]);
  const raceRes = await call('POST', '/v1/races/npc', { token: smith.token, body: { car: dmgCarId, tier: 'backalley' } });
  assert.equal(raceRes.code, 200, `race npc: ${JSON.stringify(raceRes.body)}`);
  assert.equal(raceRes.body.showGarageMult, 1.04, 'Show Garage Estate bonus wired into Street Races');
  assert.equal(raceRes.body.tunerRigUsed, true, 'Tuner Rig wired into Street Races');

  // Boxing + Stable Cornerman Kit hooks
  const recruit = await call('POST', '/v1/boxing/recruit', { token: smith.token, body: { name: 'GlassJoe' } });
  assert.equal(recruit.code, 200, `recruit fighter: ${JSON.stringify(recruit.body)}`);
  const boxTrain = await call('POST', '/v1/boxing/train', { token: smith.token, body: { fighter: recruit.body.id, stat: 'power' } });
  assert.equal(boxTrain.code, 200, `box train: ${JSON.stringify(boxTrain.body)}`);
  assert.equal(boxTrain.body.cornermanKitUsed, true, 'Cornerman Kit wired into Boxing training');

  const buyRacer = await call('POST', '/v1/stable/buy', { token: smith.token, body: { kind: 'dog', name: 'Rocket' } });
  assert.equal(buyRacer.code, 200, `buy racer: ${JSON.stringify(buyRacer.body)}`);
  const stTrain = await call('POST', `/v1/stable/train/${buyRacer.body.id}`, { token: smith.token, body: { stat: 'speed' } });
  assert.equal(stTrain.code, 200, `stable train: ${JSON.stringify(stTrain.body)}`);
  assert.equal(stTrain.body.cornermanKitUsed, true, 'Cornerman Kit wired into Stable training');

  // ── 3. Hot Loot Salvage -> Materials & Material-Assisted Hot Gear Upgrade ──
  const chRow = (await pool.query('SELECT * FROM characters WHERE id=$1', [smith.id])).rows[0];
  const weaponDrop = await grantHotLootItem(pool, chRow, hotLootItemOf('hl_switchblade'), { source: 'loud' });
  const epicTechDrop = await grantHotLootItem(pool, chRow, hotLootItemOf('hl_precincttap'), { source: 'loud' });
  const gearToUpgrade = await grantHotLootItem(pool, chRow, hotLootItemOf('hl_cufflinks'), { source: 'loud' });

  const salv1 = await call('POST', `/v1/hot-loot/${weaponDrop.id}/salvage`, { token: smith.token, body: {} });
  assert.equal(salv1.code, 200, `salvage weapon: ${JSON.stringify(salv1.body)}`);
  assert.equal(salv1.body.materialsGained[0].templateId, 'mat:scrap_steel');

  const salv2 = await call('POST', `/v1/hot-loot/${epicTechDrop.id}/salvage`, { token: smith.token, body: {} });
  assert.equal(salv2.code, 200, `salvage epic tech: ${JSON.stringify(salv2.body)}`);
  assert.ok(salv2.body.materialsGained.some((m) => m.templateId === 'mat:wire' && m.qty === 2));
  assert.ok(salv2.body.materialsGained.some((m) => m.templateId === 'material:hardened_steel' && m.qty === 1));

  const matUpg = await call('POST', `/v1/hot-loot/${gearToUpgrade.id}/upgrade`, { token: smith.token, body: { useMaterials: true } });
  assert.equal(matUpg.code, 200, `material upgrade: ${JSON.stringify(matUpg.body)}`);
  assert.equal(matUpg.body.method, 'materials');
  assert.equal(matUpg.body.item.upgradeLevel, 1);
  assert.ok(matUpg.body.cashSpent < gearToUpgrade.upgradeCost, 'material upgrade cuts cash cost by 50%');

  // ── 4. Kitchen Wine Cellar Estate Bridge + District Pulse Contraband Discount + Kitchen Catalyst Bench ──
  await giveCrates(smith.id, 10);
  await pool.query(
    `INSERT INTO district_pulse (district, price_block, contraband_landed, freight_landed, drug_dealt, updated_at)
     VALUES ('docks', $1, 3, 2, 50, now())
     ON CONFLICT (district, price_block) DO UPDATE SET contraband_landed=3, freight_landed=2, drug_dealt=50`,
    [priceBlock()],
  );
  const upLab = await call('POST', '/v1/kitchen/lab/upgrade', { token: smith.token, body: {} });
  assert.equal(upLab.code, 200);
  const buyMk = await call('POST', '/v1/kitchen/makings/vim', { token: smith.token, body: { qty: 20 } });
  assert.equal(buyMk.code, 200);
  assert.equal(buyMk.body.contrabandSurgeDiscount, true, 'Docks contraband_landed surge discounts makings by 10%');

  const cookRes = await call('POST', '/v1/kitchen/cook', { token: smith.token, body: { drugId: 'vim', qty: 10 } });
  assert.equal(cookRes.code, 200, `cook: ${JSON.stringify(cookRes.body)}`);
  assert.equal(cookRes.body.wineCellarBonus, true, 'Estate wine_cellar wired into Kitchen cook');
  assert.equal(cookRes.body.qty, 11, '10 units * 1.1 wine cellar = 11 units');

  // Seed high-quality stash & test Kitchen Catalyst Bench (tonic + bootleg nitrous)
  await pool.query("INSERT INTO stash (character_id, drug_id, qty, quality) VALUES ($1, 'vim', 6, 1.30) ON CONFLICT (character_id, drug_id) DO UPDATE SET qty=6, quality=1.30", [smith.id]);
  await grantMaterial(pool, { scope: 'account', id: smith.accountId }, 'mat:salvage_parts', 4);
  const catTonic = await call('POST', '/v1/workshop/catalyst', { token: smith.token, body: { mode: 'tonic', drugId: 'vim' } });
  assert.equal(catTonic.code, 200, `catalyst tonic: ${JSON.stringify(catTonic.body)}`);
  assert.equal(catTonic.body.highQuality, true);
  assert.equal(catTonic.body.grants[0].itemId, 'shot');
  assert.equal(catTonic.body.grants[0].qty, 2);

  const catNos = await call('POST', '/v1/workshop/catalyst', { token: smith.token, body: { mode: 'nitrous', drugId: 'vim', carId: dmgCarId } });
  assert.equal(catNos.code, 200, `catalyst nos: ${JSON.stringify(catNos.body)}`);
  assert.equal(catNos.body.nosAdded, 2, 'High-quality Kitchen catalyst loads 2 Bootleg Nitrous charges');

  // ── 5. Workshop Trade-Good Ingredient Discount ──
  await pool.query("INSERT INTO character_cargo (character_id, good_id, qty) VALUES ($1, 'penicillin', 2) ON CONFLICT (character_id, good_id) DO UPDATE SET qty=2", [smith.id]);
  const discCraft = await call('POST', '/v1/workshop/craft/medkit', { token: smith.token, body: { useCargo: true, goodId: 'penicillin' } });
  assert.equal(discCraft.code, 200, `cargo craft discount: ${JSON.stringify(discCraft.body)}`);
  assert.equal(discCraft.body.cargoUsed, 'penicillin');
  assert.equal(discCraft.body.crates, 1, 'penicillin cuts 1 crate off medkit');
  assert.ok(discCraft.body.cost <= 250, 'penicillin cuts cash cost by 50%');

  // ── 6. Business Signature Runs + Estate Scrutiny Cut + District Pulse Freight Discount ──
  const tycoon = await mk('FrontTycoon');
  await giveCash(tycoon.id, 25_000_000);
  await pool.query("UPDATE characters SET respect=400000, loc='docks' WHERE id=$1", [tycoon.id]);
  const buyNews = await call('POST', '/v1/business/newsstand/buy', { token: tycoon.token, body: {} });
  assert.equal(buyNews.code, 200);
  const upNews = await call('POST', `/v1/business/${buyNews.body.id}/upgrade`, { token: tycoon.token, body: {} });
  assert.equal(upNews.code, 200);
  const buyLaund = await call('POST', '/v1/business/laundromat/buy', { token: tycoon.token, body: {} });
  assert.equal(buyLaund.code, 200);
  const upLaund = await call('POST', `/v1/business/${buyLaund.body.id}/upgrade`, { token: tycoon.token, body: {} });
  assert.equal(upLaund.code, 200);
  await pool.query("UPDATE businesses SET scrutiny=40, scrutiny_at=now() WHERE id=$1", [buyLaund.body.id]);

  // Wrong front kind rejected
  await pool.query("INSERT INTO character_cargo (character_id, good_id, qty) VALUES ($1, 'coffee', 4), ($1, 'nylons', 4)", [tycoon.id]);
  const wrongSig = await call('POST', `/v1/business/${buyLaund.body.id}/produce`, { token: tycoon.token, body: { recipe: 'wire_tap_kit' } });
  assert.equal(wrongSig.code, 400);
  assert.equal(wrongSig.body.error, 'front_kind');

  // Newsstand signature run with preferred cargo (2 coffee) + Docks freight_landed surge discount
  const newsSig = await call('POST', `/v1/business/${buyNews.body.id}/produce`, { token: tycoon.token, body: { recipe: 'wire_tap_kit', goodId: 'coffee' } });
  assert.equal(newsSig.code, 200, `newsstand signature: ${JSON.stringify(newsSig.body)}`);
  assert.equal(newsSig.body.cargoConsumed.qty, 2, 'preferred cargo consumes only 2 units');
  assert.equal(newsSig.body.freightSurgeDiscount, true, 'Docks freight_landed pulse cuts production cash cost 20%');
  assert.ok(newsSig.body.insideTip?.districtId === 'docks', 'Newsstand signature grants Inside Tip');

  // Laundromat signature run with preferred cargo (2 nylons) scrubs scrutiny + crafts burnershoes
  const laundSig = await call('POST', `/v1/business/${buyLaund.body.id}/produce`, { token: tycoon.token, body: { recipe: 'scrub_papers', goodId: 'nylons' } });
  assert.equal(laundSig.code, 200, `laundromat signature: ${JSON.stringify(laundSig.body)}`);
  assert.equal(laundSig.body.scrutinyReduced, 12);
  assert.equal(laundSig.body.outputs[0].itemId, 'burnershoes');

  // Agent Turn surfaces Business Front Signature Run action when preferred cargo is on hand
  const turnRes = await call('GET', '/v1/agent/turn', { token: tycoon.token });
  assert.equal(turnRes.code, 200, `agent turn: ${JSON.stringify(turnRes.body)}`);
  assert.ok(
    (turnRes.body.actions || []).some((a) => String(a.id || '').startsWith('business:signature:')),
    'GET /v1/agent/turn proposes Business Front signature run when preferred cargo is held',
  );

  // Estate garden + groundskeeper scrutinyCutMult trims scrutiny accrued on collect
  await pool.query("UPDATE businesses SET scrutiny=0, scrutiny_at=now(), last_collect_at=now() - interval '6 hours' WHERE id=$1", [buyNews.body.id]);
  const colBase = await call('POST', '/v1/business/collect', { token: tycoon.token, body: {} });
  assert.equal(colBase.code, 200, `collect baseline: ${JSON.stringify(colBase.body)}`);
  const scrBase = Number((await pool.query('SELECT scrutiny FROM businesses WHERE id=$1', [buyNews.body.id])).rows[0].scrutiny);
  await pool.query("INSERT INTO estates (account_id, tier, features, staff_paid_at) VALUES ($1, 3, 'garden', now()) ON CONFLICT (account_id) DO UPDATE SET tier=3, features='garden', staff_paid_at=now()", [tycoon.accountId]);
  await pool.query("INSERT INTO estate_staff (account_id, staff_id) VALUES ($1, 'groundskeeper') ON CONFLICT DO NOTHING", [tycoon.accountId]);
  await pool.query("UPDATE businesses SET scrutiny=0, scrutiny_at=now(), last_collect_at=now() - interval '6 hours' WHERE id=$1", [buyNews.body.id]);
  const colGarden = await call('POST', '/v1/business/collect', { token: tycoon.token, body: {} });
  assert.equal(colGarden.code, 200, `collect garden: ${JSON.stringify(colGarden.body)}`);
  const scrGarden = Number((await pool.query('SELECT scrutiny FROM businesses WHERE id=$1', [buyNews.body.id])).rows[0].scrutiny);
  assert.ok(scrBase > 0 && scrGarden < scrBase, `Estate garden+groundskeeper cuts collection scrutiny (${scrGarden} < ${scrBase})`);

  // ── 7. Territory Auras (Chop Shop, Counterfeiting, Loansharking, Protection) & Convoy Observatory/Jammer ──
  const boss = await mk('AuraBoss');
  await giveCash(boss.id, 1_000_000);
  await pool.query("UPDATE characters SET respect=40000, loc='foundry' WHERE id=$1", [boss.id]);
  const gRes = await call('POST', '/v1/gangs', { token: boss.token, body: { name: 'Iron Works', tag: 'IRN' } });
  assert.equal(gRes.code, 200, `create gang: ${JSON.stringify(gRes.body)}`);
  const gangId = gRes.body.id || gRes.body.gang?.id || (await pool.query('SELECT gang_id FROM gang_members WHERE character_id=$1', [boss.id])).rows[0]?.gang_id;
  assert.ok(gangId, `resolved gangId from ${JSON.stringify(gRes.body)}`);
  await pool.query("INSERT INTO territory_rackets (district_id, owner_gang, tier, kind, upkeep_at) VALUES ('foundry', $1, 2, 'chop_shop', now()) ON CONFLICT (district_id) DO UPDATE SET owner_gang=$1, tier=2, kind='chop_shop', upkeep_at=now()", [gangId]);
  const chopAura = await activeDistrictRacketAura(pool, gangId, 'foundry');
  assert.equal(chopAura.salvageBonusQty, 1);
  assert.equal(chopAura.workshopDiscountMult, 0.8);

  const salvageCarId = await giveCar(boss.id, 'sedan', 10);
  const salvCarRes = await call('POST', `/v1/garage/${salvageCarId}/salvage`, { token: boss.token, body: {} });
  assert.equal(salvCarRes.code, 200, `chop shop salvage: ${JSON.stringify(salvCarRes.body)}`);
  assert.equal(salvCarRes.body.chopShopBonus, 1, 'Chop Shop territory aura boosts car salvage yield');

  // Switch racket to protection and verify melt bonus rounds into family ammo_bank
  await pool.query("UPDATE territory_rackets SET kind='protection', tier=2, upkeep_at=now() WHERE district_id='foundry'");
  const meltCarId = await giveCar(boss.id, 'sedan', 0);
  const meltRes = await call('POST', `/v1/garage/${meltCarId}/melt`, { token: boss.token, body: {} });
  assert.equal(meltRes.code, 200, `protection melt: ${JSON.stringify(meltRes.body)}`);
  assert.equal(meltRes.body.protectionBonusRounds, 10, 'Protection T2 territory aura adds +10 bonus tithe rounds to family armory');

  // Loansharking territory aura + Gallery Estate bonus cut Black Market listing fee
  await pool.query("UPDATE territory_rackets SET kind='loansharking', tier=2, upkeep_at=now() WHERE district_id='foundry'");
  const baseLister = await mk('BaseLister');
  await giveCash(baseLister.id, 100_000);
  await pool.query("UPDATE characters SET respect=40000, loc='foundry' WHERE id=$1", [baseLister.id]);
  await pool.query("INSERT INTO character_cargo (character_id, good_id, qty) VALUES ($1, 'gin', 10) ON CONFLICT (character_id, good_id) DO UPDATE SET qty=10", [baseLister.id]);
  const baseList = await call('POST', '/v1/market', { token: baseLister.token, body: { kind: 'good', goodId: 'gin', qty: 5, price: 2000 } });
  assert.equal(baseList.code, 200, `base market list: ${JSON.stringify(baseList.body)}`);
  const baseFee = Number(baseList.body.fee);

  await pool.query("INSERT INTO character_cargo (character_id, good_id, qty) VALUES ($1, 'gin', 10) ON CONFLICT (character_id, good_id) DO UPDATE SET qty=10", [smith.id]);
  const galList = await call('POST', '/v1/market', { token: smith.token, body: { kind: 'good', goodId: 'gin', qty: 5, price: 2000 } });
  assert.equal(galList.code, 200, `gallery market list: ${JSON.stringify(galList.body)}`);
  const galFee = Number(galList.body.fee);
  assert.ok(galFee < baseFee, `Gallery Estate bonus reduces market listing fee (${galFee} < ${baseFee})`);

  await pool.query("INSERT INTO character_cargo (character_id, good_id, qty) VALUES ($1, 'gin', 10) ON CONFLICT (character_id, good_id) DO UPDATE SET qty=10", [boss.id]);
  const loanList = await call('POST', '/v1/market', { token: boss.token, body: { kind: 'good', goodId: 'gin', qty: 5, price: 2000 } });
  assert.equal(loanList.code, 200, `loansharking market list: ${JSON.stringify(loanList.body)}`);
  const loanFee = Number(loanList.body.fee);
  assert.ok(loanFee < baseFee, `Loansharking territory aura reduces market listing fee (${loanFee} < ${baseFee})`);

  // Convoy Observatory + Signal Jammer ambush test
  const raider = await mk('RoadRaider');
  await giveCash(raider.id, 100_000);
  await giveAmmo(raider.id, 100);
  await pool.query("UPDATE characters SET loc='docks', energy=100, respect=40000 WHERE id=$1", [raider.id]);
  await pool.query("UPDATE characters SET loc='docks' WHERE id=$1", [smith.id]);
  await pool.query("INSERT INTO character_cargo (character_id, good_id, qty) VALUES ($1, 'gin', 20) ON CONFLICT (character_id, good_id) DO UPDATE SET qty=20", [smith.id]);
  const openConv = await call('POST', '/v1/convoy', { token: smith.token, body: { to: 'neon', goodId: 'gin', qty: 15 } });
  assert.equal(openConv.code, 200, `open convoy: ${JSON.stringify(openConv.body)}`);
  const convId = openConv.body.id || openConv.body.convoy?.id;
  const depConv = await call('POST', '/v1/convoy/depart', { token: smith.token, body: { guards: 'crew' } });
  assert.equal(depConv.code, 200, `depart convoy: ${JSON.stringify(depConv.body)}`);
  const ambRes = await call('POST', `/v1/convoy/${convId}/ambush`, { token: raider.token, body: {} });
  assert.equal(ambRes.code, 200, `ambush convoy: ${JSON.stringify(ambRes.body)}`);
  const ambLog = (await pool.query("SELECT outcome FROM rng_audit WHERE character_id=$1 AND action LIKE 'convoy:ambush:%' ORDER BY at DESC LIMIT 1", [raider.id])).rows[0];
  assert.ok(String(ambLog?.outcome || '').includes('observatory'), `Observatory logged in ambush rng_audit: ${ambLog?.outcome}`);
  assert.ok(String(ambLog?.outcome || '').includes('jammer +18'), `Signal Jammer logged in ambush rng_audit: ${ambLog?.outcome}`);

  // Estate house_capo defenseCombatMult (1.06x) wired into combat BTK
  await pool.query("INSERT INTO estate_staff (account_id, staff_id) VALUES ($1, 'house_capo') ON CONFLICT DO NOTHING", [smith.accountId]);
  await pool.query("UPDATE estates SET staff_paid_at=now() WHERE account_id=$1", [smith.accountId]);
  const { estateBonusesOf } = await import('../src/estate.ts');
  const smithBonuses = await estateBonusesOf(pool, smith.accountId);
  assert.equal(smithBonuses.defenseCombatMult, 1.06, 'Estate house_capo yields 1.06x combat defense multiplier');
  assert.equal(smithBonuses.kitchenAndSpeakeasyMult, 1.1, 'Estate wine_cellar yields 1.10x kitchen yield');
  assert.equal(smithBonuses.racePowerMult, 1.04, 'Estate show_garage yields 1.04x race power');
  assert.equal(smithBonuses.marketPrestigeMult, 1.05, 'Estate gallery yields 1.05x market prestige / fee bonus');
  assert.equal(smithBonuses.ambushEvasionBonus, 0.08, 'Estate observatory yields +8% ambush evasion');

  // ── 8. Real Durable Tool Durability, Content Desk Projection & Repair Endpoint ──
  await grantMaterial(pool, { scope: 'account', id: smith.accountId }, 'mat:salvage_parts', 4);
  const contentBefore = await call('GET', '/v1/content', { token: smith.token });
  assert.equal(contentBefore.code, 200, `GET /v1/content: ${JSON.stringify(contentBefore.body)}`);
  const deskWs = (contentBefore.body.crafting || [])[0];
  const tunerTool = (deskWs?.tools || []).find((t) => t.templateId === 'item:tuner_rig');
  assert.ok(tunerTool && tunerTool.owned, 'Content Desk surfaces item:tuner_rig');
  assert.equal(tunerTool.durabilityRemaining, 60, `Tuner Rig wore 100 -> 80 -> 60 (got ${tunerTool.durabilityRemaining})`);
  assert.equal(tunerTool.repairable, true, 'Worn Tuner Rig is repairable');
  assert.ok(tunerTool.action?.path?.endsWith('/repair'), 'Content Desk wires real repair action');
  const deskMatRow = (deskWs?.inventory || []).find((m) => m.itemId === 'mat:salvage_parts');
  assert.ok(Array.isArray(deskMatRow?.sources) && deskMatRow.sources.length > 0, 'Content Desk inventory carries sources lineage');
  assert.ok(Array.isArray(deskMatRow?.uses) && deskMatRow.uses.length > 0, 'Content Desk inventory carries uses lineage');

  const repairRes = await call('POST', tunerTool.action.path, { token: smith.token, body: {} });
  assert.equal(repairRes.code, 200, `repair tool: ${JSON.stringify(repairRes.body)}`);
  assert.equal(repairRes.body.receipt?.tool?.durabilityBefore, 60);
  assert.equal(repairRes.body.receipt?.tool?.durabilityAfter, 100);
  const repairAgain = await call('POST', tunerTool.action.path, { token: smith.token, body: {} });
  assert.equal(repairAgain.code, 400);
  assert.equal(repairAgain.body.error, 'tool_full');

  // ── 9. /v1/me districtSignals (Territory Racket Aura + District Pulses) ──
  const bossMe = await call('GET', '/v1/me', { token: boss.token });
  assert.equal(bossMe.code, 200);
  assert.equal(bossMe.body.character?.districtSignals?.racketAura?.kind, 'loansharking', '/v1/me surfaces active district racketAura');
  const smithMe = await call('GET', '/v1/me', { token: smith.token });
  assert.equal(smithMe.code, 200);
  const smithPulses = smithMe.body.character?.districtSignals?.pulses || [];
  assert.ok(smithPulses.some((p) => p.id === 'contraband_surge'), '/v1/me surfaces Docks contraband_surge');
  assert.ok(smithPulses.some((p) => p.id === 'freight_surge'), '/v1/me surfaces local freight_surge');
  assert.ok(smithPulses.some((p) => p.id === 'drug_surge'), '/v1/me surfaces local drug_surge');

  // ── 10. Port Runs & World Cartel Raids -> Conserved Materials ──
  process.env.PORT_INTERDICT_P = '0';
  process.env.WORLD_RAID_P = '1';
  const smuggler = await mk('PortCartel');
  await giveCash(smuggler.id, 1_000_000);
  await giveAmmo(smuggler.id, 200);
  await pool.query("UPDATE characters SET respect=100000, loc='docks', energy=100, muscle=50 WHERE id=$1", [smuggler.id]);
  const buyBoat = await call('POST', '/v1/port/boat/skiff', { token: smuggler.token, body: {} });
  assert.equal(buyBoat.code, 200, `buy boat: ${JSON.stringify(buyBoat.body)}`);
  const boatId = buyBoat.body.id || buyBoat.body.boat?.id;
  const launchBoat = await call('POST', `/v1/port/run/${boatId}`, { token: smuggler.token, body: { route: 'coastal' } });
  assert.equal(launchBoat.code, 200, `launch boat: ${JSON.stringify(launchBoat.body)}`);
  await pool.query("UPDATE boats SET run_until = now() - interval '1 second' WHERE id=$1", [boatId]);
  const landBoat = await call('POST', `/v1/port/collect/${boatId}`, { token: smuggler.token, body: {} });
  assert.equal(landBoat.code, 200, `collect boat: ${JSON.stringify(landBoat.body)}`);
  assert.ok((landBoat.body.materialsGained || []).some((m) => m.templateId === 'mat:salvage_parts'), 'Port landing grants conserved mat:salvage_parts');

  const raidRes = await call('POST', '/v1/world/dockrats/raid', { token: smuggler.token, body: {} });
  assert.equal(raidRes.code, 200, `solo cartel raid: ${JSON.stringify(raidRes.body)}`);
  assert.ok((raidRes.body.materialsGained || []).some((m) => m.templateId === 'mat:salvage_parts'), 'Cartel raid grants conserved mat:salvage_parts');

  // ── 11. Agent Turn + /v1/agent/act: Material Tempering, Tool Craft/Repair, Catalyst & WG Market-Making ──
  const bot = await mk('CraftBot');
  await giveCash(bot.id, 100_000);
  await pool.query("UPDATE characters SET respect=40000, loc='foundry', energy=100 WHERE id=$1", [bot.id]);
  const botRow = (await pool.query('SELECT * FROM characters WHERE id=$1', [bot.id])).rows[0];
  const botGear = await grantHotLootItem(pool, botRow, hotLootItemOf('hl_cufflinks'), { source: 'loud' });
  await call('POST', `/v1/hot-loot/${botGear.id}/equip`, { token: bot.token, body: {} });
  await grantMaterial(pool, { scope: 'account', id: bot.accountId }, 'mat:scrap_steel', 10);
  await grantMaterial(pool, { scope: 'account', id: bot.accountId }, 'mat:salvage_parts', 10);
  await grantMaterial(pool, { scope: 'account', id: bot.accountId }, 'mat:wire', 10);
  await pool.query("INSERT INTO stash (character_id, drug_id, qty, quality) VALUES ($1, 'vim', 4, 1.30) ON CONFLICT (character_id, drug_id) DO UPDATE SET qty=4, quality=1.30", [bot.id]);

  // 11a. Agent Turn proposes material-assisted Hot Loot tempering, tool craft, catalyst bench, and WG surplus listing
  let botTurn = await call('GET', '/v1/agent/turn', { token: bot.token });
  assert.equal(botTurn.code, 200, `bot turn 1: ${JSON.stringify(botTurn.body)}`);
  const temperAct = (botTurn.body.actions || []).find((a) => a.kind === 'hotloot_upgrade' && a.body?.useMaterials === true);
  assert.ok(temperAct, 'Agent Turn proposes material-assisted Hot Loot tempering');
  const craftToolAct = (botTurn.body.actions || []).find((a) => a.kind === 'worldgraph_craft');
  assert.ok(craftToolAct, 'Agent Turn proposes durable tool crafting');
  const catalystAct = (botTurn.body.actions || []).find((a) => a.kind === 'workshop_catalyst');
  assert.ok(catalystAct, 'Agent Turn proposes Kitchen Catalyst Bench');
  const wgListAct = (botTurn.body.actions || []).find((a) => a.kind === 'wg_market_list');
  assert.ok(wgListAct, 'Agent Turn proposes surplus conserved material listing on /v1/market/wg');

  // Execute material tempering via POST /v1/agent/act
  const actTemper = await call('POST', '/v1/agent/act', {
    token: bot.token,
    body: { turnId: botTurn.body.turnId, turnToken: botTurn.body.turnToken, actionId: temperAct.id },
  });
  assert.equal(actTemper.code, 200, `agent act temper: ${JSON.stringify(actTemper.body)}`);
  assert.equal(actTemper.body.result?.method, 'materials', 'Agent Act executed 50%-cash material tempering');

  // Execute surplus WG material listing via POST /v1/agent/act
  botTurn = await call('GET', '/v1/agent/turn', { token: bot.token });
  const wgListAct2 = (botTurn.body.actions || []).find((a) => a.kind === 'wg_market_list');
  assert.ok(wgListAct2, 'WG list action ready after temper');
  const actWgList = await call('POST', '/v1/agent/act', {
    token: bot.token,
    body: { turnId: botTurn.body.turnId, turnToken: botTurn.body.turnToken, actionId: wgListAct2.id },
  });
  assert.equal(actWgList.code, 200, `agent act wg list: ${JSON.stringify(actWgList.body)}`);
  assert.ok(actWgList.body.result?.id, 'Agent Act posted conserved material listing to /v1/market/wg');

  // Execute durable tool craft via POST /v1/agent/act
  botTurn = await call('GET', '/v1/agent/turn', { token: bot.token });
  const craftAct2 = (botTurn.body.actions || []).find((a) => a.kind === 'worldgraph_craft');
  assert.ok(craftAct2, 'Tool craft action ready');
  const actCraft = await call('POST', '/v1/agent/act', {
    token: bot.token,
    body: { turnId: botTurn.body.turnId, turnToken: botTurn.body.turnToken, actionId: craftAct2.id },
  });
  assert.equal(actCraft.code, 200, `agent act craft tool: ${JSON.stringify(actCraft.body)}`);

  // Execute Kitchen Catalyst Bench via POST /v1/agent/act
  botTurn = await call('GET', '/v1/agent/turn', { token: bot.token });
  const catAct2 = (botTurn.body.actions || []).find((a) => a.kind === 'workshop_catalyst');
  assert.ok(catAct2, 'Catalyst action ready');
  const actCat = await call('POST', '/v1/agent/act', {
    token: bot.token,
    body: { turnId: botTurn.body.turnId, turnToken: botTurn.body.turnToken, actionId: catAct2.id },
  });
  assert.equal(actCat.code, 200, `agent act catalyst: ${JSON.stringify(actCat.body)}`);

  // 11b. Second agent missing materials buys the first agent's /v1/market/wg listing via POST /v1/agent/act!
  const buyerBot = await mk('BuyerBot');
  await giveCash(buyerBot.id, 100_000);
  await pool.query("UPDATE characters SET respect=40000, loc='foundry' WHERE id=$1", [buyerBot.id]);
  const buyerRow = (await pool.query('SELECT * FROM characters WHERE id=$1', [buyerBot.id])).rows[0];
  const buyerGear = await grantHotLootItem(pool, buyerRow, hotLootItemOf('hl_cufflinks'), { source: 'loud' });
  await call('POST', `/v1/hot-loot/${buyerGear.id}/equip`, { token: buyerBot.token, body: {} });
  // Ensure bot has a reasonably priced listing of mat:salvage_parts (needed for hl_cufflinks tempering)
  await grantMaterial(pool, { scope: 'account', id: bot.accountId }, 'mat:salvage_parts', 4);
  const directList = await call('POST', '/v1/market/wg/list', { token: bot.token, body: { templateId: 'mat:salvage_parts', qty: 2, price: 480 } });
  assert.equal(directList.code, 200, `direct wg list: ${JSON.stringify(directList.body)}`);
  const buyerTurn = await call('GET', '/v1/agent/turn', { token: buyerBot.token });
  assert.equal(buyerTurn.code, 200);
  const wgBuyAct = (buyerTurn.body.actions || []).find((a) => a.kind === 'wg_market_buy');
  assert.ok(wgBuyAct, 'Buyer Agent Turn proposes buying missing conserved material from /v1/market/wg');
  const actWgBuy = await call('POST', '/v1/agent/act', {
    token: buyerBot.token,
    body: { turnId: buyerTurn.body.turnId, turnToken: buyerTurn.body.turnToken, actionId: wgBuyAct.id },
  });
  assert.equal(actWgBuy.code, 200, `agent act wg buy: ${JSON.stringify(actWgBuy.body)}`);
  assert.equal(actWgBuy.body.result?.ok, true, 'Buyer Agent Act bought conserved material on /v1/market/wg');

  // ── 12. §10.4 Full Ledger + Item Stack Conservation Gate ──
  const inv = await runLedgerInvariants(pool, { alert: false });
  assert.equal(inv.ok, true, `§10.4 invariant drift: ${JSON.stringify(driftOf(inv))}`);

  console.log('✅ test/interconnected-economy.js passed (Estate bridges, steel equivalence, Hot Loot <-> materials, durable tools + repair, districtSignals, Port & Cartel materials, Agent craft/temper/catalyst/WG exchange, §10.4 drift=0)');
} finally {
  await app.close();
}
