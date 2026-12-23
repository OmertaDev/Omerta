import type { DbPool, DomainRow, DomainValue, Queryable } from './types.ts';
// THE CITY STANDING — the unifying "who's winning" spine over the 35 status axes.
import { levelOf } from './rules.ts';
import { memo } from './memo.ts';

export const STANDING_PILLARS = [
  { key: 'blood',  name: 'Blood',   cols: ['kills', 'hitman_rep', 'boxing_wins', 'duel_wins', 'cartel_damage', 'soldiers_led'] },
  { key: 'empire', name: 'Empire',  cols: ['tycoon_earned', 'smuggled', 'product_moved', 'freight_delivered', 'heists_pulled'] }, // laundered_lifetime dropped — frozen since cash↔$OMR laundering retired
  { key: 'power',  name: 'Power',   cols: ['statecraft', 'recruits', 'prestige', 'retired_elders'] },
  { key: 'legit',  name: 'Legit',   cols: ['monument_built', 'prestige_sunk'] }, // (D11: rwa_invested dropped — the column froze with the Portfolio, and a frozen legend grandfathers old accounts against new ones)
  { key: 'hustle', name: 'Hustle',  cols: ['race_wins', 'racer_wins', 'caskets', 'intel_ops'] },
  { key: 'honor',  name: 'Honor',   cols: ['honor_peak'] },
];

const ALL_COLS = [...new Set(STANDING_PILLARS.flatMap((p: DomainValue) => p.cols))];
const num = (v: DomainValue) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : 0; };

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
  for (const col of ALL_COLS) {
    let max = 0;
    for (const r of rows) {
      const v = num(r[col]);
      if (v > max) max = v;
    }
    colMax[col] = max;
  }
  return rows.map((r: DomainValue) => {
    const pillars: DomainRow = {};
    let total = 0;
    for (const p of STANDING_PILLARS) {
      let colSum = 0;
      let activeCols = 0;
      for (const c of p.cols) {
        const max = colMax[c];
        if (max > 0) {
          activeCols++;
          const v = num(r[c]);
          if (v > 0) colSum += (100 * Math.log1p(v)) / Math.log1p(max);
        }
      }
      const score = activeCols > 0 ? Math.round(colSum / activeCols) : 0;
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
export const leaderboardCacheMs = () => {
  if (process.env.LEADERBOARD_CACHE_MS !== undefined) return Math.max(0, Number(process.env.LEADERBOARD_CACHE_MS) || 0);
  if (process.env.STANDING_CACHE_MS !== undefined) return Math.max(0, Number(process.env.STANDING_CACHE_MS) || 0);
  return (process.env.NODE_ENV === 'production' || Boolean(process.env.DATABASE_URL)) ? 30000 : 0;
};

// Normalize each axis individually with log1p(v)/log1p(max) and average across active axes in each pillar
// so high-magnitude columns (e.g., cartel_damage, tycoon_earned, monument_built) never drown out count axes
// (kills, duel_wins, heists_pulled, prestige_sunk).
const COL_VAL_SQL = ALL_COLS.map((c) =>
  `GREATEST(0::double precision, COALESCE(a.${c}, 0)::double precision) AS v_${c}`).join(',\n         ');

const COL_MAX_SQL = ALL_COLS.map((c) =>
  `MAX(GREATEST(0::double precision, COALESCE(a.${c}, 0)::double precision)) OVER () AS m_${c}`).join(',\n         ');

const PILLAR_SCORE_SQL = STANDING_PILLARS.map((p) => {
  const sumNorm = p.cols.map((c) =>
    `(CASE WHEN m_${c} <= 0 OR v_${c} <= 0 THEN 0::double precision ELSE 100.0 * LN(1.0 + v_${c}) / LN(1.0 + m_${c}) END)`).join(' + ');
  const activeCount = p.cols.map((c) => `(CASE WHEN m_${c} > 0 THEN 1 ELSE 0 END)`).join(' + ');
  return `CASE WHEN (${activeCount}) <= 0 THEN 0 ELSE ROUND(((${sumNorm}) / GREATEST(1, (${activeCount})))::numeric)::int END AS s_${p.key}`;
}).join(',\n         ');

const TOTAL_STANDING_SQL = STANDING_PILLARS.map((p) => `s_${p.key}`).join(' + ');

const SCORED_POPULATION_SQL = `
WITH base AS (
  SELECT a.account_id,
         c.name,
         c.respect,
         ${COL_VAL_SQL},
         ${COL_MAX_SQL}
    FROM account_persistent a
    JOIN characters c ON c.account_id = a.account_id AND c.alive
    JOIN accounts ac ON ac.id = a.account_id
   WHERE NOT a.agent_flag AND NOT a.npc_flag AND ac.status <> 'banned'
),
scored AS (
  SELECT account_id,
         name,
         respect,
         ${PILLAR_SCORE_SQL}
    FROM base
)
SELECT account_id,
       name,
       respect,
       ${STANDING_PILLARS.map((p) => `s_${p.key}`).join(', ')},
       (${TOTAL_STANDING_SQL})::int AS standing,
       ROW_NUMBER() OVER (ORDER BY (${TOTAL_STANDING_SQL}) DESC, respect DESC, account_id ASC)::int AS rank
  FROM scored
 ORDER BY standing DESC, respect DESC, account_id ASC
`;

async function queryScoredPopulation(pool: DbPool) {
  const rows = (await pool.query(SCORED_POPULATION_SQL)).rows;
  return rows.map((r: DomainValue) => {
    const pillars: DomainRow = {};
    for (const p of STANDING_PILLARS) pillars[p.key] = Number(r[`s_${p.key}`] || 0);
    return {
      accountId: r.account_id,
      name: r.name,
      level: levelOf(Number(r.respect)),
      standing: Number(r.standing || 0),
      rank: Number(r.rank || 0),
      pillars,
    };
  });
}

const scoredPopulation = memo(async (pool: DbPool) => queryScoredPopulation(pool), standingCacheMs);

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

export async function standingAround(pool: DbPool, accountId: DomainValue, n = 5) {
  const scored = await scoredPopulation(pool);
  const idx = scored.findIndex((r: DomainValue) => r.accountId === accountId);
  if (idx < 0) return [];
  const span = Math.max(0, Math.floor(Number(n) || 0));
  const start = Math.max(0, idx - span);
  const end = Math.min(scored.length, idx + span + 1);
  return scored.slice(start, end).map((r: DomainValue, offset: number) => ({
    rank: start + offset + 1,
    name: r.name,
    level: r.level,
    standing: r.standing,
    title: rankTitle(r.standing),
    pillars: r.pillars,
    isMe: r.accountId === accountId,
  }));
}

export async function familyStanding(pool: DbPool, accountId: DomainValue) {
  const myGang = (await pool.query(
    `SELECT gm.gang_id FROM gang_members gm
       JOIN characters c ON c.id = gm.character_id AND c.alive
      WHERE c.account_id = $1 LIMIT 1`,
    [accountId],
  )).rows[0]?.gang_id;
  if (!myGang) return [];
  const memberRows = (await pool.query(
    `SELECT c.account_id FROM gang_members gm
       JOIN characters c ON c.id = gm.character_id AND c.alive
      WHERE gm.gang_id = $1`,
    [myGang],
  )).rows;
  const memberAccts = new Set(memberRows.map((r: DomainValue) => String(r.account_id)));
  const scored = await scoredPopulation(pool);
  const out: DomainValue[] = [];
  for (let i = 0; i < scored.length; i++) {
    const r = scored[i];
    if (!memberAccts.has(String(r.accountId))) continue;
    out.push({
      rank: i + 1,
      name: r.name,
      level: r.level,
      standing: r.standing,
      title: rankTitle(r.standing),
      pillars: r.pillars,
      isMe: r.accountId === accountId,
    });
  }
  return out;
}

export async function captureSeasonSnapshots(pool: Queryable, nextSeason: number) {
  const season = Math.floor(Number(nextSeason));
  const sel = ALL_COLS.map((c: DomainValue) => `COALESCE(${c},0) AS ${c}`).join(', ');
  const rows = (await pool.query(`SELECT account_id, ${sel} FROM account_persistent`)).rows;
  let captured = 0;
  for (const r of rows) {
    const snap: DomainRow = {};
    for (const col of ALL_COLS) snap[col] = num(r[col]);
    const ins = await pool.query(
      `INSERT INTO account_season_snapshots (season, account_id, pillars_json)
       VALUES ($1, $2, $3) ON CONFLICT (season, account_id) DO NOTHING`,
      [season, r.account_id, JSON.stringify(snap)],
    );
    captured += ins.rowCount || 0;
  }
  return { season, captured };
}

export async function seasonStanding(pool: DbPool, season: number, limit = 25) {
  const s = Math.floor(Number(season));
  const pop = await population(pool);
  const snapRows = (await pool.query(
    'SELECT account_id, pillars_json FROM account_season_snapshots WHERE season=$1',
    [s],
  )).rows;
  const snaps = new Map<string, DomainRow>();
  for (const sr of snapRows) {
    try {
      const parsed = typeof sr.pillars_json === 'string' ? JSON.parse(sr.pillars_json) : sr.pillars_json;
      if (parsed && typeof parsed === 'object') snaps.set(String(sr.account_id), parsed as DomainRow);
    } catch { /* ignore malformed snapshot */ }
  }
  const deltaRows = pop.map((r: DomainValue) => {
    const snap = snaps.get(String(r.account_id));
    if (!snap) return r;
    const out: DomainRow = { ...r };
    for (const col of ALL_COLS) out[col] = Math.max(0, num(r[col]) - num(snap[col]));
    return out;
  });
  const scored = scoreAll(deltaRows);
  const lmRows = (await pool.query(
    'SELECT holder_account FROM landmarks WHERE holder_account IS NOT NULL',
  )).rows;
  if (lmRows.length) {
    const lmCounts = new Map<string, number>();
    for (const r of lmRows) {
      const id = String(r.holder_account);
      lmCounts.set(id, (lmCounts.get(id) || 0) + 1);
    }
    for (const r of scored) {
      const held = lmCounts.get(String(r.accountId)) || 0;
      if (held > 0) r.standing += held * 15;
    }
    scored.sort((a: DomainValue, b: DomainValue) => b.standing - a.standing);
  }
  return scored.slice(0, limit).map((r: DomainValue, i: DomainValue) => ({
    rank: i + 1, accountId: r.accountId, name: r.name, level: r.level, standing: r.standing,
    title: rankTitle(r.standing), pillars: r.pillars,
  }));
}
