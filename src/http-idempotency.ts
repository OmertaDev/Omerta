import type { DbPool, DomainValue } from './types.ts';
// Retry only the original owner's receipt write. A lost acknowledgement must
import { isDbDown } from './dbhealth.ts';

async function retryReceiptQuery(query: DomainValue) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await query();
    } catch (error: DomainValue) {
      if (attempt === 2 || !isDbDown(error)) throw error;
      await new Promise((resolve: DomainValue) => setTimeout(resolve, [25, 75][attempt]));
    }
  }
}

export function readHttpIdempotency(pool: DbPool, accountId: DomainValue, key: DomainValue) {
  return retryReceiptQuery(() => pool.query(
    'SELECT status, body_hash, response FROM idempotency WHERE account_id=$1 AND key=$2', [accountId, key]));
}

export function finalizeHttpIdempotency(pool: DbPool, { accountId, key, bodyHash, reservationToken }: DomainValue, outcome: DomainValue) {
  return retryReceiptQuery(() => outcome.status >= 200 && outcome.status < 300
    ? pool.query(
      'UPDATE idempotency SET status=$3, response=$4 WHERE account_id=$1 AND key=$2 AND body_hash=$5 AND status=0 AND response=$6',
      [accountId, key, outcome.status, outcome.response, bodyHash, reservationToken])
    : pool.query(
      'DELETE FROM idempotency WHERE account_id=$1 AND key=$2 AND body_hash=$3 AND status=0 AND response=$4',
      [accountId, key, bodyHash, reservationToken]));
}
