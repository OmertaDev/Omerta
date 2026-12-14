import type { DbPool, DomainValue } from './types.ts';
// Centralized single-writer lease for background worker jobs across overlapping replicas.
import { createHash } from 'node:crypto';

export const WORKER_JOB_LOCK_CLASS = 0x574a4f42; // 'WJOB'

const inMemoryLeases = new WeakMap();

export function workerJobLockKey(jobName: DomainValue) {
  return createHash('sha256').update(`omerta:worker-job:${String(jobName)}`).digest().readInt32BE(0);
}

function poolLeaseSet(pool: DbPool) {
  if (!pool || (typeof pool !== 'object' && typeof pool !== 'function')) return null;
  let set = inMemoryLeases.get(pool);
  if (!set) {
    set = new Set();
    inMemoryLeases.set(pool, set);
  }
  return set;
}

export async function withWorkerJobLease(
  pool: DbPool,
  jobName: DomainValue,
  fn: DomainValue,
  { onLocked = null, forceAdvisory = false, timeoutMs = 0, onTimeout = null }: DomainValue = {},
) {
  const name = String(jobName || '');
  const local = poolLeaseSet(pool);
  if (local) {
    if (local.has(name)) return onLocked;
    local.add(name);
  }
  let lockConn: DomainValue = null, acquisitionKnown = false, acquired = false, lockLost = false;
  let released = false;
  const key = workerJobLockKey(name);
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const onLockConnLost = () => {
    lockLost = true;
    controller?.abort();
  };
  const detachLockListeners = (conn: { removeListener?: Function; off?: Function }) => {
    if (typeof conn.removeListener === 'function') {
      conn.removeListener('error', onLockConnLost);
      conn.removeListener('end', onLockConnLost);
    } else if (typeof conn.off === 'function') {
      conn.off('error', onLockConnLost);
      conn.off('end', onLockConnLost);
    }
  };
  const cleanup = async (forceDiscard = false) => {
    if (released) return;
    released = true;
    const conn = lockConn;
    lockConn = null;
    if (conn) {
      let discard = forceDiscard || lockLost || !acquisitionKnown;
      if (acquired && !forceDiscard && !lockLost) {
        try { await conn.query('SELECT pg_advisory_unlock($1,$2)', [WORKER_JOB_LOCK_CLASS, key]); }
        catch { discard = true; }
      }
      if (lockLost) discard = true;
      detachLockListeners(conn);
      try { conn.release(discard || undefined); } catch { /* connection already discarded */ }
    }
    if (local) local.delete(name);
  };
  let timer: ReturnType<typeof setTimeout> | null = null;
  let timedOut = false;
  let deferredCleanup = false;
  try {
    if ((process.env.DATABASE_URL || forceAdvisory) && typeof pool?.connect === 'function') {
      lockConn = await pool.connect();
      if (typeof lockConn?.on === 'function') {
        lockConn.on('error', onLockConnLost);
        lockConn.on('end', onLockConnLost);
      }
      acquired = Boolean((await lockConn.query('SELECT pg_try_advisory_lock($1,$2) AS ok', [WORKER_JOB_LOCK_CLASS, key])).rows[0]?.ok);
      acquisitionKnown = true;
      if (!acquired || lockLost) return onLocked;
    }
    const work = Promise.resolve().then(() => fn({ signal: controller?.signal }));
    if (Number(timeoutMs) > 0) {
      // Hold PG advisory lock & in-memory lease until `work` actually settles so overlapping ticks cannot race a timed-out job (#93).
      work.catch(() => {});
      try {
        return await Promise.race([
          work,
          new Promise((_, reject) => {
            timer = setTimeout(() => {
              timedOut = true;
              deferredCleanup = true;
              controller?.abort();
              if (typeof onTimeout === 'function') {
                try { onTimeout(name, Number(timeoutMs)); } catch { /* ignore observer error */ }
              }
              void work.finally(() => cleanup(true)).catch(() => {});
              reject(new Error(`worker job '${name}' timed out after ${Number(timeoutMs)}ms`));
            }, Number(timeoutMs));
            timer.unref?.();
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    return await work;
  } finally {
    if (timer) clearTimeout(timer);
    if (!deferredCleanup) await cleanup(timedOut);
  }
}
