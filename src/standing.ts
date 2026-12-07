import type { DbPool, DomainRow, DomainValue } from './types.ts';
// THE CITY STANDING — the unifying "who's winning" spine over the 35 status axes.
import { levelOf } from './rules.ts';
import { memo } from './memo.ts';

export const STANDING_PILLARS = [
  { key: 'blood',  name: 'Blood',   cols: ['kills', 'hitman_rep', 'boxing_wins', 'duel_wins', 'cartel_damage', 'soldiers_led'] },
  { key: 'empire', name: 'Empire',  cols: ['tycoon_earned', 'laundered_lifetime', 'smuggled', 'product_moved', 'freight_delivered', 'heists_pulled'] },
  { key: 'power',  name: 'Power',   cols: ['statecraft', 'recruits', 'prestige'] },
  { key: 'legit',  name: 'Legit',   cols: ['monument_built', 'prestige_sunk'] }, // (D11: rwa_invested dropped — the column froze with the Portfolio, and a frozen legend grandfathers old accounts against new ones)
  { key: 'hustle', name: 'Hustle',  cols: ['race_wins', 'racer_wins', 'caskets', 'intel_ops'] },
  { key: 'honor',  name: 'Honor',   cols: ['honor_peak'] },
];

const ALL_COLS = [...new Set(STANDING_PILLARS.flatMap((p: DomainValue) => p.cols))];
const num = (v: DomainValue) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : 0; };
const logShare = (v: DomainValue, max: DomainValue) => (max <= 0 || v <= 0) ? 0 : Math.round(100 * Math.log1p(v) / Math.log1p(max));

async function population(pool: DbPool) {
  const sel = ALL_COLS.map((c: DomainValue) => `COALESCE(a.${c},0) AS ${c}`).join(', ');
  return (await pool.query(
    `SELECT a.account_id, ${sel}, c.name, c.respect
       FROM account_persistent a
       JOIN characters c ON c.account_id = a.account_id AND c.alive
       JOIN accounts ac ON ac.id = a.account_id
      WHERE NOT a.agent_flag AND NOT a.npc_flag AND ac.status <> 'banned'`)).rows;
}

function scoreAll(rows: DomainValue) {
  const colMax: DomainRow = {};
  for (const col of ALL_COLS) colMax[col] = Math.max(0, ...rows.map((r: DomainValue) => num(r[col])));
  return rows.map((r: DomainValue) => {
    const pillars: DomainRow = {};
    let total = 0;
    for (const p of STANDING_PILLARS) {
      const raw = p.cols.reduce((s: DomainValue, c: DomainValue) => s + num(r[c]), 0);
      const pmax = p.cols.reduce((s: DomainValue, c: DomainValue) => s + colMax[c], 0);
      const score = logShare(raw, pmax);
      pillars[p.key] = score;
      total += score;
    }
    return { accountId: r.account_id, name: r.name, level: levelOf(Number(r.respect)),
      standing: total, pillars };
  }).sort((a: DomainValue, b: DomainValue) => b.standing - a.standing);
}

const rankTitle = (s: DomainValue) => s >= 480 ? 'Capo di Tutti Capi' : s >= 360 ? 'Boss of the City' : s >= 240 ? 'Made Legend' :
  s >= 120 ? 'Rising Name' : s >= 40 ? 'Known on the Street' : 'Nobody Yet';

export const standingCacheMs = () => Number(process.env.STANDING_CACHE_MS ?? 30000);
const scoredPopulation = memo(async (pool: DbPool) => scoreAll(await population(pool)), standingCacheMs);

export async function cityStanding(pool: DbPool, limit = 25) {
  const scored = await scoredPopulation(pool);
  return scored.slice(0, limit).map((r: DomainValue, i: DomainValue) => ({
    rank: i + 1, name: r.name, level: r.level, standing: r.standing,
    title: rankTitle(r.standing), pillars: r.pillars,
  }));
}

export async function myStanding(pool: DbPool, accountId: DomainValue) {
  const scored = await scoredPopulation(pool);
  const idx = scored.findIndex((r: DomainValue) => r.accountId === accountId);
  if (idx < 0) return { standing: 0, title: rankTitle(0), rank: null, of: scored.length,
    pillars: Object.fromEntries(STANDING_PILLARS.map((p: DomainValue) => [p.key, 0])),
    pillarNames: Object.fromEntries(STANDING_PILLARS.map((p: DomainValue) => [p.key, p.name])) };
  const me = scored[idx];
  return { standing: me.standing, title: rankTitle(me.standing), rank: idx + 1, of: scored.length, pillars: me.pillars,
    pillarNames: Object.fromEntries(STANDING_PILLARS.map((p: DomainValue) => [p.key, p.name])) };
}
