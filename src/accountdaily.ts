import type { DomainValue, PoolClientLike, Queryable } from './types.ts';
// Account/day latches for daily rewards whose cash or token value can outlive a character.

export async function accountDailyClaimRows(client: Queryable, accountId: DomainValue, day: DomainValue, scope: DomainValue) {
  return (await client.query(
    'SELECT claim_id, slot FROM account_daily_claims WHERE account_id=$1 AND day=$2 AND scope=$3 ORDER BY slot, claim_id',
    [accountId, day, scope])).rows;
}

export async function accountDailyClaims(client: Queryable, accountId: DomainValue, day: DomainValue, scope: DomainValue) {
  const rows = await accountDailyClaimRows(client, accountId, day, scope);
  return new Set(rows.map((row: DomainValue) => row.claim_id));
}

export function resolvedBoundedClaimIds(currentIds: DomainValue, localIds: DomainValue = [], rows: DomainValue = []) {
  const current = new Set(currentIds);
  const claimed = new Set(localIds.filter((id: DomainValue) => current.has(id)));
  let unmatched = 0;
  for (const row of rows) {
    if (current.has(row.claim_id)) claimed.add(row.claim_id);
    else unmatched++;
  }
  for (const id of currentIds) {
    if (unmatched <= 0) break;
    if (!claimed.has(id)) { claimed.add(id); unmatched--; }
  }
  return claimed;
}

export async function takeAccountDailyClaim(client: Queryable, accountId: DomainValue, day: DomainValue, scope: DomainValue, claimId: DomainValue) {
  const inserted = await client.query(
    `INSERT INTO account_daily_claims (account_id, day, scope, claim_id)
     VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
    [accountId, day, scope, claimId]);
  return inserted.rowCount === 1;
}

export async function takeAccountDailyClaims(client: Queryable, accountIds: DomainValue, day: DomainValue, scope: DomainValue, claimId: DomainValue) {
  const ordered = [...new Set(accountIds)].sort();
  if (!ordered.length) return 0;
  if (ordered.length > 1000) throw new RangeError('Account daily claim batch exceeds 1000 rows');
  const params: DomainValue[] = [], values: DomainValue[] = [];
  for (const accountId of ordered) {
    const offset = params.length;
    params.push(accountId, day, scope, claimId);
    values.push(`($${offset + 1},$${offset + 2},$${offset + 3},$${offset + 4})`);
  }
  const inserted = await client.query(
    `INSERT INTO account_daily_claims (account_id, day, scope, claim_id)
     VALUES ${values.join(',')} ON CONFLICT DO NOTHING`, params);
  return inserted.rowCount || 0;
}

export async function takeBoundedAccountDailyClaim(client: Queryable, accountId: DomainValue, day: DomainValue, scope: DomainValue, claimId: DomainValue, limit: DomainValue) {
  for (let slot = 1; slot <= limit; slot++) {
    const inserted = await client.query(
      `INSERT INTO account_daily_claims (account_id, day, scope, claim_id, slot)
       VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,
      [accountId, day, scope, claimId, slot]);
    if (inserted.rowCount === 1) return true;
    const duplicate = await client.query(
      'SELECT 1 FROM account_daily_claims WHERE account_id=$1 AND day=$2 AND scope=$3 AND claim_id=$4',
      [accountId, day, scope, claimId]);
    if (duplicate.rowCount) return false;
  }
  return false;
}
