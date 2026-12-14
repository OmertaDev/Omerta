import type { DbPool } from '../types.ts';
// Public Capital Desk DeFi snapshot route (GET /v1/defi).
// Canonical Market V2 status board — derives fixed fee splits from omerta-contracts/config/market-v2-params.json,
// performs bounded read-only RPC reads when MARKET_V2_RPC_URL + a verified manifest are configured, and publishes
// honest dormant/unconfigured status when production chain deployment is inactive.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPublicClient, http, parseUnits } from 'viem';
import * as Chain from '../chain.ts';
import { readPrimaryOracle } from '../oracle.ts';

interface MarketV2Params {
  canonicalStack: string;
  retiredLegacyStack: string;
  feePolicyVersion: string;
  tradeFeeBps: number;
  baseFeeBps: number;
  stakingRewardsBps: number;
  maxHookSurchargeBps: number;
  maxProtocolChargeBps: number;
  lpFeeBps: number;
  splits: {
    developerBps: number;
    rwaBps: number;
    communityBps: number;
    polBps: number;
    stakingEthRewardsBps: number;
  };
  staking?: { contract?: string; rewardCurrency?: string; lockDurationDays?: number; epochDurationDays?: number };
  router?: { contract?: string; selfRouted?: boolean; eip7702ExitSafe?: boolean };
}

const here = path.dirname(fileURLToPath(import.meta.url));
const PARAMS_PATH = path.resolve(here, '..', '..', 'omerta-contracts', 'config', 'market-v2-params.json');

export function loadMarketV2Params(): MarketV2Params {
  const raw = JSON.parse(fs.readFileSync(PARAMS_PATH, 'utf8')) as MarketV2Params;
  return raw;
}

const PARAMS = loadMarketV2Params();

const pct = (bps: number) => `${(bps / 100).toFixed(2)}%`;

export const FIXED_FEE_ROUTES = Object.freeze([
  {
    source: 'Buy & sell base fee',
    destination: 'Developer treasury',
    bps: PARAMS.splits.developerBps,
    description: `Canonical Market V2 base fee split (${pct(PARAMS.splits.developerBps)})`,
  },
  {
    source: 'Buy & sell base fee',
    destination: 'RWA reserve',
    bps: PARAMS.splits.rwaBps,
    description: `Canonical Market V2 base fee split (${pct(PARAMS.splits.rwaBps)})`,
  },
  {
    source: 'Buy & sell base fee',
    destination: 'Community treasury',
    bps: PARAMS.splits.communityBps,
    description: `Canonical Market V2 base fee split (${pct(PARAMS.splits.communityBps)})`,
  },
  {
    source: 'Buy & sell base fee',
    destination: 'Protocol-owned liquidity (POL)',
    bps: PARAMS.splits.polBps,
    description: `Canonical Market V2 base fee split (${pct(PARAMS.splits.polBps)} + rounding remainder)`,
  },
  {
    source: 'Staking rewards allocation',
    destination: 'Native ETH staking rewards',
    bps: PARAMS.splits.stakingEthRewardsBps,
    description: `Fixed ${pct(PARAMS.splits.stakingEthRewardsBps)} allocation (${pct(PARAMS.tradeFeeBps)} total ordinary protocol charge)`,
  },
]);

const ETH_STAKING_READ_ABI = [
  { name: 'totalStaked', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint256' }] },
  { name: 'totalEthFunded', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint256' }] },
  { name: 'totalEthClaimed', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint256' }] },
  { name: 'active', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'bool' }] },
  { name: 'paused', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'bool' }] },
] as const;

const ETH_REWARDS_READ_ABI = [
  { name: 'healthReady', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'bool' }] },
  { name: 'healthValidUntil', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint64' }] },
  { name: 'active', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'bool' }] },
  { name: 'paused', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'bool' }] },
] as const;

interface ManifestContractEntry {
  address?: string;
  artifact?: string;
  runtimeHash?: string;
}

interface ManifestFile {
  chainId?: number;
  contracts?: Record<string, ManifestContractEntry>;
}

export interface LiveDefiReadResult {
  blockNumber: number | null;
  chainId: number | null;
  contracts: Array<{
    key: string;
    name: string;
    address: string;
    runtimeVerified: boolean | null;
    ownerVerified: boolean | null;
    paused: boolean | null;
  }>;
  marketHealth: boolean | null;
  staking: {
    rewardCurrency: 'ETH';
    totalStakedWei: string | null;
    totalEthFundedWei: string | null;
    totalEthClaimedWei: string | null;
    active: boolean | null;
    paused: boolean | null;
    healthReady: boolean | null;
    healthValidUntil: string | null;
    healthExpiresInSeconds: number | null;
  };
  warnings: string[];
}

function readConfiguredManifest(): ManifestFile | null {
  const manifestPath = process.env.MARKET_V2_MANIFEST_PATH || process.env.ETH_REWARDS_MANIFEST_PATH || '';
  if (!manifestPath.trim()) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as ManifestFile;
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

async function readLiveMarketV2Rpc(): Promise<LiveDefiReadResult | null> {
  const rpcUrl = (process.env.MARKET_V2_RPC_URL || '').trim();
  const manifest = readConfiguredManifest();
  if (!rpcUrl || !manifest?.contracts) return null;
  const warnings: string[] = [];
  const manifestEntries = Object.entries(manifest.contracts).filter(
    ([, entry]) => Boolean(entry?.address && /^0x[0-9a-fA-F]{40}$/.test(entry.address)),
  );
  const contracts: LiveDefiReadResult['contracts'] = manifestEntries.map(([key, entry]) => ({
    key,
    name: entry.artifact || key,
    address: entry.address as `0x${string}`,
    runtimeVerified: null,
    ownerVerified: null,
    paused: null,
  }));
  let blockNumber: number | null = null;
  let marketHealth: boolean | null = null;
  const staking: LiveDefiReadResult['staking'] = {
    rewardCurrency: 'ETH',
    totalStakedWei: null,
    totalEthFundedWei: null,
    totalEthClaimedWei: null,
    active: null,
    paused: null,
    healthReady: null,
    healthValidUntil: null,
    healthExpiresInSeconds: null,
  };
  try {
    const client = createPublicClient({ transport: http(rpcUrl, { timeout: 3000, retryCount: 0 }) });
    const rpcChainId = Number(await client.getChainId());
    if (Number.isSafeInteger(manifest.chainId) && rpcChainId !== Number(manifest.chainId)) {
      return {
        blockNumber: null,
        chainId: Number(manifest.chainId),
        contracts,
        marketHealth: null,
        staking,
        warnings: [`Live Market V2 RPC chainId (${rpcChainId}) does not match manifest chainId (${manifest.chainId}); showing static manifest posture.`],
      };
    }
    const bn = await client.getBlockNumber();
    blockNumber = Number(bn);
    for (let i = 0; i < manifestEntries.length; i++) {
      const [, entry] = manifestEntries[i];
      const address = entry.address as `0x${string}`;
      if (entry.artifact === 'OmertaEthStakingV2') {
        try {
          const [totalStaked, totalEthFunded, totalEthClaimed, active, isPaused] = await Promise.all([
            client.readContract({ address, abi: ETH_STAKING_READ_ABI, functionName: 'totalStaked' }),
            client.readContract({ address, abi: ETH_STAKING_READ_ABI, functionName: 'totalEthFunded' }),
            client.readContract({ address, abi: ETH_STAKING_READ_ABI, functionName: 'totalEthClaimed' }),
            client.readContract({ address, abi: ETH_STAKING_READ_ABI, functionName: 'active' }),
            client.readContract({ address, abi: ETH_STAKING_READ_ABI, functionName: 'paused' }),
          ]);
          staking.totalStakedWei = String(totalStaked);
          staking.totalEthFundedWei = String(totalEthFunded);
          staking.totalEthClaimedWei = String(totalEthClaimed);
          staking.active = Boolean(active);
          staking.paused = Boolean(isPaused);
          contracts[i].paused = Boolean(isPaused);
        } catch {
          warnings.push('Live OmertaEthStakingV2 read failed; staking figures remain unreported.');
        }
      } else if (entry.artifact === 'OmertaEthRewardsV2') {
        try {
          const [healthReady, healthValidUntil, isPaused] = await Promise.all([
            client.readContract({ address, abi: ETH_REWARDS_READ_ABI, functionName: 'healthReady' }),
            client.readContract({ address, abi: ETH_REWARDS_READ_ABI, functionName: 'healthValidUntil' }),
            client.readContract({ address, abi: ETH_REWARDS_READ_ABI, functionName: 'paused' }),
          ]);
          staking.healthReady = Boolean(healthReady);
          marketHealth = Boolean(healthReady);
          contracts[i].paused = Boolean(isPaused);
          const untilSec = Number(healthValidUntil);
          if (untilSec > 0) {
            staking.healthValidUntil = new Date(untilSec * 1000).toISOString();
            staking.healthExpiresInSeconds = Math.max(0, Math.floor(untilSec - Date.now() / 1000));
          }
        } catch {
          warnings.push('Live OmertaEthRewardsV2 health read failed; health lease status remains unreported.');
        }
      }
    }
    return {
      blockNumber,
      chainId: Number.isSafeInteger(manifest.chainId) ? Number(manifest.chainId) : null,
      contracts,
      marketHealth,
      staking,
      warnings,
    };
  } catch {
    return {
      blockNumber: null,
      chainId: Number.isSafeInteger(manifest.chainId) ? Number(manifest.chainId) : null,
      contracts,
      marketHealth: null,
      staking,
      warnings: ['Live Market V2 RPC snapshot unavailable; showing static manifest posture.'],
    };
  }
}

export async function buildDefiSnapshot(
  pool: DbPool,
  deps: { readLiveRpc?: () => Promise<LiveDefiReadResult | null> } = {},
) {
  const observedAt = new Date().toISOString();
  let chainCfg: { chainId: number; verifyingContract: string } | null = null;
  try {
    chainCfg = Chain.chainConfig();
  } catch {
    chainCfg = null;
  }

  let oracle: Record<string, unknown> | null = null;
  try {
    oracle = await Chain.bondOracleHealth(pool) as Record<string, unknown> | null;
  } catch {
    oracle = null;
  }

  const liveRpc = await (deps.readLiveRpc ? deps.readLiveRpc() : readLiveMarketV2Rpc());
  const configured = Boolean(chainCfg || (liveRpc && liveRpc.contracts.length > 0));
  const contracts: Array<Record<string, unknown>> = [];
  if (liveRpc?.contracts?.length) {
    contracts.push(...liveRpc.contracts);
  }
  if (chainCfg?.verifyingContract && !contracts.some((c) => String(c.address).toLowerCase() === chainCfg!.verifyingContract.toLowerCase())) {
    contracts.push({
      key: 'voucher_claim',
      name: 'VoucherClaim',
      address: chainCfg.verifyingContract,
      runtimeVerified: null,
      ownerVerified: null,
      paused: null,
    });
  }

  let reserve: {
    availableOmr: number | null;
    reserveRatio: number | null;
    onchainClaimBalanceWei: string | null;
  } = {
    availableOmr: null,
    reserveRatio: null,
    onchainClaimBalanceWei: null,
  };
  if (chainCfg) {
    try {
      const status = await Chain.reserveStatus(pool) as Record<string, unknown> | null;
      const avail = Number(status?.available ?? NaN);
      const ratio = status?.reserveRatio != null ? Number(status.reserveRatio) : NaN;
      reserve = {
        availableOmr: Number.isFinite(avail) ? avail : null,
        reserveRatio: Number.isFinite(ratio) ? Math.round(ratio * 100) / 100 : null,
        onchainClaimBalanceWei: null,
      };
    } catch {
      /* keep null fields rather than fabricating zeroes */
    }
  }

  const oracleState = typeof oracle?.state === 'string' ? oracle.state : null;
  const oracleAlert = typeof oracle?.alert === 'boolean' ? oracle.alert : null;
  let oracleHealthy: boolean | null = typeof oracle?.healthy === 'boolean'
    ? oracle.healthy
    : oracleState === 'healthy'
      ? true
      : (oracleState && !['dormant', 'awaiting_pool', 'warming', 'seeding'].includes(oracleState) ? false : null);
  const rawOraclePrice = oracle?.omrPerEthWei ?? oracle?.priceAverage;
  let oracleRateWei = rawOraclePrice != null && /^\d+$/.test(String(rawOraclePrice)) && BigInt(String(rawOraclePrice)) > 0n
    ? String(rawOraclePrice)
    : null;
  let oracleSource: string | null = oracleRateWei ? 'bond_oracle' : null;
  if (!oracleRateWei) {
    try {
      const primary = await readPrimaryOracle(pool, { maxAgeMs: 48 * 3600 * 1000 });
      if (!primary.stale && primary.omrPerEth != null && Number.isFinite(primary.omrPerEth) && primary.omrPerEth > 0) {
        const fixed = primary.omrPerEth.toFixed(18);
        const rateWei = /^\d+(?:\.\d+)?$/.test(fixed)
          ? parseUnits(fixed, 18)
          : BigInt(Math.round(primary.omrPerEth)) * 10n ** 18n;
        if (rateWei > 0n) {
          oracleRateWei = rateWei.toString();
          oracleSource = primary.source;
          if (oracleHealthy === null) oracleHealthy = true;
        }
      }
    } catch { /* non-fatal */ }
  }

  const warnings: string[] = [];
  if (!configured) {
    warnings.push('Production Market V2 deployment is dormant; wallet transactions remain disabled until verified deployment and launch approval.');
  } else {
    warnings.push('Contract runtime and ownership verification checks remain pending launch approval.');
  }
  if (liveRpc?.warnings?.length) warnings.push(...liveRpc.warnings);

  const effectiveChainId = liveRpc?.chainId ?? chainCfg?.chainId ?? null;

  return {
    configured,
    canonicalStack: PARAMS.canonicalStack,
    retiredLegacyStack: PARAMS.retiredLegacyStack,
    network: {
      name: configured ? 'Robinhood Chain' : null,
      chainId: configured ? effectiveChainId : null,
      explorerBaseUrl: null,
    },
    status: {
      ready: false,
      phase: configured ? 'verification_pending' : 'dormant',
      reason: configured ? 'verification_pending' : 'chain_unconfigured',
    },
    snapshot: {
      observedAt,
      blockNumber: liveRpc?.blockNumber ?? null,
      confirmations: liveRpc?.blockNumber != null ? 0 : null,
      stale: false,
    },
    reserve,
    staking: liveRpc?.staking ?? {
      rewardCurrency: 'ETH',
      totalStakedWei: null,
      totalEthFundedWei: null,
      totalEthClaimedWei: null,
      active: null,
      paused: null,
      healthReady: null,
      healthValidUntil: null,
      healthExpiresInSeconds: null,
    },
    market: {
      health: liveRpc?.marketHealth ?? null,
      oracle: {
        omrPerEthWei: oracleRateWei,
        healthy: oracleHealthy,
        state: oracleState,
        alert: oracleAlert,
        source: oracleSource,
      },
    },
    contracts,
    feeRouting: {
      version: PARAMS.feePolicyVersion,
      tradeFeeBps: PARAMS.tradeFeeBps,
      maxProtocolChargeBps: PARAMS.maxProtocolChargeBps,
      lpFeeBps: PARAMS.lpFeeBps,
      routes: FIXED_FEE_ROUTES,
    },
    actions: [],
    activity: [],
    evidence: {
      source: 'omerta-backend',
      canonicalStack: PARAMS.canonicalStack,
      releasePhase: configured ? 'verification_pending' : 'dormant',
      poolIdentity: null,
      observedAt,
      warnings,
    },
  };
}

export function register(app: { get: (path: string, handler: (req: unknown, reply: { header: (k: string, v: string) => void }) => Promise<unknown>) => void }, { pool }: { pool: DbPool }) {
  app.get('/v1/defi', async (_req, reply) => {
    reply.header('cache-control', 'no-store');
    return buildDefiSnapshot(pool);
  });
}
