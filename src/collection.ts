import type { ActionContext, CharacterRecord, DbPool, DomainRow, DomainValue, PoolClientLike, Queryable } from './types.ts';
// ═══ THE COLLECTION (founder pick #8 — omerta-secrets-collection-design.md, Drop B) ═══
import { collectionCatalog, curatorPerkOf, hospitalized, inHole, jailed, safeHoused, witproActive } from './rules.ts';
import { claimFirst, firstTaken } from './firsts.ts';
import { GameError } from './game.ts';

export async function logCollect(client: PoolClientLike, accountId: DomainValue, category: DomainValue, itemId: DomainValue) {
  if (!accountId || !itemId) return;
  const insert = () => client.query(
    `INSERT INTO collection_log (account_id, category, item_id) VALUES ($1,$2,$3)
       ON CONFLICT (account_id, category, item_id) DO NOTHING`, [accountId, String(category), String(itemId)]);
  try {
    let useSavepoint = false;
    try {
      await client.query('SAVEPOINT collect_log');
      useSavepoint = true;
    } catch { useSavepoint = false; }
    if (!useSavepoint) {
      const landed = (await insert()).rowCount > 0;
      if (landed) await maybeCompleteCategory(client, accountId, String(category));
      return;
    }
    try {
      const landed = (await insert()).rowCount > 0;
      if (landed) await maybeCompleteCategory(client, accountId, String(category));
      await client.query('RELEASE SAVEPOINT collect_log');
    } catch {
      await client.query('ROLLBACK TO SAVEPOINT collect_log').catch(() => {});
      await client.query('RELEASE SAVEPOINT collect_log').catch(() => {});
    }
  } catch { /* the ledger of flexes never blocks the flex */ }
}

async function maybeCompleteCategory(client: PoolClientLike, accountId: DomainValue, category: DomainValue) {
  const catalog = collectionCatalog();
  const cat = Object.hasOwn(catalog, category) ? catalog[category] : null;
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
  let useSavepoint = false;
  try {
    try {
      await client.query('SAVEPOINT collect_car_log');
      useSavepoint = true;
    } catch { useSavepoint = false; }
    const a = (await client.query('SELECT account_id FROM characters WHERE id=$1', [characterId])).rows[0];
    const c = (await client.query('SELECT model_id FROM cars WHERE id=$1', [carId])).rows[0];
    if (a && c) await logCollect(client, a.account_id, 'cars', c.model_id);
    if (useSavepoint) await client.query('RELEASE SAVEPOINT collect_car_log');
  } catch {
    if (useSavepoint) {
      await client.query('ROLLBACK TO SAVEPOINT collect_car_log').catch(() => {});
      await client.query('RELEASE SAVEPOINT collect_car_log').catch(() => {});
    }
    /* never blocks the transfer */
  }
}

function formatCollectionCategory(id: string, c: DomainValue, got: Set<string>, claimedSet: Set<string>) {
  const items = c.items.map((it: DomainValue) => ({ ...it, got: got.has(`${id}:${it.id}`) }));
  const h = items.filter((it: DomainValue) => it.got).length;
  const total = items.length;
  const pct = total ? Math.round((h / total) * 1000) / 10 : 0;
  const perk = curatorPerkOf(id);
  const reached50 = total > 0 && h * 100 >= total * 50;
  const reached100 = total > 0 && h >= total;
  const claimed50 = claimedSet.has(`${id}:50`);
  const claimed100 = claimedSet.has(`${id}:100`);
  return {
    id,
    name: c.name,
    have: h,
    total,
    pct,
    curatorPerk: perk.label,
    milestones: [
      { tier: 50, cash: perk.cash50, reached: reached50, claimed: claimed50, claimable: reached50 && !claimed50 },
      { tier: 100, cash: perk.cash100, perk: perk.label, reached: reached100, claimed: claimed100, claimable: reached100 && !claimed100 },
    ],
    items,
  };
}

export async function collectionBoard(client: Queryable, accountId: DomainValue) {
  const cat = collectionCatalog();
  const got = new Set((await client.query(
    'SELECT category, item_id FROM collection_log WHERE account_id=$1', [accountId])).rows
    .map((r: DomainValue) => `${r.category}:${r.item_id}`));
  const claimedSet = accountId
    ? new Set(
        (await client.query('SELECT category, tier FROM account_collection_claims WHERE account_id=$1', [accountId]))
          .rows.map((r: DomainValue) => `${r.category}:${Number(r.tier)}`),
      )
    : new Set<string>();
  const categories = Object.entries(cat).map(([id, c]: DomainValue) => formatCollectionCategory(id, c, got, claimedSet));
  const have = categories.reduce((sum: number, c: DomainValue) => sum + Number(c.have || 0), 0);
  const total = categories.reduce((sum: number, c: DomainValue) => sum + Number(c.total || 0), 0);
  return { categories, have, total, pct: total ? Math.round((have / total) * 1000) / 10 : 0 };
}

export async function claimCollectionMilestone(ch: CharacterRecord, category: DomainValue, tier: DomainValue, client: PoolClientLike, h: ActionContext) {
  if (inHole(ch)) throw new GameError('hole', "You're in the hole — no claiming curator milestones from solitary.");
  if (jailed(ch)) throw new GameError('jailed', 'No claiming curator milestones from lockup.');
  if (hospitalized(ch)) throw new GameError('hosp', "You're laid up under the Doc's care.");
  if (safeHoused(ch)) throw new GameError('safe', 'Surface from the safehouse before claiming curator milestones.');
  if (witproActive(ch)) throw new GameError('witpro', 'No claiming curator milestones under witness protection.');
  const catId = String(category || '').trim();
  const catalog = collectionCatalog();
  const cat = Object.hasOwn(catalog, catId) ? catalog[catId] : null;
  if (!cat) throw new GameError('bad_category', 'No such collection category.');
  const t = Number(tier);
  if (t !== 50 && t !== 100) throw new GameError('bad_tier', 'Collection milestones are claimed at tier 50 or 100.');
  const got = new Set(
    (await client.query('SELECT item_id FROM collection_log WHERE account_id=$1 AND category=$2', [ch.account_id, catId]))
      .rows.map((r: DomainValue) => String(r.item_id)),
  );
  const haveCount = cat.items.filter((it: DomainValue) => got.has(String(it.id))).length;
  const totalCount = cat.items.length;
  const reached = totalCount > 0 && (t === 100 ? haveCount >= totalCount : haveCount * 100 >= totalCount * 50);
  if (!reached) throw new GameError('unfinished', `Reach ${t}% of ${cat.name} before claiming this milestone.`);
  const ins = await client.query(
    `INSERT INTO account_collection_claims (account_id, category, tier)
     VALUES ($1, $2, $3) ON CONFLICT (account_id, category, tier) DO NOTHING RETURNING tier`,
    [ch.account_id, catId, t],
  );
  if (!ins.rowCount) throw new GameError('claimed', 'Already claimed that collection milestone.');
  if (t === 100 && h?.owned?.curator100 instanceof Set) h.owned.curator100.add(catId);
  const perk = curatorPerkOf(catId);
  const isHuman = !h?.acct?.agent_flag && !ch.is_npc;
  const cashPaid = isHuman ? (t === 100 ? perk.cash100 : perk.cash50) : 0;
  if (cashPaid > 0) {
    ch.cash = Number(ch.cash) + cashPaid;
    await h.ledger(client, { characterId: ch.id, currency: 'cash', amount: cashPaid, reason: 'collection:milestone' });
  }
  return {
    ok: true,
    op: 'collection_claim',
    category: catId,
    tier: t,
    cash: cashPaid,
    perk: t === 100 ? perk.label : null,
  };
}

export { collectionBoard as getCollection };

export async function collectionLeaderboard(pool: DbPool) {
  const cat = collectionCatalog();
  const total: DomainValue = Object.values(cat).reduce((a: DomainValue, c: DomainValue) => a + c.items.length, 0);
  const inCatalog = new Set(Object.entries(cat).flatMap(([id, c]: DomainValue) => c.items.map((it: DomainValue) => `${id}:${it.id}`)));
  const excluded = new Set((await pool.query(
    `SELECT ap.account_id FROM account_persistent ap
       LEFT JOIN accounts a ON a.id = ap.account_id
      WHERE ap.agent_flag OR ap.npc_flag OR COALESCE(a.status, 'active') = 'banned'
     UNION
     SELECT id AS account_id FROM accounts WHERE status = 'banned'`,
  )).rows.map((a: DomainValue) => a.account_id));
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
