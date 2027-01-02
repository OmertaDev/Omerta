import type { ActionContext, CharacterRecord, DbPool, DomainRow, DomainValue, PoolClientLike } from './types.ts';
// SMUGGLING CONVOYS (design: omerta-convoys-design.md). Bulk goods on a real clock — visible on
import crypto from 'node:crypto';
import { postPower } from './roster.ts';
import { GameError, assertStreetActor, bus, characterStatPerks, effectiveStat, ledger, loadOwned, skillMult, trunkCap, npcMult, bumpStanding, bumpMastery } from './game.ts';
import { rollActivityHotLoot } from './hotloot.ts';
import { CONVOY, COMMISSION, SKILLS, UNDERWORLD, NOTORIETY, guardTierOf, DISTRICTS, GOODS, goodMinLevelOf, goodPriceOf, priceBlock, drugOf, carOf,
  levelOf, weekOf, rigOf, rigUpgradeCost, haulerRankOf, banditRankOf, haulerTierOf, smuggleRepPerks, pathFx, M3 , jailed, hospitalized, safeHoused, witproActive, usd, art,
  REGIMEN, disciplineLvlOf , districtName, CRIME_SYNERGY, flashpointOf, hasActiveInsideTip, hasMasteryUnlock, hasTriadSynergy } from './rules.ts';
import { activeDecree, activeOrdinance } from './commission.ts';
import { laneHeat, heatLane } from './notoriety.ts';
import { activeDistrictRacketAura } from './territory.ts';
import { pactActive } from './diplomacy.ts';
import { recordInfrastructureWarPoints } from './social/shared.ts';
import { recordCartelWarOps } from './social/gangs.ts';
import { estateBonusesOf } from './estate.ts';
import { activeCashAuctionPerksOf } from './auction.ts';
import { marriedPartnerAccount } from './dynasty.ts';
import { wearItemDurability } from './items.ts';

async function haulerRep(client: PoolClientLike, accountId: DomainValue) {
  const delivered = Number((await client.query('SELECT freight_delivered FROM account_persistent WHERE account_id=$1', [accountId])).rows[0]?.freight_delivered || 0);
  return smuggleRepPerks(haulerTierOf(delivered));
}
const convoyLaneKey = (origin: DomainValue, destination: DomainValue) => 'convoy:' + origin + ':' + destination;

const uid = () => crypto.randomUUID();

async function bumpFreight(client: PoolClientLike, ch: CharacterRecord, kind: DomainValue, value: DomainValue) {
  if (levelOf(Number(ch.respect)) < CONVOY.LEGEND_MIN_LVL) return;
  const v = Math.floor(Math.max(0, Number(value) || 0));
  if (v <= 0) return;
  const col = kind === 'hijack' ? 'freight_hijacked' : 'freight_delivered';
  await client.query(`UPDATE account_persistent SET ${col} = ${col} + $1 WHERE account_id=$2`, [v, ch.account_id]);
  await client.query('INSERT INTO convoy_hauls (id, account_id, kind, value) VALUES ($1,$2,$3,$4)', [uid(), ch.account_id, kind, v]);
}
const rand = (n: DomainValue) => Math.random() * n;
const convoyMs = () => Number(process.env.CONVOY_MS || CONVOY.MS); // TEST-ONLY override (SEARCH_MS pattern)
const cargoCount: DomainValue = (cargo: DomainValue) => Object.values(cargo).reduce((a: DomainValue, n: DomainValue) => a + (n || 0), 0);

async function setCargo(client: PoolClientLike, charId: DomainValue, goodId: DomainValue, qty: DomainValue) {
  await client.query('DELETE FROM character_cargo WHERE character_id=$1 AND good_id=$2', [charId, goodId]);
  if (qty > 0) await client.query('INSERT INTO character_cargo (character_id, good_id, qty) VALUES ($1,$2,$3)', [charId, goodId, qty]);
}
async function manifestOf(client: PoolClientLike, convoyId: DomainValue) {
  return (await client.query('SELECT good_id, qty FROM convoy_cargo WHERE convoy_id=$1 AND qty > 0', [convoyId])).rows;
}
function manifestValue(rows: DomainValue, district: DomainValue) {
  return rows.reduce((a: DomainValue, r: DomainValue) => a + goodPriceOf(r.good_id, district) * Number(r.qty), 0);
}
const valueBand = (v: DomainValue) => v < 5000 ? 'light' : v < 50000 ? 'respectable' : v < 500000 ? 'heavy' : 'a king\'s ransom';

async function myActive(client: PoolClientLike, characterId: DomainValue) {
  return (await client.query(
    "SELECT * FROM convoys WHERE owner_character=$1 AND status IN ('loading','transit') FOR UPDATE", [characterId])).rows[0] || null;
}

const arrived = (c: DomainValue) => c.status === 'transit' && c.arrives_at && new Date(c.arrives_at) <= new Date();

async function isCarOnActiveConvoy(client: PoolClientLike, carId: string): Promise<boolean> {
  return Boolean((await client.query(
    "SELECT 1 FROM convoy_contracts cc JOIN convoys c ON c.id = cc.convoy_id WHERE cc.lead_car_id=$1 AND c.status IN ('loading','transit') LIMIT 1",
    [carId],
  )).rows[0]);
}

async function isCarInOpenGrandPrix(client: PoolClientLike, carId: string): Promise<boolean> {
  const st = (await client.query('SELECT current FROM grand_prix_state WHERE id=1')).rows[0];
  if (!st?.current) return false;
  const g = (await client.query("SELECT id FROM grand_prix WHERE id=$1 AND status='open'", [st.current])).rows[0];
  if (!g) return false;
  return Boolean((await client.query('SELECT 1 FROM telemetry WHERE id=$1', [`gp_car:${g.id}:${carId}`])).rows[0]);
}

// OPEN + first load — at your current district, goods straight from the trunk (or Wave 7 bulk Kitchen stash).
export async function openConvoy(ch: CharacterRecord, to: DomainValue, goodId: DomainValue, qty: DomainValue, client: PoolClientLike, h: ActionContext, opts: DomainRow = {}) {
  if (jailed(ch)) throw new GameError('jailed', 'No shipping from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care — ship freight once you leave the ward.");
  if (safeHoused(ch)) throw new GameError('safe', "No running freight while you're to ground — come out first.");
  if (witproActive(ch)) throw new GameError('witpro', 'No running freight under witness protection.');
  if (!DISTRICTS.find((d: DomainValue) => d.id === to)) throw new GameError('bad_district', 'No such destination.');
  if (to === ch.loc) throw new GameError('same', "It's already here.");
  if (await myActive(client, ch.id)) throw new GameError('busy', 'One shipment on the road at a time.');
  const id = uid();
  await client.query('INSERT INTO convoys (id, owner_character, origin, destination) VALUES ($1,$2,$3,$4)', [id, ch.id, ch.loc, to]);
  if (opts?.cargoKind === 'stash' || opts?.drugId) {
    const drugKey = String(opts?.drugId || goodId || '').trim();
    const d = drugOf(drugKey);
    if (!d) throw new GameError('bad_drug', 'No such product line for a stash convoy.');
    const st = (h.owned.stash || []).find((s: DomainValue) => s.drug_id === d.id);
    const have = Math.floor(Number(st?.qty || 0));
    const n = Math.min(Math.max(1, Math.floor(Number(qty) || 0)), have);
    if (n <= 0) throw new GameError('stash', `No ${d.name} in your stash to load.`);
    st.qty = have - n;
    const qInt = Math.max(1, Math.round(Number(st.quality || 1) * 100));
    await client.query(
      `INSERT INTO convoy_contracts (convoy_id, shipper_id, cargo_kind, drug_id, drug_qty, drug_quality, escort_reward)
       VALUES ($1, $2, 'stash', $3, $4, $5, 0)`,
      [id, ch.id, d.id, n, qInt],
    );
    return { ok: true, id, cargoKind: 'stash', origin: ch.loc, destination: to, loaded: n, drug: d.id, drugName: d.name, units: n, minUnits: CONVOY.MIN_QTY };
  }
  const r = await loadConvoyRow(ch, { id, origin: ch.loc, status: 'loading' }, goodId, qty, client, h);
  return { ok: true, id, origin: ch.loc, destination: to, loaded: r.loaded, good: r.good, units: r.units, minUnits: r.minUnits };
}

async function loadConvoyRow(ch: CharacterRecord, convoy: DomainValue, goodId: DomainValue, qty: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (!GOODS.find((g: DomainValue) => g.id === goodId)) throw new GameError('bad_good', 'No such good.');
  if (ch.loc !== convoy.origin) throw new GameError('district', 'Loading happens at the origin dock.', { district: convoy.origin });
  const have = h.owned.cargo[goodId] || 0;
  const n = Math.min(Math.max(1, Math.floor(Number(qty) || 0)), have);
  if (n <= 0) throw new GameError('none', 'Nothing of that in the trunk.');
  const cur = (await client.query('SELECT qty FROM convoy_cargo WHERE convoy_id=$1 AND good_id=$2', [convoy.id, goodId])).rows[0];
  if (cur) await client.query('UPDATE convoy_cargo SET qty = $3 WHERE convoy_id=$1 AND good_id=$2', [convoy.id, goodId, Number(cur.qty) + n]);
  else await client.query('INSERT INTO convoy_cargo (convoy_id, good_id, qty) VALUES ($1,$2,$3)', [convoy.id, goodId, n]);
  h.owned.cargo[goodId] = have - n;
  await setCargo(client, ch.id, goodId, have - n);
  const units = Number((await client.query('SELECT COALESCE(SUM(qty),0) n FROM convoy_cargo WHERE convoy_id=$1', [convoy.id])).rows[0].n);
  return { ok: true, loaded: n, good: goodId, units, minUnits: CONVOY.MIN_QTY };
}

export async function loadConvoy(ch: CharacterRecord, goodId: DomainValue, qty: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No shipping from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care — load freight once you leave the ward.");
  if (safeHoused(ch)) throw new GameError('safe', "No loading freight while you're to ground — come out first.");
  if (witproActive(ch)) throw new GameError('witpro', 'No loading freight under witness protection.');
  const convoy = await myActive(client, ch.id);
  if (!convoy || convoy.status !== 'loading') throw new GameError('no_convoy', 'No shipment loading.');
  const contract = (await client.query('SELECT * FROM convoy_contracts WHERE convoy_id=$1 FOR UPDATE', [convoy.id])).rows[0];
  if (contract?.cargo_kind === 'stash') {
    if (ch.loc !== convoy.origin) throw new GameError('district', 'Loading happens at the origin dock.', { district: convoy.origin });
    const d = drugOf(contract.drug_id);
    if (goodId != null && String(goodId).trim() !== '' && String(goodId).trim() !== contract.drug_id) {
      throw new GameError('bad_drug', `This stash convoy only loads ${d?.name || contract.drug_id}.`);
    }
    const st = (h.owned.stash || []).find((s: DomainValue) => s.drug_id === contract.drug_id);
    const have = Math.floor(Number(st?.qty || 0));
    const n = Math.min(Math.max(1, Math.floor(Number(qty) || 0)), have);
    if (n <= 0) throw new GameError('stash', `No more ${d?.name || contract.drug_id} in your stash.`);
    st.qty = have - n;
    const prevQty = Math.floor(Number(contract.drug_qty || 0));
    const nextQty = prevQty + n;
    const mergedQ = Math.round(((prevQty * Number(contract.drug_quality || 100)) + (n * Math.round(Number(st.quality || 1) * 100))) / nextQty);
    await client.query('UPDATE convoy_contracts SET drug_qty=$2, drug_quality=$3 WHERE convoy_id=$1', [convoy.id, nextQty, mergedQ]);
    return { ok: true, cargoKind: 'stash', loaded: n, drug: contract.drug_id, units: nextQty, minUnits: CONVOY.MIN_QTY };
  }
  return loadConvoyRow(ch, convoy, goodId, qty, client, h);
}

// DEPART — pick the guard tier (the fee is the sink; the tier is never public) and hit the road.
// Step two: `insure` buys freight insurance — a premium of INSURE_BPS of the manifest's base
// value into the shared pool (`convoy:insure`); a hijack later pays INSURE_PAYOUT_BPS of the
// LOST value back at collect, capped at whatever the pool holds. Insurance is never public.
export async function departConvoy(ch: CharacterRecord, guardTier: DomainValue, insure: DomainValue, client: PoolClientLike, h: ActionContext, opts: DomainRow = {}) {
  if (jailed(ch)) throw new GameError('jailed', 'No shipping from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care — dispatch freight once you leave the ward.");
  if (safeHoused(ch)) throw new GameError('safe', "No dispatching freight while you're to ground — come out first.");
  if (witproActive(ch)) throw new GameError('witpro', 'No dispatching freight under witness protection.');
  const convoy = await myActive(client, ch.id);
  if (!convoy || convoy.status !== 'loading') throw new GameError('no_convoy', 'No shipment loading.');
  const tier = guardTierOf(guardTier || 'none');
  if (!tier) throw new GameError('bad_guards', "Guard tiers: none, crew, heavy.");
  const contract = (await client.query('SELECT * FROM convoy_contracts WHERE convoy_id=$1 FOR UPDATE', [convoy.id])).rows[0];
  const isStash = contract?.cargo_kind === 'stash';
  const manifest = isStash ? [] : await manifestOf(client, convoy.id);
  const units = isStash
    ? Math.floor(Number(contract.drug_qty || 0))
    : manifest.reduce((a: DomainValue, r: DomainValue) => a + Number(r.qty), 0);
  if (units < CONVOY.MIN_QTY) throw new GameError('light', `A convoy is for BULK — ${CONVOY.MIN_QTY} units minimum.`);
  const value = isStash
    ? Math.floor((drugOf(contract.drug_id)?.base || 120) * (Number(contract.drug_quality || 100) / 100) * units)
    : manifestValue(manifest, convoy.destination);
  const premium = insure ? Math.ceil(value * CONVOY.INSURE_BPS / 10000) : 0;
  let feeMult = npcMult(h, 'harbor', 1, UNDERWORLD.FX.GUARD_MULT);
  if (ch.account_id) {
    const curWeek = weekOf();
    const hmConc = (await client.query(
      `SELECT 1 FROM municipal_concessions
        WHERE holder_account=$1 AND kind='harbor_master' AND settled_at IS NOT NULL AND (week=$2 OR week=$3)
        LIMIT 1`,
      [ch.account_id, curWeek, curWeek - 1],
    )).rows[0];
    if (hmConc) feeMult *= 0.50;
  }
  if (h.owned?.gangId) {
    const aura = await activeDistrictRacketAura(client, h.owned.gangId, convoy.origin);
    feeMult *= aura.convoyFeeMult;
  }
  const guardFee = Math.floor(tier.fee * feeMult);
  let escortReward = 0;
  if (opts?.escortReward != null && opts.escortReward !== '') {
    const rawEscort = Number(opts.escortReward);
    if (!Number.isFinite(rawEscort) || rawEscort < 0) {
      throw new GameError('amount', `Convoy escort bounty must run ${usd(5000)} to ${usd(500000)}.`);
    }
    if (rawEscort > 0) {
      escortReward = Math.floor(rawEscort);
      if (!Number.isSafeInteger(escortReward) || escortReward < 5000 || escortReward > 500000) {
        throw new GameError('amount', `Convoy escort bounty must run ${usd(5000)} to ${usd(500000)}.`);
      }
      if (ch.indicted_at) {
        throw new GameError('indicted', 'Cannot escrow a convoy escort bounty while under federal RICO indictment — settle your case first.');
      }
    }
  }
  let leadCar: DomainValue = null;
  let leadCarTimeMult = 1;
  let leadCarDefAdd = 0;
  if (opts?.leadCarId) {
    leadCar = (h.owned.cars || []).find((c: DomainValue) => String(c.id) === String(opts.leadCarId));
    if (!leadCar || leadCar.listed || leadCar.pledged || leadCar.minted_onchain || leadCar.race_limit != null || leadCar.pink_slip || Number(leadCar.dmg || 0) >= 80) {
      throw new GameError('no_car', 'Choose a clean, unencumbered garage car (< 80% damage) as your convoy lead escort.');
    }
    if (await isCarOnActiveConvoy(client, String(leadCar.id))) {
      throw new GameError('convoy_locked', 'That car is already running lead escort on an active convoy.');
    }
    if (await isCarInOpenGrandPrix(client, String(leadCar.id))) {
      throw new GameError('gp_locked', 'That car is entered in an open Grand Prix — wait for the checkered flag first.');
    }
    const tune = Math.max(0, Math.min(5, Number(leadCar.tune || 0)));
    leadCarTimeMult = 1 - (0.10 + 0.02 * tune);
    leadCarDefAdd = 5 + 3 * tune;
  }
  if (Number(ch.cash) < guardFee + premium + escortReward)
    throw new GameError('cash', `${tier.id} guards run ${usd(guardFee)}${premium ? `, policy ${usd(premium)}` : ''}${escortReward ? `, escort bounty ${usd(escortReward)}` : ''}.`);
  if (guardFee > 0) {
    ch.cash = Number(ch.cash) - guardFee;
    await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -guardFee, reason: 'convoy:guards' });
  }
  if (premium > 0) {
    ch.cash = Number(ch.cash) - premium;
    const pool = (await client.query('SELECT pool FROM convoy_insurance WHERE id=1 FOR UPDATE')).rows[0];
    await client.query('UPDATE convoy_insurance SET pool=$1 WHERE id=1', [Number(pool.pool) + premium]);
    await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -premium, reason: 'convoy:insure' });
  }
  if (escortReward > 0 || leadCar) {
    if (escortReward > 0) {
      ch.cash = Number(ch.cash) - escortReward;
      await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -escortReward, reason: 'convoy:escort:post', counterparty: convoy.id });
    }
    if (contract) {
      await client.query(
        'UPDATE convoy_contracts SET lead_car_id=$2, escort_reward=$3 WHERE convoy_id=$1',
        [convoy.id, leadCar ? leadCar.id : null, escortReward],
      );
    } else {
      await client.query(
        `INSERT INTO convoy_contracts (convoy_id, shipper_id, cargo_kind, lead_car_id, escort_reward)
         VALUES ($1, $2, 'goods', $3, $4)`,
        [convoy.id, ch.id, leadCar ? leadCar.id : null, escortReward],
      );
    }
  }
  const rig = (await client.query('SELECT * FROM rigs WHERE character_id=$1', [ch.id])).rows[0];
  const rigCfg = rig ? rigOf(rig.kind) : null;
  const rigArmor = rigCfg ? rigCfg.armor + Number(rig.armor_lvl || 0) * CONVOY.RIG_ARMOR_STEP : 0;
  const rigSpeedBps = rigCfg ? Math.min(CONVOY.RIG_SPEED_CAP_BPS, rigCfg.speedBps + Number(rig.engine_lvl || 0) * CONVOY.RIG_ENGINE_STEP_BPS) : 0;
  const openRoads = (await activeDecree(client))?.id === 'open_roads' ? (COMMISSION.OPEN_ROADS_MULT || 1) : 1;
  const wheelSignatureMult = (ch.path === 'wheel' && levelOf(Number(ch.respect)) >= 25) ? (1 / 1.15) : 1;
  const statPerks = characterStatPerks(ch, h.owned);
  const effStats = {
    muscle: effectiveStat(ch, 'muscle', h.owned),
    cunning: effectiveStat(ch, 'cunning', h.owned),
    speed: effectiveStat(ch, 'speed', h.owned),
  };
  const apexWheelmanTimeMult = hasTriadSynergy(effStats, h.owned, 'apex_wheelman') ? 0.90 : 1;
  const cashAuctionPerks = await activeCashAuctionPerksOf(client, ch.account_id ? String(ch.account_id) : null);
  const rideMs = Math.max(1000, Math.floor(convoyMs() * skillMult(h, 'road_captain', SKILLS.FX.CONVOY_MULT) * (1 - rigSpeedBps / 10000) * openRoads
    * pathFx(ch, 'convoyTime') * leadCarTimeMult * wheelSignatureMult * statPerks.convoyTimeMult * apexWheelmanTimeMult * cashAuctionPerks.convoyTimeMult));
  const arrivesAt = new Date(Date.now() + rideMs);
  const rep = await haulerRep(client, ch.account_id);
  const laneKey = convoyLaneKey(convoy.origin, convoy.destination);
  const heat = await laneHeat(client, ch.id, laneKey, rep.decayMult);
  const defCut = Math.min(NOTORIETY.CONVOY_DEF_CAP, heat * NOTORIETY.CONVOY_DEF_PER);
  const vigilanceAdd = (disciplineLvlOf(Number(h.owned?.disciplines?.vigilance || 0)) - 1) * REGIMEN.VIGILANCE_DEF;
  const wheelsRiggingAdd = hasMasteryUnlock(h.owned, 'wheels', 20) ? 6 : 0;
  const ironSmugglerDefAdd = hasTriadSynergy(effStats, h.owned, 'iron_smuggler') ? 4 : 0;
  const guards = Math.max(0, Math.round(tier.def + rigArmor + vigilanceAdd + leadCarDefAdd + statPerks.convoyGuardBonus + wheelsRiggingAdd + ironSmugglerDefAdd - defCut));
  await client.query("UPDATE convoys SET status='transit', guards=$2, owner_gang=$3, insured=$4, departed_at=now(), arrives_at=$5 WHERE id=$1",
    [convoy.id, guards, h.owned.gangId || null, !!premium, arrivesAt]);
  if (tier.id === 'none' && !premium && escortReward <= 0) {
    await client.query(
      `INSERT INTO telemetry (id, account_id, event, props, at)
       VALUES ($1, $2, 'convoy_unprotected', '{}', now())
       ON CONFLICT (id) DO NOTHING`,
      [`convoy_unprotected:${convoy.id}`, ch.account_id],
    );
  }
  await heatLane(client, ch.id, laneKey, rep.decayMult, rep.gainMult);
  const band = valueBand(value);
  bus.emit('streets', { type: 'convoy', from: convoy.origin, to: convoy.destination, band });
  await bumpStanding(client, h, ch, 'harbor', 2, { action: 'depart' });
  await h.track(client, ch.account_id, 'convoy_depart', { units, guards: tier.id, insured: !!premium, cargoKind: isStash ? 'stash' : 'goods', escortReward });
  return {
    ok: true,
    id: convoy.id,
    cargoKind: isStash ? 'stash' : 'goods',
    arrivesSeconds: Math.ceil(rideMs / 1000),
    units,
    band,
    premium,
    guardFee,
    ...(escortReward > 0 ? { escortReward } : {}),
    ...(leadCar ? { leadCarId: leadCar.id, leadCarName: carOf(leadCar.model_id)?.name || leadCar.model_id } : {}),
    notoriety: Math.round(heat),
    guardCut: Math.round(defCut),
  };
}

export async function cancelConvoy(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No shipping from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care — cancel freight once you leave the ward.");
  if (safeHoused(ch)) throw new GameError('safe', "No cancelling freight while you're to ground — come out first.");
  if (witproActive(ch)) throw new GameError('witpro', 'No cancelling freight under witness protection.');
  const convoy = await myActive(client, ch.id);
  if (!convoy || convoy.status !== 'loading') throw new GameError('no_convoy', 'No shipment loading.');
  if (ch.loc !== convoy.origin) {
    throw new GameError('district', `Return to ${districtName(convoy.origin)} to unload and cancel the convoy.`, { district: convoy.origin });
  }
  const contract = (await client.query('SELECT * FROM convoy_contracts WHERE convoy_id=$1 FOR UPDATE', [convoy.id])).rows[0];
  if (contract?.cargo_kind === 'stash') {
    const retQty = Math.floor(Number(contract.drug_qty || 0));
    if (retQty > 0) {
      const q = Number(contract.drug_quality || 100) / 100;
      const cur = (h.owned.stash || []).find((s: DomainValue) => s.drug_id === contract.drug_id);
      if (cur) {
        const tot = Number(cur.qty) + retQty;
        cur.quality = (Number(cur.qty) * Number(cur.quality || 1) + retQty * q) / tot;
        cur.qty = tot;
      } else {
        h.owned.stash.push({ drug_id: contract.drug_id, qty: retQty, quality: q });
      }
    }
    const escRef = Math.floor(Number(contract.escort_reward || 0));
    if (escRef > 0) {
      ch.cash = Number(ch.cash) + escRef;
      await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: escRef, reason: 'convoy:escort:refund', counterparty: convoy.id });
    }
    await client.query('DELETE FROM convoy_contracts WHERE convoy_id=$1', [convoy.id]);
    await client.query("UPDATE convoys SET status='done' WHERE id=$1", [convoy.id]);
    return { ok: true, convoy: 'cancelled', cargoKind: 'stash', returned: retQty };
  }
  const manifest = await manifestOf(client, convoy.id);
  const units = manifest.reduce((a: DomainValue, r: DomainValue) => a + Number(r.qty), 0);
  const cap = trunkCap(h);
  if (cargoCount(h.owned.cargo) + units > cap) throw new GameError('cargo', 'The trunk cannot take it all back — sell something first.');
  for (const m of manifest) {
    const back = (h.owned.cargo[m.good_id] || 0) + Number(m.qty);
    h.owned.cargo[m.good_id] = back;
    await setCargo(client, ch.id, m.good_id, back);
  }
  if (contract) {
    const escRef = Math.floor(Number(contract.escort_reward || 0));
    if (escRef > 0) {
      ch.cash = Number(ch.cash) + escRef;
      await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: escRef, reason: 'convoy:escort:refund', counterparty: convoy.id });
    }
    await client.query('DELETE FROM convoy_contracts WHERE convoy_id=$1', [convoy.id]);
  }
  await client.query("UPDATE convoys SET status='done' WHERE id=$1", [convoy.id]);
  await client.query('DELETE FROM convoy_cargo WHERE convoy_id=$1', [convoy.id]);
  return { ok: true, convoy: 'cancelled', returned: units };
}

// Wave 7 — Two-Party Escrowed Convoy Escort (`POST /v1/convoy/:id/escort`):
// Any player or agent in the convoy's origin or destination district signs on as armed outrider,
// adding combat defense to the convoy and earning 97% of the escrowed bounty on arrival.
export async function claimConvoyEscort(ch: CharacterRecord, convoyId: DomainValue, client: PoolClientLike, h: ActionContext) {
  const ESCORT_ENERGY = 10;
  assertStreetActor(ch, { hospCode: 'hosp', energy: ESCORT_ENERGY, msgs: {
    jailed: 'No highway escort duty from lockup.',
    safe: 'Surface from the safehouse before riding shotgun on a convoy.',
    hosp: 'Not in your condition.',
    energy: `Signing on as convoy outrider takes ${ESCORT_ENERGY} energy.`,
  } });
  const c = (await client.query('SELECT * FROM convoys WHERE id=$1 FOR UPDATE', [String(convoyId || '')])).rows[0];
  if (!c || c.status !== 'transit') throw new GameError('no_convoy', 'That convoy is not currently on the road.');
  if (arrived(c)) throw new GameError('arrived', 'That convoy already reached its destination.');
  if (c.owner_character === ch.id) throw new GameError('own', 'You cannot claim the escort contract on your own truck.');
  if (ch.loc !== c.origin && ch.loc !== c.destination) {
    throw new GameError('district', `Meet the convoy at ${districtName(c.origin)} or ${districtName(c.destination)}.`, { district: c.origin });
  }
  const contract = (await client.query('SELECT * FROM convoy_contracts WHERE convoy_id=$1 FOR UPDATE', [c.id])).rows[0];
  if (!contract || Number(contract.escort_reward || 0) <= 0) {
    throw new GameError('no_bounty', 'That convoy has no open escort bounty posted.');
  }
  if (contract.escort_id) throw new GameError('taken', 'Another outrider already claimed that escort contract.');
  const ambushedByMe = (await client.query('SELECT 1 FROM convoy_ambushes WHERE convoy_id=$1 AND character_id=$2', [c.id, ch.id])).rows[0];
  if (ambushedByMe) throw new GameError('ambusher', "You already ambushed this convoy — you can't ride shotgun on it.");
  ch.energy = Number(ch.energy) - ESCORT_ENERGY;
  const escortPower = effectiveStat(ch, 'muscle', h.owned, { pvpScale: 0.5 })
    + effectiveStat(ch, 'speed', h.owned, { pvpScale: 0.5 }) * 0.5;
  const defBoost = 18 + Math.floor(escortPower / 6);
  // Keep convoys.guards strictly equal to the shipper's paid guards/rig/lead-car defense; live escort defense is
  // derived dynamically from the living escort in ambushConvoy so escort death never strips paid guards or leaves phantom defense.
  await client.query('UPDATE convoy_contracts SET escort_id=$2 WHERE convoy_id=$1', [c.id, ch.id]);
  if (c.owner_character) {
    await h.notify(client, c.owner_character, 'convoy_escorted', { escort: ch.name, defBoost, reward: Number(contract.escort_reward) }).catch(() => {});
  }
  return {
    ok: true,
    op: 'convoy_escort_claimed',
    convoyId: c.id,
    origin: c.origin,
    destination: c.destination,
    reward: Number(contract.escort_reward),
    defBoost,
  };
}

// AMBUSH — once per convoy, win or lose. The owner's character row is never touched.
export async function ambushConvoy(ch: CharacterRecord, convoyId: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertStreetActor(ch, { hospCode: 'hosp', energy: CONVOY.AMBUSH_ENERGY, msgs: {
    jailed: 'No highway work from lockup.',
    safe: "No ambushes while you're to ground — a safehouse is a shield, not a bunker.",
    hosp: 'Not in your condition.',
    energy: `An ambush takes ${CONVOY.AMBUSH_ENERGY} energy.` } });
  if ((Number(ch.ammo) || 0) < CONVOY.AMBUSH_AMMO) throw new GameError('ammo', `An ambush takes ${CONVOY.AMBUSH_AMMO} rounds.`);
  const c = (await client.query('SELECT * FROM convoys WHERE id=$1 FOR UPDATE', [convoyId])).rows[0];
  if (!c || c.status !== 'transit') throw new GameError('no_convoy', 'Nothing on that road.');
  if (arrived(c)) throw new GameError('arrived', 'It already reached the docks.');
  if (c.owner_character === ch.id) throw new GameError('own', "It's your own truck.");
  if (c.owner_character) {
    const ownerLive = (await client.query(
      `SELECT c.id FROM characters c LEFT JOIN accounts a ON a.id = c.account_id
        WHERE c.id=$1 AND c.alive AND COALESCE(a.status, 'active') <> 'banned' LIMIT 1`,
      [c.owner_character],
    )).rows[0];
    if (!ownerLive) throw new GameError('no_convoy', 'Nothing on that road.');
  }
  if (c.owner_gang && h.owned.gangId === c.owner_gang) throw new GameError('family', "That's the family's freight. Omertà.");
  let targetGang: string | null = c.owner_gang || null;
  if (!targetGang && c.owner_character) {
    targetGang = (await client.query('SELECT gang_id FROM gang_members WHERE character_id=$1', [c.owner_character])).rows[0]?.gang_id || null;
  }
  if (targetGang && h.owned.gangId && targetGang !== h.owned.gangId
    && await pactActive(client, h.owned.gangId, targetGang)) {
    throw new GameError('pact', 'A sworn family treaty bars ambushing their freight — break the pact first.');
  }
  const preContract = (await client.query('SELECT cargo_kind, escort_id FROM convoy_contracts WHERE convoy_id=$1', [convoyId])).rows[0];
  if (preContract?.escort_id === ch.id) {
    throw new GameError('escort', "You're riding shotgun on this convoy — you can't ambush your own escort contract.");
  }
  if (ch.loc !== c.origin && ch.loc !== c.destination) {
    throw new GameError('district', `Intercept the convoy at ${districtName(c.origin)} or ${districtName(c.destination)}.`, { district: c.origin });
  }
  const prior = Number(c.ambushes || 0); // = prior HIJACKS
  if (prior >= CONVOY.MAX_AMBUSHES) throw new GameError('spent', 'That road has seen enough — the law is thick out there now.');
  const mine = (await client.query('SELECT 1 FROM convoy_ambushes WHERE convoy_id=$1 AND character_id=$2', [convoyId, ch.id])).rows[0];
  if (mine) throw new GameError('once', 'You already made your play on that run.');
  if (preContract?.cargo_kind !== 'stash') {
    const cap = trunkCap(h);
    if (cap - cargoCount(h.owned.cargo) <= 0) {
      throw new GameError('full', `Your trunk is full (${cargoCount(h.owned.cargo)}/${cap}) — make room before hitting a convoy.`);
    }
  }

  ch.energy = Number(ch.energy) - CONVOY.AMBUSH_ENERGY;
  ch.ammo = Number(ch.ammo) - CONVOY.AMBUSH_AMMO;
  ch.heat = Math.min(100, Number(ch.heat || 0) + CONVOY.AMBUSH_HEAT);
  await h.ledger(client, { characterId: ch.id, currency: 'ammo', amount: -CONVOY.AMBUSH_AMMO, reason: 'convoy:ambush' });
  await bumpStanding(client, h, ch, 'armorer', UNDERWORLD.STEP3.AMBUSH_ARMORER, { action: 'ambush' });
  await bumpStanding(client, h, ch, 'harbor', -UNDERWORLD.STEP3.AMBUSH_HARBOR);
  await client.query('INSERT INTO convoy_ambushes (convoy_id, character_id) VALUES ($1,$2)', [convoyId, ch.id]);
  await client.query('UPDATE convoys SET ambushed=true WHERE id=$1', [convoyId]);

  let turfDef = 0;
  if (c.owner_gang) {
    const held = (await client.query('SELECT id FROM districts WHERE holder_gang=$1', [c.owner_gang])).rows.map((d: DomainValue) => d.id);
    if (held.includes(c.origin) || held.includes(c.destination)) turfDef = CONVOY.TURF_DEF;
  }
  const lockdown = (await activeDecree(client))?.id === 'lockdown' ? COMMISSION.LOCKDOWN_DEF : 0;
  const ord = await activeOrdinance(client);
  const qm = c.owner_gang ? await postPower(client, c.owner_gang, 'quartermaster') * M3.ROSTER_QM_GUARD_DEF : 0;
  const wear = Math.min(1, prior * CONVOY.GUARD_WEAR_BPS / 10000);
  const usedTip = hasActiveInsideTip(ch, ch.loc);
  if (usedTip) {
    await client.query('UPDATE characters SET inside_tip_district=NULL, inside_tip_until=NULL WHERE id=$1', [ch.id]);
    ch.inside_tip_district = null;
    ch.inside_tip_until = null;
  }
  let defenderDef = 0;
  let escortGuardDef = 0;
  let ownerObservatoryEvasion = 0;
  let armoredPermitActive = false;
  let shipperAccountId: string | null = null;
  let jammerUsed = false;
  const defenderId = preContract?.escort_id || c.owner_character || null;
  if (defenderId) {
    const defCh = (await client.query('SELECT * FROM characters WHERE id=$1 AND alive', [defenderId])).rows[0] as CharacterRecord | undefined;
    if (defCh) {
      const defOwned = await loadOwned(client, defCh);
      const defPower = effectiveStat(defCh, 'muscle', defOwned, { pvpScale: 0.5 })
        + effectiveStat(defCh, 'speed', defOwned, { pvpScale: 0.5 }) * 0.5;
      defenderDef = Math.floor(defPower * (preContract?.escort_id ? 0.25 : 0.15));
      if (preContract?.escort_id) {
        escortGuardDef = 18 + Math.floor(defPower / 6);
      }
    }
  }
  const guardDef = (Number(c.guards) + escortGuardDef) * (1 - wear) * (ord?.convoyGuardMult ?? 1);
  if (c.owner_character) {
    const ownerRow = (await client.query('SELECT id, account_id FROM characters WHERE id=$1', [c.owner_character])).rows[0];
    if (ownerRow?.account_id) {
      shipperAccountId = String(ownerRow.account_id);
      const ownerEstate = await estateBonusesOf(client, shipperAccountId);
      ownerObservatoryEvasion = Math.max(0, Math.min(0.25, Number(ownerEstate.ambushEvasionBonus || 0)));
      const ownerCashPerks = await activeCashAuctionPerksOf(client, shipperAccountId);
      if (ownerCashPerks.armoredConvoyPermit) {
        armoredPermitActive = true;
        ownerObservatoryEvasion = Math.min(0.45, Math.max(ownerCashPerks.convoyEvasionBonus, ownerObservatoryEvasion * 2));
      }
      const wornAcct = await wearItemDurability(client, { scope: 'account', id: shipperAccountId }, 'item:signal_jammer', 25);
      jammerUsed = wornAcct.worn || (await wearItemDurability(client, { scope: 'character', id: String(ownerRow.id) }, 'item:signal_jammer', 25)).worn;
    }
  }
  const atkPower = effectiveStat(ch, 'muscle', h.owned, { pvpScale: 0.5 })
    + effectiveStat(ch, 'speed', h.owned, { pvpScale: 0.5 }) * 0.5;
  const atk = (atkPower + rand(30)) * (usedTip ? CRIME_SYNERGY.INSIDE_TIP_AMBUSH_ATK_MULT : 1) * (1 - ownerObservatoryEvasion);
  const def = guardDef + defenderDef + turfDef + lockdown + qm + (jammerUsed ? 18 : 0) + rand(30);
  await h.rngLog(client, ch.id, `convoy:ambush:${convoyId}`,
    Math.round(atk * 100) / 100,
    `${atk > def ? 'hijacked' : 'repelled'} (def ${Math.round(def * 100) / 100}${lockdown ? ', lockdown' : ''}${qm ? `, quartermaster +${qm}` : ''}${ownerObservatoryEvasion > 0 ? ', observatory' : ''}${armoredPermitActive ? ', armored_permit' : ''}${jammerUsed ? ', jammer +18' : ''}${prior ? `, guards worn ${prior}` : ''})`);

  if (atk > def) {
    await client.query('UPDATE convoys SET ambushes=$2 WHERE id=$1', [convoyId, prior + 1]);
    // R2-H6-007: Symmetric 24h per-(shipper, ambusher) pair cooldown + collusion check (same account / same crew / married)
    // suppresses Cut Swiss Steel, Hot Loot drops/pity, Highwayman legend, and War Ops farming on repeat/collusive ping-pong.
    const CONVOY_PAIR_CD_MS = 24 * 3600 * 1000;
    let pairCooldownHit = false;
    let collusivePair = false;
    const unprotectedMarker = !c.is_npc && !c.insured
      ? Boolean((await client.query('SELECT 1 FROM telemetry WHERE id=$1', [`convoy_unprotected:${convoyId}`])).rows[0])
      : false;
    const isUnprotectedPlayerRun = !c.is_npc && !c.insured && (unprotectedMarker || Number(c.guards || 0) <= 0);
    if (!c.is_npc && shipperAccountId && ch.account_id) {
      const attackerAcct = String(ch.account_id);
      if (shipperAccountId === attackerAcct) {
        collusivePair = true;
      } else {
        const sameCrew = (await client.query(
          `SELECT 1 FROM crew_members a JOIN crew_members b ON a.crew_id = b.crew_id
            WHERE a.account_id=$1 AND b.account_id=$2 LIMIT 1`,
          [attackerAcct, shipperAccountId],
        )).rows[0];
        if (sameCrew) collusivePair = true;
        if (!collusivePair) {
          const spouse = await marriedPartnerAccount(client, attackerAcct);
          if (spouse && String(spouse) === shipperAccountId) collusivePair = true;
        }
        const [acctA, acctB] = [attackerAcct, shipperAccountId].sort();
        const pairKey = `convoy_pair:${acctA}:${acctB}`;
        const prevPair = (await client.query('SELECT at FROM telemetry WHERE id=$1 FOR UPDATE', [pairKey])).rows[0];
        if (prevPair?.at && Date.now() - new Date(prevPair.at).getTime() < CONVOY_PAIR_CD_MS) {
          pairCooldownHit = true;
        }
        await client.query(
          `INSERT INTO telemetry (id, account_id, event, props, at)
           VALUES ($1, $2, 'convoy_ambush_pair', $3, now())
           ON CONFLICT (id) DO UPDATE SET props=EXCLUDED.props, at=now()`,
          [pairKey, attackerAcct, JSON.stringify({ convoyId, attacker: attackerAcct, shipper: shipperAccountId })],
        );
      }
    }
    const rewardsBlocked = collusivePair || pairCooldownHit;
    const contract = (await client.query('SELECT * FROM convoy_contracts WHERE convoy_id=$1 FOR UPDATE', [convoyId])).rows[0];
    if (contract?.cargo_kind === 'stash') {
      const remStash = Math.floor(Number(contract.drug_qty || 0));
      const grab = Math.min(remStash, Math.max(10, Math.floor(remStash * 0.40)));
      // Bonded insured freight loses 50%; unprotected ($0) player convoys lose 25% in transit so zero-loss ping-pong is impossible.
      const raiderGrab = c.insured
        ? Math.floor(grab * 0.5)
        : (isUnprotectedPlayerRun ? Math.floor(grab * 0.75) : grab);
      const q = Number(contract.drug_quality || 100) / 100;
      const lossValue = Math.floor((drugOf(contract.drug_id)?.base || 120) * q * grab);
      const raiderVal = Math.floor((drugOf(contract.drug_id)?.base || 120) * q * raiderGrab);
      if (raiderGrab > 0) {
        const cur = (h.owned.stash || []).find((s: DomainValue) => s.drug_id === contract.drug_id);
        if (cur) {
          const tot = Number(cur.qty) + raiderGrab;
          cur.quality = (Number(cur.qty) * Number(cur.quality || 1) + raiderGrab * q) / tot;
          cur.qty = tot;
        } else {
          h.owned.stash.push({ drug_id: contract.drug_id, qty: raiderGrab, quality: q });
        }
      }
      if (grab > 0) {
        await client.query('UPDATE convoy_contracts SET drug_qty=$2 WHERE convoy_id=$1', [convoyId, remStash - grab]);
      }
      if (c.insured && lossValue > 0)
        await client.query('UPDATE convoys SET insured_loss=$2 WHERE id=$1', [convoyId, Number(c.insured_loss || 0) + lossValue]);
      if (!rewardsBlocked) {
        await bumpFreight(client, ch, 'hijack', raiderVal);
        if (h.bumpDaily) await h.bumpDaily(client, ch.id, 'convoy', 1);
      }
      let hotLootDrop: Record<string, unknown> | null = null;
      const hotLootEligible = !rewardsBlocked && raiderGrab > 0 && (!isUnprotectedPlayerRun || raiderVal >= 40_000);
      if (hotLootEligible) {
        await client.query('SAVEPOINT ambush_stash_hl');
        try {
          const hl = await rollActivityHotLoot(client, h, ch, {
            source: 'convoy_ambush',
            dropChance: 0.28,
            pityDelta: 1,
            isHuman: !h.acct?.agent_flag,
          });
          hotLootDrop = hl.drop;
          await client.query('RELEASE SAVEPOINT ambush_stash_hl');
        } catch {
          await client.query('ROLLBACK TO SAVEPOINT ambush_stash_hl').catch(() => {});
        }
      }
      let warOpsPoints = 0;
      if (!rewardsBlocked) {
        if (targetGang && h.owned.gangId && targetGang !== h.owned.gangId) {
          const warNext = await recordInfrastructureWarPoints(client, h.owned.gangId, targetGang, 3, ch.id);
          if (warNext > 0) warOpsPoints = 3;
        }
        if (warOpsPoints === 0 && h.owned.gangId) {
          const cWar = await recordCartelWarOps(client, h.owned.gangId, 3, ch.id, ch, h.acct);
          if (cWar.added > 0) warOpsPoints = cWar.added;
        }
      }
      const steelBonus = (!rewardsBlocked && (warOpsPoints > 0 || (lossValue >= 40_000 && !isUnprotectedPlayerRun))) ? 1 : 0;
      if (steelBonus > 0) ch.shipment = Number(ch.shipment || 0) + steelBonus;
      if (c.owner_character) await h.notify(client, c.owner_character, 'convoy_hit', { from: c.origin, to: c.destination, taken: grab, cargoKind: 'stash', bonded: !!c.insured });
      bus.emit('streets', { type: 'convoy_hijacked', by: ch.name, from: c.origin, to: c.destination });
      await h.track(client, ch.account_id, 'convoy_ambush', { win: true, taken: raiderGrab, cargoKind: 'stash', bonded: !!c.insured, ...(rewardsBlocked ? { pairCooldown: true } : {}) });
      return { ok: true, win: true, cargoKind: 'stash', drug: contract.drug_id, taken: raiderGrab, lostByShipper: grab, bonded: !!c.insured, trunkFull: false, ...(rewardsBlocked ? { pairCooldown: true } : {}), ...(warOpsPoints ? { warOpsPoints } : {}), ...(steelBonus ? { steelBonus } : {}), ...(hotLootDrop ? { hotLootDrop } : {}) };
    }
    // take what the trunk holds — insured freight is bonded (50% lost); unprotected ($0) player convoys lose 25% in transit (R2-H6-007);
    // gated goods above the ambusher's level are skipped (R2-H6-008).
    const manifest = await manifestOf(client, convoyId);
    const ambusherLvl = levelOf(Number(ch.respect));
    const cap = trunkCap(h);
    let space = Math.max(0, cap - cargoCount(h.owned.cargo));
    let taken = 0, lostUnits = 0, lossValue = 0, raiderValue = 0, skippedGated = 0;
    for (const m of manifest) {
      if (space <= 0) break;
      if (ambusherLvl < goodMinLevelOf(m.good_id)) {
        skippedGated += Number(m.qty || 0);
        continue;
      }
      const available = Number(m.qty);
      const grab = c.insured ? Math.min(available, space * 2) : Math.min(available, space);
      const raiderKeep = c.insured
        ? Math.min(space, Math.floor(grab * 0.5))
        : (isUnprotectedPlayerRun ? Math.min(space, Math.floor(grab * 0.75)) : grab);
      space -= raiderKeep; taken += raiderKeep; lostUnits += grab;
      const unitPrice = goodPriceOf(m.good_id, c.destination);
      lossValue += unitPrice * grab;
      raiderValue += unitPrice * raiderKeep;
      if (raiderKeep > 0) {
        h.owned.cargo[m.good_id] = (h.owned.cargo[m.good_id] || 0) + raiderKeep;
        await setCargo(client, ch.id, m.good_id, h.owned.cargo[m.good_id]);
      }
      await client.query('UPDATE convoy_cargo SET qty = $3 WHERE convoy_id=$1 AND good_id=$2', [convoyId, m.good_id, available - grab]);
    }
    if (c.insured && lossValue > 0)
      await client.query('UPDATE convoys SET insured_loss=$2 WHERE id=$1', [convoyId, Number(c.insured_loss || 0) + lossValue]);
    if (!rewardsBlocked && raiderValue > 0) {
      await bumpFreight(client, ch, 'hijack', raiderValue); // THE HIGHWAYMAN legend (Tier-4) — the value taken off the road
      if (h.bumpDaily) await h.bumpDaily(client, ch.id, 'convoy', 1);
    }
    let hotLootDrop: Record<string, unknown> | null = null;
    const hotLootEligible = !rewardsBlocked && taken > 0 && (!isUnprotectedPlayerRun || raiderValue >= 40_000);
    if (hotLootEligible) {
      await client.query('SAVEPOINT ambush_hl');
      try {
        const hl = await rollActivityHotLoot(client, h, ch, {
          source: 'convoy_ambush',
          dropChance: 0.28,
          pityDelta: 1,
          isHuman: !h.acct?.agent_flag,
        });
        hotLootDrop = hl.drop;
        await client.query('RELEASE SAVEPOINT ambush_hl');
      } catch {
        await client.query('ROLLBACK TO SAVEPOINT ambush_hl').catch(() => {});
      }
    }
    let warOpsPoints = 0;
    if (!rewardsBlocked && lostUnits > 0) {
      if (targetGang && h.owned.gangId && targetGang !== h.owned.gangId) {
        const warNext = await recordInfrastructureWarPoints(client, h.owned.gangId, targetGang, 3, ch.id);
        if (warNext > 0) warOpsPoints = 3;
      }
      if (warOpsPoints === 0 && h.owned.gangId) {
        const cWar = await recordCartelWarOps(client, h.owned.gangId, 3, ch.id, ch, h.acct);
        if (cWar.added > 0) warOpsPoints = cWar.added;
      }
    }
    const steelBonus = (!rewardsBlocked && (warOpsPoints > 0 || (lossValue >= 40_000 && !isUnprotectedPlayerRun))) ? 1 : 0;
    if (steelBonus > 0) ch.shipment = Number(ch.shipment || 0) + steelBonus;
    if (c.owner_character) await h.notify(client, c.owner_character, 'convoy_hit', { from: c.origin, to: c.destination, taken: lostUnits, bonded: !!c.insured }); // NPC convoys have no owner to notify (step three)
    bus.emit('streets', { type: 'convoy_hijacked', by: ch.name, from: c.origin, to: c.destination });
    await h.track(client, ch.account_id, 'convoy_ambush', { win: true, taken, bonded: !!c.insured, ...(rewardsBlocked ? { pairCooldown: true } : {}) });
    return { ok: true, win: true, taken, lostByShipper: lostUnits, bonded: !!c.insured, trunkFull: space <= 0, ...(skippedGated > 0 ? { skippedGated } : {}), ...(rewardsBlocked ? { pairCooldown: true } : {}), ...(warOpsPoints ? { warOpsPoints } : {}), ...(steelBonus ? { steelBonus } : {}), ...(hotLootDrop ? { hotLootDrop } : {}) };
  }
  ch.health = Math.max(1, Number(ch.health) - (20 + Math.floor(rand(20))));
  ch.hosp_until = new Date(Date.now() + CONVOY.FAIL_HOSP_MS);
  if (c.owner_character) await h.notify(client, c.owner_character, 'convoy_defended', { from: c.origin, to: c.destination }); // NPC convoys have no owner (step three)
  await h.track(client, ch.account_id, 'convoy_ambush', { win: false });
  return { ok: true, win: false, hospSeconds: Math.ceil(CONVOY.FAIL_HOSP_MS / 1000) };
}

export async function collectConvoy(
  ch: CharacterRecord,
  convoyId: DomainValue,
  client: PoolClientLike,
  h: ActionContext,
  prelocked?: ReadonlySet<string> | null,
) {
  if (jailed(ch)) throw new GameError('jailed', 'No collecting from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', 'Not in your condition — sign for freight once you leave the ward.');
  if (safeHoused(ch)) throw new GameError('safe', "Nobody signs for freight from a safehouse — come out first.");
  if (witproActive(ch)) throw new GameError('witpro', "Nobody signs for freight from witness protection — come out first.");
  const c = (await client.query('SELECT * FROM convoys WHERE id=$1 FOR UPDATE', [convoyId])).rows[0];
  if (!c || c.owner_character !== ch.id) throw new GameError('no_convoy', 'Not your shipment.');
  if (c.status !== 'transit') throw new GameError('no_convoy', 'Nothing to collect.');
  if (!arrived(c)) throw new GameError('en_route', 'Still on the road.');
  if (ch.loc !== c.destination) throw new GameError('district', `The freight lands at ${districtName(c.destination)} — be there.`, { district: c.destination });
  const contract = (await client.query('SELECT * FROM convoy_contracts WHERE convoy_id=$1 FOR UPDATE', [convoyId])).rows[0];
  if (prelocked && contract?.escort_id && !prelocked.has(String(contract.escort_id))) {
    throw new GameError('contention', 'Convoy escort shifted — retry.');
  }
  const isStash = contract?.cargo_kind === 'stash';
  const manifest = isStash ? [] : await manifestOf(client, convoyId);
  let plannedCollectedValue = 0;
  if (isStash) {
    const stashQty = Math.floor(Number(contract.drug_qty || 0));
    if (stashQty > 0) {
      const landedQ = Math.min(1.8, Number(contract.drug_quality || 100) / 100);
      plannedCollectedValue = Math.floor((drugOf(contract.drug_id)?.base || 120) * landedQ * stashQty);
    }
  } else {
    const cap = trunkCap(h);
    let previewSpace = Math.max(0, cap - cargoCount(h.owned.cargo));
    const onBoard = manifest.reduce((s: DomainValue, m: DomainValue) => s + Number(m.qty), 0);
    if (onBoard > 0 && previewSpace <= 0) {
      throw new GameError('full', `Your trunk is full — ${cargoCount(h.owned.cargo)}/${cap}. `
        + `Sell or drop something and come back; the freight keeps at the dock.`);
    }
    for (const m of manifest) {
      const grab = Math.min(Number(m.qty), previewSpace);
      previewSpace -= grab;
      if (grab > 0) plannedCollectedValue += goodPriceOf(m.good_id, c.destination) * grab;
    }
  }
  let toll = 0;
  let tollHolder: string | null = null;
  const destRow = (await client.query(
    'SELECT holder_gang, customs_toll_bps, customs_blockade_until FROM districts WHERE id=$1',
    [c.destination],
  )).rows[0];
  const holder = destRow?.holder_gang;
  if (holder && holder !== c.owner_gang && plannedCollectedValue > 0) {
    let effTollBps = CONVOY.TOLL_BPS;
    if (destRow?.customs_blockade_until && new Date(destRow.customs_blockade_until) > new Date()) {
      effTollBps = Number(destRow.customs_toll_bps ?? CONVOY.TOLL_BPS);
      const shipperGang = c.owner_gang || h.owned?.gangId || null;
      if (shipperGang) {
        const sg = (await client.query('SELECT war_with, war_until FROM gangs WHERE id=$1', [shipperGang])).rows[0];
        if (sg && sg.war_with === holder && sg.war_until && new Date(sg.war_until) > new Date()) {
          effTollBps = Math.min(1200, effTollBps * 2);
        }
      }
    }
    const tollMult = (await haulerRep(client, ch.account_id)).tollMult;
    const requiredToll = Math.floor(plannedCollectedValue * effTollBps / 10000 * tollMult);
    if (requiredToll > 0) {
      const holderRow = (await client.query('SELECT id FROM gangs WHERE id=$1 FOR UPDATE', [holder])).rows[0];
      if (holderRow) {
        const availCash = Math.max(0, Math.floor(Number(ch.cash)));
        const availBank = Math.max(0, Math.floor(Number(ch.bank)));
        if (availCash + availBank < requiredToll) {
          throw new GameError(
            'cash',
            `Customs toll at ${districtName(c.destination)} runs ${usd(requiredToll)} — bring the cash or cleared bank to clear the dock.`,
            { requiredToll },
          );
        }
        toll = requiredToll;
        tollHolder = String(holderRow.id);
      }
    }
  }
  let taken = 0, left = 0, collectedValue = 0;
  if (isStash) {
    const stashQty = Math.floor(Number(contract.drug_qty || 0));
    if (stashQty > 0) {
      const landedQ = Math.min(1.8, Number(contract.drug_quality || 100) / 100);
      const cur = (h.owned.stash || []).find((s: DomainValue) => s.drug_id === contract.drug_id);
      if (cur) {
        const tot = Number(cur.qty) + stashQty;
        cur.quality = (Number(cur.qty) * Number(cur.quality || 1) + stashQty * landedQ) / tot;
        cur.qty = tot;
      } else {
        h.owned.stash.push({ drug_id: contract.drug_id, qty: stashQty, quality: landedQ });
      }
      taken = stashQty;
      collectedValue = Math.floor((drugOf(contract.drug_id)?.base || 120) * landedQ * stashQty);
      await client.query('UPDATE convoy_contracts SET drug_qty=0 WHERE convoy_id=$1', [convoyId]);
    }
  } else {
    const cap = trunkCap(h);
    let space = Math.max(0, cap - cargoCount(h.owned.cargo));
    for (const m of manifest) {
      const grab = Math.min(Number(m.qty), space);
      space -= grab; taken += grab; left += Number(m.qty) - grab;
      if (grab > 0) {
        collectedValue += goodPriceOf(m.good_id, c.destination) * grab;
        h.owned.cargo[m.good_id] = (h.owned.cargo[m.good_id] || 0) + grab;
        await setCargo(client, ch.id, m.good_id, h.owned.cargo[m.good_id]);
        await client.query('UPDATE convoy_cargo SET qty = $3 WHERE convoy_id=$1 AND good_id=$2', [convoyId, m.good_id, Number(m.qty) - grab]);
        const liqCredit = Math.floor(grab * 0.5);
        if (liqCredit > 0) {
          await client.query(
            `UPDATE goods_market_liquidity
                SET bought = GREATEST(0, bought - $4),
                    human_bought = GREATEST(0, LEAST(human_bought - $4, bought - $4))
              WHERE price_block=$1 AND district=$2 AND good_id=$3`,
            [priceBlock(), c.destination, m.good_id, liqCredit],
          );
        }
      }
    }
  }
  if (taken > 0) {
    await client.query(
      `INSERT INTO district_pulse (district, price_block, freight_landed, updated_at)
       VALUES ($1, $2, $3, now())
       ON CONFLICT (district, price_block)
       DO UPDATE SET freight_landed = district_pulse.freight_landed + EXCLUDED.freight_landed, updated_at = now()`,
      [c.destination, priceBlock(), taken],
    );
  }
  await bumpFreight(client, ch, 'deliver', collectedValue); // THE TEAMSTER legend (Tier-4) — clean freight landed
  if (toll > 0 && tollHolder) {
    const availCash = Math.max(0, Math.floor(Number(ch.cash)));
    const fromPocket = Math.min(toll, availCash);
    const fromBank = toll - fromPocket;
    const upd = await client.query('UPDATE gangs SET treasury = treasury + $2 WHERE id=$1', [tollHolder, toll]);
    if (upd.rowCount) {
      ch.cash = Number(ch.cash) - fromPocket;
      ch.bank = Number(ch.bank) - fromBank;
      ch.bank_intransit = Math.min(Number(ch.bank_intransit || 0), Math.max(0, Number(ch.bank)));
      await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -toll, reason: 'convoy:toll' });
    } else toll = 0;
  }
  let insurance = 0;
  if (c.insured && Number(c.insured_loss) > 0) {
    // True risk-pooled 50% coverage (bounded by the live pool). Collusion is closed structurally at ambush time
    // because insured freight is bonded (raiders keep only 50%, so raider + insurer <= 100% - premium < 100%).
    const pool = Number((await client.query('SELECT pool FROM convoy_insurance WHERE id=1 FOR UPDATE')).rows[0].pool);
    const rawClaim = Math.floor(Number(c.insured_loss) * CONVOY.INSURE_PAYOUT_BPS / 10000);
    insurance = Math.min(rawClaim, Math.max(0, Math.floor(pool)));
    if (insurance > 0) {
      ch.cash = Number(ch.cash) + insurance;
      await client.query('UPDATE convoy_insurance SET pool=$1 WHERE id=1', [pool - insurance]);
      await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: insurance, reason: 'convoy:payout' });
    }
    await client.query('UPDATE convoys SET insured_loss=0 WHERE id=$1', [convoyId]);
  }
  let escortPaid = 0, escortRefunded = 0, streetTaxTake = 0;
  let hotLootDrop: Record<string, unknown> | null = null;
  if (left === 0) {
    if (contract) {
      const reward = Math.floor(Number(contract.escort_reward || 0));
      await client.query('DELETE FROM convoy_contracts WHERE convoy_id=$1', [convoyId]);
      if (reward > 0) {
        const escortFulfilled = Boolean(contract.escort_id) && (taken > 0 || !c.ambushed);
        const escortAlive = escortFulfilled
          ? (await client.query('SELECT id FROM characters WHERE id=$1 AND alive', [contract.escort_id])).rows[0]
          : null;
        if (escortAlive) {
          const take = Math.ceil(reward * 0.03);
          const net = reward - take;
          const paidEsc = await client.query('UPDATE characters SET cash = cash + $2 WHERE id=$1 AND alive RETURNING id', [escortAlive.id, net]);
          if (paidEsc.rowCount) {
            await h.ledger(client, { characterId: escortAlive.id, currency: 'cash', amount: net, reason: 'convoy:escort:pay', counterparty: convoyId });
            if (take > 0) {
              await h.ledger(client, { currency: 'cash', amount: -take, reason: 'convoy:escort:take', counterparty: convoyId });
              streetTaxTake = take;
            }
            await h.notify(client, escortAlive.id, 'convoy_escort_paid', { from: c.origin, to: c.destination, net });
            escortPaid = net;
          } else {
            await h.ledger(client, { characterId: null, currency: 'cash', amount: -reward, reason: 'convoy:escort:death', counterparty: convoyId });
          }
        } else if (escortFulfilled) {
          // Escort fulfilled the transit and died before collection: never refund the shipper.
          await h.ledger(client, { characterId: null, currency: 'cash', amount: -reward, reason: 'convoy:escort:death', counterparty: convoyId });
        } else {
          ch.cash = Number(ch.cash) + reward;
          await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: reward, reason: 'convoy:escort:refund', counterparty: convoyId });
          escortRefunded = reward;
        }
      }
    }
    await client.query("UPDATE convoys SET status='done' WHERE id=$1", [convoyId]);
    if (taken > 0) {
      await bumpMastery(client, h, ch, 'commerce', 'convoy');
      await bumpStanding(client, h, ch, 'harbor', 3, { action: 'collect' }); // landed freight seals the relationship
      if (h.bumpDaily) await h.bumpDaily(client, ch.id, 'convoy', 1);
      await client.query('SAVEPOINT convoy_hl');
      try {
        const hl = await rollActivityHotLoot(client, h, ch, {
          source: 'convoy_deliver',
          dropChance: 0.25,
          pityDelta: 1,
          isHuman: !h.acct?.agent_flag,
        });
        hotLootDrop = hl.drop;
        await client.query('RELEASE SAVEPOINT convoy_hl');
      } catch {
        await client.query('ROLLBACK TO SAVEPOINT convoy_hl').catch(() => {});
      }
    }
  }
  if (streetTaxTake > 0) {
    await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [streetTaxTake]);
  }
  return {
    ok: true,
    ...(isStash ? { cargoKind: 'stash', drug: contract.drug_id } : {}),
    collected: taken,
    remaining: left,
    toll,
    insurance,
    ...(escortPaid > 0 ? { escortPaid } : {}),
    ...(escortRefunded > 0 ? { escortRefunded } : {}),
    ...(hotLootDrop ? { hotLootDrop } : {}),
  };
}

export async function spawnNpcConvoys(pool: DbPool) {
  const live = Number((await pool.query("SELECT COUNT(*) n FROM convoys WHERE is_npc AND status='transit'")).rows[0].n);
  let spawned = 0;
  for (let i = live; i < CONVOY.NPC.TARGET; i++) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const ds = [...DISTRICTS];
      const fpDist = flashpointOf().districtId;
      const origin = i === live && ds.some((d: DomainValue) => d.id === fpDist)
        ? fpDist
        : ds[Math.floor(Math.random() * ds.length)].id;
      let destination = origin; while (destination === origin) destination = ds[Math.floor(Math.random() * ds.length)].id;
      const good = CONVOY.NPC.GOODS[Math.floor(Math.random() * CONVOY.NPC.GOODS.length)];
      const qty = CONVOY.NPC.MIN_QTY + Math.floor(Math.random() * (CONVOY.NPC.MAX_QTY - CONVOY.NPC.MIN_QTY + 1));
      const tierId = CONVOY.NPC.GUARDS[Math.floor(Math.random() * CONVOY.NPC.GUARDS.length)];
      const def = (guardTierOf(tierId) || CONVOY.GUARD_TIERS[0]).def;
      const id = uid(); const now = new Date(); const arrives = new Date(now.getTime() + convoyMs());
      await client.query(
        "INSERT INTO convoys (id, owner_character, is_npc, owner_gang, origin, destination, status, guards, departed_at, arrives_at) VALUES ($1,NULL,true,NULL,$2,$3,'transit',$4,$5,$6)",
        [id, origin, destination, def, now, arrives]);
      await client.query('INSERT INTO convoy_cargo (convoy_id, good_id, qty) VALUES ($1,$2,$3)', [id, good, qty]);
      await client.query('COMMIT'); spawned++;
    } catch (e: DomainValue) { await client.query('ROLLBACK').catch(() => {}); console.error('[spawnNpcConvoys]', e?.code || e?.message || e); } finally { client.release(); }
  }
  return { spawned };
}
export async function despawnArrivedNpc(pool: DbPool) {
  const due = (await pool.query("SELECT id FROM convoys WHERE is_npc AND status='transit' AND arrives_at <= now()")).rows;
  let despawned = 0;
  for (const { id } of due) {
    const client = await pool.connect();
    try { // one txn per truck: the three deletes land together (no orphan cargo on a mid-despawn crash) — RED-TEAM hardening
      await client.query('BEGIN');
      await client.query('DELETE FROM convoy_cargo WHERE convoy_id=$1', [id]);
      await client.query('DELETE FROM convoy_ambushes WHERE convoy_id=$1', [id]);
      await client.query('DELETE FROM convoys WHERE id=$1', [id]);
      await client.query('COMMIT'); despawned++;
    } catch (e: DomainValue) { await client.query('ROLLBACK').catch(() => {}); console.error('[despawnArrivedNpc]', id, e?.code || e?.message || e); } finally { client.release(); }
  }
  return { despawned };
}

export async function buyRig(ch: CharacterRecord, kind: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No shopping for trucks from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care — buy a rig once you leave the ward.");
  if (safeHoused(ch)) throw new GameError('safe', "No shopping for trucks while you're to ground — come out first.");
  if (witproActive(ch)) throw new GameError('witpro', 'No shopping for trucks under witness protection.');
  const cfg = rigOf(kind);
  if (!cfg) throw new GameError('bad_rig', 'No such rig — Panel Van, Box Truck, Armored Hauler, The Semi.');
  if (levelOf(Number(ch.respect)) < cfg.minLvl) throw new GameError('level', `${art(cfg.name, 'The')} is for level ${cfg.minLvl}+.`);
  const existing = (await client.query('SELECT * FROM rigs WHERE character_id=$1 FOR UPDATE', [ch.id])).rows[0];
  if (existing) {
    const oldCfg = rigOf(existing.kind);
    if (!oldCfg || cfg.cost <= oldCfg.cost) {
      throw new GameError('already', 'You run one rig — sell the old one first if you want a smaller or identical truck.');
    }
    if (await myActive(client, ch.id)) {
      throw new GameError('busy', 'Finish or cancel your active convoy before trading up your rig.');
    }
    const tradeIn = Math.floor(oldCfg.cost * 0.5);
    const netCost = cfg.cost - tradeIn;
    if (Number(ch.cash) < netCost) {
      throw new GameError('cash', `${art(cfg.name, 'The')} runs ${usd(netCost)} after your ${usd(tradeIn)} trade-in.`);
    }
    ch.cash = Number(ch.cash) - netCost;
    await client.query('UPDATE rigs SET kind=$2, armor_lvl=0, engine_lvl=0 WHERE character_id=$1', [ch.id, cfg.id]);
    if (tradeIn > 0) {
      await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: tradeIn, reason: 'convoy:rig:sell' });
    }
    await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -cfg.cost, reason: 'convoy:rig' });
    return { ok: true, op: 'rig', rig: cfg.id, name: cfg.name, cost: netCost, fullCost: cfg.cost, tradeIn, tradedFrom: oldCfg.id, armor: cfg.armor };
  }
  if (Number(ch.cash) < cfg.cost) throw new GameError('cash', `${art(cfg.name, 'The')} runs ${usd(cfg.cost)}.`);
  ch.cash = Number(ch.cash) - cfg.cost;
  await client.query('INSERT INTO rigs (character_id, kind) VALUES ($1,$2)', [ch.id, cfg.id]);
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -cfg.cost, reason: 'convoy:rig' });
  return { ok: true, op: 'rig', rig: cfg.id, name: cfg.name, cost: cfg.cost, armor: cfg.armor };
}

export async function sellRig(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No selling trucks from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care — sell your rig once you leave the ward.");
  if (safeHoused(ch)) throw new GameError('safe', "No selling trucks while you're to ground — come out first.");
  if (witproActive(ch)) throw new GameError('witpro', 'No selling trucks under witness protection.');
  const rig = (await client.query('SELECT * FROM rigs WHERE character_id=$1 FOR UPDATE', [ch.id])).rows[0];
  if (!rig) throw new GameError('no_rig', "You don't own a rig to sell.");
  if (await myActive(client, ch.id)) {
    throw new GameError('busy', 'Finish or cancel your active convoy before selling your rig.');
  }
  const oldCfg = rigOf(rig.kind);
  if (!oldCfg) throw new GameError('bad_rig', 'No such rig on file.');
  const refund = Math.floor(oldCfg.cost * 0.5);
  await client.query('DELETE FROM rigs WHERE character_id=$1', [ch.id]);
  if (refund > 0) {
    ch.cash = Number(ch.cash) + refund;
    await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: refund, reason: 'convoy:rig:sell' });
  }
  return { ok: true, op: 'rig:sell', sold: oldCfg.id, name: oldCfg.name, refund };
}

export async function upgradeRig(ch: CharacterRecord, track: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No wrenching from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care — wrench on the rig once you leave the ward.");
  if (safeHoused(ch)) throw new GameError('safe', "No wrenching on trucks while you're to ground — come out first.");
  if (witproActive(ch)) throw new GameError('witpro', 'No wrenching on trucks under witness protection.');
  const t = track === 'engine' ? 'engine' : 'armor';
  const rig = (await client.query('SELECT * FROM rigs WHERE character_id=$1 FOR UPDATE', [ch.id])).rows[0];
  if (!rig) throw new GameError('no_rig', 'Buy a rig first.');
  const lvlCol = t === 'engine' ? 'engine_lvl' : 'armor_lvl';
  const cur = Number(rig[lvlCol] || 0);
  if (cur >= CONVOY.RIG_UPGRADE_MAX) throw new GameError('maxed', `The ${t} is as built as it gets.`);
  const cost = rigUpgradeCost(rigOf(rig.kind), cur);
  if (Number(ch.cash) < cost) throw new GameError('cash', `The next ${t} level runs ${usd(cost)}.`);
  ch.cash = Number(ch.cash) - cost;
  await client.query(`UPDATE rigs SET ${lvlCol}=$2 WHERE character_id=$1`, [ch.id, cur + 1]); // ABSOLUTE write (pg-mem INT-arith quirk)
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -cost, reason: 'convoy:rig:up' });
  return { ok: true, op: 'rig:up', track: t, level: cur + 1, max: CONVOY.RIG_UPGRADE_MAX, cost };
}

export async function convoyLeaderboard(pool: DbPool) {
  const q = async (col: DomainValue) => (await pool.query(
    `SELECT a.${col} v, c.name FROM account_persistent a
       JOIN characters c ON c.account_id = a.account_id AND c.alive
      WHERE a.${col} > 0 AND NOT a.agent_flag AND NOT c.is_npc ORDER BY a.${col} DESC, c.name LIMIT 15`)).rows;
  const teamsters = (await q('freight_delivered')).map((r: DomainValue, i: DomainValue) => ({ pos: i + 1, name: r.name, value: Number(r.v), rank: haulerRankOf(r.v).title }));
  const highwaymen = (await q('freight_hijacked')).map((r: DomainValue, i: DomainValue) => ({ pos: i + 1, name: r.name, value: Number(r.v), rank: banditRankOf(r.v).title }));
  return { teamsters, highwaymen };
}

export async function sweepConvoyHauls(pool: DbPool) {
  const r = await pool.query('DELETE FROM convoy_hauls WHERE at < now() - $1::interval',
    [`${Math.floor(CONVOY.HAULS_RETENTION_MS / 1000)} seconds`]);
  return { swept: r.rowCount || 0 };
}

async function topWeekFallback(pool: DbPool, kind: DomainValue) {
  const since = new Date(Date.now() - CONVOY.CONTEST_WINDOW_MS);
  const rows = (await pool.query('SELECT account_id, value FROM convoy_hauls WHERE kind=$1 AND at > $2', [kind, since])).rows;
  if (!rows.length) return null;
  const agents = new Set((await pool.query('SELECT account_id FROM account_persistent WHERE agent_flag')).rows.map((a: DomainValue) => a.account_id));
  const tally: DomainRow = {};
  for (const r of rows) { if (agents.has(r.account_id)) continue; tally[r.account_id] = (tally[r.account_id] || 0) + Number(r.value); }
  const ranked = Object.entries(tally).sort((a: DomainValue, b: DomainValue) => b[1] - a[1]);
  for (const [accountId, value] of ranked) {
    const who = (await pool.query('SELECT name FROM characters WHERE account_id=$1 AND alive LIMIT 1', [accountId])).rows[0];
    if (who) return { name: who.name, value: Math.floor(value) };
  }
  return null;
}

export async function convoyBoard(pool: DomainValue, characterId: DomainValue, actor: DomainValue = null) {
  const hasChar = Boolean(characterId);
  const canBatchJson = Boolean(
    pool && (typeof pool.connect === 'function' || typeof pool.release === 'function' || pool.isPgQueryable),
  );
  let rows: DomainValue[];
  let npc: DomainValue[];
  let cargo: DomainValue[];
  let actorState: DomainValue;
  let myGang: DomainValue;
  let tried: Set<DomainValue>;
  let mine: DomainValue;
  let acct: DomainValue;
  let rigRow: DomainValue;
  let roadBoss: DomainValue;
  let teamsterOfWeek: DomainValue;
  if (canBatchJson) {
    const since = new Date(Date.now() - CONVOY.CONTEST_WINDOW_MS);
    const boardRow = (await pool.query(
      `SELECT
         COALESCE((SELECT json_agg(t) FROM (
           SELECT c.*, ch.name AS owner,
                  ct.cargo_kind, ct.drug_id, ct.drug_qty, ct.drug_quality, ct.escort_reward, ct.escort_id
             FROM convoys c
             JOIN characters ch ON ch.id = c.owner_character
             LEFT JOIN convoy_contracts ct ON ct.convoy_id = c.id
            WHERE c.status='transit' AND NOT c.is_npc AND c.arrives_at > now()
            ORDER BY c.arrives_at ASC LIMIT 30
         ) t), '[]'::json) AS rows,
         COALESCE((SELECT json_agg(t) FROM (
           SELECT * FROM convoys WHERE is_npc AND status='transit' AND arrives_at > now() ORDER BY arrives_at ASC LIMIT 30
         ) t), '[]'::json) AS npc,
         COALESCE((SELECT json_agg(t) FROM (
           SELECT convoy_id, good_id, qty FROM convoy_cargo WHERE qty > 0
         ) t), '[]'::json) AS cargo,
         CASE WHEN $1 <> '' AND NOT $3 THEN (
           SELECT row_to_json(t) FROM (
             SELECT loc, jail_until, hosp_until, safe_until, witpro_until, energy, ammo FROM characters WHERE id=$1
           ) t
         ) ELSE NULL END AS actor_state,
         CASE WHEN $1 <> '' THEN (
           SELECT gang_id FROM gang_members WHERE character_id=$1 LIMIT 1
         ) ELSE NULL END AS my_gang,
         CASE WHEN $1 <> '' THEN COALESCE((SELECT json_agg(ca.convoy_id) FROM convoy_ambushes ca
           JOIN convoys c ON c.id=ca.convoy_id AND c.status='transit'
          WHERE ca.character_id=$1), '[]'::json) ELSE '[]'::json END AS tried,
         CASE WHEN $1 <> '' THEN (
           SELECT row_to_json(t) FROM (
             SELECT * FROM convoys WHERE owner_character=$1 AND status IN ('loading','transit') LIMIT 1
           ) t
         ) ELSE NULL END AS mine,
         CASE WHEN $1 <> '' THEN (
           SELECT row_to_json(t) FROM (
             SELECT ap.freight_delivered, ap.freight_hijacked
               FROM account_persistent ap JOIN characters c ON c.account_id=ap.account_id
              WHERE c.id=$1 LIMIT 1
           ) t
         ) ELSE NULL END AS acct,
         CASE WHEN $1 <> '' THEN (
           SELECT row_to_json(t) FROM (SELECT * FROM rigs WHERE character_id=$1 LIMIT 1) t
         ) ELSE NULL END AS rig_row,
         (SELECT row_to_json(t) FROM (
           SELECT c.name, FLOOR(SUM(h.value))::bigint AS value
             FROM convoy_hauls h
             JOIN characters c ON c.account_id = h.account_id AND c.alive
             JOIN account_persistent ap ON ap.account_id = h.account_id AND NOT ap.agent_flag
            WHERE h.kind = 'hijack' AND h.at > $2
            GROUP BY h.account_id, c.name
            ORDER BY SUM(h.value) DESC
            LIMIT 1
         ) t) AS road_boss,
         (SELECT row_to_json(t) FROM (
           SELECT c.name, FLOOR(SUM(h.value))::bigint AS value
             FROM convoy_hauls h
             JOIN characters c ON c.account_id = h.account_id AND c.alive
             JOIN account_persistent ap ON ap.account_id = h.account_id AND NOT ap.agent_flag
            WHERE h.kind = 'deliver' AND h.at > $2
            GROUP BY h.account_id, c.name
            ORDER BY SUM(h.value) DESC
            LIMIT 1
         ) t) AS teamster_of_week`,
      [hasChar ? String(characterId) : '', since, Boolean(actor)],
    )).rows[0] || {};
    rows = Array.isArray(boardRow.rows) ? boardRow.rows : [];
    npc = Array.isArray(boardRow.npc) ? boardRow.npc : [];
    cargo = Array.isArray(boardRow.cargo) ? boardRow.cargo : [];
    actorState = actor || boardRow.actor_state || null;
    myGang = boardRow.my_gang || null;
    tried = new Set(Array.isArray(boardRow.tried) ? boardRow.tried : []);
    mine = boardRow.mine || null;
    acct = boardRow.acct || {};
    rigRow = boardRow.rig_row || null;
    roadBoss = boardRow.road_boss ? { name: boardRow.road_boss.name, value: Math.floor(Number(boardRow.road_boss.value || 0)) } : null;
    teamsterOfWeek = boardRow.teamster_of_week ? { name: boardRow.teamster_of_week.name, value: Math.floor(Number(boardRow.teamster_of_week.value || 0)) } : null;
  } else {
    rows = (await pool.query(
      `SELECT c.*, ch.name AS owner,
              ct.cargo_kind, ct.drug_id, ct.drug_qty, ct.drug_quality, ct.escort_reward, ct.escort_id
         FROM convoys c
         JOIN characters ch ON ch.id = c.owner_character
         LEFT JOIN convoy_contracts ct ON ct.convoy_id = c.id
        WHERE c.status='transit' AND NOT c.is_npc AND c.arrives_at > now() ORDER BY c.arrives_at ASC LIMIT 30`)).rows;
    npc = (await pool.query(
      "SELECT * FROM convoys WHERE is_npc AND status='transit' AND arrives_at > now() ORDER BY arrives_at ASC LIMIT 30")).rows;
    cargo = (await pool.query('SELECT convoy_id, good_id, qty FROM convoy_cargo WHERE qty > 0')).rows;
    actorState = actor || (characterId ? (await pool.query(
      'SELECT loc, jail_until, hosp_until, safe_until, witpro_until, energy, ammo FROM characters WHERE id=$1',
      [characterId])).rows[0] : null);
    myGang = characterId ? (await pool.query('SELECT gang_id FROM gang_members WHERE character_id=$1', [characterId])).rows[0]?.gang_id : null;
    tried = new Set(characterId ? (await pool.query(
      `SELECT ca.convoy_id FROM convoy_ambushes ca
         JOIN convoys c ON c.id=ca.convoy_id AND c.status='transit'
        WHERE ca.character_id=$1`, [characterId])).rows.map((r: DomainValue) => r.convoy_id) : []);
    mine = (await pool.query("SELECT * FROM convoys WHERE owner_character=$1 AND status IN ('loading','transit')", [characterId])).rows[0] || null;
    acct = (await pool.query(
      'SELECT ap.freight_delivered, ap.freight_hijacked FROM account_persistent ap JOIN characters c ON c.account_id=ap.account_id WHERE c.id=$1',
      [characterId])).rows[0] || {};
    rigRow = (await pool.query('SELECT * FROM rigs WHERE character_id=$1', [characterId])).rows[0];
    roadBoss = await topWeekFallback(pool, 'hijack');
    teamsterOfWeek = await topWeekFallback(pool, 'deliver');
  }
  const actorCanAmbush = !!actorState && !jailed(actorState) && !hospitalized(actorState)
    && !safeHoused(actorState) && !witproActive(actorState) && Number(actorState.energy || 0) >= CONVOY.AMBUSH_ENERGY
    && Number(actorState.ammo || 0) >= CONVOY.AMBUSH_AMMO;
  const byConvoy: DomainRow = {};
  for (const r of cargo) (byConvoy[r.convoy_id] = byConvoy[r.convoy_id] || []).push(r);
  const mapConvoy = (c: DomainValue, owner: DomainValue) => {
    const remainingUnits = c.cargo_kind === 'stash'
      ? Math.floor(Number(c.drug_qty || 0))
      : (byConvoy[c.id] || []).reduce((s: DomainValue, r: DomainValue) => s + Number(r.qty || 0), 0);
    const estVal = c.cargo_kind === 'stash'
      ? Math.floor((drugOf(c.drug_id)?.base || 120) * (Number(c.drug_quality || 100) / 100) * Number(c.drug_qty || 0))
      : manifestValue(byConvoy[c.id] || [], c.destination);
    return {
      id: c.id, owner, npc: !!c.is_npc, from: c.origin, to: c.destination,
      cargoKind: c.cargo_kind || 'goods',
      band: valueBand(estVal),
      escortReward: Number(c.escort_reward || 0),
      escortOpen: Number(c.escort_reward || 0) > 0 && !c.escort_id && !arrived(c),
      ambushed: c.ambushed, ambushes: Number(c.ambushes || 0), ambushesLeft: Math.max(0, CONVOY.MAX_AMBUSHES - Number(c.ambushes || 0)),
      canAmbush: actorCanAmbush && remainingUnits > 0 && c.owner_character !== characterId && (!c.owner_gang || c.owner_gang !== myGang)
        && (!c.escort_id || c.escort_id !== characterId)
        && (!actorState?.loc || actorState.loc === c.origin || actorState.loc === c.destination)
        && !arrived(c) && Number(c.ambushes || 0) < CONVOY.MAX_AMBUSHES && !tried.has(c.id),
      arrivesSeconds: Math.max(0, Math.ceil((new Date(c.arrives_at).getTime() - Date.now()) / 1000)),
    };
  };
  const inTransit = [...rows.map((c: DomainValue) => mapConvoy(c, c.owner)),
    ...npc.map((c: DomainValue) => mapConvoy(c, 'an unmarked truck'))];
  let my: DomainValue = null;
  if (mine) {
    const m = (byConvoy[mine.id]) || (await pool.query('SELECT good_id, qty FROM convoy_cargo WHERE convoy_id=$1 AND qty > 0', [mine.id])).rows;
    const contract = (await pool.query(
      'SELECT cargo_kind, drug_id, drug_qty, drug_quality FROM convoy_contracts WHERE convoy_id=$1',
      [mine.id],
    )).rows[0] || null;
    const cargoKind = contract?.cargo_kind || 'goods';
    const insPool = Math.max(0, Math.floor(Number((await pool.query('SELECT pool FROM convoy_insurance WHERE id=1')).rows[0]?.pool || 0)));
    const rawInsDue = mine.insured ? Math.floor(Number(mine.insured_loss || 0) * CONVOY.INSURE_PAYOUT_BPS / 10000) : 0;
    my = { id: mine.id, status: arrived(mine) ? 'arrived' : mine.status, from: mine.origin, to: mine.destination,
      cargoKind,
      ...(cargoKind === 'stash' ? {
        drug: contract?.drug_id || null,
        units: Number(contract?.drug_qty || 0),
        drugQuality: Number(contract?.drug_quality || 100),
      } : {}),
      manifest: cargoKind === 'stash' && contract?.drug_id
        ? [{ good: contract.drug_id, qty: Number(contract.drug_qty || 0) }]
        : m.map((x: DomainValue) => ({ good: x.good_id, qty: Number(x.qty) })), ambushed: mine.ambushed,
      ambushes: Number(mine.ambushes || 0), insured: mine.insured,
      insuranceDue: rawInsDue,
      insuranceClaimable: Math.min(rawInsDue, insPool),
      insurancePool: insPool,
      arrivesSeconds: mine.arrives_at ? Math.max(0, Math.ceil((new Date(mine.arrives_at).getTime() - Date.now()) / 1000)) : null };
  }
  let rig: DomainValue = null;
  if (rigRow) {
    const cfg: DomainValue = rigOf(rigRow.kind) || {};
    rig = { kind: rigRow.kind, name: cfg.name, armorLvl: Number(rigRow.armor_lvl || 0), engineLvl: Number(rigRow.engine_lvl || 0),
      armorDef: (cfg.armor || 0) + Number(rigRow.armor_lvl || 0) * CONVOY.RIG_ARMOR_STEP,
      speedBps: Math.min(CONVOY.RIG_SPEED_CAP_BPS, (cfg.speedBps || 0) + Number(rigRow.engine_lvl || 0) * CONVOY.RIG_ENGINE_STEP_BPS),
      max: CONVOY.RIG_UPGRADE_MAX,
      nextArmorCost: Number(rigRow.armor_lvl || 0) < CONVOY.RIG_UPGRADE_MAX ? rigUpgradeCost(cfg, Number(rigRow.armor_lvl || 0)) : null,
      nextEngineCost: Number(rigRow.engine_lvl || 0) < CONVOY.RIG_UPGRADE_MAX ? rigUpgradeCost(cfg, Number(rigRow.engine_lvl || 0)) : null,
      sellValue: Math.floor((cfg.cost || 0) * 0.5) };
  }
  const delivered = Number(acct.freight_delivered || 0), hijacked = Number(acct.freight_hijacked || 0);
  const rep = smuggleRepPerks(haulerTierOf(delivered));
  if (my && mine) {
    const heat = await laneHeat(pool, characterId, convoyLaneKey(mine.origin, mine.destination), rep.decayMult);
    my.notoriety = Math.round(heat);
    my.guardCut = Math.round(Math.min(NOTORIETY.CONVOY_DEF_CAP, heat * NOTORIETY.CONVOY_DEF_PER));
  }
  return { guardTiers: CONVOY.GUARD_TIERS, minQty: CONVOY.MIN_QTY,
    maxAmbushes: CONVOY.MAX_AMBUSHES, tollBps: CONVOY.TOLL_BPS,
    insureBps: CONVOY.INSURE_BPS, insurePayoutBps: CONVOY.INSURE_PAYOUT_BPS,
    inTransit, mine: my,
    legend: { delivered, hauler: haulerRankOf(delivered).title, hijacked, bandit: banditRankOf(hijacked).title },
    reputation: { tier: rep.tier, coolsFaster: rep.decayMult > 1, tollBreak: rep.tollMult < 1, quieter: rep.gainMult < 1,
      perks: [{ tier: NOTORIETY.REP_DECAY_TIER, perk: 'your lanes cool 2× faster' }, { tier: NOTORIETY.REP_TOLL_TIER, perk: 'destination toll halved' }, { tier: NOTORIETY.REP_GAIN_TIER, perk: 'your lanes heat half as fast' }] },
    notoriety: { gain: NOTORIETY.GAIN, max: NOTORIETY.MAX, decayPerHr: NOTORIETY.DECAY_PER_HR, defPer: NOTORIETY.CONVOY_DEF_PER, defCap: NOTORIETY.CONVOY_DEF_CAP },
    rig, rigs: CONVOY.RIGS.map((r: DomainValue) => ({ id: r.id, name: r.name, cost: r.cost, minLvl: r.minLvl, armor: r.armor })),
    roadBoss, teamsterOfWeek };
}

// Mod-ban cleanup helper (R4-H7-012): forfeits active convoys and burns escrowed convoy_contracts fees (§10.4 zero-drift).
export async function voidConvoysAtBan(client: PoolClientLike, charId: DomainValue) {
  const cid = String(charId);
  const contracts = (await client.query(
    'SELECT convoy_id, escort_reward FROM convoy_contracts WHERE shipper_id=$1 ORDER BY convoy_id FOR UPDATE',
    [cid],
  )).rows;
  for (const ct of contracts) {
    const reward = Math.max(0, Math.floor(Number(ct.escort_reward || 0)));
    if (reward > 0) {
      await ledger(client, { characterId: null, currency: 'cash', amount: -reward, reason: 'convoy:escort:death', counterparty: String(ct.convoy_id) });
    }
  }
  await client.query('DELETE FROM convoy_contracts WHERE shipper_id=$1', [cid]);
  await client.query('UPDATE convoy_contracts SET escort_id=NULL WHERE escort_id=$1', [cid]);
  await client.query('DELETE FROM convoy_ambushes WHERE convoy_id IN (SELECT id FROM convoys WHERE owner_character=$1)', [cid]);
  await client.query('DELETE FROM convoy_cargo WHERE convoy_id IN (SELECT id FROM convoys WHERE owner_character=$1)', [cid]);
  await client.query("UPDATE convoys SET status='lost' WHERE owner_character=$1 AND status IN ('loading','transit')", [cid]);
}
