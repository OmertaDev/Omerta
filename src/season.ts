import type { DbPool, DomainValue } from './types.ts';
// THE SEASON HAS AN ENDING — the arc over the 28-day season.
import { SEASON_PHASES, seasonPhaseOf, seasonPhaseLeft, seasonDayOf, seasonDaysLeft,
         seasonIdxOf, seasonModOf, DISTRICTS } from './rules.ts';
import { cityStanding } from './standing.ts';
import crypto from 'node:crypto';

// ── THE CLOCK, published ──────────────────────────────────────────────────────────────────────
export async function seasonBoard(pool: DbPool, limit = 12) {
  const season = seasonIdxOf();
  const phase = seasonPhaseOf();
  const mod = seasonModOf();
  const past = (await pool.query(
    'SELECT * FROM season_records ORDER BY season DESC LIMIT $1', [limit])).rows;
  return {
    season,
    day: seasonDayOf() + 1, of: 28,
    daysLeft: seasonDaysLeft(),
    twist: { id: mod.id, name: mod.name, blurb: mod.blurb },
    phase: { id: phase.id, name: phase.name, blurb: phase.blurb, daysLeft: seasonPhaseLeft() },
    reckoning: phase.id === 'reckoning' ? {
      contestMsMult: phase.contestMsMult, floorMult: phase.floorMult, watchWindowMult: phase.watchWindowMult,
    } : null,
    phases: SEASON_PHASES.map((p: DomainValue) => ({ id: p.id, name: p.name, from: p.from + 1, blurb: p.blurb })),
    roll: past.map((r: DomainValue) => ({
      season: r.season, twist: r.mod_id,
      champion: r.champion_name ? { name: r.champion_name, standing: r.champion_standing } : null,
      family: r.family_name ? { name: r.family_name, tag: r.family_tag, districts: r.family_districts } : null,
      at: r.at,
    })),
  };
}

// ── THE SEASON RECAP (per-account) ──────────────────────────────────────────────────────────────
export async function seasonRecaps(pool: DbPool, accountId: DomainValue, limit = 8) {
  const rows = (await pool.query(
    'SELECT season, level, kills, prestige_gained, title, at FROM season_recaps WHERE account_id=$1 ORDER BY season DESC LIMIT $2',
    [accountId, limit])).rows;
  return {
    season: seasonIdxOf(),
    recaps: rows.map((r: DomainValue) => ({ season: r.season, level: r.level, kills: r.kills,
      prestigeGained: r.prestige_gained, title: r.title, at: r.at })),
  };
}

// ── THE RECKONING ─────────────────────────────────────────────────────────────────────────────
export async function recordReckoning(pool: DbPool, season: DomainValue) {
  const top = (await cityStanding(pool, 1))[0] || null;
  let championAccount: DomainValue = null;
  if (top) {
    const r = (await pool.query(
      'SELECT account_id FROM characters WHERE name=$1 AND alive LIMIT 1', [top.name])).rows[0];
    championAccount = r ? r.account_id : null;
  }

  const coreIds = DISTRICTS.map((d: DomainValue) => d.id);
  const held = (await pool.query('SELECT id, holder_gang FROM districts WHERE holder_gang IS NOT NULL')).rows
    .filter((d: DomainValue) => coreIds.includes(d.id));
  const byGang = new Map<DomainValue, DomainValue>();
  for (const d of held) byGang.set(d.holder_gang, (byGang.get(d.holder_gang) || 0) + 1);
  let fam: DomainValue = null;
  if (byGang.size) {
    const gangs = (await pool.query('SELECT id, name, tag, season_tribute, season_wars FROM gangs')).rows;
    const ranked = gangs
      .filter((g: DomainValue) => byGang.has(g.id))
      .map((g: DomainValue) => ({ ...g, districts: byGang.get(g.id),
        standing: Number(g.season_tribute || 0) + 10000 * Number(g.season_wars || 0) }))
      .sort((a: DomainValue, b: DomainValue) => b.districts - a.districts || b.standing - a.standing || (a.id < b.id ? -1 : 1));
    fam = ranked[0] || null;
  }

  await pool.query(
    `INSERT INTO season_records (season, mod_id, champion_account, champion_name, champion_standing,
                                 family_gang, family_name, family_tag, family_districts)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (season) DO NOTHING`,
    [season, seasonModOf(season).id, championAccount, top?.name || null, top?.standing || null,
     fam?.id || null, fam?.name || null, fam?.tag || null, fam?.districts || null]);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const claim = (await client.query(
      `UPDATE season_records SET crowned = true WHERE season=$1 AND NOT crowned
       RETURNING champion_account, champion_name, champion_standing, family_name, family_districts`, [season])).rows[0];
    if (!claim) { await client.query('COMMIT'); return null; }

    if (claim.champion_account) {
      await client.query('UPDATE account_persistent SET season_crowns = season_crowns + 1 WHERE account_id=$1', [claim.champion_account]);
      const liv = (await client.query('SELECT id FROM characters WHERE account_id=$1 AND alive LIMIT 1', [claim.champion_account])).rows[0];
      if (liv) await client.query('INSERT INTO notifications (id, character_id, type, payload) VALUES ($1,$2,$3,$4)',
        [crypto.randomUUID(), liv.id, 'season_crown', JSON.stringify({ season, standing: claim.champion_standing })]);
    }
    await client.query('COMMIT');
    return { season, champion: claim.champion_name, family: claim.family_name, districts: claim.family_districts };
  } catch (error: DomainValue) { await client.query('ROLLBACK').catch(() => {}); throw error; }
  finally { client.release(); }
}
