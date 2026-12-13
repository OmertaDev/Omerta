import type { DomainRow, DomainValue, PoolClientLike, Queryable } from './types.ts';
// ═══ THE FIRSTS (omerta-scarcity-design.md §1) ═══
import { firstsCatalog, firstOf } from './rules.ts';

async function savepointsWork(client: PoolClientLike) {
  try { await client.query('SAVEPOINT firsts_probe'); await client.query('RELEASE SAVEPOINT firsts_probe'); return true; }
  catch { return false; }
}

let announcer: DomainValue = null;
export function __setAnnouncer(fn: DomainValue) { announcer = fn; }
async function announce(client: PoolClientLike, entry: DomainValue, accountId: DomainValue) {
  if (!announcer) return;
  try { await announcer(client, entry, accountId); } catch { /* the trophy stands even if the news doesn't */ }
}

export async function claimFirst(client: PoolClientLike, accountId: DomainValue, firstId: DomainValue, meta: DomainValue = {}) {
  if (!accountId || !firstId) return null;
  const entry = firstOf(firstId);
  if (!entry) return null;                       // an unknown id is never a trophy
  const holder = (await client.query(
    'SELECT agent_flag, npc_flag FROM account_persistent WHERE account_id=$1', [accountId])).rows[0];
  if (!holder || holder.agent_flag || holder.npc_flag) return null;
  try {
    const sp = await savepointsWork(client);
    const taken = (await client.query('SELECT 1 FROM firsts WHERE first_id=$1', [firstId])).rows[0];
    if (taken) return null;
    const ins = () => client.query(
      'INSERT INTO firsts (first_id, account_id, holder_name) VALUES ($1,$2,$3) ON CONFLICT (first_id) DO NOTHING RETURNING first_id',
      [firstId, accountId, meta.name || null]);
    let inserted: DomainValue;
    if (!sp) { inserted = await ins(); }
    else {
      await client.query('SAVEPOINT firsts_claim');
      try { inserted = await ins(); await client.query('RELEASE SAVEPOINT firsts_claim'); }
      catch {
        await client.query('ROLLBACK TO SAVEPOINT firsts_claim').catch(() => {});
        await client.query('RELEASE SAVEPOINT firsts_claim').catch(() => {});
        return null;
      }
    }
    if (!inserted?.rows?.length) return null;
    const won = { id: firstId, ...entry };
    await announce(client, won, accountId);
    return won;
  } catch { return null; /* the ledger of firsts never blocks the achievement */ }
}

export async function firstTaken(client: PoolClientLike, firstId: DomainValue) {
  try { return !!(await client.query('SELECT 1 FROM firsts WHERE first_id=$1', [firstId])).rows[0]; }
  catch { return true; } // fail CLOSED: if we can't tell, don't claim
}

export async function firstsBoard(client: Queryable, accountId: DomainValue) {
  const cat = firstsCatalog();
  const rows = (await client.query(
    'SELECT first_id, account_id, holder_name, claimed_at FROM firsts')).rows;
  const by = Object.fromEntries(rows.map((r: DomainValue) => [r.first_id, r]));
  const stewards: DomainRow = {};
  const holders = [...new Set(rows.map((r: DomainValue) => r.account_id))];
  if (holders.length) {
    const q = await client.query(
      `SELECT account_id, name FROM characters WHERE alive AND account_id IN (${holders.map((_: DomainValue, i: DomainValue) => `$${i + 1}`).join(',')})`,
      holders);
    for (const s of q.rows) stewards[s.account_id] = s.name;
  }
  const firsts = Object.entries(cat).map(([id, c]: DomainValue) => {
    const r = by[id];
    return {
      id, kind: c.kind, name: c.name, blurb: c.blurb,
      taken: !!r,
      holder: r ? (r.holder_name || stewards[r.account_id] || 'a made man') : null,
      steward: r ? stewards[r.account_id] : null,
      claimedAt: r ? r.claimed_at : null,
      mine: !!r && r.account_id === accountId,
    };
  });
  return {
    firsts,
    total: firsts.length,
    taken: firsts.filter((f: DomainValue) => f.taken).length,
    open: firsts.filter((f: DomainValue) => !f.taken).length,
    mine: firsts.filter((f: DomainValue) => f.mine).length,
  };
}
