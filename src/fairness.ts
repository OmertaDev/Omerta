import type { DbPool, DomainValue, Queryable } from './types.ts';
// THE FAIR DRAW (NetNet research rec F, 2026-08-21) — commit/reveal over the daily seed draw, so a
import crypto from 'node:crypto';
import { MARKET_SEED, dayOf, numbersDrawOf } from './rules.ts';

export const fairNonce = (day: DomainValue) =>
  crypto.createHmac('sha256', String(MARKET_SEED)).update(`fair:${day}`).digest('hex');
export const fairResults = (day: DomainValue) => ({ day, numbers: numbersDrawOf(day) });
export const fairCommitment = (day: DomainValue) =>
  crypto.createHash('sha256').update(`${fairNonce(day)}:${JSON.stringify(fairResults(day))}`).digest('hex');

const storedRow = async (q: Queryable, day: DomainValue) =>
  (await q.query('SELECT commitment, created_at FROM fair_commitments WHERE day=$1', [day])).rows[0] || null;

export async function stampFairness(pool: DbPool) {
  const day = dayOf();
  const have = await storedRow(pool, day);
  if (have) return { day, stamped: false };
  await pool.query('INSERT INTO fair_commitments (day, commitment) VALUES ($1, $2)', [day, fairCommitment(day)]);
  return { day, stamped: true };
}

export async function fairnessBoard(q: Queryable) {
  const today = dayOf(), yday = today - 1;
  const tRow = await storedRow(q, today);
  const yRow = await storedRow(q, yday);
  const yCommit = fairCommitment(yday);
  return {
    today: { day: today, commitment: tRow ? tRow.commitment : fairCommitment(today), recorded: !!tRow },
    yesterday: {
      day: yday,
      commitment: yCommit,
      recorded: !!yRow,
      recordedCommitment: yRow ? yRow.commitment : null,
      mismatch: !!yRow && yRow.commitment !== yCommit,
      reveal: { results: fairResults(yday), nonce: fairNonce(yday) },
    },
    how: "verify yesterday: sha256(reveal.nonce + ':' + JSON.stringify(reveal.results)) === yesterday.commitment "
      + '(hex, key order exactly as served: {"day":<n>,"numbers":<0-999>}). Record today.commitment now; '
      + "tomorrow's reveal must hash back to it — that is the proof the draw was fixed before your ticket.",
  };
}

export async function fairSummary(q: Queryable) {
  const b = await fairnessBoard(q);
  return {
    today: b.today.commitment, recorded: b.today.recorded,
    yesterday: { numbers: b.yesterday.reveal.results.numbers, verified: b.yesterday.recorded && !b.yesterday.mismatch, mismatch: b.yesterday.mismatch },
  };
}
