import type { ActionContext, CharacterRecord, DbPool, DomainRow, DomainValue, PoolClientLike, Queryable } from './types.ts';
// THE PORT — maritime smuggling (omerta-the-port-design.md). Boats are an ownable vessel class (bought
import crypto from 'node:crypto';
import { GameError, assertNotBleeding, assertStreetActor, bus, characterStatPerks, effectiveStat, loadOwned, bumpMastery, masteryFx, gainRespect } from './game.ts';
import { rollActivityHotLoot } from './hotloot.ts';
import { PORT, COMMISSION, DRUGS, NOTORIETY, boatOf, portRouteOf, boatResale, interdictChance, effHold, effSpeed, boatUpgradeCost, portRankOf, fenceMultOf, levelOf, weekOf, priceBlock, tradeRankIdx, cityHourOf, smugglerTierOf, smuggleRepPerks, notorietyNow, rollRarity, rarityUtilityBps, jailed, hospitalized, safeHoused, witproActive, usd, art, districtName, coolLeft, coolWait, diaryPerksOf, hasMasteryUnlock, hasTriadSynergy } from './rules.ts';
import { logCollect } from './collection.ts';
import { activeDecree } from './commission.ts';
import { laneHeat, heatLane } from './notoriety.ts';
import { ensureWeeklyBulletinSnapshot } from './bulletin.ts';
import { pactActive } from './diplomacy.ts';
import { recordInfrastructureWarPoints, rookieShielded, sleepWindowActive } from './social/shared.ts';
import { recordCartelWarOps } from './social/gangs.ts';
import { activeDistrictRacketAura } from './territory.ts';
import { grantMaterial } from './items.ts';
import { replenishGoodsLiquidity } from './goodsmarket.ts';

async function smugglerRep(client: PoolClientLike, accountId: DomainValue) {
  const smuggled = Number((await client.query('SELECT smuggled FROM account_persistent WHERE account_id=$1', [accountId])).rows[0]?.smuggled || 0);
  return smuggleRepPerks(smugglerTierOf(smuggled));
}
const portLaneKey = (routeId: DomainValue) => 'port:' + routeId;

const bumpSmuggled = async (client: PoolClientLike, accountId: DomainValue, amt: DomainValue) => {
  await ensureWeeklyBulletinSnapshot(client, accountId, 'smuggled');
  return client.query('UPDATE account_persistent SET smuggled = smuggled + $2 WHERE account_id=$1', [accountId, Math.max(0, Math.floor(Number(amt) || 0))]);
};
const fleetCapOf = (ch: CharacterRecord) => PORT.FLEET_MAX + (Number(ch.berths) || 0);   // step four: rented berths raise the cap

const RENDEZVOUS_CANCEL_CD_MS = 15 * 60 * 1000;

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

export async function unwindPortRendezvousOffersForLaw(
  client: PoolClientLike,
  charId: string,
): Promise<Array<{ boatId: string; amount: number }>> {
  const rows = (await client.query(
    `SELECT boat_id, fee FROM port_rendezvous_offers
      WHERE owner_id=$1
      ORDER BY fee DESC, boat_id ASC FOR UPDATE`,
    [charId],
  )).rows;
  const released: Array<{ boatId: string; amount: number }> = [];
  for (const r of rows) {
    const boatId = String(r.boat_id);
    const amt = Math.max(0, Math.floor(Number(r.fee || 0)));
    await client.query('DELETE FROM port_rendezvous_offers WHERE boat_id=$1', [boatId]);
    await client.query('UPDATE boats SET rendezvous=false WHERE id=$1', [boatId]);
    if (amt > 0) released.push({ boatId, amount: amt });
  }
  return released;
}

async function effectiveHarborToll(client: Queryable, h: DomainValue) {
  const dRow = (await client.query(
    'SELECT d.holder_gang, d.customs_toll_bps, d.customs_blockade_until, g.name, g.tag FROM districts d LEFT JOIN gangs g ON g.id = d.holder_gang WHERE d.id=$1',
    [PORT.DISTRICT],
  )).rows[0];
  const holder = dRow?.holder_gang || null;
  let tollBps = PORT.STEP3.TOLL_BPS;
  if (holder && dRow?.customs_blockade_until && new Date(dRow.customs_blockade_until) > new Date()) {
    tollBps = Number(dRow.customs_toll_bps ?? PORT.STEP3.TOLL_BPS);
    const myGangId = h?.owned?.gangId || null;
    if (myGangId && myGangId !== holder) {
      const sg = (await client.query('SELECT war_with, war_until FROM gangs WHERE id=$1', [myGangId])).rows[0];
      if (sg && sg.war_with === holder && sg.war_until && new Date(sg.war_until) > new Date()) {
        tollBps = Math.min(1200, tollBps * 2);
      }
    }
  }
  return { holder, holderName: dRow?.name || null, holderTag: dRow?.tag || null, tollBps };
}

async function harborToll(client: PoolClientLike, h: ActionContext, ch: CharacterRecord, sale: DomainValue, tollMult = 1, precomputed?: { holder: string | null; tollBps: number }) {
  const { holder, tollBps } = precomputed || await effectiveHarborToll(client, h);
  if (!holder || holder === h.owned.gangId || sale <= 0) return 0;
  const rawToll = Math.max(0, Math.floor(sale * tollBps / 10000 * tollMult));
  const fromPocket = Math.min(rawToll, Math.max(0, Math.floor(Number(ch.cash))));
  const fromBank = Math.min(rawToll - fromPocket, Math.max(0, Math.floor(Number(ch.bank))));
  const toll = fromPocket + fromBank;
  if (toll <= 0) return 0;
  const upd = await client.query('UPDATE gangs SET treasury = treasury + $2 WHERE id=$1', [holder, toll]);
  if (!upd.rowCount) return 0;   // holder dissolved between the read and the credit — no charge, no orphan
  ch.cash = Number(ch.cash) - fromPocket;
  ch.bank = Number(ch.bank) - fromBank;
  if (ch.bank_intransit != null) {
    ch.bank_intransit = Math.min(Number(ch.bank_intransit || 0), Math.max(0, Number(ch.bank)));
  }
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -toll, reason: 'port:toll' });
  return toll;
}

const runMsOf = (route: DomainValue) => (process.env.PORT_RUN_MS != null ? Number(process.env.PORT_RUN_MS) : route.ms); // TEST-ONLY knob (CONVOY_MS precedent)
const atSea = (boat: DomainValue) => !!boat.run_until;                              // a run in progress OR an uncollected arrival
const outAtSea = (boat: DomainValue) => boat.run_until && new Date(boat.run_until) > new Date(); // genuinely sailing — piratable
const rand = (n: DomainValue) => Math.floor(Math.random() * n);
const clearIntercepts = (client: PoolClientLike, boatId: DomainValue) => client.query('DELETE FROM port_intercepts WHERE boat_id=$1', [boatId]);

const assertAfloat = (boat: DomainValue) => {
  if (boat?.minted_onchain) throw new GameError('extracted', "She's on-chain — a trophy now, not a working boat.");
  return boat;
};
function supplyState(ch: CharacterRecord) {
  const now = Date.now();
  const refill = ch.port_at ? (now - new Date(ch.port_at).getTime()) / 86400000 * PORT.SUPPLY_CAP_DAY : PORT.SUPPLY_CAP_DAY;
  const used = Math.max(0, Number(ch.port_used || 0) - Math.max(0, refill));
  return { used, left: Math.max(0, Math.floor(PORT.SUPPLY_CAP_DAY - used)) };
}

export async function buyBoat(ch: CharacterRecord, kind: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No dealing from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care — recover before buying vessels.");
  if (safeHoused(ch)) throw new GameError('safe', "No buying vessels while you're to ground — surface first.");
  if (witproActive(ch)) throw new GameError('witpro', 'No buying vessels under witness protection.');
  if (ch.loc !== PORT.DISTRICT) throw new GameError('district', `The boatyard is at ${districtName(PORT.DISTRICT)} — travel there.`, { district: PORT.DISTRICT });
  if (levelOf(Number(ch.respect)) < PORT.MIN_LEVEL) throw new GameError('level', `The harbormaster deals with level ${PORT.MIN_LEVEL}+.`);
  const spec = boatOf(kind);
  if (!spec) throw new GameError('bad_boat', 'No such vessel at the yard.');
  const n = Number((await client.query('SELECT COUNT(*) c FROM boats WHERE character_id=$1 AND NOT minted_onchain', [ch.id])).rows[0].c);
  if (n >= fleetCapOf(ch)) throw new GameError('fleet', `Your berths are full (${fleetCapOf(ch)}). Sell a boat or rent a slip.`);
  if (Number(ch.cash) < spec.cost) throw new GameError('cash', `${art(spec.name, 'The')} runs ${usd(spec.cost)}.`);
  ch.cash = Number(ch.cash) - spec.cost;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -spec.cost, reason: 'port:boat' });
  const id = crypto.randomUUID();
  const rrRoll = Math.random();
  const rarity = rollRarity(rrRoll);
  await client.query('INSERT INTO boats (id, character_id, kind, rarity) VALUES ($1,$2,$3,$4)', [id, ch.id, kind, rarity]);
  await h.rngLog(client, ch.id, 'rarity:boat', rrRoll, rarity);
  await h.track(client, ch.account_id, 'port', { act: 'buy', kind });
  await logCollect(client, ch.account_id, 'boats', kind); // THE COLLECTION
  const boat = { id, kind, rarity };
  return { ok: true, boat: { id, kind, name: spec.name, hold: effHold(boat, spec), speed: effSpeed(boat, spec),
    rarity, utilityBps: rarityUtilityBps(rarity) }, spent: spec.cost };
}

export async function sellBoat(ch: CharacterRecord, boatId: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No dealing from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care — recover before selling vessels.");
  if (safeHoused(ch)) throw new GameError('safe', "No selling vessels while you're to ground — surface first.");
  if (witproActive(ch)) throw new GameError('witpro', 'No selling vessels under witness protection.');
  if (ch.loc !== PORT.DISTRICT) throw new GameError('district', `The boatyard is at ${districtName(PORT.DISTRICT)} — travel there.`, { district: PORT.DISTRICT });
  const boat = (await client.query('SELECT * FROM boats WHERE id=$1 AND character_id=$2 FOR UPDATE', [boatId, ch.id])).rows[0];
  if (!boat) throw new GameError('no_boat', 'No such boat in your fleet.');
  assertAfloat(boat);
  if (boat.listed) throw new GameError('listed', "She's on the Black Market block — cancel the listing first.");
  if (atSea(boat)) throw new GameError('at_sea', "She's out on a run — bring her in first.");
  const back = boatResale(boat.kind);
  const rvOffer = (await client.query('SELECT fee, created_at FROM port_rendezvous_offers WHERE boat_id=$1 FOR UPDATE', [boatId])).rows[0];
  const rvRefund = Math.floor(Number(rvOffer?.fee || 0));
  if (rvOffer && rvRefund > 0 && rvOffer.created_at) {
    const cd = coolLeft(new Date(rvOffer.created_at).getTime() + RENDEZVOUS_CANCEL_CD_MS);
    if (cd > 0) {
      throw new GameError('cooldown', `A funded rendezvous beacon stays live for ${coolWait(cd)} before this boat can be sold.`, { cooldownSeconds: cd });
    }
  }
  if (rvOffer) {
    await client.query('DELETE FROM port_rendezvous_offers WHERE boat_id=$1', [boatId]);
    if (rvRefund > 0) {
      ch.cash = Number(ch.cash) + rvRefund;
      await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: rvRefund, reason: 'port:rendezvous:refund', counterparty: boatId });
    }
  }
  ch.cash = Number(ch.cash) + back;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: back, reason: 'port:sell' });
  await clearIntercepts(client, boatId);
  await client.query('DELETE FROM boats WHERE id=$1', [boatId]);
  await h.track(client, ch.account_id, 'port', { act: 'sell', kind: boat.kind });
  return { ok: true, refund: back, kind: boat.kind, name: boatOf(boat.kind)?.name || boat.kind };
}

export async function upgradeBoat(ch: CharacterRecord, boatId: DomainValue, part: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No work on the boat from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care — recover before refitting vessels.");
  if (safeHoused(ch)) throw new GameError('safe', "No refitting vessels while you're to ground — surface first.");
  if (witproActive(ch)) throw new GameError('witpro', 'No refitting vessels under witness protection.');
  if (ch.loc !== PORT.DISTRICT) throw new GameError('district', `The dry dock is at ${districtName(PORT.DISTRICT)}.`, { district: PORT.DISTRICT });
  if (part !== 'hull' && part !== 'engine') throw new GameError('bad_part', 'Upgrade the hull or the engine.');
  const boat = (await client.query('SELECT * FROM boats WHERE id=$1 AND character_id=$2 FOR UPDATE', [boatId, ch.id])).rows[0];
  if (!boat) throw new GameError('no_boat', 'No such boat in your fleet.');
  assertAfloat(boat);
  if (boat.listed) throw new GameError('listed', "She's on the Black Market block — cancel the listing first.");
  if (atSea(boat)) throw new GameError('at_sea', "She's out — refit her when she's docked.");
  const lvl = Number(part === 'hull' ? boat.hull : boat.engine) || 0;
  if (lvl >= PORT.STEP2.UPGRADE_MAX) throw new GameError('maxed', `The ${part} is already at the max (${PORT.STEP2.UPGRADE_MAX}).`);
  const spec = boatOf(boat.kind);
  const cost = Math.floor(boatUpgradeCost(boat, spec, part) * masteryFx(h, 'seamanship'));
  if (Number(ch.cash) < cost) throw new GameError('cash', `That refit runs ${usd(cost)}.`);
  ch.cash = Number(ch.cash) - cost;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -cost, reason: 'port:upgrade' });
  if (part === 'hull') await client.query('UPDATE boats SET hull=$2 WHERE id=$1', [boatId, lvl + 1]);
  else await client.query('UPDATE boats SET engine=$2 WHERE id=$1', [boatId, lvl + 1]);
  await h.track(client, ch.account_id, 'port', { act: 'upgrade', part, level: lvl + 1 });
  const nb = { ...boat, [part]: lvl + 1 };
  return { ok: true, part, level: lvl + 1, spent: cost, hold: effHold(nb, spec), speed: effSpeed(nb, spec) };
}

export async function launchRun(ch: CharacterRecord, boatId: DomainValue, routeId: DomainValue, escort: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No runs from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're in no shape to captain a run.");
  if (safeHoused(ch)) throw new GameError('safe', "You can't run contraband from a safehouse."); // P1.3 — an op
  if (witproActive(ch)) throw new GameError('witpro', 'No running contraband under witness protection.');
  if (ch.loc !== PORT.DISTRICT) throw new GameError('district', `Load a run at ${districtName(PORT.DISTRICT)}.`, { district: PORT.DISTRICT });
  const boat = (await client.query('SELECT * FROM boats WHERE id=$1 AND character_id=$2 FOR UPDATE', [boatId, ch.id])).rows[0];
  if (!boat) throw new GameError('no_boat', 'No such boat in your fleet.');
  assertAfloat(boat);
  if (boat.listed) throw new GameError('listed', "She's on the Black Market block — cancel the listing first.");
  if (boat.rendezvous) throw new GameError('rendezvous', "She's holding a rendezvous beacon — cancel the rendezvous offer first.");
  if (atSea(boat)) throw new GameError('busy', "She's already out — she can only run one at a time.");
  const route = portRouteOf(routeId);
  if (!route) throw new GameError('bad_route', 'No such route on the charts.');
  if (levelOf(Number(ch.respect)) < route.minLvl) throw new GameError('route_level', `${route.name} runs at level ${route.minLvl}.`);
  const spec = boatOf(boat.kind);
  const baseHold = effHold(boat, spec), speed = effSpeed(boat, spec);
  const stormRunnerBonus = hasMasteryUnlock(h.owned, 'seamanship', 20) ? Math.max(1, Math.floor(baseHold * 0.10)) : 0;
  const hold = baseHold + stormRunnerBonus;
  if (speed < route.minSpeed) throw new GameError('too_slow', `${art(route.name, 'The')} needs a boat that makes ${route.minSpeed}+ knots.`);
  const cost = hold * route.buy;
  const escortCost = escort ? PORT.ESCORT_COST : 0;
  const { used, left } = supplyState(ch);
  if (used + cost > PORT.SUPPLY_CAP_DAY) throw new GameError('supply', `The supplier can only move ${usd(left)} more contraband today — sail a smaller boat or wait.`);
  if (Number(ch.cash) < cost + escortCost) throw new GameError('cash', `The cargo + escort runs ${usd(cost + escortCost)}.`);
  ch.cash = Number(ch.cash) - cost - escortCost;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -cost, reason: 'port:buy' });
  if (escortCost) await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -escortCost, reason: 'port:escort' });
  ch.heat = Math.min(100, Number(ch.heat || 0) + PORT.RUN_HEAT);
  const now = Date.now();
  const baseRunMs = runMsOf(route);
  const speedPortMult = characterStatPerks(ch, h.owned).portTimeMult;
  const docksDiaryMult = diaryPerksOf(h.owned?.diaries).docksPortMult;
  const runMs = baseRunMs > 0 ? Math.max(1, Math.floor(baseRunMs * speedPortMult * docksDiaryMult)) : 0;
  const until = new Date(now + runMs);
  await client.query('UPDATE boats SET run_until=$2, run_route=$3, run_hold=$4, run_cost=$5, run_escort=$6 WHERE id=$1',
    [boat.id, until, route.id, hold, cost, !!escort]);
  await clearIntercepts(client, boat.id);   // a fresh run — a new gauntlet for pirates
  await client.query('UPDATE characters SET port_used=$2, port_at=$3 WHERE id=$1', [ch.id, used + cost, new Date(now)]);
  const rep = await smugglerRep(client, ch.account_id);
  const heat = await heatLane(client, ch.id, portLaneKey(route.id), rep.decayMult, rep.gainMult);
  await h.track(client, ch.account_id, 'port', { act: 'launch', route: route.id, hold });
  return { ok: true, boat: boat.id, route: route.id, routeName: route.name, hold, cost, escort: !!escort, escortCost, notoriety: Math.round(heat), arrivesSeconds: Math.ceil(runMs / 1000) };
}

async function findQuietPierManifest(client: PoolClientLike, accountId: DomainValue, characterId: DomainValue) {
  const row = (await client.query(
    `SELECT i.id, s.remaining, s.revision,
            (SELECT e.id FROM item_events e WHERE e.item_id = i.id ORDER BY e.sequence ASC LIMIT 1) AS creation_event
       FROM item_instances i
       LEFT JOIN item_durability_states s ON s.item_id = i.id
      WHERE i.template_id = 'item:quiet_pier_manifest' AND i.state = 'active'
        AND i.definition_hash IS NULL
        AND ((i.owner_scope = 'account' AND i.owner_id = $1)
          OR (i.owner_scope = 'character' AND i.owner_id = $2))
        AND COALESCE(s.remaining, 100) >= 20
      ORDER BY i.created_at ASC
      LIMIT 1`,
    [accountId, characterId],
  )).rows[0];
  return row || null;
}

async function consumeQuietPierManifestDurability(client: PoolClientLike, item: DomainValue) {
  if (!item?.id) return;
  if (item.revision != null) {
    await client.query(
      'UPDATE item_durability_states SET remaining = GREATEST(0, remaining - 20), revision = revision + 1 WHERE item_id = $1',
      [item.id],
    );
  } else if (item.creation_event) {
    await client.query(
      `INSERT INTO item_durability_states (item_id, creation_event, remaining, revision)
       VALUES ($1, $2, 80, 1)
       ON CONFLICT (item_id) DO UPDATE
         SET remaining = GREATEST(0, item_durability_states.remaining - 20),
             revision = item_durability_states.revision + 1`,
      [item.id, item.creation_event],
    );
  }
}

export async function collectRun(ch: CharacterRecord, boatId: DomainValue, warehouseOrOpts: DomainValue, client: PoolClientLike, h: ActionContext) {
  const warehouse = typeof warehouseOrOpts === 'object' && warehouseOrOpts !== null
    ? !!warehouseOrOpts.warehouse : !!warehouseOrOpts;
  const precursors = typeof warehouseOrOpts === 'object' && warehouseOrOpts !== null
    ? !!warehouseOrOpts.precursors : false;
  if (jailed(ch)) throw new GameError('jailed', 'No collecting a run from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're in no shape to work the dock.");
  if (safeHoused(ch)) throw new GameError('safe', 'The take waits for a captain on the dock, not a ghost.'); // D2 collect
  if (witproActive(ch)) throw new GameError('witpro', 'No collecting contraband under witness protection.');
  if (ch.loc !== PORT.DISTRICT) throw new GameError('district', `Collect at ${districtName(PORT.DISTRICT)}.`, { district: PORT.DISTRICT });
  const boat = (await client.query('SELECT * FROM boats WHERE id=$1 AND character_id=$2 FOR UPDATE', [boatId, ch.id])).rows[0];
  if (!boat) throw new GameError('no_boat', 'No such boat in your fleet.');
  if (!atSea(boat)) throw new GameError('not_out', "She's docked — nothing to collect.");
  if (new Date(boat.run_until) > new Date()) throw new GameError('at_sea', 'Still out on the water — check the ETA.');
  const route = portRouteOf(boat.run_route), spec = boatOf(boat.kind);
  const patrolMod = cityHourOf(Date.now()).patrol ? 15 : -10; // the Coast Guard works patrol hours; the small hours are safer
  let p = process.env.PORT_INTERDICT_P != null ? Number(process.env.PORT_INTERDICT_P)
    : interdictChance(route, { speed: effSpeed(boat, spec) }, boat.run_escort, patrolMod);
  if (process.env.PORT_INTERDICT_P == null && (await activeDecree(client))?.id === 'smugglers_moon')
    p *= COMMISSION.PORT_INTERDICT_MULT;
  const usedManifest = process.env.PORT_INTERDICT_P == null
    ? await findQuietPierManifest(client, ch.account_id, ch.id)
    : null;
  if (usedManifest) {
    p *= 0.85;
    await consumeQuietPierManifestDurability(client, usedManifest);
  }
  if (process.env.PORT_INTERDICT_P == null && ch.account_id) {
    const curWeek = weekOf();
    const hmConc = (await client.query(
      `SELECT 1 FROM municipal_concessions
        WHERE holder_account=$1 AND kind='harbor_master' AND settled_at IS NOT NULL AND (week=$2 OR week=$3)
        LIMIT 1`,
      [ch.account_id, curWeek, curWeek - 1],
    )).rows[0];
    if (hmConc) p *= 0.85;
  }
  if (process.env.PORT_INTERDICT_P == null && h.owned?.gangId) {
    const portAura = await activeDistrictRacketAura(client, h.owned.gangId, PORT.DISTRICT);
    if (portAura.portInterdictMult < 1) p *= portAura.portInterdictMult;
  }
  if (process.env.PORT_INTERDICT_P == null) {
    const cunningStealth = characterStatPerks(ch, h.owned).portStealthBonus;
    const docksDiaryMult = diaryPerksOf(h.owned?.diaries).docksPortMult;
    const smugglerTriadCut = hasTriadSynergy(
      { muscle: effectiveStat(ch, 'muscle', h.owned), cunning: effectiveStat(ch, 'cunning', h.owned), speed: effectiveStat(ch, 'speed', h.owned) },
      h.owned,
      'iron_smuggler',
    ) ? 0.06 : 0;
    const totalStealth = Math.min(0.45, cunningStealth + smugglerTriadCut);
    if (totalStealth > 0) p = Math.max(0.01, p * (1 - totalStealth));
    if (docksDiaryMult < 1) p = Math.max(0.01, p * docksDiaryMult);
  }
  const rep = await smugglerRep(client, ch.account_id);
  if (process.env.PORT_INTERDICT_P == null) {
    const heat = await laneHeat(client, ch.id, portLaneKey(route.id), rep.decayMult);
    p = Math.min(PORT.INTERDICT_MAX, p + Math.min(NOTORIETY.PORT_P_CAP, heat * NOTORIETY.PORT_P_PER));
  }
  const roll = Math.random();
  await h.rngLog(client, ch.id, `port:${route.id}`, roll, roll < p ? 'interdicted' : 'clean');
  const clearRun = async () => {
    await client.query('UPDATE boats SET run_until=NULL, run_route=NULL, run_hold=0, run_cost=0, run_escort=false WHERE id=$1', [boat.id]);
    await clearIntercepts(client, boat.id);
  };
  if (roll >= p) {
    await client.query(
      `INSERT INTO district_pulse (district, price_block, contraband_landed, updated_at)
       VALUES ($1, $2, 1, now())
       ON CONFLICT (district, price_block)
       DO UPDATE SET contraband_landed = district_pulse.contraband_landed + 1, updated_at = now()`,
      [PORT.DISTRICT, priceBlock()],
    );
    const restockUnitsPerGood = Math.min(35, Math.max(8, Math.floor(Number(boat.run_hold || 10) / 2)));
    const docksRestock = await replenishGoodsLiquidity(client, PORT.DISTRICT, restockUnitsPerGood, priceBlock()).catch(() => ({
      district: PORT.DISTRICT,
      goodsRestocked: 0,
      totalUnitsRestocked: 0,
    }));
    const sale = Number(boat.run_hold) * route.sell;
    const scarcityRepBonus = docksRestock.totalUnitsRestocked >= 15 ? 10 : 0;
    gainRespect(h, ch, 10 + Math.min(25, Math.floor(sale / 10000)) + scarcityRepBonus);
    await bumpMastery(client, h, ch, 'seamanship', 'port'); // THE TRADES — the clean LANDING is the seamanship, warehouse or fence
    if (h.bumpDaily) await h.bumpDaily(client, ch.id, 'port', 1);
    const routeLvl = Number(route.minLvl || 1);
    let hotLootDrop: Record<string, unknown> | null = null;
    await client.query('SAVEPOINT port_run_hl');
    try {
      const hl = await rollActivityHotLoot(client, h, ch, {
        source: 'port_run',
        dropChance: Math.min(0.45, 0.20 + (routeLvl >= 20 ? 0.12 : routeLvl >= 12 ? 0.06 : 0)),
        pityDelta: 1,
        minTier: routeLvl >= 25 ? 'uncommon' : null,
        isHuman: !h.acct?.agent_flag,
      });
      hotLootDrop = hl.drop;
      await client.query('RELEASE SAVEPOINT port_run_hl');
    } catch {
      await client.query('ROLLBACK TO SAVEPOINT port_run_hl').catch(() => {});
    }
    const steelBonus = routeLvl >= 25 ? 1 : 0;
    if (steelBonus > 0) ch.shipment = Number(ch.shipment || 0) + steelBonus;
    const materialsGained: Array<{ templateId: string; qty: number }> = [];
    if (ch.account_id) {
      const matOwner = { scope: 'account' as const, id: String(ch.account_id) };
      await grantMaterial(client, matOwner, 'mat:salvage_parts', 1);
      materialsGained.push({ templateId: 'mat:salvage_parts', qty: 1 });
      if (routeLvl >= 15) {
        await grantMaterial(client, matOwner, 'mat:wire', 1);
        materialsGained.push({ templateId: 'mat:wire', qty: 1 });
      }
      if (routeLvl >= 25) {
        await grantMaterial(client, matOwner, 'material:salvaged_steel', 1);
        materialsGained.push({ templateId: 'material:salvaged_steel', qty: 1 });
      }
      if (hasMasteryUnlock(h.owned, 'seamanship', 30)) {
        await grantMaterial(client, matOwner, 'mat:wire', 1);
        materialsGained.push({ templateId: 'mat:wire', qty: 1 });
        if (routeLvl >= 20) {
          await grantMaterial(client, matOwner, 'material:hardened_steel', 1);
          materialsGained.push({ templateId: 'material:hardened_steel', qty: 1 });
        }
      }
    }
    if (precursors) {
      const rankIdx = tradeRankIdx(Number(ch.trade_rep || 0));
      const unlocked = DRUGS.filter((d) => d.unlock <= rankIdx);
      const drug = unlocked[unlocked.length - 1] || DRUGS[0];
      const tollInfo = await effectiveHarborToll(client, h);
      const rawToll = tollInfo.holder && tollInfo.holder !== h.owned.gangId && sale > 0
        ? Math.max(0, Math.floor(sale * tollInfo.tollBps / 10000 * rep.tollMult))
        : 0;
      const toll = rawToll > 0 ? await harborToll(client, h, ch, sale, rep.tollMult, tollInfo) : 0;
      // Pay toll once: any portion paid in cash leaves full cargo value; only unpaid shortfall is withheld in-kind.
      const unpaidToll = Math.max(0, rawToll - toll);
      const effectiveValue = Math.max(0, sale - unpaidToll);
      const mkCost = Math.max(1, Number(drug.mk || 30));
      const makingsQty = Math.max(1, Math.floor((effectiveValue * 0.75) / mkCost));
      const crates = Math.max(2, Math.min(25, Math.floor(effectiveValue / 12000)));
      h.owned.makings[drug.id] = (h.owned.makings[drug.id] || 0) + makingsQty;
      ch.cb = Number(ch.cb || 0) + crates;
      await client.query(
        'UPDATE account_persistent SET smuggled_precursors = COALESCE(smuggled_precursors, 0) + 1 WHERE account_id=$1',
        [ch.account_id],
      );
      await h.ledger(client, { characterId: ch.id, currency: 'cb', amount: crates, reason: 'port:crates' });
      await clearRun();
      await h.track(client, ch.account_id, 'port', { act: 'precursors', route: route.id, drug: drug.id, makingsQty, crates, toll });
      return {
        ok: true, interdicted: false,
        precursors: { drug: drug.id, drugName: drug.name, qty: makingsQty, crates },
        cost: Number(boat.run_cost), toll, route: route.id, routeName: route.name,
        ...(docksRestock.totalUnitsRestocked > 0 ? { docksRestockedUnits: docksRestock.totalUnitsRestocked, docksGoodsRestocked: docksRestock.goodsRestocked } : {}),
        ...(steelBonus ? { steelBonus } : {}),
        ...(materialsGained.length ? { materialsGained } : {}),
        ...(hotLootDrop ? { hotLootDrop } : {}),
      };
    }
    if (warehouse) {
      await client.query('UPDATE characters SET contraband = contraband + $2 WHERE id=$1', [ch.id, sale]);
      await clearRun();
      await h.track(client, ch.account_id, 'port', { act: 'warehouse', route: route.id, value: sale });
      return {
        ok: true, interdicted: false, warehoused: sale, cost: Number(boat.run_cost), route: route.id, routeName: route.name,
        ...(docksRestock.totalUnitsRestocked > 0 ? { docksRestockedUnits: docksRestock.totalUnitsRestocked, docksGoodsRestocked: docksRestock.goodsRestocked } : {}),
        ...(steelBonus ? { steelBonus } : {}),
        ...(materialsGained.length ? { materialsGained } : {}),
        ...(hotLootDrop ? { hotLootDrop } : {}),
      };
    }
    ch.cash = Number(ch.cash) + sale;
    await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: sale, reason: 'port:sale' });
    await bumpSmuggled(client, ch.account_id, sale); // THE SMUGGLER'S LEGEND (status, survives death)
    const toll = await harborToll(client, h, ch, sale, rep.tollMult); // THE HARBORMASTER (step three): docks-holder toll (rep T2 halves it)
    await clearRun();
    if (sale >= 250000) bus.emit('streets', { type: 'port_landing', by: ch.name, route: route.id, routeName: route.name, value: sale });
    await h.track(client, ch.account_id, 'port', { act: 'land', route: route.id, sale, toll });
    const escortSpent = boat.run_escort ? PORT.ESCORT_COST : 0;
    return {
      ok: true, interdicted: false, landed: sale, cost: Number(boat.run_cost), escortCost: escortSpent,
      net: sale - Number(boat.run_cost) - escortSpent - toll, toll, route: route.id, routeName: route.name,
      ...(docksRestock.totalUnitsRestocked > 0 ? { docksRestockedUnits: docksRestock.totalUnitsRestocked, docksGoodsRestocked: docksRestock.goodsRestocked } : {}),
      ...(steelBonus ? { steelBonus } : {}),
      ...(materialsGained.length ? { materialsGained } : {}),
      ...(hotLootDrop ? { hotLootDrop } : {}),
    };
  }
  const rawFine = Math.max(0, Math.floor(Number(boat.run_cost) * PORT.FINE_RATE));
  const fromPocket = Math.min(rawFine, Math.max(0, Math.floor(Number(ch.cash))));
  const fromBank = Math.min(rawFine - fromPocket, Math.max(0, Math.floor(Number(ch.bank))));
  const fine = fromPocket + fromBank;
  ch.cash = Number(ch.cash) - fromPocket;
  ch.bank = Number(ch.bank) - fromBank;
  if (ch.bank_intransit != null) {
    ch.bank_intransit = Math.min(Number(ch.bank_intransit || 0), Math.max(0, Number(ch.bank)));
  }
  if (fine > 0) await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -fine, reason: 'port:fine' });
  ch.heat = Math.min(100, Number(ch.heat || 0) + PORT.BUST_HEAT);
  ch.heat_exposure = Number(ch.heat_exposure || 0) + PORT.STEP5.BUST_EXPOSURE;
  const boatLost = process.env.PORT_SINK != null ? process.env.PORT_SINK === '1' : Math.random() < PORT.SINK_P;
  await clearIntercepts(client, boat.id);
  if (boatLost) {
    const rvOffer = (await client.query('SELECT fee FROM port_rendezvous_offers WHERE boat_id=$1 FOR UPDATE', [boat.id])).rows[0];
    const rvRefund = Math.floor(Number(rvOffer?.fee || 0));
    if (rvOffer) {
      await client.query('DELETE FROM port_rendezvous_offers WHERE boat_id=$1', [boat.id]);
      if (rvRefund > 0) {
        ch.cash = Number(ch.cash) + rvRefund;
        await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: rvRefund, reason: 'port:rendezvous:refund', counterparty: boat.id });
      }
    }
    await client.query('DELETE FROM boats WHERE id=$1', [boat.id]);
  }
  else await client.query('UPDATE boats SET run_until=NULL, run_route=NULL, run_hold=0, run_cost=0, run_escort=false WHERE id=$1', [boat.id]);
  await h.notify(client, ch.id, 'port_bust', { route: route.id, routeName: route.name, fine, sunk: boatLost });
  await h.track(client, ch.account_id, 'port', { act: 'bust', route: route.id, fine, sunk: boatLost });
  return { ok: true, interdicted: true, seized: Number(boat.run_hold), fine, sunk: boatLost, route: route.id, routeName: route.name };
}

export async function fenceContraband(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No fencing from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're in no shape to meet the fence."); // (red-team R18) parity
  if (safeHoused(ch)) throw new GameError('safe', 'The fence deals face to face, not with a ghost.'); // D2 extraction-ish
  if (witproActive(ch)) throw new GameError('witpro', 'No fencing contraband while under marshal protection.');
  if (ch.loc !== PORT.DISTRICT) throw new GameError('district', `The fence works out of ${districtName(PORT.DISTRICT)}.`, { district: PORT.DISTRICT });
  const book = Number((await client.query('SELECT contraband FROM characters WHERE id=$1', [ch.id])).rows[0]?.contraband || 0);
  if (book <= 0) throw new GameError('nothing', "You've got no contraband warehoused.");
  const mult = fenceMultOf();
  const proceeds = Math.floor(book * mult);
  ch.cash = Number(ch.cash) + proceeds;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: proceeds, reason: 'port:fence' });
  await bumpSmuggled(client, ch.account_id, proceeds);
  const rep = await smugglerRep(client, ch.account_id);
  const toll = await harborToll(client, h, ch, proceeds, rep.tollMult); // TIER C: rep T2 halves the docks toll
  await client.query('UPDATE characters SET contraband = 0 WHERE id=$1', [ch.id]);
  if (proceeds >= 250000) bus.emit('streets', { type: 'port_fence', by: ch.name, value: proceeds });
  await h.track(client, ch.account_id, 'port', { act: 'fence', book, proceeds, mult: Math.round(mult * 100) / 100 });
  return { ok: true, book, proceeds, rate: Math.round(mult * 100) / 100, toll, net: proceeds - toll };
}

export async function rentBerth(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  if (jailed(ch)) throw new GameError('jailed', 'No paperwork from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care — recover before leasing slips.");
  if (safeHoused(ch)) throw new GameError('safe', "No leasing slips while you're to ground — surface first.");
  if (witproActive(ch)) throw new GameError('witpro', 'No leasing slips under witness protection.');
  if (ch.loc !== PORT.DISTRICT) throw new GameError('district', `The harbormaster's office is at ${districtName(PORT.DISTRICT)}.`, { district: PORT.DISTRICT });
  const berths = Number(ch.berths) || 0;
  if (berths >= PORT.STEP4.BERTH_MAX) throw new GameError('maxed', `You already lease the max (${PORT.STEP4.BERTH_MAX}) slips.`);
  if (Number(ch.cash) < PORT.STEP4.BERTH_COST) throw new GameError('cash', `A slip runs ${usd(PORT.STEP4.BERTH_COST)}.`);
  ch.cash = Number(ch.cash) - PORT.STEP4.BERTH_COST;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -PORT.STEP4.BERTH_COST, reason: 'port:berth' });
  await client.query('UPDATE characters SET berths = $2 WHERE id=$1', [ch.id, berths + 1]);
  await h.track(client, ch.account_id, 'port', { act: 'berth', berths: berths + 1 });
  return { ok: true, berths: berths + 1, fleetMax: PORT.FLEET_MAX + berths + 1, spent: PORT.STEP4.BERTH_COST };
}

export async function interceptRun(ch: CharacterRecord, targetBoatId: DomainValue, client: PoolClientLike, h: ActionContext) {
  const S = PORT.STEP2;
  assertStreetActor(ch, { hospCode: 'hosp', msgs: {
    jailed: 'No piracy from lockup.',
    hosp: 'Not in your condition.',
    safe: 'No raids while you hide — a safehouse is a shield, not a corsair.',
    witpro: 'No piracy under witness protection.' } }); // P1.3
  if (ch.loc !== PORT.DISTRICT) throw new GameError('district', `Put to sea from ${districtName(PORT.DISTRICT)}.`, { district: PORT.DISTRICT });
  if (levelOf(Number(ch.respect)) < S.PIRATE_MIN_LEVEL) throw new GameError('level', `Piracy is level ${S.PIRATE_MIN_LEVEL}+ work.`);
  if (Number(ch.energy) < S.PIRATE_ENERGY) throw new GameError('energy', `Running one down takes ${S.PIRATE_ENERGY} energy.`);
  if ((Number(ch.ammo) || 0) < S.PIRATE_AMMO) throw new GameError('ammo', `Boarding takes ${S.PIRATE_AMMO} rounds.`);
  const mine = (await client.query('SELECT * FROM boats WHERE character_id=$1 AND NOT minted_onchain', [ch.id])).rows;
  const docked = mine.filter((b: DomainValue) => !atSea(b) && !b.listed);
  if (!docked.length) throw new GameError('no_boat', 'You need a boat at the dock to give chase.');
  const pursuit = Math.max(...docked.map((b: DomainValue) => effSpeed(b, boatOf(b.kind))));
  const boat = (await client.query('SELECT * FROM boats WHERE id=$1 FOR UPDATE', [targetBoatId])).rows[0];
  if (!boat) throw new GameError('no_target', 'No such boat out there.');
  if (boat.character_id === ch.id) throw new GameError('own', "That's your own boat.");
  if (!outAtSea(boat)) throw new GameError('landed', 'She already made the dock — nothing to take.');
  const runnerRow = (await client.query(
    `SELECT c.*, ap.rat, ap.npc_flag
       FROM characters c
       LEFT JOIN account_persistent ap ON ap.account_id = c.account_id
      WHERE c.id=$1 AND c.alive`,
    [boat.character_id],
  )).rows[0] as (CharacterRecord & { rat?: boolean; npc_flag?: boolean }) | undefined;
  if (!runnerRow) {
    throw new GameError('no_target', 'No such boat out there.');
  }
  if (safeHoused(runnerRow)) {
    throw new GameError('safe', "That captain is off the street in a safehouse — their run is off-limits.");
  }
  if (witproActive(runnerRow)) {
    throw new GameError('witpro', "That captain is under marshal protection — their run is off-limits.");
  }
  if (sleepWindowActive(runnerRow, runnerRow)) {
    throw new GameError('sleeping', "That captain is off the clock in their home block — wait until they surface.");
  }
  if (rookieShielded(runnerRow, runnerRow)) {
    throw new GameError('rookie', 'That captain is under rookie protection — pick on someone your own size.');
  }
  const rg = (await client.query('SELECT gang_id FROM gang_members WHERE character_id=$1', [boat.character_id])).rows[0];
  if (rg && h.owned.gangId && rg.gang_id === h.owned.gangId) throw new GameError('family', "That's a made man's boat. Omertà.");
  if (rg?.gang_id && h.owned.gangId && rg.gang_id !== h.owned.gangId
    && await pactActive(client, h.owned.gangId, rg.gang_id)) {
    throw new GameError('pact', 'A sworn family treaty bars pirating their boats — break the pact first.');
  }
  const targetCrew = (await client.query(
    'SELECT cm.crew_id, ap.rat FROM characters c LEFT JOIN crew_members cm ON cm.account_id = c.account_id LEFT JOIN account_persistent ap ON ap.account_id = c.account_id WHERE c.id=$1',
    [boat.character_id],
  )).rows[0];
  if (targetCrew?.crew_id && h.owned.crewId && targetCrew.crew_id === h.owned.crewId && !targetCrew.rat) {
    throw new GameError('crew', "That's a crewmate's boat.");
  }
  try { await client.query('INSERT INTO port_intercepts (boat_id, character_id) VALUES ($1,$2)', [targetBoatId, ch.id]); }
  catch (e: DomainValue) { if (e?.code === '23505') throw new GameError('once', 'You already made your run at her.'); throw e; }

  ch.energy = Number(ch.energy) - S.PIRATE_ENERGY;
  ch.ammo = Number(ch.ammo) - S.PIRATE_AMMO;
  ch.heat = Math.min(100, Number(ch.heat || 0) + S.PIRATE_HEAT);
  await h.ledger(client, { characterId: ch.id, currency: 'ammo', amount: -S.PIRATE_AMMO, reason: 'port:piracy' });

  const route = portRouteOf(boat.run_route), spec = boatOf(boat.kind);
  const pirateStat = effectiveStat(ch, 'muscle', h.owned, { pvpScale: 0.5 })
    + effectiveStat(ch, 'speed', h.owned, { pvpScale: 0.5 }) * 0.5;
  const runnerOwned = await loadOwned(client, runnerRow);
  const runnerStat = effectiveStat(runnerRow, 'muscle', runnerOwned, { pvpScale: 0.5 }) * 0.35
    + effectiveStat(runnerRow, 'speed', runnerOwned, { pvpScale: 0.5 }) * 0.45;
  const atk = pirateStat + pursuit * 0.4 + rand(30);
  const def = runnerStat + effSpeed(boat, spec) * 0.6 + (boat.run_escort ? S.ESCORT_VS_PIRATE : 0) + rand(30);
  const win = process.env.PORT_PIRATE_WIN != null ? process.env.PORT_PIRATE_WIN === '1' : atk > def; // TEST-ONLY roll knob
  await h.rngLog(client, ch.id, `port:piracy:${targetBoatId}`, Math.round(atk * 100) / 100,
    `${win ? 'boarded' : 'outrun'} (def ${Math.round(def * 100) / 100}${boat.run_escort ? ', escorted' : ''})`);

  if (win) {
    const full = Number(boat.run_hold) * (route?.sell || 0);
    const cargoCost = Math.floor(Number(boat.run_cost || 0)) || Math.floor(Number(boat.run_hold) * (route?.buy || 0));
    // Cap piracy payout at the runner's sourced cargo cost so collusive instant-interception can never mint net profit.
    const take = Math.min(Math.floor(full * S.PIRATE_TAKE_BPS / 10000), cargoCost);
    ch.cash = Number(ch.cash) + take;
    if (take > 0) {
      await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: take, reason: 'port:piracy' });
      await bumpSmuggled(client, ch.account_id, take);
      const rep = await smugglerRep(client, ch.account_id);
      await harborToll(client, h, ch, take, rep.tollMult);
    }
    await client.query('UPDATE boats SET run_until=NULL, run_route=NULL, run_hold=0, run_cost=0, run_escort=false WHERE id=$1', [targetBoatId]);
    await clearIntercepts(client, targetBoatId);
    await h.notify(client, boat.character_id, 'port_pirated', { route: boat.run_route, routeName: route?.name, taken: take });
    if (take >= 250000) bus.emit('streets', { type: 'port_piracy', by: ch.name, route: route?.id, routeName: route?.name });
    await bumpMastery(client, h, ch, 'seamanship', 'piracy'); // THE TRADES — a prize taken at sea
    if (h.bumpDaily) await h.bumpDaily(client, ch.id, 'port', 1);
    let hotLootDrop: Record<string, unknown> | null = null;
    await client.query('SAVEPOINT piracy_hl');
    try {
      const hl = await rollActivityHotLoot(client, h, ch, {
        source: 'port_piracy',
        dropChance: 0.30,
        pityDelta: 1,
        isHuman: !h.acct?.agent_flag,
      });
      hotLootDrop = hl.drop;
      await client.query('RELEASE SAVEPOINT piracy_hl');
    } catch {
      await client.query('ROLLBACK TO SAVEPOINT piracy_hl').catch(() => {});
    }
    let warOpsPoints = 0;
    if (boat.character_id && h.owned.gangId) {
      const runnerGangId = (await client.query('SELECT gang_id FROM gang_members WHERE character_id=$1', [boat.character_id])).rows[0]?.gang_id || null;
      if (runnerGangId && runnerGangId !== h.owned.gangId) {
        const warNext = await recordInfrastructureWarPoints(client, h.owned.gangId, runnerGangId, 3, ch.id);
        if (warNext > 0) warOpsPoints = 3;
      }
    }
    if (warOpsPoints === 0 && h.owned.gangId) {
      const cWar = await recordCartelWarOps(client, h.owned.gangId, 3, ch.id, ch, h.acct);
      if (cWar.added > 0) warOpsPoints = cWar.added;
    }
    const steelBonus = (warOpsPoints > 0 || Number(route?.minLvl || 1) >= 20) ? 1 : 0;
    if (steelBonus > 0) ch.shipment = Number(ch.shipment || 0) + steelBonus;
    await h.track(client, ch.account_id, 'port', { act: 'piracy', win: true, take });
    return { ok: true, op: 'piracy', win: true, take, route: boat.run_route, routeName: route?.name, ...(warOpsPoints ? { warOpsPoints } : {}), ...(steelBonus ? { steelBonus } : {}), ...(hotLootDrop ? { hotLootDrop } : {}) };
  }
  ch.health = Math.max(1, Number(ch.health) - (20 + rand(20)));
  ch.hosp_until = new Date(Date.now() + S.FAIL_HOSP_MS);
  await h.notify(client, boat.character_id, 'port_defended', { route: boat.run_route, routeName: route?.name });
  await h.track(client, ch.account_id, 'port', { act: 'piracy', win: false });
  return { ok: true, win: false, hospSeconds: Math.ceil(S.FAIL_HOSP_MS / 1000) };
}

// POST /v1/port/boat/:boatId/rendezvous {open, fee} — CONSENT: flag a DOCKED boat as open to receive a mid-sea handoff,
// optionally escrowing a guaranteed buyout fee (`port_rendezvous_offers`) paid to the incoming runner on handoff.
export async function setRendezvous(ch: CharacterRecord, boatId: DomainValue, open: DomainValue, client: PoolClientLike, h: ActionContext, opts: DomainRow = {}) {
  if (jailed(ch)) throw new GameError('jailed', 'No radio from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care — no radio handoffs.");
  if (open && (safeHoused(ch) || witproActive(ch))) {
    throw new GameError(safeHoused(ch) ? 'safe' : 'witpro', 'Surface before opening a rendezvous beacon.');
  }
  if (open && ch.indicted_at) {
    throw new GameError('indicted', 'Cannot open a rendezvous beacon while under federal RICO indictment — settle your case first.');
  }
  const boat = (await client.query('SELECT * FROM boats WHERE id=$1 AND character_id=$2 FOR UPDATE', [boatId, ch.id])).rows[0];
  if (!boat) throw new GameError('no_boat', 'No such boat in your fleet.');
  assertAfloat(boat);
  if (boat.listed) throw new GameError('listed', "She's on the Black Market block — cancel the listing first.");
  if (atSea(boat)) throw new GameError('at_sea', 'She has to be docked to take a handoff.');
  const existing = (await client.query('SELECT fee, created_at FROM port_rendezvous_offers WHERE boat_id=$1 FOR UPDATE', [boatId])).rows[0];
  const prevFee = Math.floor(Number(existing?.fee || 0));
  if (existing && prevFee > 0 && existing.created_at) {
    const cd = coolLeft(new Date(existing.created_at).getTime() + RENDEZVOUS_CANCEL_CD_MS);
    if (cd > 0) {
      throw new GameError('cooldown', `A funded rendezvous beacon stays live for ${coolWait(cd)} before it can be pulled or replaced.`, { cooldownSeconds: cd });
    }
  }
  const spec = boatOf(boat.kind);
  const maxHold = effHold(boat, spec);
  let fee = 0;
  const rawMinHold = opts?.minHold ?? opts?.min_hold;
  let minHold = 0;
  if (open && rawMinHold != null && rawMinHold !== '') {
    const parsedMinHold = parseStrictInt(rawMinHold, 'amount', `Minimum cargo hold must be an integer between 0 and this boat's capacity (${maxHold}).`);
    if (parsedMinHold < 0 || parsedMinHold > maxHold) {
      throw new GameError('amount', `Minimum cargo hold must be an integer between 0 and this boat's capacity (${maxHold}).`);
    }
    minHold = parsedMinHold;
  }
  const routeFilter = opts?.route ? String(opts.route).trim() : null;
  if (open && routeFilter) {
    const rf = portRouteOf(routeFilter);
    if (!rf) throw new GameError('bad_route', 'No such smuggling route filter.');
    if (effSpeed(boat, spec) < rf.minSpeed) {
      throw new GameError('too_slow', `This boat (${effSpeed(boat, spec)} kn) is too slow for ${rf.name} (${rf.minSpeed}+ kn).`);
    }
    if (levelOf(Number(ch.respect)) < rf.minLvl) {
      throw new GameError('route_level', `${rf.name} runs at level ${rf.minLvl}+.`);
    }
  }
  const targetChar = opts?.targetCharacter || opts?.target_character
    ? String(opts.targetCharacter || opts.target_character).trim()
    : null;
  if (open && targetChar) {
    if (targetChar === String(ch.id)) {
      throw new GameError('own', 'You cannot direct a rendezvous offer to yourself.');
    }
    const targetRow = (await client.query('SELECT id FROM characters WHERE id=$1 AND alive', [targetChar])).rows[0];
    if (!targetRow) {
      throw new GameError('no_target', 'No such living captain to direct this rendezvous offer to.');
    }
  }
  let beaconFee = 0;
  if (open && opts?.fee != null && opts.fee !== '') {
    const rawFee = parseStrictInt(opts.fee, 'amount', `Rendezvous handoff bounty must run ${usd(5000)} to ${usd(500000)} (or 0 for free handoff).`);
    if (rawFee < 0 || (rawFee > 0 && (rawFee < 5000 || rawFee > 500000))) {
      throw new GameError('amount', `Rendezvous handoff bounty must run ${usd(5000)} to ${usd(500000)} (or 0 for free handoff).`);
    }
    fee = rawFee;
    if (fee > 0) {
      const arrivedRun = (await client.query(
        'SELECT 1 FROM boats WHERE character_id=$1 AND run_until IS NOT NULL AND run_until <= now() LIMIT 1',
        [ch.id],
      )).rows[0];
      if (arrivedRun) {
        throw new GameError('arrived_run', 'Collect your arrived cargo before posting a paid rendezvous escrow.');
      }
      beaconFee = Math.ceil(fee * 0.03);
      if (Number(ch.cash) + prevFee < fee + beaconFee) {
        throw new GameError('cash', `Escrowing a ${usd(fee)} rendezvous handoff fee plus ${usd(beaconFee)} radio beacon fee requires cash on hand.`);
      }
    }
  }
  if (existing) {
    await client.query('DELETE FROM port_rendezvous_offers WHERE boat_id=$1', [boatId]);
    if (prevFee > 0) {
      ch.cash = Number(ch.cash) + prevFee;
      await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: prevFee, reason: 'port:rendezvous:refund', counterparty: boatId });
    }
  }
  if (fee > 0) {
    ch.cash = Number(ch.cash) - fee - beaconFee;
    await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -fee, reason: 'port:rendezvous:escrow', counterparty: boatId });
    if (beaconFee > 0) {
      await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -beaconFee, reason: 'port:beacon', counterparty: boatId });
    }
  }
  if (open && (fee > 0 || minHold > 0 || routeFilter || targetChar)) {
    await client.query(
      'INSERT INTO port_rendezvous_offers (boat_id, owner_id, fee, min_hold, route, target_character) VALUES ($1, $2, $3, $4, $5, $6)',
      [boatId, String(ch.id), fee, minHold, routeFilter, targetChar],
    );
  }
  await client.query('UPDATE boats SET rendezvous=$2 WHERE id=$1', [boatId, !!open]);
  return {
    ok: true,
    rendezvous: !!open,
    ...(fee > 0 ? { escrowedFee: fee } : {}),
    ...(minHold > 0 ? { minHold } : {}),
    ...(routeFilter ? { route: routeFilter } : {}),
    ...(targetChar ? { targetCharacter: targetChar } : {}),
    ...(prevFee > 0 && !open ? { refundedFee: prevFee } : {}),
  };
}
export const postRendezvous = setRendezvous;

// POST /v1/port/rendezvous/:boatId {to} — offshore RENDEZVOUS: hand your active run to a partner's docked,
// rendezvous-open boat (consent-by-listing). §10.4-neutral — the run just changes vessels; port:sale fires
// for whoever finally collects. If the partner escrowed a handoff buyout fee, it settles immediately (3% take).
export async function rendezvous(ch: CharacterRecord, myBoatId: DomainValue, partnerBoatId: DomainValue, client: PoolClientLike, h: ActionContext) {
  assertStreetActor(ch, { msgs: {
    jailed: 'No radio from lockup.',
    hosp: "You're laid up under the Doc's care — no running handoffs.",
    safe: 'No radio handoffs from a safehouse — surface first.',
    witpro: 'No harbor handoffs under witness protection.',
  } });
  if (ch.loc !== PORT.DISTRICT) {
    throw new GameError('district', `The harbor radio works from ${districtName(PORT.DISTRICT)} — be there.`, { district: PORT.DISTRICT });
  }
  if (String(myBoatId) === String(partnerBoatId)) throw new GameError('same', 'Pick another boat to take the load.');
  const [a, b] = [String(myBoatId), String(partnerBoatId)].sort();
  const rows = (await client.query('SELECT * FROM boats WHERE id IN ($1,$2) ORDER BY id FOR UPDATE', [a, b])).rows;
  const mine = rows.find((r: DomainValue) => r.id === String(myBoatId));
  const partner = rows.find((r: DomainValue) => r.id === String(partnerBoatId));
  if (!mine || mine.character_id !== ch.id) throw new GameError('no_boat', 'No such boat in your fleet.');
  assertAfloat(mine);
  if (mine.listed || partner?.listed) throw new GameError('listed', 'A listed boat cannot run or receive a rendezvous.');
  if (partner?.minted_onchain) throw new GameError('their_extracted', "Their boat is on-chain — she takes no cargo.");
  if (!outAtSea(mine)) throw new GameError('not_out', "That boat isn't actively out at sea — arrived cargo must be unloaded directly.");
  if (!partner) throw new GameError('no_partner', 'No such boat to hand off to.');
  if (partner.character_id === ch.id) throw new GameError('own', 'Hand off to a partner, not yourself.');
  if (!partner.rendezvous) throw new GameError('closed', "That captain isn't waiting for a handoff.");
  if (atSea(partner)) throw new GameError('partner_busy', 'The receiving boat is already out.');
  const route = portRouteOf(mine.run_route), spec = boatOf(partner.kind);
  if (effSpeed(partner, spec) < (route?.minSpeed || 0)) throw new GameError('partner_slow', `Their boat can't make ${art(route?.name)} (needs ${route?.minSpeed}+ knots).`);
  const partnerOwner = (await client.query(
    `SELECT c.id, c.name, c.alive, c.respect, c.loc,
            c.jail_until, c.hosp_until, c.safe_until, c.witpro_until, c.sleep_until, c.wanted_until,
            ap.rat
       FROM characters c
       LEFT JOIN account_persistent ap ON ap.account_id = c.account_id
      WHERE c.id=$1`,
    [partner.character_id],
  )).rows[0];
  if (!partnerOwner || !partnerOwner.alive) throw new GameError('no_partner', 'That captain is no longer on the street.');
  if (jailed(partnerOwner) || hospitalized(partnerOwner)) {
    throw new GameError('unavailable', 'That captain cannot receive an offshore handoff right now.');
  }
  if (safeHoused(partnerOwner)) {
    throw new GameError('safe', 'That captain is in a safehouse and cannot receive an offshore handoff.');
  }
  if (witproActive(partnerOwner)) {
    throw new GameError('witpro', 'That captain is under marshal protection and cannot receive an offshore handoff.');
  }
  if (sleepWindowActive(partnerOwner, partnerOwner)) {
    throw new GameError('sleeping', 'That captain is off the clock in their home block — wait until they surface.');
  }
  if (partnerOwner.loc !== PORT.DISTRICT) {
    throw new GameError('district', `That captain is not at ${districtName(PORT.DISTRICT)} to receive the cargo.`);
  }
  await assertNotBleeding(client, partnerOwner.id, "They're bleeding out — wait until the street settles.");
  if (levelOf(Number(partnerOwner.respect || 0)) < (route?.minLvl || 0)) {
    throw new GameError('partner_level', `That captain isn't seasoned enough for ${art(route?.name)} (needs level ${route?.minLvl}).`);
  }
  const partnerSeamanshipXp = Number((await client.query(
    "SELECT xp FROM masteries WHERE character_id=$1 AND track_id='seamanship'",
    [partner.character_id],
  )).rows[0]?.xp || 0);
  const partnerBaseHold = effHold(partner, spec);
  const partnerStormRunner = hasMasteryUnlock({ mastery: { seamanship: partnerSeamanshipXp } }, 'seamanship', 20)
    ? Math.max(1, Math.floor(partnerBaseHold * 0.10))
    : 0;
  const partnerHoldCap = partnerBaseHold + partnerStormRunner;
  if (partnerHoldCap < Number(mine.run_hold)) {
    throw new GameError('partner_hold', `Their boat only holds ${partnerHoldCap} units — too small for a ${Number(mine.run_hold)}-unit load.`);
  }
  const offer = (await client.query('SELECT fee, min_hold, route, target_character FROM port_rendezvous_offers WHERE boat_id=$1 FOR UPDATE', [partner.id])).rows[0];
  if (offer) {
    if (Number(offer.min_hold || 0) > 0 && Number(mine.run_hold) < Number(offer.min_hold)) {
      throw new GameError('min_hold', `That rendezvous offer requires at least ${Number(offer.min_hold)} units of cargo.`);
    }
    if (offer.route && String(offer.route) !== String(mine.run_route)) {
      throw new GameError('route_mismatch', `That rendezvous offer only accepts cargo from ${offer.route}.`);
    }
    if (offer.target_character && String(offer.target_character) !== String(ch.id)) {
      throw new GameError('directed', 'That rendezvous offer is reserved for another captain.');
    }
  }
  const feeGross = Math.floor(Number(offer?.fee || 0));
  let feeNet = 0, feeTake = 0;
  if (offer) {
    await client.query('DELETE FROM port_rendezvous_offers WHERE boat_id=$1', [partner.id]);
    if (feeGross > 0) {
      feeTake = Math.ceil(feeGross * 0.03);
      feeNet = feeGross - feeTake;
      ch.cash = Number(ch.cash) + feeNet;
      await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: feeNet, reason: 'port:rendezvous:pay', counterparty: partner.id });
      if (feeTake > 0) {
        await h.ledger(client, { currency: 'cash', amount: -feeTake, reason: 'port:rendezvous:take', counterparty: partner.id });
      }
    }
  }
  // move the run mine → partner; free mine; consume the partner's rendezvous flag; reset both intercept slates
  await client.query('UPDATE boats SET run_until=$2, run_route=$3, run_hold=$4, run_cost=$5, run_escort=$6, rendezvous=false WHERE id=$1',
    [partner.id, mine.run_until, mine.run_route, mine.run_hold, mine.run_cost, mine.run_escort]);
  await client.query('UPDATE boats SET run_until=NULL, run_route=NULL, run_hold=0, run_cost=0, run_escort=false WHERE id=$1', [mine.id]);
  await clearIntercepts(client, mine.id);
  await clearIntercepts(client, partner.id);
  await h.notify(client, partner.character_id, 'port_handoff', { route: mine.run_route, routeName: route?.name, hold: Number(mine.run_hold), feePaid: feeGross });
  await h.track(client, ch.account_id, 'port', { act: 'rendezvous', route: mine.run_route, feeGross });
  const toName = (await client.query('SELECT name FROM characters WHERE id=$1', [partner.character_id])).rows[0]?.name || null;
  if (feeTake > 0) {
    await client.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [feeTake]);
  }
  return {
    ok: true,
    op: 'rendezvous',
    to: partner.id,
    toName,
    route: mine.run_route,
    routeName: route?.name,
    hold: Number(mine.run_hold),
    ...(feeGross > 0 ? { handoffFeeGross: feeGross, handoffFeeNet: feeNet } : {}),
  };
}

const valueBand = (v: DomainValue) => v >= 1000000 ? 'a fortune' : v >= 300000 ? 'a heavy load' : v >= 75000 ? 'a fair haul' : 'small-time';

export async function portBoard(ch: CharacterRecord, client: Queryable, h: DomainValue) {
  const now = Date.now();
  const rows = (await client.query('SELECT * FROM boats WHERE character_id=$1 AND NOT minted_onchain ORDER BY created_at', [ch.id])).rows;
  const patrolMod = cityHourOf(now).patrol ? 15 : -10;
  const smuggled = Number((await client.query('SELECT smuggled FROM account_persistent WHERE account_id=$1', [ch.account_id])).rows[0]?.smuggled || 0);
  const rep = smuggleRepPerks(smugglerTierOf(smuggled));
  const notoRows = (await client.query("SELECT route_key, notoriety, noted_at FROM route_notoriety WHERE character_id=$1 AND route_key LIKE 'port:%'", [ch.id])).rows;
  const laneHeatFor = (routeId: DomainValue) => { const r = notoRows.find((x: DomainValue) => x.route_key === portLaneKey(routeId)); return r ? notorietyNow(r.notoriety, r.noted_at, rep.decayMult) : 0; };
  const fleet = rows.map((b: DomainValue) => {
    const spec = boatOf(b.kind);
    const out = atSea(b);
    const arrived = out && new Date(b.run_until).getTime() <= now;
    return {
      id: b.id, kind: b.kind, name: spec?.name, rarity: String(b.rarity || 'common'),
      utilityBps: rarityUtilityBps(b.rarity), hold: effHold(b, spec), speed: effSpeed(b, spec),
      baseHold: spec?.hold, baseSpeed: spec?.speed, hull: Number(b.hull) || 0, engine: Number(b.engine) || 0,
      listed: !!b.listed,
      rendezvous: !!b.rendezvous,
      hullCost: (Number(b.hull) || 0) < PORT.STEP2.UPGRADE_MAX
        ? Math.floor(boatUpgradeCost(b, spec, 'hull') * masteryFx(h, 'seamanship')) : null,
      engineCost: (Number(b.engine) || 0) < PORT.STEP2.UPGRADE_MAX
        ? Math.floor(boatUpgradeCost(b, spec, 'engine') * masteryFx(h, 'seamanship')) : null,
      status: !out ? 'docked' : arrived ? 'arrived' : 'at_sea',
      route: b.run_route || null,
      etaSeconds: out && !arrived ? Math.ceil((new Date(b.run_until).getTime() - now) / 1000) : 0,
    };
  });
  const routes = PORT.ROUTES.map((r: DomainValue) => {
    const baseP = interdictChance(r, { speed: Math.max(0, ...rows.filter((b: DomainValue) => !atSea(b)).map((b: DomainValue) => effSpeed(b, boatOf(b.kind)))) }, false, patrolMod);
    const heat = laneHeatFor(r.id);
    const p = Math.min(PORT.INTERDICT_MAX, baseP + Math.min(NOTORIETY.PORT_P_CAP, heat * NOTORIETY.PORT_P_PER));
    return { id: r.id, name: r.name, minLvl: r.minLvl, minSpeed: r.minSpeed, buy: r.buy, sell: r.sell, margin: r.sell - r.buy,
      patrol: r.patrol, interdictPct: Math.round(p * 100),
      notoriety: Math.round(heat), notorietyMax: NOTORIETY.MAX, hot: heat >= NOTORIETY.MAX * 0.5 };
  });
  const canPirate = levelOf(Number(ch.respect)) >= PORT.STEP2.PIRATE_MIN_LEVEL;
  const seaRows = canPirate ? (await client.query(
    `SELECT b.id, b.run_route, b.run_hold, b.run_until, c.name AS runner,
            c.respect, c.is_npc, c.safe_until, c.witpro_until, c.sleep_until, c.wanted_until,
            ap.rat, ap.npc_flag
       FROM boats b
       JOIN characters c ON c.id = b.character_id
       LEFT JOIN account_persistent ap ON ap.account_id = c.account_id
      WHERE b.character_id <> $1 AND b.run_until > now() AND c.alive
      ORDER BY b.run_until LIMIT 60`, [ch.id])).rows
    .filter((s: DomainValue) =>
      !safeHoused(s)
      && !witproActive(s)
      && !sleepWindowActive(s, s)
      && !rookieShielded(s, s))
    .slice(0, 30) : [];
  const seas = seaRows.map((s: DomainValue) => {
    const r = portRouteOf(s.run_route);
    return { boatId: s.id, runner: s.runner, route: s.run_route, routeName: r?.name,
      band: valueBand(Number(s.run_hold) * (r?.sell || 0)), etaSeconds: Math.ceil((new Date(s.run_until).getTime() - now) / 1000) };
  });
  const tollInfo = await effectiveHarborToll(client, h);
  const tolled = tollInfo.holder && tollInfo.holder !== h.owned.gangId;
  const book = Number(ch.contraband || 0), rate = fenceMultOf();
  return {
    atDocks: ch.loc === PORT.DISTRICT, district: PORT.DISTRICT,
    catalog: PORT.BOATS.map((b: DomainValue) => ({ id: b.id, name: b.name, cost: b.cost, hold: b.hold, speed: b.speed, resale: boatResale(b.id) })),
    fleet, fleetMax: fleetCapOf(ch), routes, escort: { cost: PORT.ESCORT_COST, def: PORT.ESCORT_DEF },
    contraband: { book, fenceRate: Math.round(rate * 100) / 100, estimate: Math.floor(book * rate) },
    berth: { count: Number(ch.berths) || 0, max: PORT.STEP4.BERTH_MAX, cost: PORT.STEP4.BERTH_COST },
    supplyLeft: supplyState(ch).left, supplyCap: PORT.SUPPLY_CAP_DAY,
    seas, piracy: { minLevel: PORT.STEP2.PIRATE_MIN_LEVEL, energy: PORT.STEP2.PIRATE_ENERGY, ammo: PORT.STEP2.PIRATE_AMMO, takeBps: PORT.STEP2.PIRATE_TAKE_BPS },
    upgrade: { max: PORT.STEP2.UPGRADE_MAX, hullStep: PORT.STEP2.HULL_STEP, engineStep: PORT.STEP2.ENGINE_STEP },
    legend: { smuggled, rank: portRankOf(smuggled).title },
    harbormaster: { holder: tollInfo.holder ? { name: tollInfo.holderName, tag: tollInfo.holderTag } : null, tollBps: tollInfo.tollBps, tolled: !!tolled },
    reputation: { tier: rep.tier, coolsFaster: rep.decayMult > 1, tollBreak: rep.tollMult < 1, quieter: rep.gainMult < 1,
      next: [{ tier: NOTORIETY.REP_DECAY_TIER, perk: 'lanes cool 2× faster' }, { tier: NOTORIETY.REP_TOLL_TIER, perk: 'docks toll halved' }, { tier: NOTORIETY.REP_GAIN_TIER, perk: 'lanes heat half as fast' }] },
    notoriety: { gain: NOTORIETY.GAIN, max: NOTORIETY.MAX, decayPerHr: NOTORIETY.DECAY_PER_HR },
  };
}

export async function portLeaderboard(pool: DbPool) {
  const rows = (await pool.query(
    `SELECT a.smuggled, c.name FROM account_persistent a JOIN characters c ON c.account_id=a.account_id AND c.alive
      WHERE a.smuggled > 0 AND NOT a.agent_flag AND NOT c.is_npc ORDER BY a.smuggled DESC LIMIT 15`)).rows;
  return { smugglers: rows.map((r: DomainValue) => ({ name: r.name, smuggled: Number(r.smuggled), rank: portRankOf(r.smuggled).title })) };
}
