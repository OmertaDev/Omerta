import type { ActionContext, CharacterRecord, DbPool, DomainValue, PoolClientLike, Queryable } from './types.ts';
// THE TRADES — the mastery board + the lifetime legend leaderboard (design: omerta-mastery-design.md).
import { MASTERY, masteryLvlOf, masteryXpFor, masteryRankOf, masteryLegendRankOf } from './rules.ts';
import { GameError, masteryFx } from './game.ts';

export function heirloomSchoolingMultOf(legendTotalXp: DomainValue, generation: DomainValue = 1): number {
  if (Number(generation || 1) < 2) return 1;
  const total = Number(legendTotalXp || 0);
  if (total >= 100000) return 1.25;
  if (total >= 25000) return 1.20;
  if (total >= 5000) return 1.15;
  if (total >= 500) return 1.10;
  return 1;
}

export async function heirloomSchoolingMult(client: Queryable, ch: CharacterRecord): Promise<number> {
  if (Number(ch?.generation || 1) < 2 || !ch?.account_id) return 1;
  const row = (await client.query('SELECT COALESCE(SUM(xp),0) s FROM mastery_legend WHERE account_id=$1', [ch.account_id])).rows[0];
  return heirloomSchoolingMultOf(row?.s, ch.generation);
}

export async function masteryBoard(ch: CharacterRecord, client: PoolClientLike, h: ActionContext) {
  const legend = Object.fromEntries((await client.query(
    'SELECT track_id, xp FROM mastery_legend WHERE account_id=$1', [ch.account_id]))
    .rows.map((r: DomainValue) => [r.track_id, Number(r.xp)]));
  const mine = h.owned.mastery || {};
  const tracks = MASTERY.TRACKS.map((t: DomainValue) => {
    const xp = Number(mine[t.id] || 0);
    const lvl = masteryLvlOf(xp);
    const perk = MASTERY.PERKS[t.id];
    let mi = -1;
    for (const m of MASTERY.MILESTONES) if (lvl >= m) mi++;
    const trait = (h.owned.traits || {})[t.id] || null;
    return {
      id: t.id, name: t.name, desc: t.desc, stat: t.stat,
      xp, lvl, rank: masteryRankOf(lvl),
      nextAt: lvl >= MASTERY.MAX_LVL ? null : masteryXpFor(lvl + 1),
      legendXp: Number(legend[t.id] || 0),
      perk: perk ? {
        what: perk.what,
        now: masteryFx(h, t.id),
        nextAt: mi < MASTERY.MILESTONES.length - 1 ? MASTERY.MILESTONES[mi + 1] : null,
        next: mi < MASTERY.MILESTONES.length - 1 ? perk.fx[mi + 1] : null,
      } : null,
      trait,
      canChooseTrait: lvl >= MASTERY.MAX_LVL && !trait,
    };
  });
  const legendTotal = Object.values(legend).reduce((a: DomainValue, b: DomainValue) => a + b, 0);
  const schoolingMult = heirloomSchoolingMultOf(legendTotal, ch.generation);
  return {
    ok: true, tracks,
    maxLvl: MASTERY.MAX_LVL,
    xpDivisor: MASTERY.XP_DIVISOR,
    heirKeepBps: MASTERY.HEIR_KEEP_BPS,
    heirloomSchoolingMult: schoolingMult,
    legend: { total: legendTotal, rank: masteryLegendRankOf(legendTotal), schoolingMult, schoolingBonusPct: Math.round((schoolingMult - 1) * 100) },
    milestones: MASTERY.MILESTONES,
    traits: MASTERY.TRAITS,
    traitHeirBps: MASTERY.TRAIT_HEIR_BPS,
    statUse: (() => {
      const refill = ch.statuse_at
        ? (Date.now() - new Date(ch.statuse_at).getTime()) / 86400000 * MASTERY.STAT_USE.CAP_DAY
        : MASTERY.STAT_USE.CAP_DAY;
      const used = Math.max(0, Number(ch.statuse_used || 0) - Math.max(0, refill));
      return { capDay: MASTERY.STAT_USE.CAP_DAY, left: Math.max(0, Math.round((MASTERY.STAT_USE.CAP_DAY - used) * 100) / 100) };
    })(),
  };
}

export async function chooseTrait(ch: CharacterRecord, trackId: DomainValue, traitId: DomainValue, client: PoolClientLike, h: ActionContext) {
  const track = MASTERY.TRACKS.find((t: DomainValue) => t.id === trackId);
  if (!track) throw new GameError('bad_track', 'No such trade.');
  if (!Object.hasOwn(MASTERY.TRAITS, traitId)) throw new GameError('bad_trait', 'Pick virtuoso or dynast.');
  const lvl = masteryLvlOf(Number(h.owned.mastery?.[trackId] || 0));
  if (lvl < MASTERY.MAX_LVL) throw new GameError('level', `Master the trade first (L${MASTERY.MAX_LVL}).`);
  if (h.owned.traits?.[trackId]) throw new GameError('chosen', 'That die is already cast.');
  await client.query('INSERT INTO character_traits (character_id, track_id, trait_id) VALUES ($1,$2,$3)',
    [ch.id, trackId, traitId]);
  if (h.owned.traits) h.owned.traits[trackId] = traitId; // keep the returned view honest (in-txn mirror)
  return { ok: true, track: trackId, trackName: track.name, trait: traitId,
    name: MASTERY.TRAITS[traitId].name, desc: MASTERY.TRAITS[traitId].desc };
}

export async function tradesLeaderboard(pool: DbPool) {
  const rows = (await pool.query(
    `SELECT ml.account_id, ml.track_id, ml.xp, c.name FROM mastery_legend ml
       JOIN account_persistent ap ON ap.account_id = ml.account_id AND NOT ap.agent_flag AND NOT ap.npc_flag
       JOIN characters c ON c.account_id = ml.account_id AND c.alive
      WHERE ml.xp > 0`)).rows;
  const byAcct = new Map<DomainValue, DomainValue>();
  for (const r of rows) {
    const a = byAcct.get(r.account_id) || { name: r.name, total: 0, best: null };
    a.total += Number(r.xp);
    if (!a.best || Number(r.xp) > a.best.xp) a.best = { track: r.track_id, xp: Number(r.xp) };
    byAcct.set(r.account_id, a);
  }
  const ranked = [...byAcct.values()].sort((a: DomainValue, b: DomainValue) => b.total - a.total || a.name.localeCompare(b.name)).slice(0, 20);
  return { trades: ranked.map((r: DomainValue, i: DomainValue) => ({
    pos: i + 1, name: r.name, xp: r.total, rank: masteryLegendRankOf(r.total),
    bestTrade: MASTERY.TRACKS.find((t: DomainValue) => t.id === r.best.track)?.name || r.best.track,
  })) };
}
