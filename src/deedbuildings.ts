import type { DomainValue, PoolClientLike, Queryable } from './types.ts';
// Permanent property atlas. These are distinct residential/commercial lots, separate from the
export const DEED_BUILDING_TOTAL = 2500;
export const DEED_ALLOCATION = Object.freeze({ gameplay: 1000, paid: 1000, partnership: 500 });
const GAMEPLAY_LOTS = [167, 167, 167, 167, 166, 166];
const PARTNERSHIP_LOTS = [84, 84, 83, 83, 83, 83];
const TILE = 400, COLUMNS = 21, PITCH = 16;
const DISTRICT_LOTS = Object.freeze([
  { id: 'docks', name: 'The Docks', count: 417, column: 0, row: 0, kinds: ['row_house', 'warehouse', 'apartment_building'] },
  { id: 'neon', name: 'Neon Mile', count: 417, column: 1, row: 0, kinds: ['apartment_building', 'shop_house', 'row_house'] },
  { id: 'foundry', name: 'The Foundry', count: 417, column: 2, row: 0, kinds: ['row_house', 'workshop', 'apartment_building'] },
  { id: 'brick', name: 'Brick Yards', count: 417, column: 0, row: 1, kinds: ['row_house', 'apartment_building', 'shop_house'] },
  { id: 'canal', name: 'Canal Row', count: 416, column: 1, row: 1, kinds: ['row_house', 'shop_house', 'warehouse'] },
  { id: 'cathedral', name: 'Cathedral Hill', count: 416, column: 2, row: 1, kinds: ['row_house', 'apartment_building', 'shop_house'] },
]);

export const DEED_BUILDINGS = Object.freeze(DISTRICT_LOTS.flatMap((district: DomainValue, districtIndex: DomainValue) =>
  Array.from({ length: district.count }, (_: DomainValue, index: DomainValue) => Object.freeze({
    id: `${district.id}-${String(index + 1).padStart(4, '0')}`,
    district: district.id, number: index + 1, kind: district.kinds[index % district.kinds.length],
    issuanceKind: index < GAMEPLAY_LOTS[districtIndex] ? 'gameplay'
      : index >= district.count - PARTNERSHIP_LOTS[districtIndex] ? 'partnership' : 'paid',
    x: district.column * TILE + 32 + (index % COLUMNS) * PITCH,
    y: district.row * TILE + 48 + Math.floor(index / COLUMNS) * PITCH,
    width: 10, height: 9,
  }))));
const BY_ID = new Map(DEED_BUILDINGS.map((building: DomainValue) => [building.id, building]));

export function deedBuildingById(id: DomainValue) {
  const building = BY_ID.get(String(id || ''));
  return building ? { ...building } : null;
}

export function buildingForDeed(row: DomainValue) {
  const building = row?.building_id ? BY_ID.get(row.building_id) : null;
  return building && (!row.district || building.district === row.district) ? { ...building } : null;
}

function assignExisting(rows: DomainValue, ledger: DomainValue) {
  const used = new Set<DomainValue>(), byName = new Map<DomainValue, DomainValue>();
  for (const assignment of ledger) {
    if (!BY_ID.has(assignment.building_id) || used.has(assignment.building_id) || byName.has(assignment.street_name))
      throw new Error('Invalid permanent deed building assignment');
    used.add(assignment.building_id);
    byName.set(assignment.street_name, assignment.building_id);
  }
  for (const row of rows) {
    if (row.building_id == null) continue;
    if (!buildingForDeed(row) || (used.has(row.building_id) && byName.get(row.name) !== row.building_id))
      throw new Error('Invalid or duplicate permanent deed building');
    used.add(row.building_id);
  }
  const assignments: DomainValue[] = [];
  for (const row of rows) {
    const recordedId = byName.get(row.name);
    if (recordedId && row.building_id != null && recordedId !== row.building_id)
      throw new Error('A street cannot change its permanent building');
    const building = recordedId ? BY_ID.get(recordedId) : row.building_id ? BY_ID.get(row.building_id)
      : DEED_BUILDINGS.find((lot: DomainValue) => lot.district === row.district && !used.has(lot.id));
    if (!building) throw new Error(`No unassigned deed buildings remain in ${row.district}`);
    if (building.district !== row.district) throw new Error('A street cannot change its permanent building district');
    used.add(building.id);
    if (!recordedId || row.building_id == null)
      assignments.push({ name: row.name, id: building.id, record: !recordedId, update: row.building_id == null });
  }
  return { assignments, used };
}

export async function ensureDeedBuildings(client: PoolClientLike) {
  await client.query('SELECT issued FROM street_deed_supply WHERE id=1 FOR UPDATE');
  const rows = (await client.query(
    'SELECT name, district, building_id FROM street_deeds ORDER BY claimed_at, name')).rows;
  const ledger = (await client.query('SELECT building_id, street_name FROM street_deed_building_assignments')).rows;
  const { assignments } = assignExisting(rows, ledger);
  for (const assignment of assignments) {
    if (assignment.record) await client.query(
      'INSERT INTO street_deed_building_assignments (building_id,street_name) VALUES ($1,$2)', [assignment.id, assignment.name]);
    if (assignment.update) await client.query(
      'UPDATE street_deeds SET building_id=$2 WHERE name=$1 AND building_id IS NULL', [assignment.name, assignment.id]);
  }
  return assignments.length;
}

export async function nextDeedBuilding(client: PoolClientLike, district: DomainValue) {
  await ensureDeedBuildings(client);
  const used = new Set((await client.query('SELECT building_id FROM street_deed_building_assignments')).rows
    .map((row: DomainValue) => row.building_id));
  const building = DEED_BUILDINGS.find((lot: DomainValue) => lot.district === district && !used.has(lot.id));
  return building ? { ...building } : null;
}

export async function reserveDeedBuilding(client: PoolClientLike, district: DomainValue, name: DomainValue, buildingId: DomainValue = null) {
  let building: DomainValue;
  if (buildingId != null) {
    await ensureDeedBuildings(client);
    building = deedBuildingById(buildingId);
    if (!building || building.district !== district) return null;
    if ((await client.query('SELECT 1 FROM street_deed_building_assignments WHERE building_id=$1', [building.id])).rowCount)
      return null;
  } else building = await nextDeedBuilding(client, district);
  if (building) await client.query(
    'INSERT INTO street_deed_building_assignments (building_id,street_name) VALUES ($1,$2)', [building.id, name]);
  return building;
}

export async function buildingAtlas(client: Queryable, { district }: DomainValue = {}) {
  if (district != null && !DISTRICT_LOTS.some((item: DomainValue) => item.id === district))
    throw new Error('Unknown property-atlas district');
  const rows = (await client.query('SELECT name, district, building_id, onchain_token_id FROM street_deeds')).rows;
  const claimed = new Map(rows.filter((row: DomainValue) => buildingForDeed(row)).map((row: DomainValue) => [row.building_id, row]));
  const ledger = new Map((await client.query('SELECT building_id, street_name FROM street_deed_building_assignments')).rows
    .map((row: DomainValue) => [row.building_id, row.street_name]));
  const districts = DISTRICT_LOTS.filter((item: DomainValue) => !district || item.id === district);
  return {
    width: TILE * 3, height: TILE * 2, total: DEED_BUILDING_TOTAL,
    districts: districts.map((item: DomainValue) => ({ id: item.id, name: item.name, capacity: item.count,
      x: item.column * TILE, y: item.row * TILE, width: TILE, height: TILE })),
    buildings: DEED_BUILDINGS.filter((building: DomainValue) => !district || building.district === district).map((building: DomainValue) => {
      const deed = claimed.get(building.id);
      return { ...building, claimed: ledger.has(building.id), street: deed?.name || ledger.get(building.id) || null,
        tokenId: deed?.onchain_token_id || null };
    }),
  };
}
