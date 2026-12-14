import type { DbPool, DomainValue, PoolClientLike } from './types.ts';
import crypto from 'node:crypto';
import { sendTransactionalEmail } from './dispatch.ts';

export async function queuePaymentReceipt(client: PoolClientLike, accountId: DomainValue, { kind, amount, durationSeconds, receiptId = crypto.randomUUID() }: DomainValue) {
  const account = (await client.query('SELECT email, email_verified FROM account_persistent WHERE account_id=$1', [accountId])).rows[0];
  if (!account?.email_verified || !account.email) return null;
  const rawDuration = Number(durationSeconds);
  const secs = Number.isFinite(rawDuration) && rawDuration > 0 ? Math.max(1, Math.round(rawDuration)) : 0;
  if (!Number.isSafeInteger(secs) || secs <= 0) return null;
  const ins = await client.query(`INSERT INTO payment_receipts
    (id, account_id, email, kind, amount, duration_seconds) VALUES ($1,$2,$3,$4,$5,$6)
    ON CONFLICT (id) DO NOTHING RETURNING id`, [receiptId, accountId, account.email, kind, amount, secs]);
  return ins.rows.length ? receiptId : null;
}

function receiptMessage(row: DomainValue) {
  const names: DomainValue = { made: 'Made pass', wire: 'Street Wire pass', watch: 'Standing watch' };
  const duration = `${Number(row.duration_seconds) / 3600} hours`;
  const terms = row.kind === 'watch'
    ? `Your standing watch renews every ${duration} using in-game $OMR until cancelled, paused for insufficient funds, or your Wire pass expires. Cancel future charges online: open the Wire tab and choose "drop the watch".`
    : `This purchase adds ${duration}. It expires unless you manually renew; it does not automatically charge again.`;
  const baseUrl = (process.env.PUBLIC_URL || process.env.SOCIAL_GAME_URL || 'https://www.omerta.fun').replace(/\/$/, '');
  const text = `OMERTA purchase confirmation\nReceipt: ${row.id}\n${names[row.kind] || 'Game purchase'}\nCharged: ${Number(row.amount)} in-game $OMR\n${terms}\nPayment and refund terms: ${baseUrl}/terms#payments\nThis is a transaction receipt, not a marketing email.`;
  const escape = (s: DomainValue) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
  return { subject: `OMERTA receipt — ${names[row.kind] || 'Game purchase'}`, text, html: `<pre style="white-space:pre-wrap">${escape(text)}</pre>` };
}

export async function sweepPaymentReceipts(pool: DbPool, { send = sendTransactionalEmail, now, limit = 50 }: DomainValue = {}) {
  const currentNow = () => (now instanceof Date ? now : new Date());
  const startNow = currentNow();
  const due = (await pool.query(`SELECT id FROM payment_receipts
    WHERE sent_at IS NULL AND abandoned_at IS NULL AND next_attempt_at <= $1
      AND (claimed_until IS NULL OR claimed_until <= $1)
    ORDER BY created_at LIMIT $2`, [startNow, limit])).rows;
  let delivered = 0;
  for (const { id } of due) {
    const lease = crypto.randomUUID();
    const claimNow = currentNow();
    const row = (await pool.query(`UPDATE payment_receipts SET lease_id=$2,
      claimed_until=$3 WHERE id=$1 AND sent_at IS NULL AND abandoned_at IS NULL
      AND next_attempt_at <= $4 AND (claimed_until IS NULL OR claimed_until <= $4)
      RETURNING *`, [id, lease, new Date(claimNow.getTime() + 300000), claimNow])).rows[0];
    if (!row) continue;
    if (row.first_attempt_at && claimNow.getTime() - new Date(row.first_attempt_at).getTime() >= 23 * 3600000) {
      await pool.query('UPDATE payment_receipts SET abandoned_at=$3, claimed_until=NULL, lease_id=NULL WHERE id=$1 AND lease_id=$2', [id, lease, claimNow]);
      continue;
    }
    const nextAttempts = Number(row.attempts || 0) + 1;
    if (!row.first_attempt_at) {
      await pool.query('UPDATE payment_receipts SET attempts=$3, first_attempt_at=$4 WHERE id=$1 AND lease_id=$2', [id, lease, nextAttempts, claimNow]);
    } else {
      await pool.query('UPDATE payment_receipts SET attempts=$3 WHERE id=$1 AND lease_id=$2', [id, lease, nextAttempts]);
    }
    let success = false;
    try {
      success = await send({ to: row.email, ...receiptMessage(row), idempotencyKey: `payment-receipt/${row.id}` }) === true;
    } catch { /* Delivery failures retry independently of the committed purchase. */ }
    const doneNow = currentNow();
    if (success) {
      await pool.query('UPDATE payment_receipts SET sent_at=$3, claimed_until=NULL, lease_id=NULL WHERE id=$1 AND lease_id=$2', [id, lease, doneNow]);
      delivered++;
    } else {
      const retryAt = new Date(doneNow.getTime() + Math.min(86400000, 60000 * 2 ** Math.min(nextAttempts, 10)));
      await pool.query('UPDATE payment_receipts SET next_attempt_at=$3, claimed_until=NULL, lease_id=NULL WHERE id=$1 AND lease_id=$2', [id, lease, retryAt]);
    }
  }
  return delivered;
}
