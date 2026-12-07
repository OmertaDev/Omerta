import type { DbPool, DomainRow, DomainValue, PoolClientLike, Queryable } from './types.ts';
// ═══ THE COLLECTION (founder pick #8 — omerta-secrets-collection-design.md, Drop B) ═══
import { collectionCatalog } from './rules.ts';
import { claimFirst, firstTaken } from './firsts.ts';

let savepointsWork: DomainValue = null; // null = unprobed
export async function logCollect(client: PoolClientLike, accountId: DomainValue, category: DomainValue, itemId: DomainValue) {
  if (!accountId || !itemId) return;
  const insert = () => client.query(
    `INSERT INTO collection_log (account_id, category, item_id) VALUES ($1,$2,$3)
       ON CONFLICT (account_id, category, item_id) DO NOTHING`, [accountId, String(category), String(itemId)]);
  try {
    if (savepointsWork === null) {
      try { await client.query('SAVEPOINT collect_probe'); await client.query('RELEASE SAVEPOINT collect_probe'); savepointsWork = true; }
      catch { savepointsWork = false; }
    }
    let landed = false;
    if (!savepointsWork) { landed = (await insert()).rowCount > 0; }
    else {
      await client.query('SAVEPOINT collect_log');
      try { landed = (await insert()).rowCount > 0; await client.query('RELEASE SAVEPOINT collect_log'); }
      catch { await client.query('ROLLBACK TO SAVEPOINT collect_log').catch(() => {}); }
    }
    if (landed) await maybeCompleteCategory(client, accountId, String(category));
  } catch { /* the ledger of flexes never blocks the flex */ }
}

async function maybeCompleteCategory(client: PoolClientLike, accountId: DomainValue, category: DomainValue) {
  const cat = collectionCatalog()[category];
  if (!cat) return null;
  const firstId = `collection:${category}`;
  if (await firstTaken(client, firstId)) return null;
  const got = new Set((await client.query(
    'SELECT item_id FROM collection_log WHERE account_id=$1 AND category=$2',
    [accountId, category])).rows.map((r: DomainValue) => r.item_id));
  if (!cat.items.every((it: DomainValue) => got.has(String(it.id)))) return null;
  return claimFirst(client, accountId, firstId);
}

export async function logCarCollect(client: PoolClientLike, characterId: DomainValue, carId: DomainValue) {
  try {
    const a = (await client.query('SELECT account_id FROM characters WHERE id=$1', [characterId])).rows[0];
    const c = (await client.query('SELECT model_id FROM cars WHERE id=$1', [carId])).rows[0];
    if (a && c) await logCollect(client, a.account_id, 'cars', c.model_id);
  } catch { /* never blocks the transfer */ }
}

export async function collectionBoard(client: Queryable, accountId: DomainValue) {
  const cat = collectionCatalog();
  const got = new Set((await client.query(
    'SELECT category, item_id FROM collection_log WHERE account_id=$1', [accountId])).rows
    .map((r: DomainValue) => `${r.category}:${r.item_id}`));
  let have = 0, total = 0;
  const categories = Object.entries(cat).map(([id, c]: DomainValue) => {
    const items = c.items.map((it: DomainValue) => ({ ...it, got: got.has(`${id}:${it.id}`) }));
    const h = items.filter((it: DomainValue) => it.got).length;
    have += h; total += items.length;
    return { id, name: c.name, have: h, total: items.length, items };
  });
  return { categories, have, total, pct: total ? Math.round((have / total) * 1000) / 10 : 0 };
}

export async function collectionLeaderboard(pool: DbPool) {
  const cat = collectionCatalog();
  const total: DomainValue = Object.values(cat).reduce((a: DomainValue, c: DomainValue) => a + c.items.length, 0);
  const inCatalog = new Set(Object.entries(cat).flatMap(([id, c]: DomainValue) => c.items.map((it: DomainValue) => `${id}:${it.id}`)));
  const excluded = new Set((await pool.query(
    'SELECT account_id FROM account_persistent WHERE agent_flag OR npc_flag')).rows.map((a: DomainValue) => a.account_id));
  const names = Object.fromEntries((await pool.query(
    'SELECT account_id, dynasty_name FROM account_persistent')).rows.map((a: DomainValue) => [a.account_id, a.dynasty_name]));
  const tally: DomainRow = {};
  for (const r of (await pool.query('SELECT account_id, category, item_id FROM collection_log')).rows) {
    if (excluded.has(r.account_id)) continue;
    if (!inCatalog.has(`${r.category}:${r.item_id}`)) continue;
    tally[r.account_id] = (tally[r.account_id] || 0) + 1;
  }
  const top = Object.entries(tally).sort((a: DomainValue, b: DomainValue) => b[1] - a[1]).slice(0, 20);
  const out: DomainValue[] = [];
  for (const [accountId, have] of top) {
    const living = (await pool.query(
      'SELECT name FROM characters WHERE account_id=$1 AND alive', [accountId])).rows[0];
    out.push({
      name: names[accountId] || living?.name || 'a quiet collector',
      steward: living?.name || null,
      have, total, pct: Math.round((have / total) * 1000) / 10,
    });
  }
  return { collectors: out, total };
}
