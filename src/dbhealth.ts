import type { DbPool, DomainValue } from './types.ts';
// Is the database reachable, and does anything SAY SO when it isn't?

const PG_CODES = new Set([
  '08000', '08001', '08003', '08004', '08006', '08007', '08P01', // connection exception
  '57P01', '57P02', '57P03',                                     // admin shutdown / crash shutdown / cannot connect now
  '53300',                                                       // too many connections
]);
const ERRNOS = new Set(['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE',
  'EAI_AGAIN', 'EAI_FAIL']);
const MESSAGES = [
  /connection terminated/i,          // pool client died mid-query, or during connect
  /connection ended unexpectedly/i,
  /timeout exceeded when trying to connect/i,
  /client has encountered a connection error/i,
  /terminating connection due to administrator command/i,
  /the database system is (starting up|shutting down|in recovery)/i,
  /server closed the connection unexpectedly/i,
  /could not connect to server/i,
];

/** True only when this error means "the database is not reachable right now" — never for a real bug. */
export function isDbDown(err: DomainValue) {
  if (!err) return false;
  const code = err.code ?? err.original?.code;
  if (typeof code === 'string' && (PG_CODES.has(code) || ERRNOS.has(code))) return true;
  if (err.syscall === 'connect' || err.syscall === 'getaddrinfo') return true;
  if (Array.isArray(err.errors) && err.errors.some((e: DomainValue) => ERRNOS.has(e?.code) || e?.syscall === 'connect' || e?.syscall === 'getaddrinfo')) return true;
  const msg = String(err.message || '');
  return MESSAGES.some((re: DomainValue) => re.test(msg));
}

/**
 * IS THE BACKUP CHAIN ALIVE? — the question nobody could answer on 2026-07-25.
 *
 * Postgres continuously ships write-ahead-log segments to the backup service. If that stops, the
 * database keeps serving perfectly and point-in-time recovery quietly rots: everything looks healthy
 * while your ability to restore does not exist. That failed TWICE in one day here (segments `A8` and
 * `FD`, ~11 and ~7 minutes), and the only evidence was buried in the hosting provider's log stream.
 *
 * `pg_stat_archiver` is the database's own account of it, readable over an ordinary connection —
 * so the game can watch its own backups instead of a human remembering to go and look.
 *
 * The verdict is deliberately five-state, not a boolean:
 *   ok       — the last thing that happened was a successful ship
 *   failing  — the last thing that happened was a FAILURE (more recent than the last success)
 *   stale    — no failures, but nothing has shipped in a long time either. On an idle database that
 *              is perfectly normal (no writes → no segments), so it is a note, never an alarm.
 *   off      — archiving is DISABLED. There is no chain to break because there is no chain. Caught
 *              by a probe against a database with `archive_mode=off`, which the first cut of this
 *              function cheerfully reported as "ok" — a zero failure count reads as healthy right up
 *              until you need a backup. Reporting "fine" for "not configured" is the exact false
 *              reassurance this whole module exists to kill, so archive_mode is read explicitly.
 *   unsupported — pg-mem, or a role that cannot read the view. Not knowing is not the same as broken.
 */
export async function archiverHealth(pool: DbPool, { staleAfterMs = 6 * 3600 * 1000 }: DomainValue = {}) {
  let r: DomainValue;
  try {
    r = await pool.query(`SELECT archived_count, last_archived_wal, last_archived_time,
                                 failed_count, last_failed_wal, last_failed_time,
                                 current_setting('archive_mode') AS archive_mode
                          FROM pg_stat_archiver`);
  } catch (e: DomainValue) {
    return { state: 'unsupported', reason: String(e.message || e).slice(0, 120) };
  }
  const s = r.rows[0];
  if (!s) return { state: 'unsupported', reason: 'pg_stat_archiver returned no row' };
  const at = s.last_archived_time ? new Date(s.last_archived_time).getTime() : null;
  const ft = s.last_failed_time ? new Date(s.last_failed_time).getTime() : null;
  const now = Date.now();
  const failing = ft != null && (at == null || ft > at);
  const off = s.archive_mode !== undefined && s.archive_mode !== 'on' && s.archive_mode !== 'always';
  const state = off ? 'off'
    : failing ? 'failing'
      : (at != null && now - at > staleAfterMs ? 'stale' : 'ok');
  return {
    state,
    archiveMode: s.archive_mode ?? null,
    archivedCount: Number(s.archived_count || 0),
    failedCount: Number(s.failed_count || 0),
    lastArchivedWal: s.last_archived_wal || null,
    lastArchivedAt: s.last_archived_time || null,
    lastFailedWal: s.last_failed_wal || null,
    lastFailedAt: s.last_failed_time || null,
    secondsSinceArchived: at == null ? null : Math.round((now - at) / 1000),
    secondsSinceFailed: ft == null ? null : Math.round((now - ft) / 1000),
  };
}

/**
 * Can we actually round-trip a query right now? Answers in bounded time: a pool with no free
 * connections (or a host that black-holes packets) would otherwise hang the health check itself,
 * which is exactly the failure mode a health check exists to report.
 */
export async function pingDb(pool: DbPool, timeoutMs = 2000) {
  const started = Date.now();
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    await Promise.race([
      pool.query('SELECT 1'),
      new Promise((_: DomainValue, rej: DomainValue) => {
        timer = setTimeout(() => rej(Object.assign(new Error('timeout exceeded when trying to connect'), { code: 'ETIMEDOUT' })), timeoutMs);
        timer.unref?.();
      }),
    ]);
    return { ok: true, ms: Date.now() - started };
  } catch (e: DomainValue) {
    return { ok: false, ms: Date.now() - started, down: isDbDown(e), error: String(e.message || e).slice(0, 200) };
  } finally {
    if (timer) clearTimeout(timer);
  }
}
