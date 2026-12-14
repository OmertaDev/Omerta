import type { Queryable } from './types.ts';
import { createPublicClient, getAddress, http, isAddress } from 'viem';

const MARKET_STATE_SNAPSHOT_ABI = [
  {
    inputs: [],
    name: 'snapshot',
    outputs: [
      {
        name: 'reading',
        type: 'tuple',
        components: [
          { name: 'epoch', type: 'uint64' },
          { name: 'observedAt', type: 'uint64' },
          { name: 'meanTick', type: 'int24' },
          { name: 'volatilityTicks', type: 'uint24' },
          { name: 'minLiquidity', type: 'uint128' },
          { name: 'omrPerEth', type: 'uint256' },
          { name: 'stressBps', type: 'uint16' },
          { name: 'sellImbalanceBps', type: 'uint16' },
          { name: 'valid', type: 'bool' },
        ],
      },
    ],
    stateMutability: 'view',
    type: 'function',
  },
] as const;

export interface MarketV2OracleSnapshot {
  epoch: number;
  observedAt: string | null;
  observedAtSec: number;
  meanTick: number;
  volatilityTicks: number;
  minLiquidity: string;
  omrPerEthWei: string | null;
  omrPerEth: number | null;
  stressBps: number;
  sellImbalanceBps: number;
  valid: boolean;
  source: 'market_state_v2';
}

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

export async function readMarketV2OracleSnapshot(
  rpcUrl: string,
  marketStateAddress: string,
  opts: { blockNumber?: bigint; publicClient?: { readContract: (args: { address: `0x${string}`; abi: readonly unknown[]; functionName: string; blockNumber?: bigint }) => Promise<unknown> } } = {},
): Promise<MarketV2OracleSnapshot | null> {
  if (!rpcUrl || !isAddress(marketStateAddress)) return null;
  const client = opts.publicClient ?? createPublicClient({ transport: http(rpcUrl, { timeout: 5000, retryCount: 0 }), cacheTime: 0 });
  const raw = await client.readContract({
    address: getAddress(marketStateAddress),
    abi: MARKET_STATE_SNAPSHOT_ABI,
    functionName: 'snapshot',
    ...(opts.blockNumber !== undefined ? { blockNumber: opts.blockNumber } : {}),
  }) as Record<string, unknown>;
  if (!raw || typeof raw !== 'object') return null;
  const arr = Array.isArray(raw) ? raw : null;
  const epoch = Number(raw.epoch ?? arr?.[0] ?? 0);
  const observedAtSec = Number(raw.observedAt ?? arr?.[1] ?? 0);
  const meanTick = Number(raw.meanTick ?? arr?.[2] ?? 0);
  const volatilityTicks = Number(raw.volatilityTicks ?? arr?.[3] ?? 0);
  const minLiquidity = String(raw.minLiquidity ?? arr?.[4] ?? 0n);
  const omrPerEthRaw = BigInt(String(raw.omrPerEth ?? arr?.[5] ?? 0n));
  const stressBps = Number(raw.stressBps ?? arr?.[6] ?? 0);
  const sellImbalanceBps = Number(raw.sellImbalanceBps ?? arr?.[7] ?? 0);
  const valid = Boolean(raw.valid ?? arr?.[8] ?? false);
  const omrPerEthWei = omrPerEthRaw > 0n ? omrPerEthRaw.toString() : null;
  const omrPerEth = omrPerEthRaw > 0n ? Number(omrPerEthRaw) / 1e18 : null;
  return {
    epoch,
    observedAt: observedAtSec > 0 ? new Date(observedAtSec * 1000).toISOString() : null,
    observedAtSec,
    meanTick,
    volatilityTicks,
    minLiquidity,
    omrPerEthWei,
    omrPerEth: omrPerEth != null && Number.isFinite(omrPerEth) && omrPerEth > 0 ? omrPerEth : null,
    stressBps,
    sellImbalanceBps,
    valid,
    source: 'market_state_v2',
  };
}
