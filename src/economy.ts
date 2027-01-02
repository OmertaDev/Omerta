import type { ActionContext, CharacterRecord, DbPool, DomainValue, OwnedState, OwnerRef, PoolClientLike } from './types.ts';
// M2 economy — garage, workshop, goods, rackets/assets, exchange, swap, staking, gear.
import crypto from 'node:crypto';
import { goodsBuyQuote, goodsSellQuote, goodsDepthImpactBps } from './goodsquote.ts';
import { carChoiceQuote } from './car-choices.ts';
import { GOODS_MARKET, consumeGoodsLiquidity } from './goodsmarket.ts';
import { recordSyndicateTributeFromTax } from './syndicate.ts';
import { logCollect } from './collection.ts';
import { takeAccountDailyClaim } from './accountdaily.ts';
import { recordContact } from './contacts.ts';
import { grantMaterial, consumeMaterial, consumeSteelMaterial, wearItemDurability, recordConsumedItemAudit } from './items.ts';
import { aggregateHotLootFx } from './hotloot.ts';
import { activeDistrictRacketAura } from './territory.ts';
import { isCarInOpenGrandPrix, isCarOnActiveConvoy } from './races.ts';
import { exactDecimalAdd, exactDecimalGte, exactDecimalSub, floorDecimalMicros } from './vanity.ts';
import { GameError, assertStreetActor, bumpFamilyTask, characterStatPerks, effectiveStat, masteryFx, skillMult, trunkCap, npcMult, bumpStanding, bumpMastery, bus, notify, withCharacter } from './game.ts';
import { CONSUMABLES, COMBAT_MODS, combatModOf, TACTICAL_KITS, tacticalKitOf, SHIPMENT, RACKETS, RACES, ASSETS, GOODS, GUNS, VESTS, CONSTANTS, SKILLS, UNDERWORLD, LIMITED_RUNS, runOf, limitedRunP, levelOf, cityEventOf, cityHourOf, matchSecretCombo, dayOf, carOf, carVal, carMelt, rollCar, rollTrim, effStat, activeGearOf, cargoCapacity, priceBlock, gearOf, gunObjOf, RACKET_EMPIRE, racketUpgradeCost, racketIncomeLeveled, tycoonRankOf, rollRarity, ladderFx, ladderFenceMult, STAKE_LOCKS, stakeLockActive, effectiveStake, OPERATIONS, opSlotsOf, nextOpSlotLevel, bloodlineDoctrineOf, drugOf, jailed, inHole, hospitalized, safeHoused, witproActive, usd, art , coolLeft, coolWait, PACING, energyCapOf, nerveCapOf, assetEnergyCap, stimSpentToday, stimLeft, stimRefillSeconds, goodMinLevelOf, hotLootItemOf, hotLootSlotsOf, hotLootTierOf, LOADOUT_PRESET_SLOTS, parseLoadoutPresets, diaryPerksOf, hasMasteryUnlock, hasTriadSynergy, type LoadoutPreset, type LoadoutPresetSlot } from './rules.ts';

const uid = () => crypto.randomUUID();
const cargoCount: DomainValue = (cargo: DomainValue) => Object.values(cargo).reduce((a: DomainValue, n: DomainValue) => a + (n || 0), 0);
async function takeHouse(client: PoolClientLike, tax: DomainValue) {
  if (tax > 0) await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [tax]);
}
export async function setCargo(client: PoolClientLike, charId: DomainValue, goodId: DomainValue, qty: DomainValue) {
  await client.query('DELETE FROM character_cargo WHERE character_id=$1 AND good_id=$2', [charId, goodId]);
  if (qty > 0) await client.query('INSERT INTO character_cargo (character_id, good_id, qty) VALUES ($1,$2,$3)', [charId, goodId, qty]);
}
async function setItem(client: PoolClientLike, charId: DomainValue, itemId: DomainValue, qty: DomainValue) {
  await client.query('DELETE FROM character_items WHERE character_id=$1 AND item_id=$2', [charId, itemId]);
  if (qty > 0) await client.query('INSERT INTO character_items (character_id, item_id, qty) VALUES ($1,$2,$3)', [charId, itemId, qty]);
}

// ═══════════════════ THE GARAGE (§7.5) ═══════════════════
export async function mintLimitedRun(client: PoolClientLike, modelId: DomainValue, roll: DomainValue) {
  const open = LIMITED_RUNS.filter((r: DomainValue) => r.model === modelId);
  if (!open.length || !(roll < limitedRunP())) return null;
  const r = open[Math.floor((roll / Math.max(limitedRunP(), Number.EPSILON)) * open.length) % open.length];
  const up = await client.query(
    `INSERT INTO limited_runs (run_id, minted) VALUES ($1, 1)
     ON CONFLICT (run_id) DO UPDATE SET minted = limited_runs.minted + 1
     WHERE limited_runs.minted < $2
     RETURNING minted`,
    [r.id, r.cap],
  );
  if (!up.rowCount) return null;
  return { runId: r.id, name: r.name, serial: Number(up.rows[0].minted), cap: r.cap };
}

export async function boostCar(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  assertStreetActor(ch, { msgs: {
    jailed: 'No boosting from lockup.',
    safe: 'No boosting from a safehouse — come out first.',
  } });
  const cd = CONSTANTS.GTA_CD_MS;
  const boostCool = coolLeft(new Date(ch.gta_at).getTime() + cd);
  if (boostCool)
    throw new GameError('cooldown', `The heat's still on — wait ${coolWait(boostCool)}.`, { cooldownSeconds: boostCool });
  const garageCap = CONSTANTS.GARAGE_CAP + ladderFx(h.acct, 'garage');
  if (h.owned.cars.length >= garageCap) throw new GameError('full', `The garage holds ${garageCap}. Melt or fence one first.`);
  if (Number(ch.energy) < 10) throw new GameError('energy', 'Boosting takes 10 energy.');
  const equippedGear = Array.isArray(h.owned.equippedGear) ? h.owned.equippedGear : activeGearOf(h.owned.gear, ch.gear_loadout, 3);
  const speed = effStat(ch.speed, 'speed', h.owned.assets, equippedGear);
  const cunning = effStat(ch.cunning, 'cunning', h.owned.assets, equippedGear);
  const chance = Math.min(0.9, 0.35 + speed * 0.01 + cunning * 0.005 + (cityEventOf(dayOf()).boostAdd || 0));
  const roll = Math.random();
  ch.energy = Number(ch.energy) - 10;
  ch.gta_at = new Date();
  if (roll < chance) {
    const model = rollCar(), trim = rollTrim(), dmg = Math.floor(Math.random() * 61);
    const carId = uid();
    const rrRoll = Math.random();
    const rarity = rollRarity(rrRoll);
    const runRoll = Math.random();
    const run = await mintLimitedRun(client, model.id, runRoll);
    await client.query('INSERT INTO cars (id, character_id, model_id, trim_id, dmg, rarity, run_id, serial) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
      [carId, ch.id, model.id, trim.id, dmg, rarity, run?.runId || null, run?.serial || null]);
    await h.rngLog(client, ch.id, 'rarity:car', rrRoll, rarity);
    h.owned.cars.push({ id: carId, model_id: model.id, trim_id: trim.id, dmg, rarity,
      run_id: run?.runId || null, serial: run?.serial || null });
    if (run) {
      await h.rngLog(client, ch.id, 'limited:run', runRoll, `${run.runId} ${run.serial}/${run.cap}`);
      await logCollect(client, ch.account_id, 'runs', run.runId);
      bus.emit('streets', { type: 'limited_run', who: ch.name, run: run.runId, name: run.name, serial: run.serial, cap: run.cap });
      await notify(client, ch.id, 'limited_run', { run: run.runId, name: run.name, serial: run.serial, cap: run.cap });
    }
    await logCollect(client, ch.account_id, 'cars', model.id); // THE COLLECTION
    await h.rngLog(client, ch.id, 'gta', roll, 'success');
    await h.bumpDaily(client, ch.id, 'gta');
    await bumpFamilyTask(client, h, 'gta', 1);
    await bumpMastery(client, h, ch, 'wheels', 'boost'); // THE TRADES — a clean boost is the wheelman's craft
    let secretCombo: { id: string; title: string; beat: string } | null = null;
    const matchedCombo = matchSecretCombo('boost', { district: ch.loc, phase: cityHourOf().phase, model });
    if (matchedCombo) {
      const latched = await takeAccountDailyClaim(client, ch.account_id, 0, 'secret', matchedCombo.id);
      if (latched) {
        await logCollect(client, ch.account_id, 'secrets', matchedCombo.id);
        if (!ch.title) ch.title = matchedCombo.title;
        const chopNpc = (await client.query(
          'SELECT account_id FROM characters WHERE is_npc AND alive AND loc=$1 ORDER BY respect ASC LIMIT 1',
          [ch.loc],
        )).rows[0];
        if (chopNpc?.account_id) {
          await recordContact(client, ch.account_id, chopNpc.account_id, 'secret');
        }
        await notify(client, ch.id, 'secret_combo', { id: matchedCombo.id, title: matchedCombo.title, beat: matchedCombo.beat });
        secretCombo = { id: matchedCombo.id, title: matchedCombo.title, beat: matchedCombo.beat };
      }
    }
    return { ok: true, success: true, car: { id: carId, model: model.id, name: model.name, trim: trim.id,
      trimName: trim.name || '', dmg, rare: !!model.rare, rarity,
      run: run ? { id: run.runId, name: run.name, serial: run.serial, cap: run.cap } : null },
      ...(secretCombo ? { secretCombo } : {}) };
  }
  const stint = 15 + Math.floor(Math.random() * 16); // 15–30s
  ch.jail_until = new Date(Date.now() + stint * 1000);
  await h.rngLog(client, ch.id, 'gta', roll, 'fail');
  return { ok: true, success: false, jailSeconds: stint };
}

function findCar(h: ActionContext, carId: DomainValue) {
  const car = h.owned.cars.find((c: DomainValue) => c.id === carId);
  if (!car || car.minted_onchain) throw new GameError('no_car', 'No such car in the garage.');
  if (car.listed) throw new GameError('listed', "It's on the block — cancel the listing first.");
  if (car.pledged) throw new GameError('pledged', "It's pledged as loan collateral — square the debt first.");
  if (car.race_limit != null || car.pink_slip) {
    throw new GameError('race_reserved', "It's reserved on the race board — withdraw it first.");
  }
  return car;
}
async function removeCar(client: PoolClientLike, ch: CharacterRecord, h: ActionContext, carId: DomainValue) {
  if (ch.getaway_car_id && String(ch.getaway_car_id) === String(carId)) {
    ch.getaway_car_id = null;
    await client.query('UPDATE characters SET getaway_car_id=NULL WHERE id=$1', [ch.id]);
  }
  await client.query('DELETE FROM cars WHERE id=$1', [carId]);
  h.owned.cars = h.owned.cars.filter((c: DomainValue) => c.id !== carId);
}

export function carMatchesGraphSelector(car: DomainValue, selector: DomainValue) {
  if (!car) return false;
  const descriptor = typeof selector === 'string'
    ? { kind: 'value', value: selector }
    : selector;
  if (!descriptor || typeof descriptor !== 'object' || Array.isArray(descriptor)
    || typeof descriptor.value !== 'string') return false;
  const value = descriptor.value.trim();
  if (!value) return false;
  const model = car.modelId ?? car.model_id;
  const trim = car.trimId ?? car.trim_id;
  const classes = [
    car.vehicleClass ?? car.vehicle_class,
    car.carClass ?? car.car_class,
    car.class,
    car.rarity,
  ];
  if (descriptor.kind === 'carId') return car.id === value;
  if (descriptor.kind === 'carType') return model === value;
  if (descriptor.kind === 'vehicleClass') {
    return classes.some((candidate: DomainValue) => candidate === value);
  }
  if (descriptor.kind === 'assetType') return value === 'car' || value === 'any';
  if (descriptor.kind !== 'value') return false;
  const candidates = ['any', 'car', car.id, model, trim, ...classes];
  return candidates.some((candidate: DomainValue) => candidate === value);
}

export async function consumeOwnedCarForItemMutation(
  client: PoolClientLike, h: ActionContext, characterId: DomainValue, carId: DomainValue, graphSelectors: DomainValue = [],
) {
  const row = (await client.query(
    `SELECT id, character_id, model_id, trim_id, dmg, plate, listed, pledged, tune,
            race_limit, pink_slip, nos, rarity, minted_onchain, created_at, run_id, serial
       FROM cars WHERE id=$1 AND character_id=$2 FOR UPDATE`,
    [carId, characterId],
  )).rows[0];
  if (!row || row.minted_onchain) throw new GameError('no_car', 'No such car in the garage.');
  if (row.listed) throw new GameError('listed', "It's on the block — cancel the listing first.");
  if (row.pledged) throw new GameError('pledged', "It's pledged as loan collateral — square the debt first.");
  if (row.race_limit !== null || row.pink_slip) {
    throw new GameError('race_reserved', "It's reserved on the race board — withdraw it first.");
  }
  await assertCarNotInActiveConvoy(client, row.id);
  if (await isCarInOpenGrandPrix(client, row.id)) {
    throw new GameError('unavailable', 'That car is entered in the open Grand Prix — wait until the race settles.');
  }
  if (!Array.isArray(graphSelectors) || graphSelectors.length < 1
    || !graphSelectors.every((selector: DomainValue) => carMatchesGraphSelector(row, selector))) {
    throw new GameError('no_car', 'No matching car is available in this garage.');
  }

  const cached = h?.owned?.cars?.find((car: DomainValue) => car.id === row.id) || null;
  const removed = await client.query(
    `DELETE FROM cars
      WHERE id=$1 AND character_id=$2 AND model_id=$3 AND trim_id=$4 AND rarity IS NOT DISTINCT FROM $5
        AND NOT listed AND NOT pledged AND NOT minted_onchain
        AND race_limit IS NULL AND NOT pink_slip`,
    [row.id, characterId, row.model_id, row.trim_id, row.rarity],
  );
  if (removed.rowCount !== 1) {
    throw new GameError('contention', 'That car changed while the salvage crew was moving it.');
  }
  await client.query('UPDATE characters SET getaway_car_id=NULL WHERE id=$1 AND getaway_car_id=$2', [characterId, row.id]);
  if (h?.owned?.cars) h.owned.cars = h.owned.cars.filter((car: DomainValue) => car.id !== row.id);
  await client.query(
    `INSERT INTO rng_audit (id, character_id, action, roll, outcome) VALUES ($1, $2, 'worldgraph:salvage', 0, 'salvage')`,
    [uid(), characterId],
  );
  return {
    id: row.id,
    modelId: row.model_id,
    trimId: row.trim_id,
    damage: Number(row.dmg || 0),
  };
}

async function assertNotHeirloomCar(client: PoolClientLike, accountId: DomainValue, carId: DomainValue) {
  if (!accountId || !carId) return;
  const hl = (await client.query('SELECT heirloom_car_id FROM dynasty_heirlooms WHERE account_id=$1', [accountId])).rows[0];
  if (hl?.heirloom_car_id && String(hl.heirloom_car_id) === String(carId)) {
    throw new GameError('heirloom', 'That car is sealed in your Dynasty Vault as an heirloom — unmark it before fencing, melting, or salvaging.');
  }
}

async function assertCarNotInActiveConvoy(client: PoolClientLike, carId: DomainValue) {
  if (!carId) return;
  if (await isCarOnActiveConvoy(client, carId)) {
    throw new GameError('convoy_locked', 'That car is running lead escort on an active convoy — collect or cancel it first.');
  }
}

export async function meltCar(ch: CharacterRecord, carId: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertStreetActor(ch, { msgs: {
    jailed: 'No working the garage from lockup.',
    hosp: "You're laid up under the Doc's care — recover before working the garage.",
    safe: 'Surface from the safehouse before melting cars.',
    witpro: 'No working the garage under witness protection.',
  } });
  await assertNotHeirloomCar(client, ch.account_id, carId);
  await assertCarNotInActiveConvoy(client, carId);
  if (await isCarInOpenGrandPrix(client, carId)) {
    throw new GameError('unavailable', 'That car is entered in the open Grand Prix — wait until the race settles.');
  }
  const car = findCar(h, carId);
  const quote = carChoiceQuote(car, { yieldMultipliers: [skillMult(h, 'fence_network', SKILLS.FX.FENCE_MULT),
    skillMult(h, 'kingpin', SKILLS.FX.KINGPIN_MULT), ladderFenceMult(h.acct)], inFamily: !!h.owned.gangId });
  const yieldRounds = quote.melt.total;
  const perks = characterStatPerks(ch, h.owned);
  const muscleBonusRounds = Math.max(0, Math.round(yieldRounds * (perks.meltAmmoMult - 1)));
  const aura = h.owned.gangId && ch.loc ? await activeDistrictRacketAura(client, h.owned.gangId, ch.loc) : null;
  const bonusTitheRounds = h.owned.gangId && aura?.meltTitheBonusRounds ? Number(aura.meltTitheBonusRounds) : 0;
  const tithe = quote.melt.family;
  const keep = yieldRounds - tithe + muscleBonusRounds;
  const totalTithe = tithe + bonusTitheRounds;
  ch.ammo = Number(ch.ammo || 0) + keep;
  const melted = car.run_id ? runOf(car.run_id) : null;
  await removeCar(client, ch, h, carId);
  await h.ledger(client, { characterId: ch.id, currency: 'ammo', amount: keep, reason: 'melt' });
  if (totalTithe > 0) {
    const titheValue = totalTithe * CONSTANTS.TITHE_ROUND_VALUE;
    await client.query('UPDATE gangs SET ammo_bank = ammo_bank + $2, treasury = treasury + $3 WHERE id=$1',
      [h.owned.gangId, totalTithe, titheValue]);
    await h.ledger(client, { currency: 'ammo', amount: totalTithe, reason: 'melt:tithe', counterparty: h.owned.gangId });
    await h.ledger(client, { currency: 'cash', amount: titheValue, reason: 'melt:tithe', counterparty: h.owned.gangId });
  }
  if (melted) {
    bus.emit('streets', { type: 'run_melted', who: ch.name, run: melted.name,
      serial: car.serial != null ? Number(car.serial) : null, cap: melted.cap });
  }
  await h.bumpDaily(client, ch.id, 'melt');
  await bumpFamilyTask(client, h, 'melt', yieldRounds + muscleBonusRounds);
  return { ok: true, rounds: keep, tithe: totalTithe, ...(muscleBonusRounds > 0 ? { muscleBonusRounds } : {}), ...(bonusTitheRounds > 0 ? { protectionBonusRounds: bonusTitheRounds } : {}), melted: melted ? { run: car.run_id, name: melted.name, serial: car.serial } : null };
}

export async function repairCar(ch: CharacterRecord, carId: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertStreetActor(ch, { msgs: {
    jailed: 'No working the garage from lockup.',
    hosp: "You're laid up under the Doc's care — recover before working the garage.",
    safe: 'Surface from the safehouse before repairing cars.',
    witpro: 'No working the garage under witness protection.',
  } });
  await assertCarNotInActiveConvoy(client, carId);
  const car = findCar(h, carId);
  if ((car.dmg || 0) <= 0) throw new GameError('clean', 'Not a scratch on it.');
  const repairQuote = carChoiceQuote(car).repair;
  if (!repairQuote) throw new GameError('clean', 'Not a scratch on it.');
  const tunerUsed = ch.account_id
    ? (await wearItemDurability(client, { scope: 'account', id: String(ch.account_id) }, 'item:tuner_rig', 20)).worn
      || (await wearItemDurability(client, { scope: 'character', id: String(ch.id) }, 'item:tuner_rig', 20)).worn
    : false;
  const cost = tunerUsed ? Math.max(1, Math.floor(repairQuote.cost * 0.5)) : repairQuote.cost;
  const chance = tunerUsed ? 1 : repairQuote.chance;
  if (Number(ch.cash) < cost) throw new GameError('cash', `The shop wants ${usd(cost)}.`);
  const roll = Math.random();
  ch.cash = Number(ch.cash) - cost;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -cost, reason: 'repair' });
  const fixed = tunerUsed || roll < chance;
  if (fixed) {
    await client.query('UPDATE cars SET dmg=0 WHERE id=$1', [carId]);
    car.dmg = 0;
  }
  await h.rngLog(client, ch.id, 'repair', roll, fixed ? (tunerUsed ? 'fixed:tuner_rig' : 'fixed') : 'botched');
  return { ok: true, fixed, cost, ...(tunerUsed ? { tunerRigUsed: true } : {}) };
}

export async function fenceCar(ch: CharacterRecord, carId: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No working the garage from lockup.');
  if (safeHoused(ch)) throw new GameError('safe', 'Surface from the safehouse before fencing cars.');
  if (witproActive(ch)) throw new GameError('witpro', 'No working the garage under witness protection.');
  if (hospitalized(ch)) throw new GameError('hosp_self', "You're laid up under the Doc's care — recover before working the garage.");
  await assertNotHeirloomCar(client, ch.account_id, carId);
  await assertCarNotInActiveConvoy(client, carId);
  if (await isCarInOpenGrandPrix(client, carId)) {
    throw new GameError('unavailable', 'That car is entered in the open Grand Prix — wait until the race settles.');
  }
  const car = findCar(h, carId);
  const hasCarCurator = Boolean(h.owned?.curator100?.has?.('cars'));
  const fugitiveActive = Boolean(ch.wanted_until && new Date(ch.wanted_until).getTime() > Date.now());
  const { gross, tax, net } = carChoiceQuote(car, {
    yieldMultipliers: [
      skillMult(h, 'fence_network', SKILLS.FX.FENCE_MULT),
      skillMult(h, 'kingpin', SKILLS.FX.KINGPIN_MULT),
      ladderFenceMult(h.acct),
      hasCarCurator ? 1.04 : 1,
      fugitiveActive ? 1.10 : 1,
    ],
    fenceMult: cityEventOf(dayOf()).fenceMult || 1,
  }).fence;
  ch.cash = Number(ch.cash) + net;
  await removeCar(client, ch, h, carId);
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: net, reason: 'fence' });
  await takeHouse(client, tax);
  return { ok: true, gross, net, ...(fugitiveActive ? { fugitiveBonus: true } : {}) };
}

export async function batchCars(ch: CharacterRecord, body: DomainValue, client: PoolClientLike, h: ActionContext) {
  const action = body?.action === 'melt' ? 'melt' : body?.action === 'fence' ? 'fence' : null;
  if (!action) throw new GameError('bad_action', "Choose 'fence' or 'melt' to clear common untuned cars.");
  assertStreetActor(ch, { msgs: {
    jailed: 'No working the garage from lockup.',
    hosp: "You're laid up under the Doc's care — recover before working the garage.",
    safe: 'Surface from the safehouse before clearing the garage.',
    witpro: 'No working the garage under witness protection.',
  } });
  const hlRow = (await client.query('SELECT heirloom_car_id FROM dynasty_heirlooms WHERE account_id=$1', [ch.account_id])).rows[0];
  const heirloomCarId = hlRow?.heirloom_car_id ? String(hlRow.heirloom_car_id) : null;
  const candidates = [...(h.owned.cars || [])].filter((c: DomainValue) =>
    !c.listed && !c.pledged && !c.minted_onchain && !c.pink_slip && c.race_limit == null
    && !c.run_id && (c.rarity || 'common') === 'common' && Number(c.tune || 0) === 0
    && c.id !== ch.getaway_car_id && String(c.id) !== heirloomCarId && !(carOf(c.model_id)?.rare));
  const eligible: DomainValue[] = [];
  for (const c of candidates) {
    const inConvoy = (await client.query(
      "SELECT 1 FROM convoy_contracts cc JOIN convoys cv ON cv.id = cc.convoy_id WHERE cc.lead_car_id=$1 AND cv.status IN ('loading','transit') LIMIT 1",
      [c.id],
    )).rows[0];
    if (inConvoy || await isCarInOpenGrandPrix(client, c.id)) continue;
    eligible.push(c);
  }
  if (!eligible.length) {
    throw new GameError('none', 'No common untuned cars to clear — rare, tuned, limited-run, staged, and listed rides stay untouched.');
  }
  let netCash = 0, rounds = 0, tithe = 0;
  for (const car of eligible) {
    if (action === 'fence') {
      const res = await fenceCar(ch, car.id, client, h);
      netCash += Number(res.net || 0);
    } else {
      const res = await meltCar(ch, car.id, client, h);
      rounds += Number(res.rounds || 0);
      tithe += Number(res.tithe || 0);
    }
  }
  return {
    ok: true,
    op: 'cars_batch',
    batchAction: action,
    count: eligible.length,
    netCash,
    rounds,
    tithe,
  };
}

export async function stageGetawayCar(ch: CharacterRecord, carId: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertStreetActor(ch, { msgs: {
    jailed: 'No working the garage from lockup.',
    hosp: "You're laid up under the Doc's care — recover before working the garage.",
    safe: 'Surface from the safehouse before staging a getaway car.',
    witpro: 'No working the garage under witness protection.',
  } });
  const car = findCar(h, carId);
  if (Number(car.dmg || 0) >= 80) {
    throw new GameError('damaged', 'That ride is too beat up for a hot getaway — repair it below 80% damage first.');
  }
  await client.query('UPDATE characters SET getaway_car_id=$2 WHERE id=$1', [ch.id, car.id]);
  ch.getaway_car_id = car.id;
  return {
    ok: true,
    getawayCarId: car.id,
    modelId: car.model_id,
    name: carOf(car.model_id)?.name || car.model_id,
    damage: Number(car.dmg || 0),
  };
}

export async function clearGetawayCar(ch: CharacterRecord, client: PoolClientLike) {
  if (inHole(ch)) throw new GameError('hole', "You're in solitary confinement — no working the garage from the hole.");
  assertStreetActor(ch, { msgs: {
    jailed: 'No working the garage from lockup.',
    hosp: "You're laid up under the Doc's care — recover before working the garage.",
    safe: 'Surface from the safehouse before clearing your getaway car.',
    witpro: 'No working the garage under witness protection.',
  } });
  await client.query('UPDATE characters SET getaway_car_id=NULL WHERE id=$1', [ch.id]);
  ch.getaway_car_id = null;
  return { ok: true, getawayCarId: null };
}

// Wave 7 — Universal Garage Salvage: break down ANY unencumbered non-NFT car in the garage into
// conserved Phase 1 materials (`mat:scrap_steel`, `mat:wire`, `mat:salvage_parts`) without requiring
// a model-locked WorldGraph recipe discovery. Preserves exact `worldgraph:salvage` §10.4 car conservation.
export async function salvageGarageCar(pool: DbPool, accountId: DomainValue, carId: DomainValue, _idempotencyKey?: DomainValue) {
  const acct = String(accountId || '').trim();
  const targetCarId = String(carId || '').trim();
  if (!acct || !targetCarId) throw new GameError('bad_request', 'Select a garage car to salvage.');
  const owner: OwnerRef = { scope: 'account', id: acct };
  return withCharacter(pool, acct, async (ch: CharacterRecord, client: PoolClientLike, h: ActionContext) => {
    assertStreetActor(ch, { msgs: {
      jailed: 'No salvaging cars from lockup.',
      hosp: "You're laid up under the Doc's care — recover before salvaging cars.",
      safe: 'Surface from the safehouse before salvaging cars.',
      witpro: 'No salvaging cars under witness protection.',
    } });
    await assertNotHeirloomCar(client, ch.account_id, targetCarId);
    await assertCarNotInActiveConvoy(client, targetCarId);
    if (await isCarInOpenGrandPrix(client, targetCarId)) {
      throw new GameError('unavailable', 'That car is entered in the open Grand Prix — wait until the race settles.');
    }
    if (ch.getaway_car_id && String(ch.getaway_car_id) === targetCarId) {
      ch.getaway_car_id = null;
      await client.query('UPDATE characters SET getaway_car_id=NULL WHERE id=$1', [ch.id]);
    }
    const removed = await client.query(
      `DELETE FROM cars
        WHERE id=$1 AND character_id=$2 AND NOT listed AND NOT pledged AND NOT minted_onchain
          AND race_limit IS NULL AND NOT pink_slip
        RETURNING id, model_id, trim_id`,
      [targetCarId, ch.id],
    );
    const row = removed.rows[0];
    if (!row) throw new GameError('no_car', 'No eligible car in your garage.');
    if (h?.owned?.cars) h.owned.cars = h.owned.cars.filter((c: DomainValue) => c.id !== row.id);
    await client.query(
      `INSERT INTO rng_audit (id, character_id, action, roll, outcome) VALUES ($1, $2, 'worldgraph:salvage', 0, 'salvage')`,
      [uid(), ch.id],
    );
    const cat = carOf(row.model_id);
    const isRare = Boolean(cat?.rare);
    const aura = h?.owned?.gangId && ch.loc ? await activeDistrictRacketAura(client, h.owned.gangId, ch.loc) : null;
    const chopBonus = aura?.salvageBonusQty ? Number(aura.salvageBonusQty) : 0;
    const wheelsMasterBonus = hasMasteryUnlock(h.owned, 'wheels', 40) ? 1 : 0;
    const scrapQty = (isRare ? 3 : 2) + chopBonus + wheelsMasterBonus;
    const wireQty = isRare ? 2 : 1;
    const partsQty = (isRare ? 2 : 1) + chopBonus + wheelsMasterBonus;
    await grantMaterial(client, owner, 'mat:scrap_steel', scrapQty);
    await grantMaterial(client, owner, 'mat:wire', wireQty);
    await grantMaterial(client, owner, 'mat:salvage_parts', partsQty);
    await bumpMastery(client, h, ch, 'craft', 'salvage');
    return {
      ok: true,
      kind: 'salvage_car',
      car: { id: row.id, modelId: row.model_id },
      carName: cat?.name || row.model_id,
      ...(chopBonus > 0 ? { chopShopBonus: chopBonus } : {}),
      ...(wheelsMasterBonus > 0 ? { wheelsMasteryBonus: wheelsMasterBonus } : {}),
      inputs: [{ assetType: 'car', quantity: 1, id: row.id }],
      outputs: [
        { templateId: 'mat:scrap_steel', quantity: scrapQty, quality: 'standard' },
        { templateId: 'mat:wire', quantity: wireQty, quality: 'standard' },
        { templateId: 'mat:salvage_parts', quantity: partsQty, quality: 'standard' },
      ],
      cashCost: 0,
    };
  });
}

// ═══════════════════ THE WORKSHOP (§5.4) ═══════════════════
const CONSUMABLE_CARGO_INGREDIENTS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  cornerkit: ['penicillin'],
  medkit: ['penicillin'],
  fieldbag: ['penicillin'],
  confession: ['penicillin', 'gin', 'shine'],
  espresso: ['coffee'],
  shot: ['coffee'],
  benz: ['coffee'],
  blueplate: ['coffee'],
  flaskitem: ['gin', 'shine'],
  courage: ['gin', 'shine'],
  ration: ['gin', 'shine', 'coffee'],
  burnershoes: ['gin', 'shine', 'nylons'],
  priestalibi: ['gin', 'shine', 'silk'],
});

export async function craft(ch: CharacterRecord, itemId: DomainValue, client: PoolClientLike, h: ActionContext, opts: { useCargo?: boolean; goodId?: string | null } = {}) {
  assertStreetActor(ch, { hospCode: 'hosp', msgs: {
    jailed: 'No crafting at the workshop from lockup.',
    hosp: 'No crafting at the workshop from a hospital bed.',
    safe: 'Surface from the safehouse before crafting at the workshop.',
    witpro: 'No crafting at the workshop under witness protection.',
  } });
  const aura = h?.owned?.gangId && ch.loc ? await activeDistrictRacketAura(client, h.owned.gangId, ch.loc) : null;
  const turfDiscountMult = aura?.active && aura.workshopDiscountMult ? Number(aura.workshopDiscountMult) : 1;
  const cunningCraftMult = characterStatPerks(ch, h.owned).workshopDiscountMult;
  const craftMasteryMult = masteryFx(h, 'craft');
  const foundryDiaryMult = diaryPerksOf(h.owned?.diaries).foundryCraftMult;
  const watchmakerMult = hasTriadSynergy(
    { muscle: effectiveStat(ch, 'muscle', h.owned), cunning: effectiveStat(ch, 'cunning', h.owned), speed: effectiveStat(ch, 'speed', h.owned) },
    h.owned,
    'swiss_watchmaker',
  ) ? 0.90 : 1;
  const skillCraftMult = craftMasteryMult * foundryDiaryMult * watchmakerMult;
  const mod = combatModOf(itemId);
  if (mod) {
    if (levelOf(Number(ch.respect || 0)) < mod.minLvl) {
      throw new GameError('level', `${mod.name} unlocks at level ${mod.minLvl}.`);
    }
    if ((h.owned.items[mod.id] || 0) >= 1) {
      throw new GameError('owned', `You already installed ${mod.name} on this character.`);
    }
    const cost = Math.floor(mod.cash
      * ([...(h.owned.held || []), ...(h.owned.deedPerk || [])].includes('foundry') ? 0.75 : 1)
      * npcMult(h, 'armorer', 2, UNDERWORLD.FX.CRAFT_MULT)
      * turfDiscountMult
      * cunningCraftMult
      * skillCraftMult);
    if (Number(ch.shipment || 0) < mod.steel) {
      throw new GameError('units', `${mod.name} requires ${mod.steel} ${SHIPMENT.MATERIAL} (you hold ${Number(ch.shipment || 0)}).`);
    }
    if (Number(ch.cb || 0) < mod.cb) throw new GameError('cb', `Need ${mod.cb} crates of contraband.`);
    if (Number(ch.cash) < cost) throw new GameError('cash', `Not enough pocket cash — ${mod.name} takes ${usd(cost)}.`);
    ch.shipment = Number(ch.shipment || 0) - mod.steel;
    ch.cb = Number(ch.cb) - mod.cb;
    ch.cash = Number(ch.cash) - cost;
    h.owned.items[mod.id] = 1;
    await setItem(client, ch.id, mod.id, 1);
    await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -cost, reason: `craft:${mod.id}` });
    await h.ledger(client, { characterId: ch.id, currency: 'cb', amount: -mod.cb, reason: `craft:${mod.id}` });
    await bumpStanding(client, h, ch, 'armorer', 2, { action: 'craft' });
    await bumpMastery(client, h, ch, 'craft', 'craft');
    await h.bumpDaily(client, ch.id, 'craft');
    const masterwork = hasMasteryUnlock(h.owned, 'craft', 30);
    return { ok: true, op: 'craft_mod', item: mod.id, name: mod.name, effect: mod.effect, cost, crates: mod.cb, steel: mod.steel, catalogCount: COMBAT_MODS.length, ...(masterwork ? { masterwork: true } : {}) };
  }
  const kit = tacticalKitOf(itemId);
  if (kit) {
    if (levelOf(Number(ch.respect || 0)) < kit.minLvl) {
      throw new GameError('level', `${kit.name} unlocks at level ${kit.minLvl}.`);
    }
    const curQty = Number(h.owned.items[kit.id] || 0);
    if (curQty >= kit.maxStack) {
      throw new GameError('cap', `You already carry the maximum stack (${kit.maxStack}) of ${kit.name}.`);
    }
    const cost = Math.floor(kit.cash
      * ([...(h.owned.held || []), ...(h.owned.deedPerk || [])].includes('foundry') ? 0.75 : 1)
      * npcMult(h, 'armorer', 2, UNDERWORLD.FX.CRAFT_MULT)
      * turfDiscountMult
      * cunningCraftMult
      * skillCraftMult);
    if (Number(ch.shipment || 0) < kit.steel) {
      throw new GameError('units', `${kit.name} requires ${kit.steel} ${SHIPMENT.MATERIAL} (you hold ${Number(ch.shipment || 0)}).`);
    }
    if (Number(ch.cb || 0) < kit.cb) throw new GameError('cb', `Need ${kit.cb} crates of contraband.`);
    if (Number(ch.cash) < cost) throw new GameError('cash', `Not enough pocket cash — ${kit.name} takes ${usd(cost)}.`);
    ch.shipment = Number(ch.shipment || 0) - kit.steel;
    ch.cb = Number(ch.cb) - kit.cb;
    ch.cash = Number(ch.cash) - cost;
    const nextQty = curQty + 1;
    h.owned.items[kit.id] = nextQty;
    await setItem(client, ch.id, kit.id, nextQty);
    await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -cost, reason: `craft:${kit.id}` });
    await h.ledger(client, { characterId: ch.id, currency: 'cb', amount: -kit.cb, reason: `craft:${kit.id}` });
    await bumpStanding(client, h, ch, 'armorer', 2, { action: 'craft' });
    await bumpMastery(client, h, ch, 'craft', 'craft');
    await h.bumpDaily(client, ch.id, 'craft');
    return { ok: true, op: 'craft_kit', item: kit.id, name: kit.name, effect: kit.effect, qty: nextQty, cost, crates: kit.cb, steel: kit.steel, catalogCount: TACTICAL_KITS.length };
  }
  const c = CONSUMABLES.find((x: DomainValue) => x.id === itemId);
  if (!c) throw new GameError('bad_item', 'No such craftable.');
  let usedCargoGood: string | null = null;
  if (opts?.useCargo === true) {
    const allowed = Object.hasOwn(CONSUMABLE_CARGO_INGREDIENTS, String(itemId))
      ? CONSUMABLE_CARGO_INGREDIENTS[String(itemId)]
      : [];
    const reqGood = opts.goodId ? String(opts.goodId).trim() : null;
    if (reqGood && !allowed.includes(reqGood)) {
      throw new GameError('bad_good', `${c.name} does not use ${reqGood} as a street ingredient.`);
    }
    const candidate = reqGood
      ? (Number(h.owned.cargo?.[reqGood] || 0) >= 1 ? reqGood : null)
      : allowed.find((g) => Number(h.owned.cargo?.[g] || 0) >= 1) || null;
    if (!candidate) {
      throw new GameError('no_cargo', `Hold 1 unit of ${allowed.join(' / ') || 'matching trade goods'} in your trunk for the ingredient discount.`);
    }
    usedCargoGood = candidate;
  }
  const baseCost = Math.floor(c.cost
    * ([...(h.owned.held || []), ...(h.owned.deedPerk || [])].includes('foundry') ? 0.75 : 1)
    * npcMult(h, 'armorer', 2, UNDERWORLD.FX.CRAFT_MULT)
    * turfDiscountMult
    * cunningCraftMult
    * skillCraftMult);
  const cost = usedCargoGood ? Math.max(1, Math.floor(baseCost * 0.5)) : baseCost;
  const reqCrates = usedCargoGood ? Math.max(0, Number(c.cb) - 1) : Number(c.cb);
  if (Number(ch.cb || 0) < reqCrates) throw new GameError('cb', `Need ${reqCrates} crates of contraband.`);
  if (Number(ch.cash) < cost) throw new GameError('cash', 'Not enough pocket cash for materials.');
  if (usedCargoGood) {
    const leftCargo = Number(h.owned.cargo[usedCargoGood] || 0) - 1;
    h.owned.cargo[usedCargoGood] = leftCargo;
    await setCargo(client, ch.id, usedCargoGood, leftCargo);
  }
  ch.cb = Number(ch.cb) - reqCrates;
  ch.cash = Number(ch.cash) - cost;
  const have = (h.owned.items[itemId] || 0) + 1;
  h.owned.items[itemId] = have;
  await setItem(client, ch.id, itemId, have);
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -cost, reason: `craft:${itemId}` });
  if (reqCrates > 0) await h.ledger(client, { characterId: ch.id, currency: 'cb', amount: -reqCrates, reason: `craft:${itemId}` });
  await bumpStanding(client, h, ch, 'armorer', 1, { action: 'craft' }); // workshop business is Bella's business
  await bumpMastery(client, h, ch, 'craft', 'craft');
  await h.bumpDaily(client, ch.id, 'craft');
  return { ok: true, op: 'craft', item: itemId, cost, crates: reqCrates, ...(usedCargoGood ? { cargoUsed: usedCargoGood } : {}) };
}

const RESERVE_TONIC_BASE_CASH = 4000;

// Cross-skill recipe (Chemistry Lv 20 unlock; Hospitality Lv 20 doubles yield): brew Reserve Tonics ('courage') from Kitchen stash.
export async function brewReserveTonic(ch: CharacterRecord, body: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertStreetActor(ch, { msgs: {
    jailed: 'No brewing reserve tonics from lockup.',
    safe: 'Surface from the safehouse before brewing tonics.',
  } });
  if (!hasMasteryUnlock(h.owned, 'chemistry', 20)) {
    throw new GameError('mastery_level', 'Brewing Reserve Tonics requires The Cook (Chemistry) Level 20.');
  }
  const reqDrug = body?.drugId ? String(body.drugId).trim() : '';
  const stashEntry = reqDrug
    ? (h.owned.stash || []).find((s: DomainValue) => s.drug_id === reqDrug && Number(s.qty || 0) >= 2)
    : (h.owned.stash || []).find((s: DomainValue) => Number(s.qty || 0) >= 2);
  if (!stashEntry) {
    throw new GameError('stash', 'Brewing a Reserve Tonic requires at least 2 units of cooked Kitchen stash.');
  }
  const cunningCraftMult = characterStatPerks(ch, h.owned).workshopDiscountMult;
  const craftMasteryMult = masteryFx(h, 'craft');
  const foundryDiaryMult = diaryPerksOf(h.owned?.diaries).foundryCraftMult;
  const watchmakerMult = hasTriadSynergy(
    { muscle: effectiveStat(ch, 'muscle', h.owned), cunning: effectiveStat(ch, 'cunning', h.owned), speed: effectiveStat(ch, 'speed', h.owned) },
    h.owned,
    'swiss_watchmaker',
  ) ? 0.90 : 1;
  const cost = Math.max(500, Math.floor(RESERVE_TONIC_BASE_CASH * cunningCraftMult * craftMasteryMult * foundryDiaryMult * watchmakerMult));
  if (Number(ch.cash) < cost) {
    throw new GameError('cash', `Brewing a Reserve Tonic costs ${usd(cost)} in glassware & botanicals.`);
  }
  stashEntry.qty = Number(stashEntry.qty) - 2;
  if (stashEntry.qty <= 0) {
    await client.query('DELETE FROM stash WHERE character_id=$1 AND drug_id=$2', [ch.id, stashEntry.drug_id]);
  } else {
    await client.query('UPDATE stash SET qty=$3 WHERE character_id=$1 AND drug_id=$2', [ch.id, stashEntry.drug_id, stashEntry.qty]);
  }
  ch.cash = Number(ch.cash) - cost;
  await takeHouse(client, cost);
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -cost, reason: 'craft:tonic' });
  const cellarMasterBonus = hasMasteryUnlock(h.owned, 'hospitality', 20);
  const qty = cellarMasterBonus ? 2 : 1;
  const have = (h.owned.items.courage || 0) + qty;
  h.owned.items.courage = have;
  await setItem(client, ch.id, 'courage', have);
  await bumpMastery(client, h, ch, 'chemistry', 'tonic');
  await bumpMastery(client, h, ch, 'hospitality', 'cellar_stock');
  await h.bumpDaily(client, ch.id, 'craft');
  return {
    ok: true,
    op: 'brew_reserve_tonic',
    item: 'courage',
    qty,
    totalHeld: have,
    cost,
    drugUsed: stashEntry.drug_id,
    drugName: drugOf(stashEntry.drug_id)?.name || stashEntry.drug_id,
    ...(cellarMasterBonus ? { hospitalityBonus: true } : {}),
  };
}

// Kitchen Quality Catalyst — refines Kitchen stash + conserved Salvage Parts into Bootleg Nitrous or quality-scaled consumables.
export async function craftKitchenCatalyst(ch: CharacterRecord, body: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertStreetActor(ch, { msgs: {
    jailed: 'No refining kitchen product from lockup.',
    safe: 'Surface from the safehouse before running a catalyst bench.',
  } });
  const mode = String(body?.mode || 'tonic').trim().toLowerCase();
  if (mode !== 'nitrous' && mode !== 'tonic') {
    throw new GameError('bad_mode', "Choose catalyst mode 'nitrous' or 'tonic'.");
  }
  const reqDrug = body?.drugId ? String(body.drugId).trim() : '';
  const stashEntry = reqDrug
    ? (h.owned.stash || []).find((s: DomainValue) => s.drug_id === reqDrug && Number(s.qty || 0) >= 2)
    : (h.owned.stash || []).find((s: DomainValue) => Number(s.qty || 0) >= 2);
  if (!stashEntry) {
    throw new GameError('stash', 'Catalyst refining requires at least 2 units of cooked Kitchen product in your stash.');
  }
  const d = drugOf(stashEntry.drug_id);
  const quality = Number(stashEntry.quality || 1);
  const highQuality = quality >= 1.2;
  const owner: OwnerRef = { scope: 'account', id: String(h.accountId || ch.account_id) };

  if (mode === 'nitrous') {
    const carId = String(body?.carId || '').trim();
    if (!carId) throw new GameError('no_car', 'Select an unencumbered garage car to charge with bootleg nitrous.');
    const car = findCar(h, carId);
    const curNos = Number(car.nos || 0);
    if (curNos >= RACES.NOS_MAX) {
      throw new GameError('maxed', `That car already holds ${RACES.NOS_MAX} nitrous charges.`);
    }
    await consumeMaterial(client, owner, 'mat:salvage_parts', 1);
    stashEntry.qty = Number(stashEntry.qty) - 2;
    const gain = Math.min(RACES.NOS_MAX - curNos, highQuality ? 2 : 1);
    const nextNos = curNos + gain;
    await client.query('UPDATE cars SET nos=$2 WHERE id=$1', [car.id, nextNos]);
    car.nos = nextNos;
    await h.bumpDaily(client, ch.id, 'craft');
    return {
      ok: true,
      op: 'kitchen_catalyst',
      mode: 'nitrous',
      drugId: stashEntry.drug_id,
      drugName: d?.name || stashEntry.drug_id,
      quality: Math.round(quality * 100) / 100,
      highQuality,
      carId: car.id,
      nosAdded: gain,
      nos: nextNos,
    };
  }

  await consumeMaterial(client, owner, 'mat:salvage_parts', 1);
  stashEntry.qty = Number(stashEntry.qty) - 2;
  const drugKey = String(stashEntry.drug_id);
  const grants: Array<{ itemId: string; qty: number }> = (drugKey === 'vim' || drugKey === 'glass')
    ? [{ itemId: 'shot', qty: highQuality ? 2 : 1 }]
    : (drugKey === 'moonmilk' || drugKey === 'lotus')
      ? [{ itemId: highQuality ? 'fieldbag' : 'medkit', qty: 1 }, { itemId: 'burnershoes', qty: 1 }]
      : highQuality
        ? [{ itemId: 'confession', qty: 1 }, { itemId: 'priestalibi', qty: 1 }]
        : [{ itemId: 'confession', qty: 1 }];
  for (const g of grants) {
    const nextQty = Number(h.owned.items[g.itemId] || 0) + g.qty;
    h.owned.items[g.itemId] = nextQty;
    await setItem(client, ch.id, g.itemId, nextQty);
  }
  await h.bumpDaily(client, ch.id, 'craft');
  return {
    ok: true,
    op: 'kitchen_catalyst',
    mode: 'tonic',
    drugId: stashEntry.drug_id,
    drugName: d?.name || stashEntry.drug_id,
    quality: Math.round(quality * 100) / 100,
    highQuality,
    grants,
  };
}

export async function craftAmmo(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  assertStreetActor(ch, { hospCode: 'hosp', msgs: {
    jailed: 'No rolling ammo from lockup.',
    hosp: 'No rolling ammo from a hospital bed.',
    safe: 'Surface from the safehouse before rolling ammo.',
    witpro: 'No rolling ammo under witness protection.',
  } });
  if (Number(ch.cb || 0) < 1) throw new GameError('cb', 'Rolling rounds takes 1 crate of contraband.');
  if (Number(ch.cash) < 400) throw new GameError('cash', 'Rolling rounds takes $400 in materials.');
  ch.cb = Number(ch.cb) - 1;
  ch.cash = Number(ch.cash) - 400;
  ch.ammo = Number(ch.ammo || 0) + 30;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -400, reason: 'craft:ammo' });
  await h.ledger(client, { characterId: ch.id, currency: 'cb', amount: -1, reason: 'craft:ammo' });
  await h.ledger(client, { characterId: ch.id, currency: 'ammo', amount: 30, reason: 'craft:ammo' });
  return { ok: true, op: 'ammo', rolled: 30, ammo: Number(ch.ammo), cost: 400, crates: 1 };
}

export function itemEffectPreview(ch: CharacterRecord, itemId: DomainValue, owned: OwnedState, acct: DomainValue = null) {
  const c = CONSUMABLES.find((x: DomainValue) => x.id === itemId);
  if (!c) throw new GameError('bad_item', 'No such item.');
  if ((owned.items[itemId] || 0) <= 0) throw new GameError('none', "You don't have that.");
  const lvl = levelOf(Number(ch.respect));
  const maxEnergy = energyCapOf(lvl, assetEnergyCap(owned.assets || []), owned.disciplines, ladderFx(acct, 'energy'));
  const maxNerve = nerveCapOf(lvl, owned.disciplines, ladderFx(acct, 'nerve')) + (owned?.curator100?.has?.('crimes') ? 2 : 0);
  const fx = c.fx || {};
  const next: DomainValue = { health: ch.health, energy: ch.energy, nerve: ch.nerve, heat: ch.heat, jail_until: ch.jail_until };
  if (fx.hp) next.health = Math.min(100, Number(ch.health) + fx.hp);
  if (fx.en) next.energy = Math.max(Number(ch.energy), Math.min(maxEnergy, Number(ch.energy) + fx.en));
  if (fx.nv) next.nerve = Math.max(Number(ch.nerve), Math.min(maxNerve, Number(ch.nerve) + fx.nv));
  if (fx.cool) next.heat = Math.max(0, Number(ch.heat || 0) - fx.cool);
  if (fx.jail0) next.jail_until = null;
  return { item: itemId, name: c.name, effect: c.effect, held: Number(owned.items[itemId]), next,
    deltas: Object.fromEntries(['health', 'energy', 'nerve', 'heat'].map((key: DomainValue) => [key, Number(next[key] || 0) - Number(ch[key] || 0)])),
    clearsLockup: !!fx.jail0 && !!ch.jail_until, caps: { energy: maxEnergy, nerve: maxNerve, health: 100 } };
}

export async function useItem(ch: CharacterRecord, itemId: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (combatModOf(itemId)) {
    throw new GameError('passive_mod', 'Combat mods are passive upgrades — already active on your kit.');
  }
  const kit = tacticalKitOf(itemId);
  if (kit) {
    if (kit.id !== 'kit_wire_scrambler') {
      throw new GameError('auto_kit', `${kit.name} triggers automatically when you run its operation (${kit.effect}).`);
    }
    const haveKit = Number(h.owned.items[kit.id] || 0);
    if (haveKit <= 0) throw new GameError('no_item', `You don't have a ${kit.name} to deploy.`);
    const heatBefore = Math.max(0, Number(ch.heat || 0));
    const expBefore = Math.max(0, Number(ch.heat_exposure || 0));
    if (heatBefore <= 0 && expBefore <= 0) {
      throw new GameError('already_clean', 'Your heat and federal exposure are already clean.');
    }
    const heatCut = Math.min(heatBefore, 25);
    const expCut = Math.min(expBefore, 350);
    ch.heat = Math.max(0, heatBefore - heatCut);
    ch.heat_exposure = Math.max(0, expBefore - expCut);
    const rem = haveKit - 1;
    h.owned.items[kit.id] = rem;
    await setItem(client, ch.id, kit.id, rem);
    return {
      ok: true,
      op: 'use_tactical_kit',
      item: kit.id,
      name: kit.name,
      heatCut: Math.round(heatCut),
      exposureCut: Math.round(expCut),
      remaining: rem,
    };
  }
  const c = CONSUMABLES.find((x: DomainValue) => x.id === itemId);
  if (c?.fx?.jail0 && inHole(ch)) {
    throw new GameError('hole', "You're in solitary confinement — no getaway kit reaches the hole.");
  }
  const preview = itemEffectPreview(ch, itemId, h.owned, h.acct);
  const isStim = !!(c?.fx?.en || c?.fx?.nv);
  const stimCap = PACING.STIM_MAX_DAY || 0;
  if (isStim && stimCap > 0) {
    const used = stimSpentToday(ch);
    if (used + 1 > stimCap) {
      const wait = stimRefillSeconds(ch);
      throw new GameError('stim_cap',
        `Easy on the stimulants — ${stimCap} a day, and the next slot refills in ${coolWait(wait)}.`,
        { refillSeconds: wait, maxDay: stimCap, left: 0 });
    }
    await client.query('UPDATE characters SET stim_used=$2, stim_at=now() WHERE id=$1', [ch.id, used + 1]);
    ch.stim_used = used + 1; ch.stim_at = new Date();
  }
  Object.assign(ch, preview.next);
  const have = h.owned.items[itemId] - 1;
  h.owned.items[itemId] = have;
  await setItem(client, ch.id, itemId, have);
  return { ok: true, used: itemId, effect: preview.effect,
    ...(isStim && stimCap > 0 ? { stimLeft: stimLeft(ch) } : {}) };
}

// ═══════════════════ TRADE GOODS (§7.11) ═══════════════════
function parsePositiveQty(qty: DomainValue): number {
  if (typeof qty === 'boolean') throw new GameError('bad_qty', 'Choose a positive whole number of goods.');
  if (typeof qty !== 'number' && !(typeof qty === 'string' && /^\d+$/.test(qty.trim()))) {
    throw new GameError('bad_qty', 'Choose a positive whole number of goods.');
  }
  const n = Number(qty);
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw new GameError('bad_qty', 'Choose a positive whole number of goods.');
  }
  return n;
}

export async function buyGood(ch: CharacterRecord, goodId: DomainValue, qty: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertStreetActor(ch, { hospCode: 'hosp', msgs: {
    jailed: 'No working the shops from lockup.',
    safe: "No trading goods while you're to ground — a safehouse is a shield, not a bunker.",
    witpro: "You're in protective custody — keep your head down.",
    hosp: "You're laid up under the Doc's care.",
  } });
  const g = GOODS.find((x: DomainValue) => x.id === goodId);
  if (!g) throw new GameError('bad_good', 'No such good.');
  const minLvl = goodMinLevelOf(goodId);
  if (levelOf(Number(ch.respect)) < minLvl)
    throw new GameError('level', `Need level ${minLvl} to source ${g.name}.`);
  const n = parsePositiveQty(qty);
  const cap = trunkCap(h);
  if (cargoCount(h.owned.cargo) + n > cap) throw new GameError('cargo', `The trunk holds ${cap} units. Better Wheels carry more.`);
  const block = priceBlock();
  const freightSurge = Boolean((h.owned?.districtSignals?.pulses || []).some((p: DomainValue) => p.id === 'freight_surge' && p.district === ch.loc));
  const pulseBuyMult = freightSurge ? 0.97 : 1;
  const baseQuote = goodsBuyQuote(goodId, ch.loc, n, h.owned, block, { pulseBuyMult });
  if (Number(ch.cash) < baseQuote.total) throw new GameError('cash', `That runs ${usd(baseQuote.total)} with the 2% house take.`);
  const liquidity = await consumeGoodsLiquidity(client, goodId, ch.loc, 'buy', n, block, { isAgent: !!h.acct?.agent_flag });
  const depletedUnits = (liquidity.slippageDepletedBefore ?? liquidity.depletedBefore) + Math.floor(n / 2);
  const { unit, subtotal: cost, fee, tax } = goodsBuyQuote(goodId, ch.loc, n, h.owned, block, { depletedUnits, pulseBuyMult });
  if (Number(ch.cash) < cost + fee + tax) throw new GameError('cash', `That runs ${usd(cost + fee + tax)} with depth impact and the 2% house take.`);
  ch.cash = Number(ch.cash) - cost - fee - tax;
  const have = (h.owned.cargo[goodId] || 0) + n;
  h.owned.cargo[goodId] = have;
  await setCargo(client, ch.id, goodId, have);
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -(cost + fee + tax), reason: `goods:buy:${goodId}` });
  const buyTrib = await recordSyndicateTributeFromTax(client, h.acct, tax);
  await takeHouse(client, buyTrib.houseTax);
  await logCollect(client, ch.account_id, 'goods', goodId); // THE COLLECTION
  await h.bumpDaily(client, ch.id, 'goods', n / GOODS_MARKET.DAILY_LOT_UNITS);
  return { ok: true, good: goodId, unit, qty: n, spent: cost + fee + tax, depthImpactBps: goodsDepthImpactBps(depletedUnits), liquidity, ...(freightSurge ? { freightSurgeDiscount: true } : {}) };
}

export async function sellGood(ch: CharacterRecord, goodId: DomainValue, qty: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertStreetActor(ch, { hospCode: 'hosp', msgs: {
    jailed: 'No working the shops from lockup.',
    safe: "No trading goods while you're to ground — a safehouse is a shield, not a bunker.",
    witpro: "You're in protective custody — keep your head down.",
    hosp: "You're laid up under the Doc's care.",
  } });
  const g = GOODS.find((x: DomainValue) => x.id === goodId);
  if (!g) throw new GameError('bad_good', 'No such good.');
  const minLvl = goodMinLevelOf(goodId);
  if (levelOf(Number(ch.respect)) < minLvl) {
    throw new GameError('level', `Need level ${minLvl} to move ${g.name}.`);
  }
  const req = parsePositiveQty(qty);
  const have = h.owned.cargo[goodId] || 0;
  const n = Math.min(req, have);
  if (n <= 0) throw new GameError('none', 'Nothing of that in the trunk.');
  const block = priceBlock();
  const distRow = (await client.query('SELECT holder_gang, customs_blockade_until FROM districts WHERE id=$1', [ch.loc])).rows[0];
  const rivalBlockade = Boolean(
    distRow?.customs_blockade_until
    && new Date(distRow.customs_blockade_until).getTime() > Date.now()
    && (!h.owned?.gangId || String(distRow.holder_gang || '') !== String(h.owned.gangId)),
  );
  const blockadeSellMult = rivalBlockade ? 1.03 : 1;
  const liquidity = await consumeGoodsLiquidity(client, goodId, ch.loc, 'sell', n, block, { isAgent: !!h.acct?.agent_flag });
  const depletedUnits = (liquidity.slippageDepletedBefore ?? liquidity.depletedBefore) + Math.floor(n / 2);
  const { unit, gross, fee, tax, net } = goodsSellQuote(goodId, ch.loc, n, h.owned, ch, block, { depletedUnits, blockadeSellMult });
  const doc: DomainValue = bloodlineDoctrineOf(h.acct?.bloodline_doctrine);
  const feeWaiver = doc?.id === 'shark' ? fee : 0;
  const effNet = net + feeWaiver;
  ch.cash = Number(ch.cash) + effNet;
  const left = have - n;
  h.owned.cargo[goodId] = left;
  await setCargo(client, ch.id, goodId, left);
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: effNet, reason: `goods:sell:${goodId}` });
  const sellTrib = await recordSyndicateTributeFromTax(client, h.acct, tax);
  await takeHouse(client, sellTrib.houseTax);
  await h.bumpDaily(client, ch.id, 'goods', n / GOODS_MARKET.DAILY_LOT_UNITS);
  await bumpMastery(client, h, ch, 'commerce', 'sell', { units: n }); // THE TRADES — XP follows freight, not request count
  return { ok: true, good: goodId, unit, qty: n, earned: effNet, depthImpactBps: goodsDepthImpactBps(depletedUnits), liquidity, ...(rivalBlockade ? { blockadePremium: true } : {}) };
}

// ═══════════════════ RACKETS & ASSETS (§5.4) ═══════════════════
export const incomeAssetIds = (assets: DomainValue = []) =>
  assets.filter((id: DomainValue) => ASSETS.find((a: DomainValue) => a.id === id)?.cat === OPERATIONS.INCOME_ASSET_CAT);
export function opsUsed(h: ActionContext) {
  return (h?.owned?.rackets?.length || 0) + incomeAssetIds(h?.owned?.assets || []).length;
}
export function opsSlots(ch: CharacterRecord, h: ActionContext) { return opSlotsOf(levelOf(Number(ch.respect)), !!h?.owned?.deedSeat); }
function assertSlot(ch: CharacterRecord, h: ActionContext) {
  const used = opsUsed(h), slots = opsSlots(ch, h);
  if (used < slots) return;
  const next = nextOpSlotLevel(levelOf(Number(ch.respect)));
  throw new GameError('slots', next
    ? `You're running ${used} operations and you only have ${slots} pairs of hands. Retire one, or make level ${next}.`
    : `You're running ${used} operations — that's every seat you'll ever have. Retire one to take on another.`);
}

export async function buyRacket(ch: CharacterRecord, racketId: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertStreetActor(ch, { msgs: {
    jailed: 'No buying rackets from lockup.',
    hosp: "You're laid up under the Doc's care — recover before running rackets.",
    safe: 'Surface from the safehouse before buying rackets.',
    witpro: 'No running rackets under witness protection.',
  } });
  const r = RACKETS.find((x: DomainValue) => x.id === racketId);
  if (!r) throw new GameError('bad_racket', 'No such racket.');
  if (h.owned.rackets.includes(r.id)) throw new GameError('owned', 'You already run that.');
  if (levelOf(Number(ch.respect)) < r.lvl) throw new GameError('level', `Need level ${r.lvl}.`);
  assertSlot(ch, h); // …before the cash check: a player who can't seat it shouldn't hear "not enough cash"
  if (Number(ch.cash) < r.cost) throw new GameError('cash', 'Not enough pocket cash.');
  ch.cash = Number(ch.cash) - r.cost;
  await client.query('INSERT INTO character_rackets (character_id, racket_id) VALUES ($1,$2)', [ch.id, r.id]);
  h.owned.rackets.push(r.id);
  if (h.owned.racketLevels) h.owned.racketLevels[r.id] = 0;
  await logCollect(client, ch.account_id, 'empire_rackets', r.id);
  if (Array.isArray(h.owned.collectedRackets) && !h.owned.collectedRackets.includes(r.id)) h.owned.collectedRackets.push(r.id);
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -r.cost, reason: `racket:buy:${r.id}` });
  return { ok: true, racket: r.id, name: r.name, income: r.income };
}

export async function retireRacket(ch: CharacterRecord, racketId: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertStreetActor(ch, { msgs: {
    jailed: 'No retiring rackets from lockup.',
    hosp: "You're laid up under the Doc's care — recover before retiring rackets.",
    safe: 'Surface from the safehouse before retiring rackets.',
    witpro: 'No retiring rackets under witness protection.',
  } });
  const r = RACKETS.find((x: DomainValue) => x.id === racketId);
  if (!r) throw new GameError('bad_racket', 'No such racket.');
  if (!h.owned.rackets.includes(r.id)) throw new GameError('none', "You don't run that racket.");
  const back = Math.floor(r.cost * (OPERATIONS.RACKET_RETIRE_BPS / 10000));
  await client.query('DELETE FROM character_rackets WHERE character_id=$1 AND racket_id=$2', [ch.id, r.id]);
  h.owned.rackets = h.owned.rackets.filter((id: DomainValue) => id !== r.id);
  if (h.owned.racketLevels) delete h.owned.racketLevels[r.id];
  if (back > 0) {
    ch.cash = Number(ch.cash) + back;
    await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: back, reason: `racket:retire:${r.id}` });
  }
  return { ok: true, racket: r.id, name: r.name, back, slotsUsed: opsUsed(h), slots: opsSlots(ch, h) };
}

export async function upgradeRacket(ch: CharacterRecord, racketId: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertStreetActor(ch, { msgs: {
    jailed: 'No upgrading rackets from lockup.',
    hosp: "You're laid up under the Doc's care — recover before upgrading rackets.",
    safe: 'Surface from the safehouse before upgrading rackets.',
    witpro: 'No upgrading rackets under witness protection.',
  } });
  const r = RACKETS.find((x: DomainValue) => x.id === racketId);
  if (!r) throw new GameError('bad_racket', 'No such racket.');
  if (!h.owned.rackets.includes(r.id)) throw new GameError('none', "You don't run that racket.");
  const level = Number(h.owned.racketLevels?.[r.id] || 0);
  if (level >= RACKET_EMPIRE.UP_MAX) throw new GameError('maxed', `${art(r.name, 'The')} is running as hard as it can.`);
  const cost = racketUpgradeCost(r.id, level);
  if (Number(ch.cash) < cost) throw new GameError('cash', `Muscling ${art(r.name)} up a level runs ${usd(cost)}.`);
  ch.cash = Number(ch.cash) - cost;
  await client.query('UPDATE character_rackets SET level=$1 WHERE character_id=$2 AND racket_id=$3', [level + 1, ch.id, r.id]);
  if (h.owned.racketLevels) h.owned.racketLevels[r.id] = level + 1;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -cost, reason: 'racket:upgrade' });
  await bumpMastery(client, h, ch, 'empire', 'upgrade_racket');
  return { ok: true, racket: r.id, name: r.name, level: level + 1, cost,
    incomePerHr: Math.floor(racketIncomeLeveled(r.id, level + 1) * 60) };
}

export async function tycoonLeaderboard(pool: DbPool) {
  const rows = (await pool.query(
    `SELECT c.name, ap.tycoon_earned FROM account_persistent ap
       JOIN characters c ON c.account_id = ap.account_id AND c.alive
      WHERE NOT ap.agent_flag AND NOT c.is_npc AND ap.tycoon_earned > 0
      ORDER BY ap.tycoon_earned DESC, c.name LIMIT 20`)).rows;
  return { tycoons: rows.map((r: DomainValue, i: DomainValue) => ({ pos: i + 1, name: r.name, earned: Number(r.tycoon_earned),
    rank: tycoonRankOf(r.tycoon_earned).name })) };
}

export async function buyAsset(ch: CharacterRecord, assetId: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertStreetActor(ch, { msgs: {
    jailed: 'No buying assets from lockup.',
    hosp: "You're laid up under the Doc's care — recover before buying assets.",
    safe: 'Surface from the safehouse before buying assets.',
    witpro: 'No buying assets under witness protection.',
  } });
  const a = ASSETS.find((x: DomainValue) => x.id === assetId);
  if (!a) throw new GameError('bad_asset', 'No such asset.');
  if (h.owned.assets.includes(a.id)) throw new GameError('owned', 'You already own that.');
  if (a.cat === OPERATIONS.INCOME_ASSET_CAT) assertSlot(ch, h);
  const fee = Math.ceil(a.price * 0.01), tax = Math.ceil(a.price * 0.01);
  if (Number(ch.cash) < a.price + fee + tax) throw new GameError('cash', 'Not enough pocket cash (price + 2% house take).');
  ch.cash = Number(ch.cash) - a.price - fee - tax;
  await client.query('INSERT INTO character_assets (character_id, asset_id) VALUES ($1,$2)', [ch.id, a.id]);
  h.owned.assets.push(a.id);
  await logCollect(client, ch.account_id, 'empire_assets', a.id);
  if (Array.isArray(h.owned.collectedAssets) && !h.owned.collectedAssets.includes(a.id)) h.owned.collectedAssets.push(a.id);
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -(a.price + fee + tax), reason: `asset:buy:${a.id}` });
  await takeHouse(client, tax);
  return { ok: true, asset: a.id, name: a.name, income: a.income, spent: a.price + fee + tax };
}

export async function sellAsset(ch: CharacterRecord, assetId: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertStreetActor(ch, { msgs: {
    jailed: 'No selling assets from lockup.',
    hosp: "You're laid up under the Doc's care — recover before selling assets.",
    safe: 'Surface from the safehouse before selling assets.',
    witpro: 'No selling assets under witness protection.',
  } });
  const a = ASSETS.find((x: DomainValue) => x.id === assetId);
  if (!a) throw new GameError('bad_asset', 'No such asset.');
  if (!h.owned.assets.includes(a.id)) throw new GameError('none', "You don't own that.");
  const cargoLoss = Number(a.cargo || 0);
  if (cargoLoss > 0 && cargoCount(h.owned.cargo || {}) > trunkCap(h) - cargoLoss) {
    throw new GameError('cargo', 'Unload your trunk before selling those wheels.');
  }
  const back = Math.floor(a.price * 0.8); // prototype sells back at 80% (spec §5.4 says 70% — discrepancy; prototype wins per CLAUDE.md)
  const fee = Math.ceil(back * 0.01), tax = Math.ceil(back * 0.01);
  const net = back - fee - tax;
  ch.cash = Number(ch.cash) + net;
  await client.query('DELETE FROM character_assets WHERE character_id=$1 AND asset_id=$2', [ch.id, a.id]);
  h.owned.assets = h.owned.assets.filter((id: DomainValue) => id !== a.id);
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: net, reason: `asset:sell:${a.id}` });
  await takeHouse(client, tax);
  return { ok: true, asset: a.id, name: a.name, earned: net };
}

// ═══════════════════ THE AMM — RETIRED (tokenomics v2 step 2) ═══════════════════
export async function swap(..._rest: DomainValue[]) {
  throw new GameError('retired',
    'Cash and $OMR do not trade in either direction. $OMR is redeemed for cash at the Exchange window, at a published rate.');
}

// ═══════════════════ STAKING (§7.1 / §5.4) ═══════════════════
const MAX_STAKE_OMR = 1e15;
const assertStakeActor = (ch: CharacterRecord) => assertStreetActor(ch, {
  hospCode: 'hosp',
  msgs: {
    jailed: 'No moving stakes from lockup.',
    hosp: "You're laid up under the Doc's care.",
    safe: 'No staking from a safehouse — come out first.',
    witpro: "You're in protective custody — keep away from the vault.",
  },
});

export async function stake(ch: CharacterRecord, amount: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertStakeActor(ch);
  if (typeof amount === 'boolean' || (typeof amount !== 'number' && (typeof amount !== 'string' || !amount.trim()))) {
    throw new GameError('omr', 'Positive amount required.');
  }
  const raw = Number(amount);
  if (!Number.isFinite(raw) || raw <= 0 || raw > MAX_STAKE_OMR) {
    throw new GameError('omr', 'Positive amount required.');
  }
  const reqMicros = floorDecimalMicros(typeof amount === 'string' ? amount.trim() : raw);
  if (reqMicros <= 0n) throw new GameError('omr', 'Minimum stake is 0.000001 $OMR.');
  const availMicros = floorDecimalMicros(h.acct.omr);
  if (availMicros <= 0n || reqMicros > availMicros) {
    throw new GameError('omr', 'Not that much $OMR.');
  }
  const a = Number(reqMicros) / 1e6;
  const prevStaked = Number(h.acct.staked || 0);
  h.acct.omr = exactDecimalSub(h.acct.omr, a);
  h.acct.staked = exactDecimalAdd(h.acct.staked || 0, a);

  const now = Date.now();
  let lockSeconds: number | undefined;
  if (stakeLockActive(h.acct, now)) {
    const curMult = Number(h.acct.stake_lock_mult || 1);
    const tier = STAKE_LOCKS.TIERS.find((t: DomainValue) => Number(t.mult) === curMult)
      || STAKE_LOCKS.TIERS[STAKE_LOCKS.TIERS.length - 1];
    const fullMs = Number(tier.days) * 86400000;
    const curUntilMs = new Date(h.acct.stake_lock_until).getTime();
    const remMs = Math.max(0, curUntilMs - now);
    const totalStaked = prevStaked + a;
    const weightedRemMs = totalStaked > 0
      ? Math.ceil((prevStaked * remMs + a * fullMs) / totalStaked)
      : fullMs;
    const nextUntil = new Date(now + Math.max(remMs, weightedRemMs));
    await client.query('UPDATE account_persistent SET stake_lock_until=$2 WHERE account_id=$1', [ch.account_id, nextUntil]);
    h.acct.stake_lock_until = nextUntil;
    lockSeconds = Math.ceil((nextUntil.getTime() - now) / 1000);
  }
  return { ok: true, staked: a, ...(lockSeconds !== undefined ? { lockSeconds } : {}) }; // internal move, no faucet/sink
}
// ═══ THE COMMITMENT (NetNet rec A, 2026-08-21) — lock the staked balance for a published window.
export async function lockStake(ch: CharacterRecord, tierId: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertStakeActor(ch);
  const tier = STAKE_LOCKS.TIERS.find((t: DomainValue) => t.id === tierId);
  if (!tier) throw new GameError('bad_tier', 'No such commitment. The windows are: '
    + STAKE_LOCKS.TIERS.map((t: DomainValue) => `${t.id} (${t.days}d, ×${t.mult})`).join(', ') + '.');
  const staked = Number(h.acct.staked || 0);
  if (!(staked > 0)) throw new GameError('none', 'Nothing staked — stake $OMR first, then give your word on it.');
  if (staked < 1) throw new GameError('min', 'Stake at least 1 $OMR before locking a commitment.');
  const now = Date.now();
  const until = new Date(now + tier.days * 86400000);
  if (stakeLockActive(h.acct, now)) {
    const curUntil = new Date(h.acct.stake_lock_until).getTime();
    const curMult = Number(h.acct.stake_lock_mult || 1);
    if (until.getTime() < curUntil || tier.mult < curMult)
      throw new GameError('committed', 'Your word is already given — a live commitment only ever gets LONGER or STRONGER, never weaker.');
  }
  await client.query('UPDATE account_persistent SET stake_lock_until=$2, stake_lock_mult=$3 WHERE account_id=$1',
    [ch.account_id, until, tier.mult]);
  h.acct.stake_lock_until = until; h.acct.stake_lock_mult = tier.mult;
  return { ok: true, lock: tier.id, lockName: tier.name, mult: tier.mult, days: tier.days,
    lockSeconds: Math.ceil((until.getTime() - now) / 1000),
    staked, effectiveStake: effectiveStake(h.acct, now) };
}
export async function unstake(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  assertStakeActor(ch);
  const staked = Number(h.acct.staked);
  if (staked <= 0) throw new GameError('none', 'Nothing staked.');
  if (staked > 0 && stakeLockActive(h.acct)) {
    const left = Math.ceil((new Date(h.acct.stake_lock_until).getTime() - Date.now()) / 1000);
    const w = left >= 86400 ? `${Math.ceil(left / 86400)}d` : `${Math.ceil(left / 3600)}h`;
    throw new GameError('locked',
      `You gave your word on that stake — it stays put another ${w}. That commitment is what the ladder is paying you for.`,
      { lockSeconds: left });
  }
  const existingUnbonding = Number(h.acct.unbonding || 0);
  const existingUnbondAt = h.acct.unbond_at ? new Date(h.acct.unbond_at).getTime() : 0;
  if (existingUnbonding > 0 && existingUnbondAt > Date.now()) {
    const left = Math.ceil((existingUnbondAt - Date.now()) / 1000);
    throw new GameError('unbonding_active',
      `You already have ${existingUnbonding} $OMR unbonding — wait ${coolWait(left)} for it to clear before starting another unstake.`,
      { unbonding: existingUnbonding, unbondSeconds: left });
  }
  const totalUnbonding = exactDecimalAdd(h.acct.unbonding || 0, h.acct.staked);
  h.acct.unbonding = totalUnbonding;
  h.acct.unbond_at = new Date(Date.now() + CONSTANTS.UNSTAKE_CD_MS);
  h.acct.staked = 0;
  return { ok: true, unbonding: Number(totalUnbonding), newlyUnbonded: staked, unbondSeconds: Math.ceil(CONSTANTS.UNSTAKE_CD_MS / 1000),
    rewards: 0, stillPending: 0 };
}
export async function claimRewards(..._rest: DomainValue[]) {
  throw new GameError('retired',
    'Staking pays the FAMILIES, not the man — standing earns it into the family reserve. Your principal is untouched and comes back whole.');
}

// ═══════════════════ THE ARMORY (§5.2) ═══════════════════
export async function buyGun(ch: CharacterRecord, gunId: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertStreetActor(ch, { hospCode: 'hosp', msgs: {
    jailed: 'No buying firearms from lockup.',
    hosp: 'No buying firearms from a hospital bed.',
    safe: 'Surface from the safehouse before buying firearms.',
    witpro: 'No buying firearms under witness protection.',
  } });
  const g = GUNS.find((x: DomainValue) => x.id === gunId);
  if (!g) throw new GameError('bad_gun', 'No such piece.');
  if (h.owned.guns.includes(gunId)) throw new GameError('owned', 'You already own that piece.');
  const price = Math.floor(g.cash * npcMult(h, 'armorer', 1, UNDERWORLD.FX.GUN_MULT));
  if (Number(ch.cash) < price) throw new GameError('cash', 'The dealer doesn\'t extend credit.');
  if ((Number(ch.cb) || 0) < g.crates) throw new GameError('cb', `The dealer wants ${g.crates} crates on top of the cash.`);
  ch.cash = Number(ch.cash) - price;
  ch.cb = Number(ch.cb) - g.crates;
  await client.query('INSERT INTO character_guns (character_id, gun_id) VALUES ($1,$2)', [ch.id, gunId]);
  h.owned.guns.push(gunId);
  if (!ch.gun) ch.gun = gunId; // first iron auto-equips (v24)
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -price, reason: `gun:buy:${gunId}` });
  await h.ledger(client, { characterId: ch.id, currency: 'cb', amount: -g.crates, reason: `gun:buy:${gunId}` });
  await bumpStanding(client, h, ch, 'armorer', 3, { action: 'gun' }); // Bella remembers a customer
  await logCollect(client, ch.account_id, 'guns', gunId); // THE COLLECTION
  return { ok: true, gun: gunId, price, crates: g.crates, equipped: ch.gun === gunId };
}

export function equipGun(ch: CharacterRecord, gunId: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertStreetActor(ch, { hospCode: 'hosp', msgs: {
    jailed: 'No swapping firearms from lockup.',
    hosp: 'No swapping firearms from a hospital bed.',
    safe: 'Surface from the safehouse before swapping firearms.',
    witpro: 'No swapping firearms under witness protection.',
  } });
  if (gunId && !h.owned.guns.includes(gunId)) throw new GameError('none', "You don't own that piece.");
  ch.gun = gunId || null;
  return { ok: true, gun: ch.gun };
}

export async function buyVest(ch: CharacterRecord, vestId: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertStreetActor(ch, { hospCode: 'hosp', msgs: {
    jailed: 'No fitting armor from lockup.',
    hosp: 'No fitting armor from a hospital bed.',
    safe: 'Surface from the safehouse before fitting armor.',
    witpro: 'No fitting armor under witness protection.',
  } });
  const v: DomainValue = VESTS.find((x: DomainValue) => x.id === vestId);
  if (!v) throw new GameError('bad_vest', 'No such vest.');
  if (ch.vest === vestId) throw new GameError('worn', "You're already wearing it.");
  if (v.lvl && levelOf(Number(ch.respect)) < v.lvl) throw new GameError('level', `Need level ${v.lvl} to fit ${art(v.name)}.`);
  if ((v.cash || 0) > 0 && !(v.omr > 0)) {
    const crates = Number(v.crates || 0);
    if (Number(ch.cash) < v.cash) throw new GameError('cash', `${art(v.name, 'The')} runs ${usd(v.cash)} in pocket cash.`);
    if (crates > 0 && (Number(ch.cb) || 0) < crates) throw new GameError('cb', `The tailor needs ${crates} crates of lining material on top of ${usd(v.cash)}.`);
    ch.cash = Number(ch.cash) - v.cash;
    ch.cb = Number(ch.cb || 0) - crates;
    ch.vest = vestId;
    await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -v.cash, reason: 'craft:vest' });
    if (crates > 0) await h.ledger(client, { characterId: ch.id, currency: 'cb', amount: -crates, reason: 'craft:vest' });
    return { ok: true, vest: vestId, name: v.name, mult: v.mult, omr: 0, cash: v.cash, crates };
  }
  if (!exactDecimalGte(h.acct.omr, v.omr)) throw new GameError('omr', `${art(v.name, 'The')} runs ${v.omr} $OMR.`);
  h.acct.omr = exactDecimalSub(h.acct.omr, v.omr);
  ch.vest = vestId;
  await h.ledger(client, { accountId: h.accountId, currency: 'omr', amount: -v.omr, reason: `vest:${vestId}` });
  return { ok: true, vest: vestId, name: v.name, mult: v.mult, omr: v.omr };
}

export async function buyAmmo(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  assertStreetActor(ch, { hospCode: 'hosp', msgs: {
    jailed: 'No buying ammunition from lockup.',
    hosp: 'No buying ammunition from a hospital bed.',
    safe: 'Surface from the safehouse before buying ammunition.',
    witpro: 'No buying ammunition under witness protection.',
  } });
  const hasGunCurator = Boolean(h.owned?.curator100?.has?.('guns'));
  const cost = hasGunCurator ? Math.floor(2000 * 0.95) : 2000;
  if (Number(ch.cash) < cost) throw new GameError('cash', `A box of 50 rounds runs ${usd(cost)}.`);
  ch.cash = Number(ch.cash) - cost;
  ch.ammo = Number(ch.ammo) + 50;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -cost, reason: 'ammo:buy' });
  await h.ledger(client, { characterId: ch.id, currency: 'ammo', amount: 50, reason: 'ammo:buy' });
  await bumpStanding(client, h, ch, 'armorer', 1, { action: 'ammo' });
  return { ok: true, op: 'ammo', rolled: 50, ammo: Number(ch.ammo), cost };
}

// ═══════════════════ NFT GEAR MINT (§5.4) ═══════════════════
export async function mintGear(ch: CharacterRecord, gearId: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertStreetActor(ch, { hospCode: 'hosp', msgs: {
    jailed: 'No minting gear from lockup.',
    hosp: 'No minting gear from a hospital bed.',
    safe: 'Surface from the safehouse before minting gear.',
    witpro: 'No minting gear under witness protection.',
  } });
  const g = gearOf(gearId);
  if (!g) throw new GameError('bad_gear', 'No such gear.');
  if (h.owned.gear.includes(gearId)) throw new GameError('owned', 'You already hold that piece.');
  if ((h.owned.gearOnchain || []).includes(gearId)) throw new GameError('extracted', 'You took that piece on-chain — it left play, and the slot went with it.');
  const existingGear = (await client.query('SELECT listed FROM account_gear WHERE account_id=$1 AND gear_id=$2', [h.accountId, gearId])).rows[0];
  if (existingGear) throw new GameError(existingGear.listed ? 'listed' : 'owned', 'You already hold that piece.');
  if (!exactDecimalGte(h.acct.omr, g.price)) throw new GameError('omr', `That mints for ${g.price} $OMR.`);
  h.acct.omr = exactDecimalSub(h.acct.omr, g.price);
  await client.query('INSERT INTO account_gear (account_id, gear_id) VALUES ($1,$2)', [h.accountId, gearId]);
  h.owned.gear.push(gearId);
  h.owned.equippedGear = activeGearOf(h.owned.gear, ch.gear_loadout, 3);
  await h.ledger(client, { accountId: h.accountId, currency: 'omr', amount: -g.price, reason: `gear:mint:${gearId}` });
  await logCollect(client, h.accountId, 'gear', gearId);
  return { ok: true, gear: gearId, stat: g.stat, boost: g.boost };
}

export async function setGearLoadout(ch: CharacterRecord, body: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertStreetActor(ch, { hospCode: 'hosp', msgs: {
    jailed: 'No swapping gear loadouts from lockup.',
    hosp: 'No swapping gear loadouts from a hospital bed.',
    safe: 'Surface from the safehouse before swapping gear loadouts.',
    witpro: 'No swapping gear loadouts under witness protection.',
  } });
  const raw = Array.isArray(body) ? body : (body?.gearIds !== undefined ? body.gearIds : body?.loadout);
  if (raw === null || body?.auto === true) {
    await client.query('UPDATE characters SET gear_loadout=NULL WHERE id=$1', [ch.id]);
    ch.gear_loadout = null;
    h.owned.equippedGear = activeGearOf(h.owned.gear, null, 3);
    return { ok: true, op: 'gear_loadout', loadout: h.owned.equippedGear, gearSlots: 3 };
  }
  if (!Array.isArray(raw)) {
    throw new GameError('bad_request', 'Provide gearIds as an array of 0 to 3 owned gear IDs.');
  }
  if (raw.length > 3) {
    throw new GameError('loadout_cap', 'You can equip at most 3 gear pieces at once.');
  }
  const listedRows = (await client.query('SELECT gear_id FROM account_gear WHERE account_id=$1 AND listed', [h.accountId])).rows;
  const listedSet = new Set(listedRows.map((r: DomainValue) => String(r.gear_id)));
  const clean: string[] = [];
  for (const item of raw) {
    const id = String(item || '').trim();
    if (!id || !gearOf(id)) throw new GameError('bad_gear', 'No such gear piece.');
    if (listedSet.has(id) || !h.owned.gear.includes(id)) throw new GameError('none', "You don't hold that gear piece in play.");
    if (clean.includes(id)) throw new GameError('duplicate_gear', 'Each gear piece can occupy only one loadout slot.');
    clean.push(id);
  }
  const serialized = JSON.stringify(clean);
  await client.query('UPDATE characters SET gear_loadout=$2 WHERE id=$1', [ch.id, serialized]);
  ch.gear_loadout = serialized;
  h.owned.equippedGear = activeGearOf(h.owned.gear, serialized, 3);
  return { ok: true, op: 'gear_loadout', loadout: h.owned.equippedGear, gearSlots: 3 };
}

function parsePresetSlot(raw: unknown): LoadoutPresetSlot {
  const s = String(raw || '').trim().toLowerCase();
  if ((LOADOUT_PRESET_SLOTS as readonly string[]).includes(s)) return s as LoadoutPresetSlot;
  throw new GameError('bad_slot', "Preset slot must be 'grind' or 'war'.");
}

export async function saveLoadoutPreset(ch: CharacterRecord, slotRaw: unknown, client: PoolClientLike, h: ActionContext) {
  assertStreetActor(ch, { hospCode: 'hosp', msgs: {
    jailed: 'No saving kits from lockup.',
    hosp: 'No saving kits from a hospital bed.',
    safe: 'Surface from the safehouse before saving kits.',
    witpro: 'No saving kits under witness protection.',
  } });
  const slot = parsePresetSlot(slotRaw);
  const currentHot = (await client.query(
    `SELECT id FROM character_hot_loot
      WHERE character_id=$1 AND equipped AND NOT consumed AND NOT listed
        AND (expires_at IS NULL OR expires_at > now())
      ORDER BY obtained_at ASC`,
    [ch.id],
  )).rows as Array<{ id: string }>;
  const gearIds = activeGearOf(h.owned.gear || [], ch.gear_loadout, 3);
  const preset: LoadoutPreset = {
    gun: ch.gun ? String(ch.gun) : null,
    gearIds: [...gearIds],
    hotLootIds: currentHot.map((r) => String(r.id)),
    savedAt: new Date().toISOString(),
  };
  const presets = parseLoadoutPresets(ch.loadout_presets);
  presets[slot] = preset;
  const serialized = JSON.stringify(presets);
  await client.query('UPDATE characters SET loadout_presets=$2 WHERE id=$1', [ch.id, serialized]);
  ch.loadout_presets = serialized;
  return { ok: true, op: 'loadout_preset', action: 'saved', slot, preset, presets };
}

export async function applyLoadoutPreset(ch: CharacterRecord, slotRaw: unknown, client: PoolClientLike, h: ActionContext) {
  assertStreetActor(ch, { hospCode: 'hosp', msgs: {
    jailed: 'No swapping kits from lockup.',
    hosp: 'No swapping kits from a hospital bed.',
    safe: 'Surface from the safehouse before swapping kits.',
    witpro: 'No swapping kits under witness protection.',
  } });
  const slot = parsePresetSlot(slotRaw);
  const presets = parseLoadoutPresets(ch.loadout_presets);
  const preset = presets[slot];
  if (!preset) throw new GameError('no_preset', `No ${slot} kit saved yet — save your current loadout first.`);

  const skipped: { gun?: string; gearIds: string[]; hotLootIds: string[] } = { gearIds: [], hotLootIds: [] };

  // 1. Gun
  if (preset.gun === null) {
    ch.gun = null;
  } else {
    const ownedGuns = Array.isArray(h.owned.guns) ? h.owned.guns : [];
    const listedGun = (await client.query(
      "SELECT 1 FROM market_listings WHERE seller_character=$1 AND status='live' AND kind='gun' AND gun_id=$2 LIMIT 1",
      [ch.id, preset.gun],
    )).rows[0];
    if (ownedGuns.includes(preset.gun) && !listedGun && gunObjOf(preset.gun)) {
      ch.gun = preset.gun;
    } else {
      skipped.gun = preset.gun;
    }
  }

  // 2. Permanent Gear (max 3)
  const listedGearRows = (await client.query('SELECT gear_id FROM account_gear WHERE account_id=$1 AND listed', [h.accountId])).rows;
  const listedGearSet = new Set(listedGearRows.map((r: DomainValue) => String(r.gear_id)));
  const appliedGear: string[] = [];
  for (const gid of preset.gearIds.slice(0, 3)) {
    if (gearOf(gid) && (h.owned.gear || []).includes(gid) && !listedGearSet.has(gid) && !appliedGear.includes(gid)) {
      appliedGear.push(gid);
    } else {
      skipped.gearIds.push(gid);
    }
  }
  const gearSerialized = JSON.stringify(appliedGear);
  await client.query('UPDATE characters SET gear_loadout=$2 WHERE id=$1', [ch.id, gearSerialized]);
  ch.gear_loadout = gearSerialized;
  h.owned.equippedGear = activeGearOf(h.owned.gear || [], gearSerialized, 3);

  // 3. Hot Loot Gear (up to hotLootSlotsOf(lvl))
  const lvl = levelOf(Number(ch.respect || 0));
  const maxHotSlots = hotLootSlotsOf(lvl);
  await client.query('UPDATE character_hot_loot SET equipped=false WHERE character_id=$1 AND equipped', [ch.id]);
  const appliedHot: string[] = [];
  if (preset.hotLootIds.length > 0 && maxHotSlots > 0) {
    const candRows = (await client.query(
      `SELECT id, item_id, tier, kind, listed FROM character_hot_loot
        WHERE character_id=$1 AND id = ANY($2::text[]) AND NOT consumed
          AND (expires_at IS NULL OR expires_at > now())
        FOR UPDATE`,
      [ch.id, preset.hotLootIds],
    )).rows as Array<{ id: string; item_id: string; tier: string; kind: string; listed: boolean }>;
    const byId = new Map(candRows.map((r) => [String(r.id), r]));
    for (const hlId of preset.hotLootIds) {
      if (appliedHot.length >= maxHotSlots) { skipped.hotLootIds.push(hlId); continue; }
      const row = byId.get(hlId);
      if (!row || row.listed || row.kind !== 'gear') { skipped.hotLootIds.push(hlId); continue; }
      const def = hotLootItemOf(row.item_id);
      const reqLvl = Math.max(Number(def?.minLvl || 1), Number(hotLootTierOf(row.tier).minLvl || 1));
      if (lvl < reqLvl) { skipped.hotLootIds.push(hlId); continue; }
      await client.query('UPDATE character_hot_loot SET equipped=true WHERE id=$1', [row.id]);
      appliedHot.push(row.id);
    }
  }
  const freshHot = (await client.query(
    `SELECT * FROM character_hot_loot
      WHERE character_id=$1 AND equipped AND NOT consumed AND (expires_at IS NULL OR expires_at > now())
      ORDER BY obtained_at ASC`,
    [ch.id],
  )).rows;
  h.owned.hotLootEquipped = freshHot;
  h.owned.hotLootFx = aggregateHotLootFx(freshHot, h.owned.tactical);

  return {
    ok: true,
    op: 'loadout_preset',
    action: 'applied',
    slot,
    gun: ch.gun || null,
    gearIds: h.owned.equippedGear,
    hotLootIds: appliedHot,
    skipped,
  };
}

const SALVAGE_GEAR_IDS = Object.freeze(['hshoe', 'loupe', 'blade']);
const SALVAGE_GEAR_CASH = 15000;

export async function craftSalvageGear(ch: CharacterRecord, gearId: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertStreetActor(ch, { hospCode: 'hosp', msgs: {
    jailed: 'No forging gear from lockup.',
    hosp: 'No forging gear from a hospital bed.',
    safe: 'Surface from the safehouse before forging gear.',
    witpro: 'No forging gear under witness protection.',
  } });
  const id = String(typeof gearId === 'object' && gearId !== null ? (gearId.gearId ?? gearId.id ?? '') : (gearId ?? '')).trim();
  if (!SALVAGE_GEAR_IDS.includes(id)) {
    throw new GameError('bad_gear', 'Only starter salvage gear (hshoe, loupe, blade) can be forged from scrap.');
  }
  const g = gearOf(id);
  if (!g) throw new GameError('bad_gear', 'No such gear.');
  if (h.owned.gear.includes(id)) throw new GameError('owned', 'You already hold that piece.');
  if ((h.owned.gearOnchain || []).includes(id)) {
    throw new GameError('extracted', 'You took that piece on-chain — it left play, and the slot went with it.');
  }
  const existing = (await client.query('SELECT 1 FROM account_gear WHERE account_id=$1 AND gear_id=$2', [h.accountId, id])).rows[0];
  if (existing) throw new GameError('owned', 'You already hold that piece.');
  if (Number(ch.cash) < SALVAGE_GEAR_CASH) {
    throw new GameError('cash', `Forging ${g.name} costs ${usd(SALVAGE_GEAR_CASH)} plus scrap materials.`);
  }
  const owner: OwnerRef = { scope: 'account', id: String(h.accountId || ch.account_id) };
  await consumeSteelMaterial(client, owner, 'mat:scrap_steel', 2);
  await consumeMaterial(client, owner, 'mat:salvage_parts', 1);
  ch.cash = Number(ch.cash) - SALVAGE_GEAR_CASH;
  await takeHouse(client, SALVAGE_GEAR_CASH);
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -SALVAGE_GEAR_CASH, reason: 'craft:gear' });
  await client.query('INSERT INTO account_gear (account_id, gear_id) VALUES ($1,$2)', [h.accountId, id]);
  h.owned.gear.push(id);
  h.owned.equippedGear = activeGearOf(h.owned.gear, ch.gear_loadout, 3);
  await logCollect(client, h.accountId, 'gear', id);
  await bumpMastery(client, h, ch, 'craft', 'craft_gear');
  let materialSaved: string | null = null;
  if (hasMasteryUnlock(h.owned, 'craft', 20)) {
    const saveP = process.env.CRAFT_SAVE_P != null
      ? Number(process.env.CRAFT_SAVE_P)
      : (hasTriadSynergy({ muscle: effectiveStat(ch, 'muscle', h.owned), cunning: effectiveStat(ch, 'cunning', h.owned), speed: effectiveStat(ch, 'speed', h.owned) }, h.owned, 'swiss_watchmaker') ? 0.35 : 0.20);
    if (Math.random() < saveP) {
      await grantMaterial(client, owner, 'mat:scrap_steel', 1);
      materialSaved = 'mat:scrap_steel';
    }
  }
  await h.bumpDaily(client, ch.id, 'craft');
  return {
    ok: true,
    op: 'gear_craft_salvage',
    gear: id,
    name: g.name,
    stat: g.stat,
    boost: g.boost,
    cost: SALVAGE_GEAR_CASH,
    ...(materialSaved ? { materialSaved } : {}),
    loadout: h.owned.equippedGear,
  };
}

export async function applyChassisArmorKit(ch: CharacterRecord, carId: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertStreetActor(ch);
  const targetId = String(typeof carId === 'object' && carId !== null ? (carId.carId ?? carId.id ?? '') : (carId ?? '')).trim();
  await assertCarNotInActiveConvoy(client, targetId);
  const car = findCar(h, targetId);
  const prevDmg = Number(car.dmg || 0);
  if (prevDmg <= 0) throw new GameError('clean', 'Not a scratch on it.');
  const accountId = String(h.accountId || ch.account_id);
  const kitRow = (await client.query(
    `SELECT id, owner_scope, owner_id FROM item_instances
      WHERE template_id = 'item:chassis_armor_kit'
        AND state = 'active'
        AND definition_hash IS NULL
        AND ((owner_scope = 'account' AND owner_id = $1)
          OR (owner_scope = 'character' AND owner_id = $2))
      ORDER BY created_at ASC, id ASC
      LIMIT 1 FOR UPDATE`,
    [accountId, ch.id],
  )).rows[0];
  if (kitRow) {
    await client.query(
      `UPDATE item_instances SET state='consumed', consumed_at=now(), updated_at=now() WHERE id=$1 AND state='active'`,
      [kitRow.id],
    );
    await recordConsumedItemAudit(
      client,
      { id: String(kitRow.id), templateId: 'item:chassis_armor_kit', ownerScope: String(kitRow.owner_scope), ownerId: String(kitRow.owner_id) },
      'garage_armor_kit',
    );
  } else {
    const owner: OwnerRef = { scope: 'account', id: accountId };
    await consumeSteelMaterial(client, owner, 'mat:scrap_steel', 2);
    await consumeMaterial(client, owner, 'mat:salvage_parts', 1);
  }
  await client.query('UPDATE cars SET dmg=0 WHERE id=$1', [car.id]);
  car.dmg = 0;
  await bumpMastery(client, h, ch, 'craft', 'armor_kit');
  return {
    ok: true,
    op: 'garage_armor_kit',
    carId: car.id,
    previousDamage: prevDmg,
    dmg: 0,
    usedKit: Boolean(kitRow),
  };
}
