import type { ActionContext, CharacterRecord, DomainValue, PoolClientLike } from './types.ts';
// ═══ THE SHIPMENT (omerta-scarcity-design.md §3) — the contested material ═══
import { GameError, assertStreetActor, notify, bus } from './game.ts';
import { accountDailyClaimRows, takeBoundedAccountDailyClaim } from './accountdaily.ts';
import { SHIPMENT, SOV, DISTRICTS, commissionOf, shipmentDistrictOf, shipmentForecast, shipmentCityCap,
  dayOf, usd, districtName } from './rules.ts';
import { logCollect } from './collection.ts';

async function strongholdShipmentBonus(client: PoolClientLike, h: ActionContext): Promise<number> {
  const gangId = h?.owned?.gangId;
  if (!gangId) return 0;
  try {
    const row = (await client.query(
      'SELECT upkeep_at FROM sov_structures WHERE gang_id=$1 ORDER BY tier DESC LIMIT 1',
      [gangId],
    )).rows[0];
    if (!row) return 0;
    const crumbling = Date.now() - new Date(row.upkeep_at).getTime() > SOV.CRUMBLE_MS;
    return crumbling ? 0 : 1;
  } catch {
    return 0;
  }
}

async function livingPlayers(client: PoolClientLike) {
  return Number((await client.query('SELECT COUNT(*) n FROM characters WHERE alive AND NOT is_npc')).rows[0].n);
}
const capOf = (row: DomainValue) => Number(row?.cap) > 0 ? Number(row.cap) : SHIPMENT.CITY_BASE;

async function readDay(client: PoolClientLike, day: DomainValue) {
  const got = (await client.query('SELECT day, district, taken, cap, pop FROM shipment_days WHERE day=$1', [day])).rows[0];
  if (got) return got;
  const pop = await livingPlayers(client);
  return { day, district: shipmentDistrictOf(day), taken: 0, cap: shipmentCityCap(pop), pop };
}
async function dayRow(client: PoolClientLike, day: DomainValue) {
  const got = (await client.query('SELECT day, district, taken, cap, pop FROM shipment_days WHERE day=$1', [day])).rows[0];
  if (got) return got;
  const pop = await livingPlayers(client);
  const cap = shipmentCityCap(pop);
  await client.query(
    'INSERT INTO shipment_days (day, district, taken, cap, pop) VALUES ($1,$2,0,$3,$4) ON CONFLICT (day) DO NOTHING',
    [day, shipmentDistrictOf(day), cap, pop]);
  return (await client.query('SELECT day, district, taken, cap, pop FROM shipment_days WHERE day=$1', [day])).rows[0]
    || { day, district: shipmentDistrictOf(day), taken: 0, cap, pop };
}

export async function shipmentBoard(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  const day = dayOf();
  const row = await readDay(client, day);
  const charTaken = Number((await client.query(
    'SELECT n FROM shipment_takes WHERE day=$1 AND character_id=$2', [day, ch.id])).rows[0]?.n || 0);
  const acctTaken = (await accountDailyClaimRows(client, ch.account_id, day, 'shipment')).length;
  const mine = Math.max(charTaken, acctTaken);
  const strongholdBonus = await strongholdShipmentBonus(client, h);
  const effectivePerPlayer = SHIPMENT.PER_PLAYER + strongholdBonus;
  const cap = capOf(row);
  const left = Math.max(0, cap - Number(row.taken || 0));
  const population = Number(row.pop || 0);   // stamped with the cap — no count on this path
  const step = SHIPMENT.CITY_STEP;
  return {
    material: SHIPMENT.MATERIAL,
    district: row.district,
    districtName: districtName(row.district),
    here: ch.loc === row.district,
    cityLeft: left,
    cityCap: cap,
    population,
    capStep: step,
    capPerStep: SHIPMENT.CITY_PER_STEP,
    capMax: SHIPMENT.CITY_MAX,
    nextCapAt: cap >= SHIPMENT.CITY_MAX || !population ? null : (population - (population % step)) + step,
    perPlayer: effectivePerPlayer,
    strongholdBonus,
    yourTakeToday: mine,
    yourTakeLeft: Math.max(0, effectivePerPlayer - mine),
    held: Number(ch.shipment || 0),
    routUnits: SHIPMENT.ROUT_UNITS,
    lootRate: SHIPMENT.LOOT_RATE,
    forecast: shipmentForecast(5, day),
    commissions: SHIPMENT.COMMISSIONS.map((c: DomainValue) => ({ id: c.id, name: c.name, blurb: c.blurb,
      units: c.units, cash: c.cash,
      afford: Number(ch.shipment || 0) >= c.units && Number(ch.cash) >= c.cash })),
    mine: (h?.owned?.bespoke || []).map((b: DomainValue) => ({ id: b.commission_id, serial: Number(b.serial),
      name: commissionOf(b.commission_id)?.name || b.commission_id })),
  };
}

export async function takeShipment(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  assertStreetActor(ch, { hospCode: 'hosp', msgs: {
    jailed: 'The shipment came and went while you sat in a cell.',
    hosp: "You're in no shape to haul crates off the dock.",
    safe: 'No grabbing the contested shipment from a safehouse — come out first.',
    witpro: 'No grabbing the contested shipment under witness protection.',
  } });
  const day = dayOf();
  const row = await dayRow(client, day);
  if (ch.loc !== row.district)
    throw new GameError('district', `The shipment landed at ${districtName(row.district)}. You have to be standing there.`,
      { district: row.district });
  const charTaken = Number((await client.query(
    'SELECT n FROM shipment_takes WHERE day=$1 AND character_id=$2', [day, ch.id])).rows[0]?.n || 0);
  const acctTaken = (await accountDailyClaimRows(client, ch.account_id, day, 'shipment')).length;
  const mine = Math.max(charTaken, acctTaken);
  const strongholdBonus = await strongholdShipmentBonus(client, h);
  const effectivePerPlayer = SHIPMENT.PER_PLAYER + strongholdBonus;
  const room = effectivePerPlayer - mine;
  if (room <= 0) throw new GameError('taken', "You've had your share of today's shipment. Somebody else gets the rest.");
  const cap = capOf(row);
  const want = room;
  let got = 0, nowTaken = Number(row.taken || 0);
  for (let n = want; n >= 1 && !got; n--) {
    const up = await client.query(
      'UPDATE shipment_days SET taken = taken + $2 WHERE day=$1 AND taken + $2 <= $3 RETURNING taken',
      [day, n, cap]);
    if (up.rowCount) { got = n; nowTaken = Number(up.rows[0].taken); }
  }
  if (!got) throw new GameError('gone', `Today's ${SHIPMENT.MATERIAL} is gone — the whole city's worth. Try the next one.`);
  for (let i = 1; i <= got; i++) {
    const claimed = await takeBoundedAccountDailyClaim(client, ch.account_id, day, 'shipment', `unit:${mine + i}`, effectivePerPlayer);
    if (!claimed) throw new GameError('taken', "You've had your share of today's shipment. Somebody else gets the rest.");
  }
  const upd = await client.query(
    'UPDATE shipment_takes SET n = n + $3 WHERE day=$1 AND character_id=$2', [day, ch.id, got]);
  if (!upd.rowCount) await client.query(
    'INSERT INTO shipment_takes (day, character_id, n) VALUES ($1,$2,$3)', [day, ch.id, got]);
  ch.shipment = Number(ch.shipment || 0) + got;
  const left = Math.max(0, cap - nowTaken);
  if (left === 0) bus.emit('streets', { type: 'shipment_gone', who: ch.name, district: row.district });
  return { ok: true, took: got, held: ch.shipment, cityLeft: left, material: SHIPMENT.MATERIAL };
}

export async function commissionPiece(ch: CharacterRecord, id: DomainValue, client: PoolClientLike, h: ActionContext) {
  const c = commissionOf(id);
  if (!c) throw new GameError('bad_piece', 'No craftsman in this city makes that.');
  assertStreetActor(ch, { hospCode: 'hosp', msgs: {
    jailed: 'Not from a cell.',
    hosp: "You're in no shape to visit the craftsman — see the Doc first.",
    safe: 'No commissioning bespoke pieces from a safehouse — come out first.',
    witpro: 'No commissioning bespoke pieces under witness protection.',
  } });
  if (Number(ch.shipment || 0) < c.units)
    throw new GameError('units', `${c.name} takes ${c.units} of ${SHIPMENT.MATERIAL} — you hold ${Number(ch.shipment || 0)}.`);
  if (Number(ch.cash) < c.cash) throw new GameError('cash', `The craftsman wants ${usd(c.cash)}.`);
  ch.shipment = Number(ch.shipment || 0) - c.units;
  ch.cash = Number(ch.cash) - c.cash;
  await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: -c.cash, reason: 'shipment:commission' });
  const serial = Number((await client.query(
    `INSERT INTO bespoke_serials (commission_id, minted)
     SELECT $1, COALESCE(MAX(serial), 0) + 1 FROM bespoke_pieces WHERE commission_id=$1
     ON CONFLICT (commission_id) DO UPDATE
       SET minted = GREATEST(bespoke_serials.minted + 1, EXCLUDED.minted)
     RETURNING minted`, [id])).rows[0].minted);
  await client.query(
    'INSERT INTO bespoke_pieces (account_id, commission_id, serial, holder_name) VALUES ($1,$2,$3,$4)',
    [ch.account_id, id, serial, ch.name]);
  if (h?.owned) h.owned.bespoke = [...(h.owned.bespoke || []), { commission_id: id, serial }];
  await logCollect(client, ch.account_id, 'bespoke', id);
  await notify(client, ch.id, 'commissioned', { id, name: c.name, serial });
  bus.emit('streets', { type: 'commissioned', who: ch.name, piece: c.name, serial });
  return { ok: true, piece: { id, name: c.name, serial }, units: c.units,
    material: SHIPMENT.MATERIAL, held: ch.shipment, spent: c.cash };
}

export async function bespokeOf(client: PoolClientLike, accountId: DomainValue) {
  return (await client.query(
    'SELECT commission_id, serial, made_at FROM bespoke_pieces WHERE account_id=$1 ORDER BY made_at',
    [accountId])).rows;
}
