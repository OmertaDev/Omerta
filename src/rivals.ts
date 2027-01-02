import type { DbPool, DomainValue, PoolClientLike } from './types.ts';
// THE RIVALS LEDGER — who has shown you malice (omerta-street-rivals-design.md §3).
import { createHash, randomUUID as uid } from 'node:crypto';
import { M3, RIVALS, levelOf, safeHoused, weekOf, witproActive } from './rules.ts';
import { dailyCaperSeedOf } from './caper.ts';
import { playerIntelMap, readPlayerIntel } from './playerintel.ts';

let savepointsWork: DomainValue = null; // null = unprobed
export async function recordRival(client: PoolClientLike, victimAccountId: DomainValue, aggressorCh: DomainValue, kind: DomainValue, detail: DomainValue = {}) {
  if (!victimAccountId || !aggressorCh || victimAccountId === aggressorCh.account_id) return;
  const insert = () => client.query(
    'INSERT INTO rival_events (id, victim_account, aggressor_account, kind, detail) VALUES ($1,$2,$3,$4,$5)',
    [uid(), victimAccountId, aggressorCh.account_id, kind, JSON.stringify(detail)]);
  try {
    if (savepointsWork === null) {
      try { await client.query('SAVEPOINT rival_probe'); await client.query('RELEASE SAVEPOINT rival_probe'); savepointsWork = true; }
      catch { savepointsWork = false; }
    }
    if (!savepointsWork) { await insert(); return; }
    await client.query('SAVEPOINT rival_ev');
    try { await insert(); await client.query('RELEASE SAVEPOINT rival_ev'); }
    catch { await client.query('ROLLBACK TO SAVEPOINT rival_ev').catch(() => {}); }
  } catch { /* the grudge ledger never blocks the grudge */ }
}

export async function rivalsBoard(pool: DomainValue, accountId: DomainValue) {
  const intel = await playerIntelMap(pool, accountId);
  const rows = (await pool.query(
    'SELECT aggressor_account, kind, at FROM rival_events WHERE victim_account=$1 ORDER BY at DESC LIMIT 500',
    [accountId])).rows;
  const byAgg = new Map<DomainValue, DomainValue>();
  for (const r of rows) {
    let a = byAgg.get(r.aggressor_account);
    if (!a) { a = { account: r.aggressor_account, total: 0, kinds: {}, lastAt: r.at }; byAgg.set(r.aggressor_account, a); }
    a.total += 1;
    a.kinds[r.kind] = (a.kinds[r.kind] || 0) + 1;
    if (new Date(r.at) > new Date(a.lastAt)) a.lastAt = r.at;
  }
  const streets = byAgg.size ? (await pool.query(
    `SELECT c.account_id, c.id, c.name FROM characters c
       JOIN rival_events e ON e.aggressor_account = c.account_id
      WHERE c.alive AND e.victim_account = $1`, [accountId])).rows : [];
  const liveBy = new Map<DomainValue, DomainValue>();
  for (const s of streets) if (!liveBy.has(s.account_id)) liveBy.set(s.account_id, s);
  const rivals = [...byAgg.values()]
    .sort((a: DomainValue, b: DomainValue) => b.total - a.total || new Date(b.lastAt).getTime() - new Date(a.lastAt).getTime())
    .map((a: DomainValue) => {
      const live = liveBy.get(a.account);
      const seen = live && intel.get(live.id);
      return {
        total: a.total, kinds: a.kinds, lastAt: a.lastAt,
        street: live ? { id: live.id, name: seen?.name || live.name,
          level: seen?.level ?? null, loc: seen?.loc ?? null,
          observedAt: seen?.observedAt || null, source: seen?.source || null,
          sourceName: seen?.sourceName || null } : null,
      };
    });
  return { rivals, retentionDays: RIVALS.RETENTION_D };
}

export async function sweepRivals(pool: DbPool) {
  const r = await pool.query('DELETE FROM rival_events WHERE at < now() - $1::interval', [`${Number(RIVALS.RETENTION_D)} days`]);
  return { swept: r.rowCount || 0 };
}

export async function revengeOwed(client: PoolClientLike, myAccountId: DomainValue, theirAccountId: DomainValue) {
  if (!myAccountId || !theirAccountId || myAccountId === theirAccountId) return false;
  const them = Number((await client.query(
    'SELECT COUNT(*) n FROM rival_events WHERE victim_account=$1 AND aggressor_account=$2',
    [myAccountId, theirAccountId])).rows[0].n);
  if (!them) return false;
  const mine = Number((await client.query(
    'SELECT COUNT(*) n FROM rival_events WHERE victim_account=$1 AND aggressor_account=$2',
    [theirAccountId, myAccountId])).rows[0].n);
  return them > mine;
}

export async function revengeWindowOpen(client: PoolClientLike, meAcct: DomainValue, themAcct: DomainValue) {
  if (!meAcct || !themAcct || meAcct === themAcct) return false;
  const cutoff = new Date(Date.now() - M3.REVENGE_WINDOW_MS);
  const r = (await client.query(
    `SELECT 1 FROM rival_events
      WHERE victim_account=$1 AND aggressor_account=$2 AND kind='bully' AND at > $3
      LIMIT 1`,
    [meAcct, themAcct, cutoff],
  )).rows[0];
  return Boolean(r);
}

// Wave 10: Dynamic Lv15+ Weekly Peer Rival Matchmaking (deterministic per account+week, zero DB writes).
export async function weeklyPeerRivalOf(db: DbPool | PoolClientLike, ch: DomainValue) {
  if (!ch || !ch.id || !ch.account_id) return null;
  const myRespect = Math.max(0, Number(ch.respect || 0));
  const myLvl = levelOf(myRespect);
  if (myLvl < 15) return null;
  const week = weekOf();
  const candidates = (await db.query(
    `SELECT c.id, c.account_id, c.name, c.respect, c.safe_until, c.witpro_until,
            COALESCE(ap.agent_flag, false) AS is_agent,
            g.name AS gang_name, g.tag AS gang_tag
       FROM characters c
       JOIN account_persistent ap ON ap.account_id = c.account_id
       LEFT JOIN gang_members gm ON gm.character_id = c.id
       LEFT JOIN gangs g ON g.id = gm.gang_id
      WHERE c.alive AND NOT COALESCE(c.is_npc, false) AND NOT COALESCE(ap.npc_flag, false)
        AND c.account_id <> $1
      ORDER BY ABS(c.respect - $2) ASC, c.id ASC
      LIMIT 12`,
    [ch.account_id, myRespect],
  )).rows;
  if (!candidates.length) return null;
  const near = candidates.filter((r: DomainValue) => {
    const rLvl = levelOf(Number(r.respect || 0));
    return Math.abs(rLvl - myLvl) <= Math.max(5, Math.ceil(myLvl * 0.25));
  });
  const poolRows = near.length ? near : candidates.slice(0, 4);
  const hashHex = createHash('sha256').update(`rival:${String(ch.account_id)}:${week}`).digest('hex').slice(0, 8);
  const pick = poolRows[parseInt(hashHex, 16) % poolRows.length];
  if (!pick) return null;
  const todaySeed = dailyCaperSeedOf();
  const caperRow = (await db.query(
    "SELECT MAX(score) AS best FROM daily_caper_runs WHERE account_id=$1 AND seed_code=$2 AND status='completed'",
    [pick.account_id, todaySeed],
  ).catch(() => ({ rows: [] }))).rows[0];
  const rivalRespect = Math.max(0, Number(pick.respect || 0));
  const rivalLvl = levelOf(rivalRespect);
  const intel = (!safeHoused(pick) && !witproActive(pick))
    ? await readPlayerIntel(db, ch.account_id, pick.id).catch(() => null)
    : null;
  const revealedDistrict = (intel && typeof intel.loc === 'string' && intel.loc) ? intel.loc : null;
  return {
    week,
    characterId: String(pick.id),
    name: String(pick.name),
    level: rivalLvl,
    isAgent: Boolean(pick.is_agent),
    gangName: pick.gang_name ? String(pick.gang_name) : null,
    gangTag: pick.gang_tag ? String(pick.gang_tag) : null,
    district: revealedDistrict,
    aheadOfYou: rivalRespect > myRespect,
    respectGap: Math.round(rivalRespect - myRespect),
    caperScoreToday: Math.max(0, Math.floor(Number(caperRow?.best || 0))),
  };
}
