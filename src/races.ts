import type { ActionContext, CharacterRecord, DbPool, DomainValue, OwnedState, PoolClientLike } from './types.ts';
// STREET RACES (omerta-street-races-design) — the deep 60-car catalog becomes a competitive loop.
import crypto from 'node:crypto';
import { recordEventResult } from './events.ts';
import { GameError, bus, effectiveStat, ledger, notify, rngLog, bumpDaily, bumpMastery, masteryFx, gainRespect } from './game.ts';
import { CONSTANTS, RACES, POPULATION, REGIMEN, raceTierOf, raceRankOf, carOf, carPower, carVal, levelOf, disciplineLvlOf, statPerksOf, jailed, hospitalized, safeHoused, witproActive, usd, coolLeft, coolWait, bloodlineDoctrineOf, hasMasteryUnlock, hasTriadSynergy, ladderFx } from './rules.ts';
import { logCarCollect } from './collection.ts';
import { ensureWeeklyBulletinSnapshot } from './bulletin.ts';
import { rollActivityHotLoot } from './hotloot.ts';
import { estateBonusesOf } from './estate.ts';
import { wearItemDurability } from './items.ts';
import { districtSpeakeasySportBonus } from './speakeasy.ts';
import { assertNotColludingPair } from './casino.ts';
import { recordDeedBenefitEligibility } from './deedbenefits.ts';
import { sleepWindowActive } from './social/shared.ts';

const rand = (a: DomainValue, b: DomainValue) => a + Math.floor(Math.random() * (b - a + 1));
const raceCdMs = () => (process.env.RACE_CD_MS != null ? Number(process.env.RACE_CD_MS) : RACES.CD_MS); // TEST-ONLY knob (SEARCH_MS precedent)
const bumpWheel = async (client: PoolClientLike, accountId: DomainValue) => {
  await ensureWeeklyBulletinSnapshot(client, accountId, 'race_wins');
  return client.query('UPDATE account_persistent SET race_wins = race_wins + 1 WHERE account_id=$1', [accountId]);
};
const raceable = (h: ActionContext, carId: DomainValue) => {
  const car = h.owned.cars.find((c: DomainValue) => c.id === carId);
  if (!car) throw new GameError('no_car', 'No such car in your garage.');
  if (car.listed) throw new GameError('unavailable', "It's on the block — pull the listing to race it.");
  if (car.pledged) throw new GameError('unavailable', "It's pledged as collateral — square the loan first.");
  return car;
};
const handlingAdd = (owned: OwnedState) => (disciplineLvlOf(Number(owned?.disciplines?.handling || 0)) - 1) * REGIMEN.HANDLING_ADD;

async function driverAndPatinaBonus(client: PoolClientLike, accountId: DomainValue, characterId: DomainValue, carId: DomainValue = null) {
  if (!accountId) return { bonus: 0, isHeirloom: false };
  const ap = (await client.query('SELECT bloodline_doctrine FROM account_persistent WHERE account_id=$1', [accountId])).rows[0];
  const doc = bloodlineDoctrineOf(ap?.bloodline_doctrine);
  const driverBonus = doc?.id === 'driver' ? Number(doc.speedBonus || 6) : 0;
  const hl = (await client.query(
    'SELECT heirloom_car_id, generations_held FROM dynasty_heirlooms WHERE account_id=$1',
    [accountId],
  )).rows[0];
  let patinaBonus = 0;
  let isHeirloom = false;
  if (hl?.heirloom_car_id) {
    if (carId != null) {
      if (String(hl.heirloom_car_id) === String(carId)) {
        const owns = characterId
          ? (await client.query(
            'SELECT 1 FROM cars WHERE id=$1 AND character_id=$2 AND NOT minted_onchain',
            [hl.heirloom_car_id, characterId],
          )).rows[0]
          : true;
        isHeirloom = Boolean(owns);
      }
    } else if (characterId) {
      const owns = (await client.query(
        'SELECT 1 FROM cars WHERE id=$1 AND character_id=$2 AND NOT minted_onchain',
        [hl.heirloom_car_id, characterId],
      )).rows[0];
      isHeirloom = Boolean(owns);
    }
    if (isHeirloom) {
      const gens = Math.min(5, Math.max(0, Number(hl.generations_held || 0)));
      patinaBonus = 1.5 * gens;
    }
  }
  return { bonus: driverBonus + patinaBonus, isHeirloom };
}

function parseStrictInt(raw: unknown, code: string, msg: string): number {
  if (typeof raw === 'number') {
    if (Number.isSafeInteger(raw)) return raw;
    throw new GameError(code, msg);
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (/^[+-]?\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isSafeInteger(n)) return n;
    }
  }
  throw new GameError(code, msg);
}

export async function isCarOnActiveConvoy(client: PoolClientLike, carId: unknown): Promise<boolean> {
  const inConvoy = (await client.query(
    "SELECT 1 FROM convoy_contracts cc JOIN convoys c ON c.id = cc.convoy_id WHERE cc.lead_car_id=$1 AND c.status IN ('loading','transit') LIMIT 1",
    [carId],
  )).rows[0];
  return Boolean(inConvoy);
}

export async function assertNotConvoyLeadCar(client: PoolClientLike, carId: unknown): Promise<void> {
  if (await isCarOnActiveConvoy(client, carId)) {
    throw new GameError('convoy_locked', 'That car is running lead escort on an active convoy — collect or cancel it first.');
  }
}

export async function isCarInOpenGrandPrix(client: PoolClientLike, carId: unknown): Promise<boolean> {
  const st = (await client.query('SELECT current FROM grand_prix_state WHERE id=1')).rows[0];
  if (!st?.current) return false;
  const g = (await client.query("SELECT id FROM grand_prix WHERE id=$1 AND status='open'", [st.current])).rows[0];
  if (!g) return false;
  return Boolean((await client.query('SELECT 1 FROM telemetry WHERE id=$1', [`gp_car:${g.id}:${carId}`])).rows[0]);
}

async function assertCarRaceable(client: PoolClientLike, h: ActionContext, carId: DomainValue) {
  const car = raceable(h, carId);
  await assertNotConvoyLeadCar(client, car.id);
  if (await isCarInOpenGrandPrix(client, car.id)) {
    throw new GameError('unavailable', 'That car is entered in the open Grand Prix — wait until the race settles.');
  }
  return car;
}

async function logHeirloomWin(client: PoolClientLike, accountId: DomainValue, isHeirloom: boolean) {
  if (!accountId || !isHeirloom) return;
  await client.query('UPDATE dynasty_heirlooms SET wins_logged = wins_logged + 1 WHERE account_id=$1', [accountId]);
}
async function spendNos(client: PoolClientLike, car: DomainValue, use: DomainValue) {
  if (use !== true || Number(car.nos || 0) <= 0) return 0;
  const nn = Number(car.nos) - 1;
  await client.query('UPDATE cars SET nos=$2 WHERE id=$1', [car.id, nn]);
  car.nos = nn;
  return RACES.NOS_POWER;
}

export async function raceNpc(ch: CharacterRecord, carId: DomainValue, tierId: DomainValue, useNos: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No racing from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're in no shape to drive — see the Doc.");
  if (safeHoused(ch)) throw new GameError('safe', "You're supposed to be off the street. Come out first.");
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — keep your head down.");
  const lvl = levelOf(Number(ch.respect));
  if (lvl < RACES.MIN_LEVEL) throw new GameError('level', `Racing takes level ${RACES.MIN_LEVEL}.`);
  const tier = raceTierOf(tierId);
  if (!tier) throw new GameError('bad_tier', 'No such race on the card.');
  if (lvl < tier.minLvl) throw new GameError('tier_level', `${tier.name} runs at level ${tier.minLvl}.`);
  const now = new Date();
  const rideCool = coolLeft(ch.race_at, now.getTime());
  if (rideCool) throw new GameError('cooldown', `Your ride needs ${coolWait(rideCool)} to cool down before the next run.`, { cooldownSeconds: rideCool });
  const car = await assertCarRaceable(client, h, carId);
  if (Number(ch.cash) < tier.fee) throw new GameError('cash', `The buy-in is ${usd(tier.fee)}.`);
  ch.cash = Number(ch.cash) - tier.fee;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -tier.fee, reason: 'race:fee' });
  await client.query('UPDATE characters SET race_at=$2 WHERE id=$1', [ch.id, new Date(now.getTime() + raceCdMs())]);
  const nos = await spendNos(client, car, useNos); // step 2 — one-race nitrous bump (consumed win/lose)
  const estate = ch.account_id ? await estateBonusesOf(client, String(ch.account_id)) : null;
  const showGarageMult = estate ? Math.max(1, Number(estate.racePowerMult || 1)) : 1;
  const tunerUsed = ch.account_id
    ? (await wearItemDurability(client, { scope: 'account', id: String(ch.account_id) }, 'item:tuner_rig', 20)).worn
      || (await wearItemDurability(client, { scope: 'character', id: String(ch.id) }, 'item:tuner_rig', 20)).worn
    : false;
  const tunerBonus = tunerUsed ? 8 : 0;
  const houseCorner = await districtSpeakeasySportBonus(client, ch.loc, h.owned?.gangId, ch.id);
  const effStats = {
    muscle: effectiveStat(ch, 'muscle', h.owned),
    cunning: effectiveStat(ch, 'cunning', h.owned),
    speed: effectiveStat(ch, 'speed', h.owned),
  };
  const perks = statPerksOf(effStats.muscle, effStats.cunning, effStats.speed);
  const apexWheelmanMult = hasTriadSynergy(effStats, h.owned, 'apex_wheelman') ? 1.06 : 1;
  const power = Math.round(carPower(car.model_id, car.trim_id, car.tune, ch.speed, car.dmg, car.rarity) * showGarageMult * houseCorner.powerMult * perks.streetRaceMult * apexWheelmanMult);
  const { bonus: extraScore, isHeirloom } = await driverAndPatinaBonus(client, ch.account_id, ch.id, car.id);
  const mine = power + nos + handlingAdd(h.owned) + extraScore + tunerBonus + rand(0, RACES.VARIANCE), field = tier.fieldPower + rand(0, RACES.VARIANCE);
  const win = mine > field;
  await h.rngLog(client, ch.id, `race:npc:${tier.id}`, mine, `${win ? 'win' : 'loss'}${nos ? ' +nos' : ''}${tunerUsed ? ' +tuner' : ''} (${mine} vs ${field})`);
  await bumpMastery(client, h, ch, 'wheels', 'race'); // THE TRADES — seat time, win or lose (the cooldown is the throttle)
  if (win) {
    ch.cash = Number(ch.cash) + tier.purse; // the PURSE — a bounded faucet, only on a win
    await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: tier.purse, reason: 'race:purse' });
    await bumpWheel(client, ch.account_id);
    await logHeirloomWin(client, ch.account_id, isHeirloom);
    const tierIdx = Math.max(0, (RACES.TIERS || []).findIndex((t: DomainValue) => t.id === tier.id));
    const raceRep = Math.min(85, 10 + tierIdx * 10 + Math.floor(lvl / 2));
    gainRespect(h, ch, raceRep);
    if (h.bumpDaily) await h.bumpDaily(client, ch.id, 'race', 1);
    await h.track(client, ch.account_id, 'race', { mode: 'npc', tier: tier.id, win: true, tunerUsed, houseCorner: houseCorner.active });
    bus.emit('streets', { type: 'race_win', by: ch.name, race: tier.name, purse: tier.purse });
    return {
      ok: true, win: true, tier: tier.id, name: tier.name, purse: tier.purse, fee: tier.fee, net: tier.purse - tier.fee,
      power: mine, field, nos: nos > 0, cooldownSeconds: Math.ceil(raceCdMs() / 1000),
      ...(showGarageMult > 1 ? { showGarageMult } : {}),
      ...(tunerUsed ? { tunerRigUsed: true } : {}),
      ...(houseCorner.active ? { houseCorner } : {}),
      ...(perks.streetRaceMult > 1 ? { wheelmanMult: perks.streetRaceMult } : {}),
    };
  }
  const lossDmg = hasMasteryUnlock(h.owned, 'wheels', 30) ? Math.max(1, Math.round(RACES.LOSS_DMG * 0.75)) : RACES.LOSS_DMG;
  const nd = Math.min(100, Number(car.dmg) + lossDmg);
  await client.query('UPDATE cars SET dmg=$2 WHERE id=$1', [car.id, nd]);
  car.dmg = nd;
  await h.track(client, ch.account_id, 'race', { mode: 'npc', tier: tier.id, win: false, tunerUsed, houseCorner: houseCorner.active });
  return {
    ok: true, win: false, tier: tier.id, name: tier.name, fee: tier.fee, net: -tier.fee, dmg: nd,
    power: mine, field, nos: nos > 0, cooldownSeconds: Math.ceil(raceCdMs() / 1000),
    ...(showGarageMult > 1 ? { showGarageMult } : {}),
    ...(tunerUsed ? { tunerRigUsed: true } : {}),
    ...(houseCorner.active ? { houseCorner } : {}),
    ...(perks.streetRaceMult > 1 ? { wheelmanMult: perks.streetRaceMult } : {}),
  };
}

export async function buyNos(ch: CharacterRecord, carId: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No shop time from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're in no shape to hit the shop.");
  if (safeHoused(ch)) throw new GameError('safe', "You're supposed to be off the street. Come out first.");
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — keep your head down.");
  const car = await assertCarRaceable(client, h, carId);
  if (Number(car.nos || 0) >= RACES.NOS_MAX) throw new GameError('maxed', `That car already holds ${RACES.NOS_MAX} charges.`);
  if (Number(ch.cash) < RACES.NOS_COST) throw new GameError('cash', `A nitrous charge costs ${usd(RACES.NOS_COST)}.`);
  ch.cash = Number(ch.cash) - RACES.NOS_COST;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -RACES.NOS_COST, reason: 'race:nos' });
  const nn = Number(car.nos || 0) + 1;
  await client.query('UPDATE cars SET nos=$2 WHERE id=$1', [car.id, nn]); // absolute write (pg-mem-safe)
  car.nos = nn;
  await h.track(client, ch.account_id, 'race', { mode: 'nos', charges: nn });
  return { ok: true, carId: car.id, car: car.model_id, name: carOf(car.model_id)?.name || car.model_id, nos: nn, max: RACES.NOS_MAX, spent: RACES.NOS_COST };
}

export async function tuneCar(ch: CharacterRecord, carId: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No shop time from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're in no shape to hit the shop.");
  if (safeHoused(ch)) throw new GameError('safe', "You're supposed to be off the street. Come out first.");
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — keep your head down.");
  const car = await assertCarRaceable(client, h, carId);
  if (Number(car.tune) >= RACES.TUNE_MAX) throw new GameError('maxed', `That engine is already maxed (${RACES.TUNE_MAX}).`);
  const tuneCost = Math.floor(RACES.TUNE_COST * masteryFx(h, 'wheels'));
  if (Number(ch.cash) < tuneCost) throw new GameError('cash', `A tune costs ${usd(tuneCost)}.`);
  ch.cash = Number(ch.cash) - tuneCost;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -tuneCost, reason: 'race:tune' });
  const nt = Number(car.tune) + 1;
  await client.query('UPDATE cars SET tune=$2 WHERE id=$1', [car.id, nt]);
  car.tune = nt;
  await h.track(client, ch.account_id, 'race', { mode: 'tune', tune: nt });
  return { ok: true, tune: nt, spent: tuneCost, car: car.model_id, name: carOf(car.model_id)?.name || car.model_id, power: carPower(car.model_id, car.trim_id, nt, ch.speed, car.dmg, car.rarity) };
}

export async function listRace(ch: CharacterRecord, carId: DomainValue, limit: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No listing cars from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're in no shape to work the strip.");
  if (safeHoused(ch)) throw new GameError('safe', "You're supposed to be off the street. Come out first.");
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — keep your head down.");
  const car = raceable(h, carId);
  await assertNotConvoyLeadCar(client, car.id);
  if (await isCarInOpenGrandPrix(client, car.id)) {
    throw new GameError('unavailable', 'That car is entered in the open Grand Prix — wait until the race settles.');
  }
  const hl = (await client.query('SELECT heirloom_car_id FROM dynasty_heirlooms WHERE account_id=$1', [ch.account_id])).rows[0];
  if (hl?.heirloom_car_id && String(hl.heirloom_car_id) === String(car.id)) {
    throw new GameError('heirloom', 'That car is locked as your Dynasty Heirloom — unmark it in Dynasty before listing it on the strip.');
  }
  const lim = parseStrictInt(limit, 'limit', `Enter a whole-dollar wager limit (at least ${usd(RACES.WAGER_MIN)}).`);
  if (lim < RACES.WAGER_MIN) throw new GameError('limit', `The floor is ${usd(RACES.WAGER_MIN)}.`);
  const cap = Math.min(lim, RACES.WAGER_MAX);
  await client.query('UPDATE cars SET race_limit=$2 WHERE id=$1', [car.id, cap]);
  car.race_limit = cap;
  if (ch.getaway_car_id && String(ch.getaway_car_id) === String(car.id)) {
    ch.getaway_car_id = null;
    await client.query('UPDATE characters SET getaway_car_id=NULL WHERE id=$1', [ch.id]);
  }
  return { ok: true, carId: car.id, car: car.model_id, name: carOf(car.model_id)?.name || car.model_id, limit: cap, asked: lim };
}
export async function unlistRace(ch: CharacterRecord, carId: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No working the strip from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're in no shape to work the strip.");
  if (safeHoused(ch)) throw new GameError('safe', "You're supposed to be off the street. Come out first.");
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — keep your head down.");
  const car = raceable(h, carId);
  await client.query('UPDATE cars SET race_limit=NULL WHERE id=$1', [car.id]);
  car.race_limit = null;
  return { ok: true, carId: car.id, car: car.model_id, name: carOf(car.model_id)?.name || car.model_id, limit: null };
}

export async function pinkSlipList(ch: CharacterRecord, carId: DomainValue, on: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No pink-slip listings from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're in no shape to work the strip.");
  if (safeHoused(ch)) throw new GameError('safe', "You're supposed to be off the street. Come out first.");
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — keep your head down.");
  const car = raceable(h, carId);
  if (on !== undefined && typeof on !== 'boolean') throw new GameError('invalid_input', 'pinkSlip must be a boolean.');
  const flag = on !== false; // default on; explicit false pulls it
  if (flag) {
    await assertNotConvoyLeadCar(client, car.id);
    if (await isCarInOpenGrandPrix(client, car.id)) {
      throw new GameError('unavailable', 'That car is entered in the open Grand Prix — wait until the race settles.');
    }
    const hl = (await client.query('SELECT heirloom_car_id FROM dynasty_heirlooms WHERE account_id=$1', [ch.account_id])).rows[0];
    if (hl?.heirloom_car_id && String(hl.heirloom_car_id) === String(car.id)) {
      throw new GameError('heirloom', 'That car is locked as your Dynasty Heirloom — unmark it in Dynasty before putting it up for pinks.');
    }
  }
  await client.query('UPDATE cars SET pink_slip=$2 WHERE id=$1', [car.id, flag]);
  car.pink_slip = flag;
  if (flag && ch.getaway_car_id && String(ch.getaway_car_id) === String(car.id)) {
    ch.getaway_car_id = null;
    await client.query('UPDATE characters SET getaway_car_id=NULL WHERE id=$1', [ch.id]);
  }
  return { ok: true, carId: car.id, car: car.model_id, name: carOf(car.model_id)?.name || car.model_id, pinkSlip: flag };
}

function requireCarId(v: DomainValue, code: string, msg: string): string {
  if (typeof v !== 'string' || !v.trim() || v.length > 128) throw new GameError(code, msg);
  return v;
}

export async function raceChallenge(ch: CharacterRecord, opponent: DomainValue, body: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No racing from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're in no shape to drive.");
  if (safeHoused(ch)) throw new GameError('safe', "You're supposed to be off the street. Come out first.");
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — keep your head down.");
  if (levelOf(Number(ch.respect)) < RACES.MIN_LEVEL) throw new GameError('level', `Racing takes level ${RACES.MIN_LEVEL}.`);
  if (opponent.id === ch.id) throw new GameError('self', "You don't race your own garage.");
  if (Boolean(h.acct?.agent_flag) !== Boolean(h.victimAcct?.agent_flag)) {
    throw new GameError('agent_market', 'Human and agent drivers race on separate strips.');
  }
  await assertNotColludingPair(client, ch, opponent as CharacterRecord, h, {
    family: 'No racing family for money.',
    crew: 'No racing crewmates for money.',
    spouse: 'Married spouses cannot wager against each other on the strip.',
  });
  if (jailed(opponent) || hospitalized(opponent) || safeHoused(opponent) || witproActive(opponent))
    throw new GameError('unavailable', "They can't make the start line right now.");
  if (sleepWindowActive(opponent, h.victimAcct))
    throw new GameError('sleeping', "They're off the clock in their home block — wait until they surface.");
  const amt = parseStrictInt(body?.wager, 'wager', 'Enter a whole-dollar wager.');
  if (amt < RACES.WAGER_MIN) throw new GameError('min', `The minimum wager is ${usd(RACES.WAGER_MIN)}.`);
  if (amt > RACES.WAGER_MAX) throw new GameError('max', `The strip caps wagers at ${usd(RACES.WAGER_MAX)}.`);
  const now = new Date();
  const rideCool = coolLeft(ch.race_at, now.getTime());
  if (rideCool) throw new GameError('cooldown', `Your ride needs ${coolWait(rideCool)} to cool down before the next run.`, { cooldownSeconds: rideCool });
  const opponentRideCool = coolLeft(opponent.race_at, now.getTime());
  if (opponentRideCool) throw new GameError('cooldown', `Their ride needs ${coolWait(opponentRideCool)} to cool down before another run.`,
    { cooldownSeconds: opponentRideCool });
  const myCarId = requireCarId(body?.myCar, 'no_car', 'Pick one of your own cars.');
  const theirCarId = requireCarId(body?.theirCar, 'no_opponent_car', "That car isn't in their garage.");
  const [first, second] = [myCarId, theirCarId].sort();
  await client.query('SELECT 1 FROM cars WHERE id=$1 FOR UPDATE', [first]);
  await client.query('SELECT 1 FROM cars WHERE id=$1 FOR UPDATE', [second]);
  const my = (await client.query('SELECT * FROM cars WHERE id=$1', [myCarId])).rows[0];
  const their = (await client.query('SELECT * FROM cars WHERE id=$1', [theirCarId])).rows[0];
  if (!my || my.character_id !== ch.id) throw new GameError('no_car', 'Pick one of your own cars.');
  if (!their || their.character_id !== opponent.id) throw new GameError('no_opponent_car', "That car isn't in their garage.");
  if (my.listed || my.pledged) throw new GameError('unavailable', "Your car is on the block or pledged.");
  if (my.minted_onchain) throw new GameError('extracted', "That one's on-chain — it doesn't race.");
  if (their.listed || their.pledged) throw new GameError('their_unavailable', 'Their car is on the block or pledged.');
  if (their.minted_onchain) throw new GameError('their_extracted', "Their car is on-chain — it doesn't race.");
  if (await isCarInOpenGrandPrix(client, my.id)) {
    throw new GameError('unavailable', 'Your car is entered in the open Grand Prix — wait until the race settles.');
  }
  if (await isCarInOpenGrandPrix(client, their.id)) {
    throw new GameError('their_unavailable', 'Their car is entered in the open Grand Prix — wait until the race settles.');
  }
  await assertNotConvoyLeadCar(client, my.id);
  await assertNotConvoyLeadCar(client, their.id);
  const limit = their.race_limit != null ? Math.floor(Number(their.race_limit)) : 0;
  if (!(limit > 0)) throw new GameError('not_listed', "Their car isn't taking races.");
  if (amt > limit) throw new GameError('limit', `They race that car up to ${usd(limit)}.`);
  if (Number(ch.cash) < amt) throw new GameError('cash', 'Not that much in pocket for the wager.');
  if (Number(opponent.cash) < amt) throw new GameError('their_cash', "They can't cover the wager right now.");
  let mine: DomainValue, theirs: DomainValue;
  const nos = await spendNos(client, my, body?.nos); // step 2 — the challenger may burn one nitrous charge (their own car only; the passive owner's isn't touched without consent)
  const myExtra = await driverAndPatinaBonus(client, ch.account_id, ch.id, my.id);
  const theirExtra = await driverAndPatinaBonus(client, opponent.account_id, opponent.id, their.id);
  const myEstate = ch.account_id ? await estateBonusesOf(client, String(ch.account_id)) : null;
  const theirEstate = opponent.account_id ? await estateBonusesOf(client, String(opponent.account_id)) : null;
  const myWheel = statPerksOf(0, 0, effectiveStat(ch, 'speed', h.owned)).streetRaceMult;
  const theirWheel = statPerksOf(0, 0, effectiveStat(opponent, 'speed', h.victimOwned)).streetRaceMult;
  const mp = Math.round(carPower(my.model_id, my.trim_id, my.tune, ch.speed, my.dmg, my.rarity) * (myEstate?.racePowerMult || 1) * myWheel) + nos + handlingAdd(h.owned) + myExtra.bonus;
  const tp = Math.round(carPower(their.model_id, their.trim_id, their.tune, opponent.speed, their.dmg, their.rarity) * (theirEstate?.racePowerMult || 1) * theirWheel) + handlingAdd(h.victimOwned) + theirExtra.bonus;
  do { mine = mp + rand(0, RACES.VARIANCE); theirs = tp + rand(0, RACES.VARIANCE); } while (mine === theirs);
  const win = mine > theirs;
  const pot = amt * 2;
  const rake = Math.ceil(pot * RACES.RAKE_BPS / 10000);
  const winner = win ? ch : opponent, loser = win ? opponent : ch;
  const winCar = win ? my : their, loseCar = win ? their : my;
  loser.cash = Number(loser.cash) - amt;
  winner.cash = Number(winner.cash) + amt - rake; // their own wager never left; net +wager − rake (casino:pvp)
  await h.ledger(client, { characterId: loser.id, currency: 'cash', amount: -amt, reason: 'race:wager', counterparty: winner.id });
  await h.ledger(client, { characterId: winner.id, currency: 'cash', amount: amt - rake, reason: 'race:wager', counterparty: loser.id });
  await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [Math.floor(rake / 2)]); // half → the buyback, half burns
  const nd = Math.min(100, Number(loseCar.dmg) + RACES.LOSS_DMG);
  await client.query('UPDATE cars SET dmg=$2 WHERE id=$1', [loseCar.id, nd]);
  const cd = new Date(now.getTime() + raceCdMs());
  await client.query('UPDATE characters SET race_at=$2 WHERE id IN ($1,$3)', [ch.id, cd, opponent.id]);
  await bumpMastery(client, h, ch, 'wheels', 'race'); // THE TRADES — the challenger raced (the same cooldown throttles)
  await logHeirloomWin(client, winner.account_id, win ? myExtra.isHeirloom : theirExtra.isHeirloom);
  let hotLootDrop: Record<string, unknown> | null = null;
  if (win && h.bumpDaily) await h.bumpDaily(client, ch.id, 'race', 1);
  if (levelOf(Number(loser.respect)) >= RACES.WHEEL_MIN_LVL) {
    await bumpWheel(client, winner.account_id);
    if (win) {
      const pvpRep = Math.min(120, Math.max(12, Math.round(12 + levelOf(Number(opponent.respect)) * 1.1)));
      gainRespect(h, ch, pvpRep);
      await client.query('SAVEPOINT race_pvp_hl');
      try {
        const hl = await rollActivityHotLoot(client, h, ch, {
          source: 'race_pvp',
          dropChance: 0.25,
          pityDelta: 1,
          isHuman: !h.acct?.agent_flag,
        });
        hotLootDrop = hl.drop;
        await client.query('RELEASE SAVEPOINT race_pvp_hl');
      } catch {
        await client.query('ROLLBACK TO SAVEPOINT race_pvp_hl').catch(() => {});
      }
    }
  }
  await h.rngLog(client, ch.id, `race:pvp:${their.id}`, mine, `${win ? 'win' : 'loss'} $${amt} (${mine} vs ${theirs})`);
  await h.notify(client, opponent.id, 'race_pvp', { from: ch.name, amount: amt, theyWon: !win });
  bus.emit('streets', { type: 'race_pvp', by: ch.name, vs: opponent.name, amount: pot, win });
  await h.track(client, ch.account_id, 'race', { mode: 'pvp', amt, win });
  return { ok: true, game: 'street', win, wager: amt, rake, net: win ? amt - rake : -amt,
    cooldownSeconds: Math.ceil(raceCdMs() / 1000),
    ...(hotLootDrop ? { hotLootDrop } : {}),
    you: { car: my.model_id, score: mine }, them: { car: their.model_id, score: theirs }, winnerCar: winCar.model_id };
}

export async function pinkSlipRace(ch: CharacterRecord, opponent: DomainValue, body: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No racing from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're in no shape to drive.");
  if (safeHoused(ch)) throw new GameError('safe', "You're supposed to be off the street. Come out first.");
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — keep your head down.");
  if (levelOf(Number(ch.respect)) < RACES.MIN_LEVEL) throw new GameError('level', `Racing takes level ${RACES.MIN_LEVEL}.`);
  if (opponent.id === ch.id) throw new GameError('self', "You don't race your own garage.");
  if (Boolean(h.acct?.agent_flag) !== Boolean(h.victimAcct?.agent_flag)) {
    throw new GameError('agent_market', 'Human and agent drivers cannot race cross-cohort for pink slips.');
  }
  await assertNotColludingPair(client, ch, opponent as CharacterRecord, h, {
    family: 'No taking family iron.',
    crew: 'No racing crewmates for pink slips.',
    spouse: 'Married spouses cannot race each other for pink slips.',
  });
  if (jailed(opponent) || hospitalized(opponent) || safeHoused(opponent) || witproActive(opponent))
    throw new GameError('unavailable', "They can't make the start line right now.");
  if (sleepWindowActive(opponent, h.victimAcct))
    throw new GameError('sleeping', "They're off the clock in their home block — wait until they surface.");
  const myGarageCap = CONSTANTS.GARAGE_CAP + ladderFx(h.acct, 'garage');
  if ((h.owned.cars || []).length >= myGarageCap) {
    throw new GameError('full', `Your garage is full (${myGarageCap} cars) — make room before racing for pinks.`);
  }
  const theirGarageCap = CONSTANTS.GARAGE_CAP + ladderFx(h.victimAcct, 'garage');
  if ((h.victimOwned?.cars || []).length >= theirGarageCap) {
    throw new GameError('their_full', `Their garage is full (${theirGarageCap} cars) — they have no room to take your pink slip.`);
  }
  const now = new Date();
  const rideCool = coolLeft(ch.race_at, now.getTime());
  if (rideCool) throw new GameError('cooldown', `Your ride needs ${coolWait(rideCool)} to cool down before the next run.`, { cooldownSeconds: rideCool });
  const opponentRideCool = coolLeft(opponent.race_at, now.getTime());
  if (opponentRideCool) throw new GameError('cooldown', `Their ride needs ${coolWait(opponentRideCool)} to cool down before another run.`,
    { cooldownSeconds: opponentRideCool });
  const myCarId = requireCarId(body?.myCar, 'no_car', 'Pink-slip one of your own cars.');
  const theirCarId = requireCarId(body?.theirCar, 'no_opponent_car', "That car isn't in their garage.");
  const [first, second] = [myCarId, theirCarId].sort();
  await client.query('SELECT 1 FROM cars WHERE id=$1 FOR UPDATE', [first]);
  await client.query('SELECT 1 FROM cars WHERE id=$1 FOR UPDATE', [second]);
  const my = (await client.query('SELECT * FROM cars WHERE id=$1', [myCarId])).rows[0];
  const their = (await client.query('SELECT * FROM cars WHERE id=$1', [theirCarId])).rows[0];
  if (!my || my.character_id !== ch.id) throw new GameError('no_car', 'Pink-slip one of your own cars.');
  if (!their || their.character_id !== opponent.id) throw new GameError('no_opponent_car', "That car isn't in their garage.");
  if (my.listed || my.pledged) throw new GameError('unavailable', "Your car is on the block or pledged — can't put it up for pinks.");
  if (my.minted_onchain) throw new GameError('extracted', "That one's on-chain — the title isn't yours to bet.");
  if (their.listed || their.pledged) throw new GameError('their_unavailable', 'Their car is on the block or pledged.');
  if (their.minted_onchain) throw new GameError('their_extracted', "Their car is on-chain — the title isn't on the table.");
  if (!their.pink_slip) throw new GameError('not_offered', "That car isn't up for pinks.");
  if (await isCarInOpenGrandPrix(client, my.id)) {
    throw new GameError('unavailable', 'Your car is entered in the open Grand Prix — wait until the race settles.');
  }
  if (await isCarInOpenGrandPrix(client, their.id)) {
    throw new GameError('their_unavailable', 'Their car is entered in the open Grand Prix — wait until the race settles.');
  }
  await assertNotConvoyLeadCar(client, my.id);
  await assertNotConvoyLeadCar(client, their.id);
  const myHl = (await client.query('SELECT heirloom_car_id FROM dynasty_heirlooms WHERE account_id=$1', [ch.account_id])).rows[0];
  if (myHl?.heirloom_car_id && String(myHl.heirloom_car_id) === String(my.id)) {
    throw new GameError('heirloom', 'That car is locked as your Dynasty Heirloom — unmark it in Dynasty before racing for pinks.');
  }
  const theirHl = (await client.query('SELECT heirloom_car_id FROM dynasty_heirlooms WHERE account_id=$1', [opponent.account_id])).rows[0];
  if (theirHl?.heirloom_car_id && String(theirHl.heirloom_car_id) === String(their.id)) {
    throw new GameError('heirloom', 'Their car is locked as a Dynasty Heirloom and cannot be raced for pinks.');
  }
  let mine: DomainValue, theirs: DomainValue;
  const nos = await spendNos(client, my, body?.nos); // the challenger may burn one nitrous charge on their own car
  const myExtra = await driverAndPatinaBonus(client, ch.account_id, ch.id, my.id);
  const theirExtra = await driverAndPatinaBonus(client, opponent.account_id, opponent.id, their.id);
  const myEstate = ch.account_id ? await estateBonusesOf(client, String(ch.account_id)) : null;
  const theirEstate = opponent.account_id ? await estateBonusesOf(client, String(opponent.account_id)) : null;
  const myWheel = statPerksOf(0, 0, effectiveStat(ch, 'speed', h.owned)).streetRaceMult;
  const theirWheel = statPerksOf(0, 0, effectiveStat(opponent, 'speed', h.victimOwned)).streetRaceMult;
  const mp = Math.round(carPower(my.model_id, my.trim_id, my.tune, ch.speed, my.dmg, my.rarity) * (myEstate?.racePowerMult || 1) * myWheel) + nos + handlingAdd(h.owned) + myExtra.bonus;
  const tp = Math.round(carPower(their.model_id, their.trim_id, their.tune, opponent.speed, their.dmg, their.rarity) * (theirEstate?.racePowerMult || 1) * theirWheel) + handlingAdd(h.victimOwned) + theirExtra.bonus;
  do { mine = mp + rand(0, RACES.VARIANCE); theirs = tp + rand(0, RACES.VARIANCE); } while (mine === theirs);
  const win = mine > theirs;
  const winner = win ? ch : opponent, loser = win ? opponent : ch;
  const wonCar = win ? their : my, lostBy = loser; // the LOSER's raced car changes hands to the winner
  await client.query('UPDATE cars SET character_id=$2, race_limit=NULL, pink_slip=false, nos=0 WHERE id=$1', [wonCar.id, winner.id]);
  if (String(loser.getaway_car_id || '') === String(wonCar.id)) {
    loser.getaway_car_id = null;
    await client.query('UPDATE characters SET getaway_car_id=NULL WHERE id=$1', [loser.id]);
  }
  await logCarCollect(client, winner.id, wonCar.id); // THE COLLECTION
  if (winner.id === ch.id) { const w = { ...wonCar, character_id: ch.id, race_limit: null, pink_slip: false, nos: 0 }; h.owned.cars.push(w); }
  else h.owned.cars = (h.owned.cars || []).filter((c: DomainValue) => c.id !== wonCar.id);
  const cd = new Date(now.getTime() + raceCdMs());
  await client.query('UPDATE characters SET race_at=$2 WHERE id IN ($1,$3)', [ch.id, cd, opponent.id]);
  let hotLootDrop: Record<string, unknown> | null = null;
  if (win && h.bumpDaily) await h.bumpDaily(client, ch.id, 'race', 1);
  if (levelOf(Number(loser.respect)) >= RACES.WHEEL_MIN_LVL) {
    await bumpWheel(client, winner.account_id);
    if (win) {
      const pinkRep = Math.min(145, Math.max(35, Math.round(35 + levelOf(Number(opponent.respect)) * 1.2)));
      gainRespect(h, ch, pinkRep);
      await client.query('SAVEPOINT race_pink_hl');
      try {
        const hl = await rollActivityHotLoot(client, h, ch, {
          source: 'race_pink',
          dropChance: 0.40,
          pityDelta: 1,
          minTier: 'uncommon',
          isHuman: !h.acct?.agent_flag,
        });
        hotLootDrop = hl.drop;
        await client.query('RELEASE SAVEPOINT race_pink_hl');
      } catch {
        await client.query('ROLLBACK TO SAVEPOINT race_pink_hl').catch(() => {});
      }
    }
  }
  await logHeirloomWin(client, winner.account_id, win ? myExtra.isHeirloom : theirExtra.isHeirloom);
  await bumpMastery(client, h, ch, 'wheels', 'race');
  await h.rngLog(client, ch.id, `race:pink:${their.id}`, mine, `${win ? 'win' : 'loss'}${nos ? ' +nos' : ''} for pinks (${mine} vs ${theirs})`);
  await h.notify(client, opponent.id, 'race_pink', { from: ch.name, theyWon: !win, car: wonCar.model_id, name: carOf(wonCar.model_id)?.name });
  bus.emit('streets', { type: 'race_pink', by: ch.name, vs: opponent.name, win });
  await h.track(client, ch.account_id, 'race', { mode: 'pink', win });
  const slip = { id: wonCar.id, model: wonCar.model_id, name: carOf(wonCar.model_id)?.name || wonCar.model_id };
  return { ok: true, win, forPinks: true, wonCar: win ? slip : null,
    cooldownSeconds: Math.ceil(raceCdMs() / 1000), // stamped on the challenger win or lose (above)
    ...(hotLootDrop ? { hotLootDrop } : {}),
    lostCar: win ? null : slip, you: mine, them: theirs };
}

export async function raceBoard(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  const now = Date.now();
  const cars = (h.owned.cars || []).filter((c: DomainValue) => !c.listed && !c.pledged).map((c: DomainValue) => ({
    id: c.id, model: c.model_id, trim: c.trim_id, dmg: Number(c.dmg), tune: Number(c.tune || 0),
    rarity: String(c.rarity || 'common'),
    power: carPower(c.model_id, c.trim_id, c.tune, ch.speed, c.dmg, c.rarity),
    raceLimit: c.race_limit != null ? Math.floor(Number(c.race_limit)) : null,
    pinkSlip: !!c.pink_slip, nos: Number(c.nos || 0),
  }));
  const viewerIsAgent = Boolean(h.acct?.agent_flag);
  const strip = (await client.query(
    `SELECT c.id, c.model_id, c.trim_id, c.tune, c.dmg, c.rarity, c.race_limit, c.pink_slip, c.character_id, o.name owner, o.speed
       FROM cars c
       JOIN characters o ON o.id = c.character_id AND o.alive
       LEFT JOIN account_persistent ap ON ap.account_id = o.account_id
      WHERE (c.race_limit IS NOT NULL OR c.pink_slip) AND c.character_id <> $1 AND NOT c.listed AND NOT c.pledged AND NOT c.minted_onchain
        AND COALESCE(ap.agent_flag, false) = $2
      ORDER BY c.race_limit DESC NULLS LAST LIMIT 30`, [ch.id, viewerIsAgent])).rows.map((r: DomainValue) => {
    const p = carPower(r.model_id, r.trim_id, r.tune, r.speed, r.dmg, r.rarity);
    return { ownerId: r.character_id, owner: r.owner, carId: r.id, model: r.model_id,
      limit: r.race_limit != null ? Math.floor(Number(r.race_limit)) : null, forPinks: !!r.pink_slip,
      band: p >= 500 ? 'a monster' : p >= 250 ? 'serious iron' : p >= 100 ? 'quick' : 'a runabout' };
  });
  const wins = Number((await client.query('SELECT race_wins FROM account_persistent WHERE account_id=$1', [ch.account_id])).rows[0]?.race_wins || 0);
  const cdLeft = ch.race_at && new Date(ch.race_at).getTime() > now ? Math.ceil((new Date(ch.race_at).getTime() - now) / 1000) : 0;
  const grandPrix = await grandPrixInfo(client, ch);
  return {
    cars, strip,
    tiers: RACES.TIERS.map((t: DomainValue) => ({ id: t.id, name: t.name, minLvl: t.minLvl, fee: t.fee, purse: t.purse, fieldPower: t.fieldPower })),
    tune: { cost: Math.floor(RACES.TUNE_COST * masteryFx(h, 'wheels')), max: RACES.TUNE_MAX },
    wager: { min: RACES.WAGER_MIN, max: RACES.WAGER_MAX },
    nos: { cost: RACES.NOS_COST, max: RACES.NOS_MAX, power: RACES.NOS_POWER },
    grandPrix,
    legend: { wins, rank: raceRankOf(wins).name }, cooldownSeconds: cdLeft,
  };
}

const gpMs = () => Number(process.env.GRAND_PRIX_MS) || RACES.GP.REGISTER_MS; // TEST-ONLY env (SEARCH_MS pattern)

export async function enterGrandPrix(ch: CharacterRecord, carId: unknown, client: PoolClientLike, h: ActionContext, useNos?: boolean) {
  if (jailed(ch)) throw new GameError('jailed', 'No racing from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're in no shape to drive.");
  if (safeHoused(ch)) throw new GameError('safe', "You're supposed to be off the street. Come out first.");
  if (witproActive(ch)) throw new GameError('witpro', "You're in protective custody — keep your head down.");
  if (levelOf(Number(ch.respect)) < RACES.GP.MIN_LEVEL) throw new GameError('level', `The Grand Prix runs at level ${RACES.GP.MIN_LEVEL}.`);
  const car = raceable(h, carId); // a car you own, not on the block / pledged
  await assertNotConvoyLeadCar(client, car.id);
  if (car.pink_slip) throw new GameError('unavailable', 'Pull the pink-slip listing before entering the Grand Prix.');
  if (car.race_limit != null) throw new GameError('unavailable', 'Pull the strip wager listing before entering the Grand Prix.');
  const buyin = RACES.GP.BUYIN;
  if (Number(ch.cash) < buyin) throw new GameError('cash', `The buy-in is ${usd(buyin)}.`);
  const st = (await client.query('SELECT current FROM grand_prix_state WHERE id=1 FOR UPDATE')).rows[0];
  let g = st.current ? (await client.query("SELECT * FROM grand_prix WHERE id=$1 AND status='open' FOR UPDATE", [st.current])).rows[0] : null;
  if (!g) {
    const id = crypto.randomUUID();
    const resolvesAt = new Date(Date.now() + gpMs());
    await client.query('INSERT INTO grand_prix (id, status, resolves_at, pool) VALUES ($1,$2,$3,0)', [id, 'open', resolvesAt]);
    await client.query('UPDATE grand_prix_state SET current=$1 WHERE id=1', [id]);
    g = { id, status: 'open', resolves_at: resolvesAt, pool: 0 };
  } else if (new Date(g.resolves_at) <= new Date()) {
    throw new GameError('closed', 'The grid is set — this race is about to run. Try again after it settles.');
  }
  if ((await client.query('SELECT 1 FROM grand_prix_entries WHERE gp_id=$1 AND character_id=$2', [g.id, ch.id])).rows[0])
    throw new GameError('entered', "You're already on the grid for this race.");
  const gpCarKey = `gp_car:${g.id}:${car.id}`;
  if ((await client.query('SELECT 1 FROM telemetry WHERE id=$1', [gpCarKey])).rows[0])
    throw new GameError('car_entered', 'That car is already on the grid for this Grand Prix.');
  const nos = await spendNos(client, car, useNos !== false && Number(car.nos || 0) > 0);
  const handling = handlingAdd(h.owned);
  const gpEstate = ch.account_id ? await estateBonusesOf(client, String(ch.account_id)) : null;
  const power = Math.round(carPower(car.model_id, car.trim_id, car.tune, ch.speed, car.dmg, car.rarity) * (gpEstate?.racePowerMult || 1) + nos + handling); // SNAPSHOT the form at entry
  ch.cash = Number(ch.cash) - buyin;
  await client.query('INSERT INTO grand_prix_entries (gp_id, character_id, buyin, power) VALUES ($1,$2,$3,$4)', [g.id, ch.id, buyin, power]);
  await client.query('UPDATE grand_prix SET pool = pool + $2 WHERE id=$1', [g.id, buyin]);
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -buyin, reason: 'race:gp:buyin', counterparty: g.id });
  await client.query(
    'INSERT INTO telemetry (id, account_id, event, props) VALUES ($1,$2,$3,$4)',
    [gpCarKey, ch.account_id, 'race', JSON.stringify({ mode: 'gp', buyin, gpId: g.id, carId: car.id, characterId: ch.id, handlingIncluded: true, nosBurned: nos > 0 })],
  );
  const liveRow = (await client.query(
    'SELECT COUNT(*) n, COALESCE(SUM(e.buyin),0) p FROM grand_prix_entries e JOIN characters c ON c.id=e.character_id AND c.alive WHERE e.gp_id=$1',
    [g.id],
  )).rows[0];
  const entrants = Number(liveRow.n);
  const livePool = Number(liveRow.p);
  bus.emit('streets', { type: 'gp_entry', who: ch.name, entrants });
  return { ok: true, grandPrix: g.id, buyin, power, pool: livePool, entrants,
    ...(nos > 0 ? { nos: true } : {}),
    minEntrants: RACES.GP.MIN_ENTRANTS,
    closesSeconds: Math.max(0, Math.ceil((new Date(g.resolves_at).getTime() - Date.now()) / 1000)) };
}

export async function residentEnterGrandPrix(client: PoolClientLike, r: DomainValue) {
  const buyin = RACES.GP.BUYIN;
  if (Number(r.cash) < buyin) return null;
  const st = (await client.query('SELECT current FROM grand_prix_state WHERE id=1 FOR UPDATE')).rows[0];
  if (!st?.current) return null;                         // REACTIVE: only a GP a human already opened
  const g = (await client.query("SELECT id, resolves_at FROM grand_prix WHERE id=$1 AND status='open' FOR UPDATE", [st.current])).rows[0];
  if (!g || new Date(g.resolves_at) <= new Date()) return null; // gone / closed → about to run
  const entrants = Number((await client.query(
    'SELECT COUNT(*) n FROM grand_prix_entries e JOIN characters c ON c.id=e.character_id AND c.alive WHERE e.gp_id=$1',
    [g.id],
  )).rows[0].n);
  if (entrants >= POPULATION.EVENTS.GP_FIELD) return null; // leave room for humans
  if ((await client.query('SELECT 1 FROM grand_prix_entries WHERE gp_id=$1 AND character_id=$2', [g.id, r.id])).rows[0]) return null;
  const full = (await client.query('SELECT respect, speed FROM characters WHERE id=$1', [r.id])).rows[0];
  if (!full || levelOf(Number(full.respect)) < RACES.GP.MIN_LEVEL) return null;
  const candCars = (await client.query(
    'SELECT id, model_id, trim_id, tune, dmg, rarity, nos FROM cars WHERE character_id=$1 AND NOT listed AND NOT pledged AND NOT minted_onchain AND NOT COALESCE(pink_slip, false) ORDER BY id',
    [r.id],
  )).rows;
  let car: DomainValue = null;
  for (const cand of candCars) {
    const taken = (await client.query('SELECT 1 FROM telemetry WHERE id=$1', [`gp_car:${g.id}:${cand.id}`])).rows[0];
    if (!taken) { car = cand; break; }
  }
  if (!car) return null;
  const hRow = (await client.query(
    "SELECT xp FROM character_disciplines WHERE character_id=$1 AND discipline='handling'",
    [r.id],
  )).rows[0];
  const handling = (disciplineLvlOf(Number(hRow?.xp || 0)) - 1) * REGIMEN.HANDLING_ADD;
  const nos = await spendNos(client, car, Number(car.nos || 0) > 0);
  const power = Math.round(carPower(car.model_id, car.trim_id, car.tune, Number(full.speed), car.dmg, car.rarity) + nos + handling);
  await client.query('UPDATE characters SET cash = cash - $2 WHERE id=$1', [r.id, buyin]);
  await client.query('INSERT INTO grand_prix_entries (gp_id, character_id, buyin, power) VALUES ($1,$2,$3,$4)', [g.id, r.id, buyin, power]);
  await client.query('UPDATE grand_prix SET pool = pool + $2 WHERE id=$1', [g.id, buyin]);
  await ledger(client, { characterId: r.id, currency: 'cash', amount: -buyin, reason: 'race:gp:buyin', counterparty: g.id });
  await client.query(
    'INSERT INTO telemetry (id, account_id, event, props) VALUES ($1,NULL,$2,$3)',
    [`gp_car:${g.id}:${car.id}`, 'race', JSON.stringify({ mode: 'gp', buyin, gpId: g.id, carId: car.id, characterId: r.id, handlingIncluded: true, nosBurned: nos > 0 })],
  );
  return 'joined_gp';
}

export async function resolveGrandPrix(client: PoolClientLike, gpId: DomainValue) {
  const g0 = (await client.query('SELECT * FROM grand_prix WHERE id=$1', [gpId])).rows[0];
  if (!g0 || g0.status !== 'open') return null;
  const entChars = (await client.query('SELECT character_id FROM grand_prix_entries WHERE gp_id=$1', [gpId])).rows.map((r: DomainValue) => r.character_id).sort();
  const locked = new Set(entChars.map(String));
  for (const cid of entChars) await client.query('SELECT 1 FROM characters WHERE id=$1 FOR UPDATE', [cid]);
  await client.query('SELECT current FROM grand_prix_state WHERE id=1 FOR UPDATE');
  const g = (await client.query("SELECT * FROM grand_prix WHERE id=$1 AND status='open' FOR UPDATE", [gpId])).rows[0];
  if (!g) return null;
  const pool = Number(g.pool);
  const entries = (await client.query(
    'SELECT e.character_id, e.buyin, e.power, c.alive, c.name, c.account_id FROM grand_prix_entries e LEFT JOIN characters c ON c.id=e.character_id WHERE e.gp_id=$1', [gpId])).rows;
  if (entries.some((e: DomainValue) => !locked.has(String(e.character_id)))) {
    throw new GameError('contention', 'Grand Prix roster shifted before lock — retry.');
  }
  let deadBurn = 0;
  const live: DomainValue[] = [];
  for (const e of entries) {
    if (e.alive) live.push(e);
    else { deadBurn += Number(e.buyin); await ledger(client, { currency: 'cash', amount: -Number(e.buyin), reason: 'race:gp:death', counterparty: gpId }); }
  }
  const clearCurrent = async () => { await client.query('UPDATE grand_prix_state SET current=NULL WHERE id=1 AND current=$1', [gpId]); };
  if (live.length < RACES.GP.MIN_ENTRANTS) { // not a full grid — refund the field, burn the dead
    for (const e of live) {
      await client.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [e.character_id, Number(e.buyin)]);
      await ledger(client, { characterId: e.character_id, currency: 'cash', amount: Number(e.buyin), reason: 'race:gp:refund', counterparty: gpId });
      await notify(client, e.character_id, 'gp_refund', { buyin: Number(e.buyin) });
    }
    await client.query("UPDATE grand_prix SET status='refunded' WHERE id=$1", [gpId]);
    await clearCurrent();
    return { grandPrix: gpId, refunded: live.length };
  }
  const gpCarRows = (await client.query(
    'SELECT props FROM telemetry WHERE id LIKE $1',
    [`gp_car:${gpId}:%`],
  )).rows;
  const gpMetaByChar = new Map<string, { carId: string | null; handlingIncluded: boolean; nosBurned: boolean }>();
  for (const row of gpCarRows) {
    try {
      const p = JSON.parse(String(row.props || '{}'));
      if (p?.characterId) {
        gpMetaByChar.set(String(p.characterId), {
          carId: p.carId ? String(p.carId) : null,
          handlingIncluded: Boolean(p.handlingIncluded),
          nosBurned: Boolean(p.nosBurned),
        });
      }
    } catch { /* ignore malformed legacy telemetry */ }
  }
  const scored: DomainValue[] = [];
  for (const e of live) {
    const meta = gpMetaByChar.get(String(e.character_id));
    const entryCarId = meta?.carId || null;
    const { bonus, isHeirloom } = await driverAndPatinaBonus(client, e.account_id, e.character_id, entryCarId);
    let legacyHandling = 0;
    if (!meta?.handlingIncluded) {
      const hRow = (await client.query(
        "SELECT xp FROM character_disciplines WHERE character_id=$1 AND discipline='handling'",
        [e.character_id],
      )).rows[0];
      legacyHandling = (disciplineLvlOf(Number(hRow?.xp || 0)) - 1) * REGIMEN.HANDLING_ADD;
    }
    scored.push({ ...e, isHeirloom, score: Number(e.power) + legacyHandling + bonus + rand(0, RACES.VARIANCE) });
  }
  const ranked = scored.sort((a: DomainValue, b: DomainValue) => b.score - a.score);
  const livePool = pool - deadBurn;
  const rake = Math.floor(livePool * RACES.GP.RAKE_BPS / 10000);
  const net = livePool - rake;
  const frac = RACES.GP.PAYOUTS.slice(0, ranked.length);
  const denom = frac.reduce((a: DomainValue, b: DomainValue) => a + b, 0) || 1;
  const placeShare = frac.map((f: DomainValue) => Math.floor(net * f / denom));
  const payouts = new Array(ranked.length).fill(0);
  for (let i = 0; i < ranked.length;) { // group ties (equal final score) — split the covered places' shares
    let j = i; while (j + 1 < ranked.length && ranked[j + 1].score === ranked[i].score) j++;
    let sum = 0; for (let p = i; p <= j; p++) sum += placeShare[p] || 0;
    const each = Math.floor(sum / (j - i + 1));
    for (let p = i; p <= j; p++) payouts[p] = each;
    i = j + 1;
  }
  let handedOut = 0;
  for (let i = 0; i < ranked.length; i++) {
    const e = ranked[i], payout = payouts[i];
    if (payout > 0) {
      handedOut += payout;
      await client.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [e.character_id, payout]);
      await ledger(client, { characterId: e.character_id, currency: 'cash', amount: payout, reason: 'race:gp:win', counterparty: gpId });
    }
    await client.query('UPDATE grand_prix_entries SET place=$3 WHERE gp_id=$1 AND character_id=$2', [gpId, e.character_id, i + 1]);
    await notify(client, e.character_id, 'gp_result', { place: i + 1, of: ranked.length, payout });
  }
  const totalTake = rake + (net - handedOut); // the rake + any rounding/unpaid remainder = the house cut
  if (totalTake > 0) {
    await ledger(client, { currency: 'cash', amount: -totalTake, reason: 'race:gp:take', counterparty: gpId });
    await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [Math.floor(totalTake / 2)]); // half → the buyback, half burns
  }
  const champ = ranked[0];
  let champHotLoot: DomainValue = null;
  if (champ) {
    if (champ.account_id) await bumpWheel(client, champ.account_id);
    const gpRep = Math.max(100, 100 + ranked.length * 10);
    const updatedChamp = (await client.query(
      'UPDATE characters SET respect = respect + $2 WHERE id=$1 RETURNING id, alive, respect',
      [champ.character_id, gpRep],
    )).rows[0] as CharacterRecord | undefined;
    if (updatedChamp) await recordDeedBenefitEligibility(client, updatedChamp);
    await logHeirloomWin(client, champ.account_id, Boolean(champ.isHeirloom));
    await bumpDaily(client, champ.character_id, 'race', 1);
    await client.query('SAVEPOINT gp_hl');
    try {
      const champRow = (await client.query('SELECT * FROM characters WHERE id=$1', [champ.character_id])).rows[0];
      const champAcct = champRow ? (await client.query('SELECT agent_flag FROM account_persistent WHERE account_id=$1', [champRow.account_id])).rows[0] : null;
      if (champRow) {
        const hl = await rollActivityHotLoot(client, null, champRow as CharacterRecord, {
          source: 'grand_prix',
          dropChance: 1.0,
          pityDelta: 1,
          minTier: 'rare',
          isHuman: !champAcct?.agent_flag,
        });
        champHotLoot = hl.drop;
      }
      await client.query('RELEASE SAVEPOINT gp_hl');
    } catch {
      await client.query('ROLLBACK TO SAVEPOINT gp_hl').catch(() => {});
    }
  }
  await client.query("UPDATE grand_prix SET status='resolved' WHERE id=$1", [gpId]);
  await clearCurrent();
  await rngLog(client, ranked[0].character_id, `race:gp:${gpId}`, ranked[0].score, `winner ${ranked[0].name} · ${ranked.length} runners · pool $${livePool}`);
  const grid = ranked.slice(0, 5).map((e: DomainValue) => ({ name: e.name, score: Math.round(e.score) }));
  await recordEventResult(client, { kind: 'grandprix', icon: '🏁', headline: `${ranked[0].name} wins the Grand Prix (${ranked.length} cars)`, winnerName: ranked[0].name, pool: livePool, detail: { runners: ranked.length, grid } });
  bus.emit('streets', { type: 'gp_result', winner: ranked[0].name, pool: livePool, runners: ranked.length });
  return { grandPrix: gpId, runners: ranked.length, pool: livePool, winner: ranked[0].name, take: totalTake, ...(champHotLoot ? { champHotLoot } : {}) };
}

export async function sweepGrandPrix(pool: DbPool) {
  const due = (await pool.query("SELECT id FROM grand_prix WHERE status='open' AND resolves_at <= now() ORDER BY resolves_at")).rows;
  let resolved = 0;
  for (const { id } of due) {
    const client = await pool.connect();
    try { await client.query('BEGIN'); await resolveGrandPrix(client, id); await client.query('COMMIT'); resolved++; }
    catch (e: DomainValue) { await client.query('ROLLBACK').catch(() => {}); console.error('[sweepGrandPrix]', id, e?.code || e?.message || e); } // 40P01 / transient → next tick retries; a PERSISTENT throw freezes this pot's escrow → log it (the sweepAuctions poison-row precedent) so it surfaces, not silent
    finally { client.release(); }
  }
  return { resolved };
}

async function grandPrixInfo(client: PoolClientLike, ch: CharacterRecord) {
  const st = (await client.query('SELECT current FROM grand_prix_state WHERE id=1')).rows[0];
  const g = st?.current ? (await client.query("SELECT * FROM grand_prix WHERE id=$1 AND status='open'", [st.current])).rows[0] : null;
  if (!g || new Date(g.resolves_at) <= new Date()) return { open: false, id: null, buyin: RACES.GP.BUYIN, minLevel: RACES.GP.MIN_LEVEL, minEntrants: RACES.GP.MIN_ENTRANTS,
    pool: 0, entrants: 0, entered: false, closesSeconds: 0 };
  const liveRow = (await client.query(
    'SELECT COUNT(*) n, COALESCE(SUM(e.buyin),0) p FROM grand_prix_entries e JOIN characters c ON c.id=e.character_id AND c.alive WHERE e.gp_id=$1',
    [g.id],
  )).rows[0];
  const entrants = Number(liveRow.n);
  const livePool = Number(liveRow.p);
  const mine = !!(await client.query('SELECT 1 FROM grand_prix_entries WHERE gp_id=$1 AND character_id=$2', [g.id, ch.id])).rows[0];
  return { open: true, id: g.id, buyin: RACES.GP.BUYIN, minLevel: RACES.GP.MIN_LEVEL, minEntrants: RACES.GP.MIN_ENTRANTS,
    pool: livePool, entrants, entered: mine,
    closesSeconds: Math.max(0, Math.ceil((new Date(g.resolves_at).getTime() - Date.now()) / 1000)) };
}

export async function raceLeaderboard(pool: DbPool) {
  const rows = (await pool.query(
    `SELECT a.race_wins, c.name FROM account_persistent a JOIN characters c ON c.account_id=a.account_id AND c.alive
      WHERE a.race_wins > 0 AND NOT a.agent_flag AND NOT a.npc_flag ORDER BY a.race_wins DESC LIMIT 15`)).rows; // agents AND residents excluded from the human status board (F-LOW2, the hitman-rep precedent)
  return { drivers: rows.map((r: DomainValue) => ({ name: r.name, wins: Number(r.race_wins), rank: raceRankOf(r.race_wins).name })) };
}
