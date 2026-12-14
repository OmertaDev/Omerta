import type { Queryable } from './types.ts';

export interface TwapOracleInput {
  omrPerEth: number;
  twap24h?: number | null;
  twap7d?: number | null;
  source?: string;
  blockNumber?: number | null;
  observedAt?: Date | string | number | null;
}

export interface PrimaryOracleReading {
  omrPerEth: number | null;
  twap24h: number | null;
  twap7d: number | null;
  source: string | null;
  stale: boolean;
  fallback: boolean;
  reason: string | null;
  ageMs?: number;
  observedAt: string | null;
}

export async function recordTwapOracle(db: Queryable, input: TwapOracleInput) {
  const rate = Number(input.omrPerEth);
  if (!(Number.isFinite(rate) && rate > 0)) {
    throw new Error('omrPerEth must be a positive finite number');
  }
  const twap24h = input.twap24h != null && Number.isFinite(Number(input.twap24h)) && Number(input.twap24h) > 0
    ? Number(input.twap24h)
    : null;
  const twap7d = input.twap7d != null && Number.isFinite(Number(input.twap7d)) && Number(input.twap7d) > 0
    ? Number(input.twap7d)
    : null;
  const source = String(input.source || 'twap').trim() || 'twap';
  const blockNumber = input.blockNumber != null && Number.isSafeInteger(Number(input.blockNumber))
    ? Number(input.blockNumber)
    : null;
  const observedAt = input.observedAt != null ? new Date(input.observedAt) : new Date();
  await db.query(
    `INSERT INTO market_oracle_state (id, omr_per_eth, twap_24h, twap_7d, source, block_number, observed_at)
       VALUES (1, $1, $2, $3, $4, $5, $6)
     ON CONFLICT (id) DO UPDATE
       SET omr_per_eth=EXCLUDED.omr_per_eth,
           twap_24h=EXCLUDED.twap_24h,
           twap_7d=EXCLUDED.twap_7d,
           source=EXCLUDED.source,
           block_number=EXCLUDED.block_number,
           observed_at=EXCLUDED.observed_at`,
    [rate, twap24h, twap7d, source, blockNumber, observedAt],
  );
  return {
    omrPerEth: rate,
    twap24h,
    twap7d,
    source,
    blockNumber,
    observedAt: observedAt.toISOString(),
  };
}

export async function readPrimaryOracle(
  db: Queryable,
  opts: { now?: number; maxAgeMs?: number | null } = {},
): Promise<PrimaryOracleReading> {
  const now = opts.now ?? Date.now();
  const maxAgeMs = opts.maxAgeMs ?? null;

  let twapStale: PrimaryOracleReading | null = null;
  try {
    const row = (await db.query(
      'SELECT omr_per_eth, twap_24h, twap_7d, source, observed_at FROM market_oracle_state WHERE id=1',
    )).rows[0] as Record<string, unknown> | undefined;
    if (row) {
      const rate = Number(row.omr_per_eth);
      const t24 = row.twap_24h != null && Number(row.twap_24h) > 0 ? Number(row.twap_24h) : null;
      const t7 = row.twap_7d != null && Number(row.twap_7d) > 0 ? Number(row.twap_7d) : null;
      const obsDate = row.observed_at instanceof Date
        ? row.observed_at
        : (row.observed_at ? new Date(String(row.observed_at)) : null);
      const ageMs = obsDate && Number.isFinite(obsDate.getTime()) ? now - obsDate.getTime() : NaN;
      const source = String(row.source || 'twap');
      if (Number.isFinite(rate) && rate > 0 && Number.isFinite(ageMs)) {
        if (ageMs < 0) {
          twapStale = {
            omrPerEth: rate, twap24h: t24, twap7d: t7, source,
            stale: true, fallback: false, reason: 'future_price', ageMs,
            observedAt: obsDate ? obsDate.toISOString() : null,
          };
        } else if (maxAgeMs != null && ageMs > maxAgeMs) {
          twapStale = {
            omrPerEth: rate, twap24h: t24, twap7d: t7, source,
            stale: true, fallback: false, reason: 'stale_price', ageMs,
            observedAt: obsDate ? obsDate.toISOString() : null,
          };
        } else {
          return {
            omrPerEth: rate, twap24h: t24, twap7d: t7, source,
            stale: false, fallback: false, reason: null, ageMs,
            observedAt: obsDate ? obsDate.toISOString() : null,
          };
        }
      }
    }
  } catch {
    /* market_oracle_state unavailable during legacy fixture bootstrap; fall back to vig_buyback */
  }

  const last = (await db.query(
    'SELECT price_omr_per_eth, created_at FROM vig_buyback WHERE real ORDER BY created_at DESC LIMIT 1',
  )).rows[0] as Record<string, unknown> | undefined;
  if (!last) {
    return twapStale || {
      omrPerEth: null, twap24h: null, twap7d: null, source: null,
      stale: true, fallback: true, reason: 'no_price', observedAt: null,
    };
  }
  const omrPerEth = Number(last.price_omr_per_eth);
  if (!(Number.isFinite(omrPerEth) && omrPerEth > 0)) {
    return twapStale || {
      omrPerEth: null, twap24h: null, twap7d: null, source: 'vig_buyback',
      stale: true, fallback: true, reason: 'no_price', observedAt: null,
    };
  }
  const obsDate = last.created_at instanceof Date
    ? last.created_at
    : (last.created_at ? new Date(String(last.created_at)) : null);
  const ageMs = obsDate && Number.isFinite(obsDate.getTime()) ? now - obsDate.getTime() : NaN;
  if (!Number.isFinite(ageMs)) {
    return twapStale || {
      omrPerEth, twap24h: null, twap7d: null, source: 'vig_buyback',
      stale: true, fallback: true, reason: 'stale_price', observedAt: null,
    };
  }
  if (ageMs < 0) {
    return twapStale || {
      omrPerEth, twap24h: null, twap7d: null, source: 'vig_buyback',
      stale: true, fallback: true, reason: 'future_price', ageMs,
      observedAt: obsDate ? obsDate.toISOString() : null,
    };
  }
  if (maxAgeMs != null && ageMs > maxAgeMs) {
    return twapStale || {
      omrPerEth, twap24h: null, twap7d: null, source: 'vig_buyback',
      stale: true, fallback: true, reason: 'stale_price', ageMs,
      observedAt: obsDate ? obsDate.toISOString() : null,
    };
  }
  return {
    omrPerEth, twap24h: null, twap7d: null, source: 'vig_buyback',
    stale: false, fallback: true, reason: null, ageMs,
    observedAt: obsDate ? obsDate.toISOString() : null,
  };
}
