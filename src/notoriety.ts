import type { DomainValue, PoolClientLike } from './types.ts';
// TIER C — ROUTE NOTORIETY (omerta-transport-depth-design.md). A per-(character, lane) heat that grows
import { NOTORIETY, notorietyNow } from './rules.ts';

export async function laneHeat(client: PoolClientLike, characterId: DomainValue, routeKey: DomainValue, decayMult = 1) {
  const row = (await client.query('SELECT notoriety, noted_at FROM route_notoriety WHERE character_id=$1 AND route_key=$2',
    [characterId, routeKey])).rows[0];
  if (!row) return 0;
  return notorietyNow(row.notoriety, row.noted_at, decayMult);
}

export async function heatLane(client: PoolClientLike, characterId: DomainValue, routeKey: DomainValue, decayMult = 1, gainMult = 1) {
  const cur = await laneHeat(client, characterId, routeKey, decayMult);
  const next = Math.min(NOTORIETY.MAX, cur + NOTORIETY.GAIN * gainMult);
  const exists = (await client.query('SELECT 1 FROM route_notoriety WHERE character_id=$1 AND route_key=$2',
    [characterId, routeKey])).rows[0];
  if (exists) await client.query('UPDATE route_notoriety SET notoriety=$3, noted_at=now() WHERE character_id=$1 AND route_key=$2',
    [characterId, routeKey, next]);
  else await client.query('INSERT INTO route_notoriety (character_id, route_key, notoriety, noted_at) VALUES ($1,$2,$3,now())',
    [characterId, routeKey, next]);
  return next;
}
