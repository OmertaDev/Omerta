import type { CharacterRecord, DbPool, DomainValue, PoolClientLike } from './types.ts';
// ═══ FIVE PILLARS #1 — HONOR ↔ INFAMY (the Fable identity axis) ═══
import { HONOR, honorTierOf } from './rules.ts';

const clamp = (v: DomainValue) => Math.max(HONOR.MIN, Math.min(HONOR.MAX, v));

export async function bumpHonor(client: PoolClientLike, ch: CharacterRecord, delta: DomainValue) {
  const d = Number(delta);
  if (!Number.isFinite(d)) throw new Error('Invalid honor delta');
  const was = Number(ch.honor || 0);
  const next = clamp(was + d);
  await client.query('UPDATE characters SET honor=$2 WHERE id=$1', [ch.id, next]);
  ch.honor = next;
  await client.query(
    'UPDATE account_persistent SET honor_peak = GREATEST(honor_peak, $2), honor_low = LEAST(honor_low, $2) WHERE account_id=$1',
    [ch.account_id, next]);
  return { honor: next, applied: next - was };
}

export async function honorLeaderboard(pool: DbPool) {
  const board = async (col: DomainValue, dir: DomainValue, cond: DomainValue) => (await pool.query(
    `SELECT ap.account_id, ap.${col} AS v, ap.dynasty_name, c.name
       FROM account_persistent ap
       LEFT JOIN accounts a ON a.id = ap.account_id
       LEFT JOIN characters c ON c.account_id = ap.account_id AND c.alive
      WHERE NOT ap.agent_flag AND NOT ap.npc_flag
        AND COALESCE(a.status, 'active') <> 'banned'
        AND ${cond} ORDER BY ap.${col} ${dir}, ap.account_id LIMIT 15`)).rows;
  const nm = (r: DomainValue) => r.name || (r.dynasty_name ? `House ${r.dynasty_name}` : 'a fallen name');
  const menRows = await board('honor_peak', 'DESC', 'ap.honor_peak > 0');
  const fearedRows = await board('honor_low', 'ASC', 'ap.honor_low < 0');
  return {
    menOfHonor: menRows.map((r: DomainValue, i: DomainValue) => ({ pos: i + 1, name: nm(r), peak: Number(r.v), tier: honorTierOf(r.v).name })),
    mostFeared: fearedRows.map((r: DomainValue, i: DomainValue) => ({ pos: i + 1, name: nm(r), low: Number(r.v), tier: honorTierOf(r.v).name })),
  };
}

export const sqlHonorDelta = (delta: DomainValue) =>
  delta >= 0 ? `LEAST(${HONOR.MAX}, honor + ${Number(delta)})` : `GREATEST(${HONOR.MIN}, honor - ${Math.abs(Number(delta))})`;

export const honorOf = (ch: CharacterRecord) => {
  const v = Number(ch.honor || 0);
  return { value: v, tier: honorTierOf(v).name };
};

export const isManOfHonor = (ch: CharacterRecord) => Number(ch.honor || 0) >= HONOR.TRUSTED;
export const isMadDog = (ch: CharacterRecord) => Number(ch.honor || 0) <= HONOR.DREADED;
