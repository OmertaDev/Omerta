// Round 2 Audit Fixer F6B Regression Suite
// Covers: R2-H1-014, R2-H1-017, R2-H2-006, R2-H4-011, R2-H5-002, R2-H5-003,
//         R2-H5-004, R2-H5-005, R2-H5-006 (clearGetawayCar), R2-H5-008,
//         R2-H5-009, R2-H5-010, R2-H5-013 (Prime Time routes), R2-H5-014 (workshop.ts),
//         R2-H5-015 (F6B strict int slice), R2-H4-010 (business prelockedCharIds handoff),
//         R2-H6-011 (business PvP sleepWindowActive handoff), and §10.4 zero-drift invariants.
process.env.NODE_ENV = 'test';
process.env.RATE_LIMIT = 'off';
process.env.CLUE_DROP_P = '0';
process.env.BUSINESS_RAID_P = '0';

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { buildServer } from './server-fixture.js';
import { runLedgerInvariants } from '../src/invariants.ts';
import { grantHotLootItem, sweepExpiredHotLootListings } from '../src/hotloot.ts';
import * as Business from '../src/business.ts';
import * as G from '../src/game.ts';
import { grantMaterial } from '../src/items.ts';
import { HOT_LOOT_CATALOG, hotLootItemOf, loadoutInsuranceCostOf, PACING } from '../src/rules.ts';

const app = await buildServer();
const pool = app.pool;

const call = async (method, url, { token, body, headers } = {}) => {
  const res = await app.inject({
    method,
    url,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(headers || {}),
    },
    ...(body !== undefined ? { payload: body } : {}),
  });
  let parsed = null;
  try { parsed = res.json(); } catch { parsed = res.body; }
  return { code: res.statusCode, body: parsed };
};

const mk = async (name) => {
  const g = await call('POST', '/v1/auth/guest');
  assert.equal(g.code, 200);
  const token = g.body.token;
  const cr = await call('POST', '/v1/character', { token, body: { name } });
  assert.equal(cr.code, 200, JSON.stringify(cr.body));
  const me = (await call('GET', '/v1/me', { token })).body.character;
  const acct = (await pool.query('SELECT account_id FROM characters WHERE id=$1', [me.id])).rows[0].account_id;
  return { token, id: me.id, accountId: acct, name };
};

const giveCash = async (charId, amount, { bank = false } = {}) => {
  if (bank) {
    await pool.query('UPDATE characters SET bank = bank + $2 WHERE id=$1', [charId, amount]);
  } else {
    await pool.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [charId, amount]);
  }
  await pool.query(
    "INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1,$2,'cash',$3,'crime:pick')",
    [crypto.randomUUID(), charId, amount],
  );
};

const giveOmr = async (accountId, amount) => {
  await pool.query('UPDATE account_persistent SET omr = omr + $2 WHERE account_id=$1', [accountId, amount]);
  await pool.query(
    "INSERT INTO transactions (id, account_id, currency, amount, reason) VALUES ($1,$2,'omr',$3,'prize:omr')",
    [crypto.randomUUID(), accountId, amount],
  );
};

const giveCrates = async (charId, amount) => {
  await pool.query('UPDATE characters SET cb = cb + $2 WHERE id=$1', [charId, amount]);
  await pool.query(
    "INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1,$2,'cb',$3,'crime:pick')",
    [crypto.randomUUID(), charId, amount],
  );
};

const giveAmmo = async (charId, amount) => {
  await pool.query('UPDATE characters SET ammo = ammo + $2 WHERE id=$1', [charId, amount]);
  await pool.query(
    "INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1,$2,'ammo',$3,'ammo:buy')",
    [crypto.randomUUID(), charId, amount],
  );
};

const giveCar = async (charId, modelId = 'sedan', dmg = 20) => {
  const id = crypto.randomUUID();
  await pool.query(
    "INSERT INTO cars (id, character_id, model_id, trim_id, dmg, rarity) VALUES ($1,$2,$3,'stock',$4,'common')",
    [id, charId, modelId, dmg],
  );
  await pool.query(
    "INSERT INTO rng_audit (id, character_id, action, roll, outcome) VALUES ($1,$2,'gta',0,'success')",
    [crypto.randomUUID(), charId],
  );
  return id;
};

const setLevel = async (charId, lvl) => {
  const respect = Math.ceil(PACING.LEVEL_DIVISOR * lvl * lvl + 20);
  await pool.query('UPDATE characters SET respect=$2 WHERE id=$1', [charId, respect]);
};

const setState = async (charId, col, active) => {
  if (col === 'hole_until') {
    await pool.query(
      active
        ? "UPDATE characters SET jail_until = now() + interval '15 minutes', hole_until = now() + interval '15 minutes' WHERE id=$1"
        : 'UPDATE characters SET jail_until = NULL, hole_until = NULL WHERE id=$1',
      [charId],
    );
  } else {
    await pool.query(
      active
        ? `UPDATE characters SET ${col} = now() + interval '15 minutes' WHERE id=$1`
        : `UPDATE characters SET ${col} = NULL WHERE id=$1`,
      [charId],
    );
  }
};

try {
  // ── 1. R2-H1-014: Loadout Insurance wealth-scaled fee includes escrowed cash + safeHoused gate ──
  {
    const whale = await mk('F6B Whale');
    await setLevel(whale.id, 30);
    await giveCash(whale.id, 3_024_500); // +500 starter = 3,025,000 exact
    const expectedFairCost = loadoutInsuranceCostOf(3_025_000);
    assert.equal(expectedFairCost, 30_250);

    // Park $3,000,000 across 3 bounded ($1M max, $25k/unit max) cancellable WG material orders
    const parkedIds = [];
    for (let i = 0; i < 3; i++) {
      const park = await call('POST', '/v1/market/wg/order', {
        token: whale.token,
        body: { templateId: 'mat:wire', qty: 40, unitPrice: 25_000 },
      });
      assert.equal(park.code, 200, JSON.stringify(park.body));
      parkedIds.push(park.body.orderId || park.body.id || park.body.order?.id);
    }

    // Hot Loot board must still quote the full $30,250 wealth-scaled fee, not $25k floor
    const board = await call('GET', '/v1/hot-loot', { token: whale.token });
    assert.equal(board.code, 200);
    assert.equal(board.body.loadoutInsurance.cost, expectedFairCost, 'board quotes full wealth including WG escrow');

    // Trying to insure with only $25,000 pocket cash left must fail with 'cash', NOT buy at $25k floor
    const cheapTry = await call('POST', '/v1/hot-loot/insure', { token: whale.token, body: {} });
    assert.equal(cheapTry.code, 400);
    assert.equal(cheapTry.body.error, 'cash', 'cannot bypass 1% wealth fee via WG order escrow');

    // State gate check: safeHoused must block /v1/hot-loot/insure
    await giveCash(whale.id, 600_000);
    for (const [col, err] of [['jail_until', 'jailed'], ['hosp_until', 'hosp'], ['safe_until', 'safe'], ['witpro_until', 'witpro']]) {
      await setState(whale.id, col, true);
      const st = await call('POST', '/v1/hot-loot/insure', { token: whale.token, body: {} });
      assert.equal(st.code, 400);
      assert.equal(st.body.error, err, `insure blocked by ${col}`);
      await setState(whale.id, col, false);
    }

    // Insure while $3M is parked -> pays full 1% of ($3,025,000 + $600,000) = $36,250
    const ins = await call('POST', '/v1/hot-loot/insure', { token: whale.token, body: {} });
    assert.equal(ins.code, 200, JSON.stringify(ins.body));
    assert.equal(ins.body.cost, loadoutInsuranceCostOf(3_625_000));

    // Cancel parked orders cleanly (preserves ledger conservation)
    for (const ordId of parkedIds) {
      const cancelOrd = await call('POST', `/v1/market/wg/orders/${ordId}/cancel`, { token: whale.token, body: {} });
      assert.equal(cancelOrd.code, 200, JSON.stringify(cancelOrd.body));
    }
    console.log('✓ R2-H1-014 OK');
  }

  // ── 2. R2-H1-017: temperHotLoot rejects burners + caps expiry at 7 days ──
  {
    const smith = await mk('F6B Temperer');
    await setLevel(smith.id, 25);
    await giveCash(smith.id, 10_000_000);
    const chRow = (await pool.query('SELECT * FROM characters WHERE id=$1', [smith.id])).rows[0];
    const burnerDef = HOT_LOOT_CATALOG.find((i) => i.kind === 'burner');
    const rareGearDef = HOT_LOOT_CATALOG.find((i) => i.tier === 'rare' && i.kind === 'gear');
    const burner = await grantHotLootItem(pool, chRow, burnerDef, { source: 'loud' });
    const rareGear = await grantHotLootItem(pool, chRow, rareGearDef, { source: 'loud' });

    // Board should not advertise tempering cost for burner consumables
    const b0 = await call('GET', '/v1/hot-loot', { token: smith.token });
    const burnerView = b0.body.items.find((i) => i.id === burner.id);
    assert.equal(burnerView.nextTemperCost, null, 'burner nextTemperCost is null on board');

    // Tempering a burner must fail with not_gear
    const badTemp = await call('POST', `/v1/hot-loot/${burner.id}/temper`, { token: smith.token, body: {} });
    assert.equal(badTemp.code, 400);
    assert.equal(badTemp.body.error, 'not_gear', 'burner cannot be tempered');

    // Temper rare temporary gear 6 times -> expiry clamped <= now + 7 days
    let lastExpMs = 0;
    for (let i = 0; i < 6; i++) {
      const r = await call('POST', `/v1/hot-loot/${rareGear.id}/temper`, { token: smith.token, body: {} });
      assert.equal(r.code, 200, `temper roll ${i + 1}: ${JSON.stringify(r.body)}`);
      lastExpMs = new Date(r.body.expiresAt).getTime();
    }
    const maxAllowedMs = Date.now() + 7 * 86400_000 + 15_000;
    assert.ok(lastExpMs <= maxAllowedMs, `tempered expiry capped at 7 days (got ${(lastExpMs - Date.now()) / 86400_000}d)`);
    console.log('✓ R2-H1-017 OK');
  }

  // ── 3. R2-H4-011: sweepExpiredHotLootListings is single-statement atomic & reconciles orphaned listed=true ──
  {
    const seller = await mk('F6B Lister');
    await setLevel(seller.id, 15);
    const chRow = (await pool.query('SELECT * FROM characters WHERE id=$1', [seller.id])).rows[0];
    const itemA = await grantHotLootItem(pool, chRow, hotLootItemOf('hl_switchblade'), { source: 'loud' });
    const itemB = await grantHotLootItem(pool, chRow, hotLootItemOf('hl_switchblade'), { source: 'loud' });

    const listA = await call('POST', `/v1/hot-loot/${itemA.id}/list`, { token: seller.token, body: { priceCash: 5000 } });
    assert.equal(listA.code, 200, JSON.stringify(listA.body));
    await pool.query("UPDATE hot_loot_listings SET expires_at = now() - interval '1 hour' WHERE id=$1", [listA.body.listingId]);

    // Simulate legacy/crashed orphaned state on itemB: listing already cancelled, item still listed=true
    const listB = await call('POST', `/v1/hot-loot/${itemB.id}/list`, { token: seller.token, body: { priceCash: 5000 } });
    assert.equal(listB.code, 200, JSON.stringify(listB.body));
    await pool.query("UPDATE hot_loot_listings SET status='cancelled', cancelled_at=now() WHERE id=$1", [listB.body.listingId]);

    // Spy on pool.query to prove sweep runs in ONE atomic SQL statement
    let queryCount = 0;
    const spyPool = {
      query: (...args) => { queryCount++; return pool.query(...args); },
    };
    const swept = await sweepExpiredHotLootListings(spyPool);
    assert.equal(queryCount, 1, 'sweepExpiredHotLootListings must execute in a single atomic statement');
    assert.equal(swept.cancelled, 1);
    assert.equal(swept.cleared, 2, 'clears both expired listing item and orphaned listed=true item');

    const rowsAfter = (await pool.query('SELECT id, listed FROM character_hot_loot WHERE id = ANY($1::text[])', [[itemA.id, itemB.id]])).rows;
    assert.ok(rowsAfter.every((r) => r.listed === false), 'both items unlisted atomically');

    // Both items can now be equipped normally
    assert.equal((await call('POST', `/v1/hot-loot/${itemA.id}/equip`, { token: seller.token, body: {} })).code, 200);
    assert.equal((await call('POST', `/v1/hot-loot/${itemB.id}/equip`, { token: seller.token, body: {} })).code, 200);
    console.log('✓ R2-H4-011 OK');
  }

  // ── 4. R2-H2-006: salvageGarageCar enforces active Convoy leadCarId & open Grand Prix locks ──
  {
    const driver = await mk('F6B Driver');
    await setLevel(driver.id, 15);
    await giveCash(driver.id, 500_000);
    await pool.query("UPDATE characters SET loc='docks', energy=100 WHERE id=$1", [driver.id]);

    const gpCarId = await giveCar(driver.id, 'sedan', 0);
    const gpEnter = await call('POST', '/v1/races/gp', { token: driver.token, body: { car: gpCarId } });
    assert.equal(gpEnter.code, 200, JSON.stringify(gpEnter.body));
    const salvGp = await call('POST', `/v1/garage/${gpCarId}/salvage`, { token: driver.token, body: {} });
    assert.equal(salvGp.code, 400);
    assert.equal(salvGp.body.error, 'unavailable', 'GP-entered car cannot be salvaged');
    assert.equal((await pool.query('SELECT 1 FROM cars WHERE id=$1', [gpCarId])).rows.length, 1);

    const convoyCarId = await giveCar(driver.id, 'sedan', 0);
    const buyGoods = await call('POST', '/v1/goods/buy', { token: driver.token, body: { goodId: 'coffee', qty: 5 } });
    assert.equal(buyGoods.code, 200, JSON.stringify(buyGoods.body));
    const openConv = await call('POST', '/v1/convoy', {
      token: driver.token,
      body: { to: 'neon', goodId: 'coffee', qty: 5 },
    });
    assert.equal(openConv.code, 200, JSON.stringify(openConv.body));
    const dep = await call('POST', '/v1/convoy/depart', {
      token: driver.token,
      body: { leadCarId: convoyCarId },
    });
    assert.equal(dep.code, 200, JSON.stringify(dep.body));
    const salvConvoy = await call('POST', `/v1/garage/${convoyCarId}/salvage`, { token: driver.token, body: {} });
    assert.equal(salvConvoy.code, 400);
    assert.equal(salvConvoy.body.error, 'convoy_locked', 'active convoy lead car cannot be salvaged');
    assert.equal((await pool.query('SELECT 1 FROM cars WHERE id=$1', [convoyCarId])).rows.length, 1);

    // Unencumbered car still salvages cleanly
    const freeCarId = await giveCar(driver.id, 'sedan', 0);
    const salvFree = await call('POST', `/v1/garage/${freeCarId}/salvage`, { token: driver.token, body: {} });
    assert.equal(salvFree.code, 200, JSON.stringify(salvFree.body));
    console.log('✓ R2-H2-006 OK');
  }

  // ── 5. R2-H5-002 + R2-H5-014 + R2-H5-008 + R2-H5-006: Workshop/Armory/Presets & Garage state gates ──
  {
    const gear = await mk('F6B Gearhead');
    await setLevel(gear.id, 20);
    await giveCash(gear.id, 500_000);
    await giveCrates(gear.id, 10);
    await grantMaterial(pool, { scope: 'account', id: gear.accountId }, 'mat:scrap_steel', 4);
    await grantMaterial(pool, { scope: 'account', id: gear.accountId }, 'mat:salvage_parts', 4);
    const car1 = await giveCar(gear.id, 'sedan', 30);
    const car2 = await giveCar(gear.id, 'sedan', 30);
    assert.equal((await call('POST', '/v1/armory/gun/lastresort/buy', { token: gear.token, body: {} })).code, 200);
    assert.equal((await call('POST', '/v1/gear/presets/grind/save', { token: gear.token, body: {} })).code, 200);
    assert.equal((await call('POST', `/v1/garage/${car1}/getaway`, { token: gear.token, body: {} })).code, 200);

    // Solitary confinement returns 'hole' on DELETE /v1/garage/getaway (R2-H5-006)
    await setState(gear.id, 'hole_until', true);
    assert.equal((await call('DELETE', '/v1/garage/getaway', { token: gear.token })).body.error, 'hole');
    assert.equal((await call('POST', '/v1/gear/presets/war/save', { token: gear.token, body: {} })).body.error, 'jailed');
    await setState(gear.id, 'hole_until', false);

    // All 4 states block presets, salvage gear craft, armory/workshop (including safeHoused R2-H5-014), and all garage mutations
    for (const [col, errWorkshop, errGarage] of [
      ['jail_until', 'jailed', 'jailed'],
      ['hosp_until', 'hosp', 'hosp_self'],
      ['safe_until', 'safe', 'safe'],
      ['witpro_until', 'witpro', 'witpro'],
    ]) {
      await setState(gear.id, col, true);
      assert.equal((await call('POST', '/v1/gear/presets/grind/save', { token: gear.token, body: {} })).body.error, errWorkshop, `preset save ${col}`);
      assert.equal((await call('POST', '/v1/gear/presets/grind/apply', { token: gear.token, body: {} })).body.error, errWorkshop, `preset apply ${col}`);
      assert.equal((await call('POST', '/v1/gear/hshoe/craft', { token: gear.token, body: {} })).body.error, errWorkshop, `craftSalvageGear ${col}`);
      assert.equal((await call('POST', '/v1/armory/gun/lastresort/equip', { token: gear.token, body: {} })).body.error, errWorkshop, `equipGun ${col}`);
      assert.equal((await call('POST', '/v1/armory/ammo', { token: gear.token, body: {} })).body.error, errWorkshop, `buyAmmo ${col}`);
      assert.equal((await call('POST', '/v1/workshop/craft/medkit', { token: gear.token, body: {} })).body.error, errWorkshop, `craft ${col}`);
      assert.equal((await call('POST', '/v1/workshop/ammo', { token: gear.token, body: {} })).body.error, errWorkshop, `craftAmmo ${col}`);
      assert.equal((await call('POST', '/v1/gear/loadout', { token: gear.token, body: { gearIds: [] } })).body.error, errWorkshop, `loadout ${col}`);

      assert.equal((await call('POST', `/v1/garage/${car2}/melt`, { token: gear.token, body: {} })).body.error, errGarage, `meltCar ${col}`);
      assert.equal((await call('POST', `/v1/garage/${car2}/repair`, { token: gear.token, body: {} })).body.error, errGarage, `repairCar ${col}`);
      assert.equal((await call('POST', `/v1/garage/${car2}/fence`, { token: gear.token, body: {} })).body.error, errGarage, `fenceCar ${col}`);
      assert.equal((await call('POST', `/v1/garage/${car2}/salvage`, { token: gear.token, body: {} })).body.error, errGarage, `salvageCar ${col}`);
      assert.equal((await call('POST', `/v1/garage/${car2}/getaway`, { token: gear.token, body: {} })).body.error, errGarage, `stageGetaway ${col}`);
      assert.equal((await call('DELETE', '/v1/garage/getaway', { token: gear.token })).body.error, errGarage, `clearGetaway ${col}`);
      assert.equal((await call('POST', '/v1/cars/batch', { token: gear.token, body: { action: 'fence' } })).body.error, errGarage, `batchCars ${col}`);
      await setState(gear.id, col, false);
    }
    console.log('✓ R2-H5-002, R2-H5-006, R2-H5-008, R2-H5-014 OK');
  }

  // ── 6. R2-H5-003 + R2-H5-004: respec & Rackets/Assets state gates + strict int parsing ──
  {
    const mogul = await mk('F6B Mogul');
    await setLevel(mogul.id, 20);
    await giveCash(mogul.id, 1_000_000);
    await pool.query('UPDATE characters SET muscle=20, cunning=20, speed=20 WHERE id=$1', [mogul.id]);

    // R2-H5-003: respec blocked in all locked states + rejects coerced types
    for (const [col, err] of [['hole_until', 'jailed'], ['jail_until', 'jailed'], ['hosp_until', 'hosp'], ['safe_until', 'safe'], ['witpro_until', 'witpro']]) {
      await setState(mogul.id, col, true);
      const rs = await call('POST', '/v1/respec', { token: mogul.token, body: { muscle: 50, cunning: 5, speed: 5, currency: 'cash' } });
      assert.equal(rs.code, 400);
      assert.equal(rs.body.error, err, `respec blocked by ${col}`);
      await setState(mogul.id, col, false);
    }
    assert.equal((await call('POST', '/v1/respec', { token: mogul.token, body: { muscle: true, cunning: 54, speed: 5, currency: 'cash' } })).body.error, 'alloc');
    assert.equal((await call('POST', '/v1/respec', { token: mogul.token, body: { muscle: [50.9], cunning: 5, speed: 5, currency: 'cash' } })).body.error, 'alloc');
    assert.equal((await call('POST', '/v1/respec', { token: mogul.token, body: { muscle: 50, cunning: 5, speed: 5, currency: 'cash' } })).code, 200);

    // R2-H5-004: buyRacket, upgradeRacket, retireRacket, buyAsset, sellAsset blocked in all locked states
    assert.equal((await call('POST', '/v1/rackets/laundro/buy', { token: mogul.token, body: {} })).code, 200);
    assert.equal((await call('POST', '/v1/assets/beater/buy', { token: mogul.token, body: {} })).code, 200);
    for (const [col, err] of [['hole_until', 'jailed'], ['jail_until', 'jailed'], ['hosp_until', 'hosp_self'], ['safe_until', 'safe'], ['witpro_until', 'witpro']]) {
      await setState(mogul.id, col, true);
      assert.equal((await call('POST', '/v1/rackets/numbers/buy', { token: mogul.token, body: {} })).body.error, err, `buyRacket ${col}`);
      assert.equal((await call('POST', '/v1/rackets/laundro/upgrade', { token: mogul.token, body: {} })).body.error, err, `upgradeRacket ${col}`);
      assert.equal((await call('DELETE', '/v1/rackets/laundro', { token: mogul.token })).body.error, err, `retireRacket ${col}`);
      assert.equal((await call('POST', '/v1/assets/studio/buy', { token: mogul.token, body: {} })).body.error, err, `buyAsset ${col}`);
      assert.equal((await call('POST', '/v1/assets/beater/sell', { token: mogul.token, body: {} })).body.error, err, `sellAsset ${col}`);
      await setState(mogul.id, col, false);
    }
    console.log('✓ R2-H5-003 & R2-H5-004 OK');
  }

  // ── 7. R2-H5-005 + R2-H5-015 (Kitchen): full state gates & strict int parsing ──
  {
    const chef = await mk('F6B Chef');
    await setLevel(chef.id, 15);
    await giveCash(chef.id, 1_000_000);
    await giveOmr(chef.accountId, 500);
    await giveCrates(chef.id, 10);
    assert.equal((await call('POST', '/v1/kitchen/lab/upgrade', { token: chef.token, body: {} })).code, 200);
    assert.equal((await call('POST', '/v1/kitchen/makings/vim', { token: chef.token, body: { qty: 10 } })).code, 200);
    assert.equal((await call('POST', '/v1/kitchen/cook', { token: chef.token, body: { drugId: 'vim', qty: 5 } })).code, 200);
    await pool.query("UPDATE batches SET done_at = now() - interval '1 minute' WHERE character_id=$1", [chef.id]);
    assert.equal((await call('POST', '/v1/kitchen/crew/hire', { token: chef.token, body: {} })).code, 200);
    await pool.query("UPDATE characters SET heat=85, crew_paid_at = now() - interval '2 hours' WHERE id=$1", [chef.id]);
    await pool.query("INSERT INTO stash (character_id, drug_id, qty, quality) VALUES ($1,'vim',10,1.0) ON CONFLICT (character_id, drug_id) DO UPDATE SET qty=10, quality=1.0", [chef.id]);

    for (const [col, err] of [['hole_until', 'jailed'], ['jail_until', 'jailed'], ['hosp_until', 'hosp_self'], ['safe_until', 'safe'], ['witpro_until', 'witpro']]) {
      await setState(chef.id, col, true);
      assert.equal((await call('POST', '/v1/kitchen/cleanpapers', { token: chef.token, body: {} })).body.error, err, `cleanpapers ${col}`);
      assert.equal((await call('POST', '/v1/kitchen/collect', { token: chef.token, body: {} })).body.error, err, `collect ${col}`);
      assert.equal((await call('POST', '/v1/kitchen/crew/wages', { token: chef.token, body: {} })).body.error, err, `crew wages ${col}`);
      assert.equal((await call('DELETE', '/v1/kitchen/crew', { token: chef.token })).body.error, err, `layOffCrew ${col}`);
      assert.equal((await call('POST', '/v1/kitchen/makings/vim', { token: chef.token, body: { qty: 1 } })).body.error, err, `buyMakings ${col}`);
      assert.equal((await call('POST', '/v1/kitchen/lab/upgrade', { token: chef.token, body: {} })).body.error, err, `upgradeLab ${col}`);
      assert.equal((await call('POST', '/v1/kitchen/cook', { token: chef.token, body: { drugId: 'vim', qty: 1 } })).body.error, err, `cook ${col}`);
      assert.equal((await call('POST', '/v1/kitchen/crew/hire', { token: chef.token, body: {} })).body.error, err, `hireCrew ${col}`);
      assert.equal((await call('POST', '/v1/kitchen/laylow', { token: chef.token, body: {} })).body.error, err, `layLow ${col}`);
      assert.equal((await call('POST', '/v1/kitchen/module/yield', { token: chef.token, body: {} })).body.error, err, `upgradeModule ${col}`);
      assert.equal((await call('POST', '/v1/kitchen/cut/vim', { token: chef.token, body: {} })).body.error, err, `cutStash ${col}`);
      await setState(chef.id, col, false);
    }

    // Strict int parsing on kitchen endpoints
    for (const badQty of [true, [5], [5.9], 5.9, '5.5', '1e2', '']) {
      assert.equal((await call('POST', '/v1/kitchen/makings/vim', { token: chef.token, body: { qty: badQty } })).body.error, 'bad_qty');
      assert.equal((await call('POST', '/v1/kitchen/deal', { token: chef.token, body: { drugId: 'vim', qty: badQty } })).body.error, 'bad_qty');
    }
    console.log('✓ R2-H5-005 & Kitchen strict-int OK');
  }

  // ── 8. R2-H5-009: Hot Loot safeHoused + milestone state gates + strict int listing ──
  {
    const looter = await mk('F6B Looter');
    const mate = await mk('F6B Mate');
    await setLevel(looter.id, 15);
    await setLevel(mate.id, 15);
    await giveCash(looter.id, 500_000);
    const chRow = (await pool.query('SELECT * FROM characters WHERE id=$1', [looter.id])).rows[0];
    const gearItem = await grantHotLootItem(pool, chRow, hotLootItemOf('hl_switchblade'), { source: 'loud' });
    const burnerItem = await grantHotLootItem(pool, chRow, HOT_LOOT_CATALOG.find((i) => i.kind === 'burner'), { source: 'loud' });

    // safeHoused blocks all Hot Loot item actions
    await setState(looter.id, 'safe_until', true);
    assert.equal((await call('POST', `/v1/hot-loot/${gearItem.id}/equip`, { token: looter.token, body: {} })).body.error, 'safe');
    assert.equal((await call('POST', `/v1/hot-loot/${gearItem.id}/unequip`, { token: looter.token, body: {} })).body.error, 'safe');
    assert.equal((await call('POST', `/v1/hot-loot/${burnerItem.id}/activate`, { token: looter.token, body: {} })).body.error, 'safe');
    assert.equal((await call('POST', `/v1/hot-loot/${gearItem.id}/salvage`, { token: looter.token, body: {} })).body.error, 'safe');
    assert.equal((await call('POST', '/v1/hot-loot/salvage-bulk', { token: looter.token, body: { maxTier: 'common' } })).body.error, 'safe');
    assert.equal((await call('POST', `/v1/hot-loot/${gearItem.id}/gift`, { token: looter.token, body: { targetCharacterId: mate.id } })).body.error, 'safe');
    assert.equal((await call('POST', `/v1/hot-loot/${gearItem.id}/upgrade`, { token: looter.token, body: {} })).body.error, 'safe');
    await setState(looter.id, 'safe_until', false);

    // Milestones blocked in all 4 states + inHole
    for (const [col, err] of [['hole_until', 'jailed'], ['jail_until', 'jailed'], ['hosp_until', 'hosp'], ['safe_until', 'safe'], ['witpro_until', 'witpro']]) {
      await setState(looter.id, col, true);
      assert.equal((await call('POST', '/v1/hot-loot/milestones/5/claim', { token: looter.token, body: {} })).body.error, err, `road milestone ${col}`);
      assert.equal((await call('POST', '/v1/hot-loot/codex/10/claim', { token: looter.token, body: {} })).body.error, err, `codex milestone ${col}`);
      await setState(looter.id, col, false);
    }

    // Strict int parsing on Hot Loot listing price
    for (const badPrice of [true, [5000.9], 5000.9, '5000.5', '1e4']) {
      assert.equal((await call('POST', `/v1/hot-loot/${gearItem.id}/list`, { token: looter.token, body: { priceCash: badPrice } })).body.error, 'bad_price');
    }
    assert.equal((await call('POST', `/v1/hot-loot/${gearItem.id}/list`, { token: looter.token, body: { priceCash: '5000' } })).code, 200);
    console.log('✓ R2-H5-009 & HotLoot strict-int OK');
  }

  // ── 9. R2-H5-010 + R2-H5-015 (Business) + R2-H4-010 + R2-H6-011 ──
  {
    const owner = await mk('F6B FrontOwner');
    const raider = await mk('F6B Raider');
    const holder = await mk('F6B Bondholder');
    await setLevel(owner.id, 30);
    await setLevel(raider.id, 30);
    await setLevel(holder.id, 30);
    await giveCash(owner.id, 5_000_000);
    await giveCash(raider.id, 5_000_000);
    await giveCash(holder.id, 2_000_000);
    await giveAmmo(owner.id, 500);
    await giveAmmo(raider.id, 500);
    await giveAmmo(holder.id, 500);
    await pool.query("UPDATE characters SET loc='docks', energy=100, nerve=100, muscle=120, cunning=120, speed=120 WHERE id IN ($1,$2,$3)", [owner.id, raider.id, holder.id]);

    const buyBiz = await call('POST', '/v1/business/laundromat/buy', { token: owner.token, body: {} });
    assert.equal(buyBiz.code, 200, JSON.stringify(buyBiz.body));
    const bizId = buyBiz.body.id;

    // R2-H5-010: all business management routes blocked across jailed/hosp/safe/witpro
    await pool.query("UPDATE businesses SET torched_until = now() + interval '4 hours' WHERE id=$1", [bizId]);
    for (const [col, err] of [['jail_until', 'jailed'], ['hosp_until', 'hosp_self'], ['safe_until', 'safe'], ['witpro_until', 'witpro']]) {
      await setState(owner.id, col, true);
      assert.equal((await call('POST', '/v1/business/collect', { token: owner.token, body: {} })).body.error, err, `biz collect ${col}`);
      assert.equal((await call('POST', '/v1/business/sweep', { token: owner.token, body: {} })).body.error, err, `biz sweep ${col}`);
      assert.equal((await call('POST', '/v1/business/upkeep', { token: owner.token, body: {} })).body.error, err, `biz upkeep ${col}`);
      assert.equal((await call('POST', '/v1/business/b2b', { token: owner.token, body: { district: 'docks', itemKind: 'gin', qty: 5, price: 5000 } })).body.error, err, `biz b2b ${col}`);
      assert.equal((await call('POST', `/v1/business/${bizId}/relocate`, { token: owner.token, body: { district: 'neon' } })).body.error, err, `biz relocate ${col}`);
      assert.equal((await call('POST', `/v1/business/${bizId}/upgrade`, { token: owner.token, body: {} })).body.error, err, `biz upgrade ${col}`);
      assert.equal((await call('POST', `/v1/business/${bizId}/specialize`, { token: owner.token, body: { spec: 'fixer' } })).body.error, err, `biz spec ${col}`);
      assert.equal((await call('POST', `/v1/business/${bizId}/stock`, { token: owner.token, body: {} })).body.error, err, `biz stock ${col}`);
      assert.equal((await call('POST', `/v1/business/${bizId}/defiance`, { token: owner.token, body: { refuse: true } })).body.error, err, `biz defiance ${col}`);
      assert.equal((await call('POST', `/v1/business/${bizId}/repair`, { token: owner.token, body: {} })).body.error, err, `biz repair ${col}`);
      assert.equal((await call('DELETE', `/v1/business/${bizId}`, { token: owner.token })).body.error, err, `biz shutter ${col}`);
      await setState(owner.id, col, false);
    }
    await pool.query('UPDATE businesses SET torched_until = NULL WHERE id=$1', [bizId]);

    // R2-H5-015: strict int parsing on POST /v1/business/b2b
    for (const badBody of [
      { district: 'docks', itemKind: 'gin', qty: [10.9], price: 5000 },
      { district: 'docks', itemKind: 'gin', qty: true, price: 5000 },
      { district: 'docks', itemKind: 'gin', qty: 10.5, price: 5000 },
      { district: 'docks', itemKind: 'gin', qty: 10, price: [5000.9] },
      { district: 'docks', itemKind: 'gin', qty: 10, price: true },
      { district: 'docks', itemKind: 'gin', qty: 10, price: 5000.5 },
    ]) {
      const r = await call('POST', '/v1/business/b2b', { token: owner.token, body: badBody });
      assert.equal(r.code, 400, `b2b rejected ${JSON.stringify(badBody)}`);
    }
    const okB2b = await call('POST', '/v1/business/b2b', { token: owner.token, body: { district: 'docks', itemKind: 'gin', qty: '5', price: '5000' } });
    assert.equal(okB2b.code, 200, JSON.stringify(okB2b.body));
    assert.equal((await call('POST', `/v1/business/b2b/${okB2b.body.id}/cancel`, { token: owner.token, body: {} })).code, 200);

    // R2-H6-011: sleepWindowActive blocks shakedown, rob, torch, and takeover
    await call('POST', `/v1/streets/${owner.id}/meet`, { token: raider.token, body: {} });
    await pool.query("UPDATE businesses SET last_collect_at = now() - interval '6 hours' WHERE id=$1", [bizId]);
    await pool.query("UPDATE characters SET sleep_until = now() + interval '4 hours' WHERE id=$1", [owner.id]);
    assert.equal((await call('POST', `/v1/business/${bizId}/shakedown`, { token: raider.token, body: {} })).body.error, 'sleeping', 'shakedown blocked during sleep window');
    assert.equal((await call('POST', `/v1/business/${bizId}/rob`, { token: raider.token, body: {} })).body.error, 'sleeping', 'rob blocked during sleep window');
    assert.equal((await call('POST', `/v1/business/${bizId}/torch`, { token: raider.token, body: {} })).body.error, 'sleeping', 'torch blocked during sleep window');
    assert.equal((await call('POST', `/v1/business/${bizId}/takeover`, { token: raider.token, body: {} })).body.error, 'sleeping', 'takeover blocked during sleep window');
    await pool.query('UPDATE characters SET sleep_until = NULL WHERE id=$1', [owner.id]);

    // R2-H4-010: business collect forwards prelockedCharIds into serviceGangWarBonds
    const mkGang = await call('POST', '/v1/gangs', { token: raider.token, body: { name: 'F6B Protectors', tag: 'F6BP' } });
    assert.equal(mkGang.code, 200, JSON.stringify(mkGang.body));
    const gangId = mkGang.body.gangId;
    await pool.query("UPDATE districts SET holder_gang=$1, protection_bps=1000, npc_holder=NULL WHERE id='docks'", [gangId]);
    const bondIssue = await call('POST', '/v1/gangs/bonds', { token: raider.token, body: { principal: 100_000, yieldBps: 1500, revShareBps: 2000 } });
    assert.equal(bondIssue.code, 200, JSON.stringify(bondIssue.body));
    const bondId = bondIssue.body.bondId || bondIssue.body.id || bondIssue.body.bond?.id;
    assert.ok(bondId, `bondId missing in ${JSON.stringify(bondIssue.body)}`);
    const bondBuy = await call('POST', `/v1/gangs/bonds/${bondId}/buy`, { token: holder.token, body: {} });
    assert.equal(bondBuy.code, 200, JSON.stringify(bondBuy.body));

    // HTTP POST /v1/business/collect prelocks bondholder in sorted order and pays coupon cleanly
    const holderCashBefore = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [holder.id])).rows[0].cash);
    await pool.query("UPDATE businesses SET last_collect_at = now() - interval '6 hours' WHERE id=$1", [bizId]);
    const colOk = await call('POST', '/v1/business/collect', { token: owner.token, body: {} });
    assert.equal(colOk.code, 200, JSON.stringify(colOk.body));
    assert.ok(Number(colOk.body.protectionPaid || 0) > 0, 'protection pad paid to district holder');
    const holderCashAfter = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [holder.id])).rows[0].cash);
    assert.ok(holderCashAfter > holderCashBefore, 'war bondholder received coupon through prelocked business collect');

    // Direct call with incomplete prelockedCharIds set (omitting bondholder) must fail with 'contention'
    await pool.query("UPDATE businesses SET last_collect_at = now() - interval '6 hours' WHERE id=$1", [bizId]);
    await assert.rejects(
      () => G.withCharacter(pool, owner.accountId, (ch, client, h) => Business.collectBusiness(ch, client, h, new Set([ch.id]))),
      (e) => e?.code === 'contention',
      'collectBusiness forwards prelockedCharIds to serviceGangWarBonds and rejects un-prelocked bondholder',
    );
    console.log('✓ R2-H5-010, R2-H5-015 (b2b), R2-H4-010 & R2-H6-011 OK');
  }

  // ── 10. R2-H5-013 (Prime Time route guards in src/routes/social-hub.ts) ──
  {
    const pt = await mk('F6B PrimeTime');
    await setLevel(pt.id, 15);
    for (const [col, err] of [['hole_until', 'jailed'], ['jail_until', 'jailed'], ['hosp_until', 'hosp_self'], ['safe_until', 'safe'], ['witpro_until', 'witpro']]) {
      await setState(pt.id, col, true);
      assert.equal((await call('POST', '/v1/primetime/answer', { token: pt.token, body: {} })).body.error, err, `primetime answer ${col}`);
      assert.equal((await call('POST', '/v1/primetime/round', { token: pt.token, body: {} })).body.error, err, `primetime round ${col}`);
      assert.equal((await call('POST', '/v1/primetime/siege', { token: pt.token, body: {} })).body.error, err, `primetime siege ${col}`);
      await setState(pt.id, col, false);
    }
    console.log('✓ R2-H5-013 (Prime Time routes) OK');
  }

  // ── 11. §10.4 Zero-Drift Ledger Invariants ──
  const inv = await runLedgerInvariants(pool, { alert: false });
  assert.equal(inv.ok, true, `§10.4 invariants failed: ${JSON.stringify(inv.checks.filter((c) => !c.ok))}`);
  console.log('✓ audit-r2-f6b.js PASS (all F6B findings, handoffs & §10.4 zero-drift invariants verified)');
} finally {
  await app.close();
}
