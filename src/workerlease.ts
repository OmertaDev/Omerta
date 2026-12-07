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

export async function withWorkerJobLease(pool: DbPool, jobName: DomainValue, fn: DomainValue, { onLocked = null, forceAdvisory = false }: DomainValue = {}) {
  const name = String(jobName || '');
  const local = poolLeaseSet(pool);
  if (local) {
    if (local.has(name)) return onLocked;
    local.add(name);
  }
  let lockConn: DomainValue = null, acquisitionKnown = false, acquired = false;
  const key = workerJobLockKey(name);
  try {
    if ((process.env.DATABASE_URL || forceAdvisory) && typeof pool?.connect === 'function') {
      lockConn = await pool.connect();
      acquired = Boolean((await lockConn.query('SELECT pg_try_advisory_lock($1,$2) AS ok', [WORKER_JOB_LOCK_CLASS, key])).rows[0]?.ok);
      acquisitionKnown = true;
      if (!acquired) return onLocked;
    }
    return await fn();
  } finally {
    if (lockConn) {
      let discard = !acquisitionKnown;
      if (acquired) {
        try { await lockConn.query('SELECT pg_advisory_unlock($1,$2)', [WORKER_JOB_LOCK_CLASS, key]); }
        catch { discard = true; }
      }
      lockConn.release(discard || undefined);
    }
    if (local) local.delete(name);
  }
}
