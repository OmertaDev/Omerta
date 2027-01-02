import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { DbPool } from '../types.ts';
// Public Capital Desk DeFi snapshot, unsigned staking prepare, and self-routed swap routes.
// Derives fixed fee splits from omerta-contracts/config/market-v2-params.json, performs pinned
// read-only RPC verification when verified manifests + RPC are configured, and publishes honest
// dormant status when production chain deployment is inactive. Never holds a signing key.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  createPublicClient,
  encodeFunctionData,
  getAddress,
  http,
  isAddress,
  keccak256,
  parseAbi,
  parseUnits,
} from 'viem';
import * as Chain from '../chain.ts';
import { GameError } from '../game.ts';
import { readPrimaryOracle, readMarketV2OracleSnapshot } from '../oracle.ts';
import { resolveSwapConfig, quoteSwap, prepareSwapTransaction } from '../swap.ts';

interface MarketV2Params {
  canonicalStack: string;
  retiredLegacyStack: string;
  feePolicyVersion: string;
  feeCollectionCurrency?: string;
  tradeFeeBps: number;
  minTradeFeeBps?: number;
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
  staking?: {
    contract?: string;
    rewardCurrency?: string;
    lockDurationDays?: number;
    epochDurationDays?: number;
    defaultHealthLeaseDays?: number;
    maxHealthLeaseDays?: number;
  };
  router?: {
    contract?: string;
    selfRouted?: boolean;
    eip7702ExitSafe?: boolean;
    sellLimitBps?: number;
    minSellLimitBps?: number;
    sellWindowHours?: number;
    dustExitThresholdOmr?: number;
  };
}

const here = path.dirname(fileURLToPath(import.meta.url));
const PARAMS_PATH = path.resolve(here, '..', '..', 'omerta-contracts', 'config', 'market-v2-params.json');

export function loadMarketV2Params(): MarketV2Params {
  return JSON.parse(fs.readFileSync(PARAMS_PATH, 'utf8')) as MarketV2Params;
}

const PARAMS = loadMarketV2Params();
const pct = (bps: number) => `${(bps / 100).toFixed(2)}%`;
const INK_CHAIN_ID = 57073;
const ROBINHOOD_CHAIN_ID = 4663;
const ETHEREUM_CHAIN_ID = 1;
const SUPPORTED_DEFI_CHAIN_IDS = new Set([INK_CHAIN_ID, ROBINHOOD_CHAIN_ID, ETHEREUM_CHAIN_ID]);
const INK_EXPLORER_URL = 'https://explorer.inkonchain.com';
const ROBINHOOD_EXPLORER_URL = 'https://robinhoodchain.blockscout.com';
const CANONICAL_CHAIN_META: Readonly<Record<number, { name: string; explorerBaseUrl: string }>> = {
  1: { name: 'Ethereum', explorerBaseUrl: 'https://etherscan.io' },
  8453: { name: 'Base', explorerBaseUrl: 'https://basescan.org' },
  84532: { name: 'Base Sepolia', explorerBaseUrl: 'https://sepolia.basescan.org' },
  [ROBINHOOD_CHAIN_ID]: { name: 'Robinhood Chain', explorerBaseUrl: ROBINHOOD_EXPLORER_URL },
  [INK_CHAIN_ID]: { name: 'Ink', explorerBaseUrl: INK_EXPLORER_URL },
};
const HASH_RE = /^0x[0-9a-f]{64}$/i;
const ZERO_ADDR = '0x0000000000000000000000000000000000000000';
const ZERO_HASH = '0x' + '0'.repeat(64);
const CANONICAL_WORK_ESCROW_STABLECOIN: Readonly<Record<number, `0x${string}`>> = {
  [INK_CHAIN_ID]: '0x2D270e6886d130D724215A266106e6832161EAEd',
  [ROBINHOOD_CHAIN_ID]: '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168',
  [ETHEREUM_CHAIN_ID]: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
};
const DEFI_CACHE_TTL_MS = 10_000;
const MIN_STAKE_WEI = 10n ** 18n;

export const FIXED_FEE_ROUTES = Object.freeze([
  {
    source: 'Buy & sell base fee (ETH-only)',
    destination: 'Developer treasury',
    bps: PARAMS.splits.developerBps,
    description: `ETH-only Market V2 base fee split (${pct(PARAMS.splits.developerBps)} at launch 4.00%, scales proportionally 0.50%–4.00%)`,
  },
  {
    source: 'Buy & sell base fee (ETH-only)',
    destination: 'RWA reserve',
    bps: PARAMS.splits.rwaBps,
    description: `ETH-only Market V2 base fee split (${pct(PARAMS.splits.rwaBps)} at launch 4.00%)`,
  },
  {
    source: 'Buy & sell base fee (ETH-only)',
    destination: 'Community treasury',
    bps: PARAMS.splits.communityBps,
    description: `ETH-only Market V2 base fee split (${pct(PARAMS.splits.communityBps)} at launch 4.00%)`,
  },
  {
    source: 'Buy & sell base fee (ETH-only)',
    destination: 'Protocol-owned liquidity (POL)',
    bps: PARAMS.splits.polBps,
    description: `ETH-only Market V2 base fee split (${pct(PARAMS.splits.polBps)} + rounding remainder at launch 4.00%)`,
  },
  {
    source: 'Staking rewards allocation (ETH-only)',
    destination: 'Native ETH staking rewards',
    bps: PARAMS.splits.stakingEthRewardsBps,
    description: `Direct native ETH on both buys & sells (${pct(PARAMS.splits.stakingEthRewardsBps)} at launch 4.00%; immutable 4.00% ceiling, 7-day Safe timelock down to 0.50%)`,
  },
]);

const ETH_STAKING_ABI = parseAbi([
  'function totalStaked() view returns (uint256)',
  'function totalEthFunded() view returns (uint256)',
  'function totalEthClaimed() view returns (uint256)',
  'function active() view returns (bool)',
  'function paused() view returns (bool)',
  'function currentEpoch() view returns (uint64)',
  'function owner() view returns (address)',
  'function governanceSafe() view returns (address)',
  'function omr() view returns (address)',
  'function distributor() view returns (address)',
  'function stakedBalance(address) view returns (uint256)',
  'function lockCount(address) view returns (uint256)',
  'function lockPosition(address,uint256) view returns (uint256 amount, uint64 lockedAt, uint64 unlocksAt)',
  'function epoch(uint64) view returns (uint256 budget, uint256 totalStakeSeconds, bool finalized)',
  'function claimed(uint64,address) view returns (bool)',
  'function claimable(address,uint64) view returns (uint256)',
  'function stake(uint256 amount)',
  'function withdraw(uint256 lockId, uint256 amount, address recipient)',
  'function relock(uint256 lockId, uint256 amount)',
  'function claim(uint64[] epochIds, address recipient)',
  'function finalizeEpoch(uint64 epochId)',
]);

const ETH_REWARDS_READ_ABI = parseAbi([
  'function healthReady() view returns (bool)',
  'function healthValidUntil() view returns (uint64)',
  'function active() view returns (bool)',
  'function paused() view returns (bool)',
  'function safe() view returns (address)',
  'function rewardVault() view returns (address)',
  'function omr() view returns (address)',
]);

const TOKEN_ABI = parseAbi([
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address,address) view returns (uint256)',
  'function isRecipient(address) view returns (bool)',
  'function isOperator(address) view returns (bool)',
  'function operatorRole(address) view returns (uint8)',
  'function contractHolderRuntimeHash(address) view returns (bytes32)',
  'function policySealed() view returns (bool)',
  'function owner() view returns (address)',
  'function currentTradeFeeBps() view returns (uint16)',
  'function pendingTradeFeeBps() view returns (uint16)',
  'function tradeFeeExecutableAt() view returns (uint64)',
  'function registerWallet(address)',
  'function approve(address,uint256) returns (bool)',
]);

const ROUTER_POLICY_ABI = parseAbi([
  'function sellLimitBps() view returns (uint16)',
  'function pendingSellLimitBps() view returns (uint16)',
  'function sellLimitExecutableAt() view returns (uint64)',
]);

const GOVERNANCE_PROBE_ABI = parseAbi([
  'function owner() view returns (address)',
  'function safe() view returns (address)',
  'function governanceSafe() view returns (address)',
  'function paused() view returns (bool)',
  'function poolManager() view returns (address)',
  'function manager() view returns (address)',
  'function source() view returns (address)',
  'function treasury() view returns (address)',
  'function launchGate() view returns (address)',
  'function USDC() view returns (address)',
  'function RESTRICTED_OMR() view returns (address)',
]);

const OWNER_ARTIFACTS = new Set([
  'OmertaRestrictedOMRV2',
  'OmertaPoolManagerV2',
  'OmertaEthStakingV2',
  'OmertaCommitmentVaultV2',
  'OmertaGameCustodyV2',
  'OmertaTurfV2',
]);

const SAFE_ARTIFACTS = new Set([
  'OmertaEthRewardsV2',
  'OmertaInventoryBondV2',
  'OmertaReserveFundingV2',
  'OmertaStabilityControllerV2',
  'OmertaTurfLiquidityControllerV2',
  'OmertaTurfFeeBridgeV2',
  'OmertaGameSettlementV2',
  'OmertaFamilyDistributorV2',
  'OmertaAuctionCoordinatorV2',
]);

const IMMUTABLE_ARTIFACTS = new Set([
  'OmertaHookV2',
  'OmertaSwapRouterV2',
  'OmertaMarketStateV2',
  'OmertaPositionManagerV2',
  'OmertaPositionDescriptorV2',
  'OmertaGenesisCoordinatorV2',
  'OmertaGuardedAuction',
  'OmertaArbitrageV2',
  'OmertaCreate1AnchorV2',
  'OmertaWorkEscrowV2',
  'OmertaStreetDeedAccountV2',
  'OmertaStreetDeedSettlementV2',
]);

const PAUSABLE_ARTIFACTS = new Set([
  'OmertaEthStakingV2',
  'OmertaEthRewardsV2',
  'OmertaCommitmentVaultV2',
  'OmertaInventoryBondV2',
  'OmertaStabilityControllerV2',
  'OmertaTurfLiquidityControllerV2',
  'OmertaGameCustodyV2',
]);

interface ManifestContractEntry {
  address?: string;
  artifact?: string;
  runtimeHash?: string;
}

interface ManifestFile {
  chainId?: number;
  governanceSafe?: string;
  gas?: { maxSnapshotAgeSeconds?: number };
  contracts?: Record<string, ManifestContractEntry>;
}

interface MergedManifest {
  chainId: number | null;
  governanceSafe: `0x${string}` | null;
  maxSnapshotAgeSeconds: number;
  shaVerified: boolean;
  warnings: string[];
  entries: Array<{ key: string; artifact: string; address: `0x${string}`; runtimeHash: `0x${string}` | null }>;
}

export interface LiveDefiAccountState {
  address: `0x${string}`;
  omrBalanceWei: string;
  allowanceWei: string;
  stakedWei: string;
  pendingRewardsEthWei: string;
  isRecipient: boolean;
  isCleanEoa: boolean;
  isEip7702: boolean;
  eligible: boolean;
  lockCount: string;
  currentEpoch: string;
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
  onchainClaimBalanceWei?: string | null;
  marketStateOmrPerEthWei?: string | null;
  marketStateValid?: boolean | null;
  currentTradeFeeBps?: number | null;
  pendingTradeFeeBps?: number | null;
  tradeFeeExecutableAt?: string | null;
  sellLimitBps?: number | null;
  account?: LiveDefiAccountState | null;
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

export interface DefiPublicClient {
  getChainId: () => Promise<number | bigint>;
  getBlockNumber: () => Promise<bigint>;
  getBlock: (args: { blockTag?: 'latest'; blockNumber?: bigint }) => Promise<{ number: bigint | null; hash: string | null; timestamp: bigint }>;
  getCode: (args: { address: `0x${string}`; blockNumber?: bigint }) => Promise<string | undefined>;
  readContract: (args: {
    address: `0x${string}`;
    abi: readonly unknown[];
    functionName: string;
    args?: readonly unknown[];
    blockNumber?: bigint;
  }) => Promise<unknown>;
  simulateContract: (args: {
    address: `0x${string}`;
    abi: readonly unknown[];
    functionName: string;
    args?: readonly unknown[];
    account?: `0x${string}`;
    value?: bigint;
    blockNumber?: bigint;
  }) => Promise<unknown>;
}

interface SnapshotCacheEntry {
  fingerprint: string;
  expiresAt: number;
  value: ReturnType<typeof assembleDefiSnapshot>;
}

let snapshotCache: SnapshotCacheEntry | null = null;

export function invalidateDefiCache() {
  snapshotCache = null;
}

const lower = (v: unknown) => String(v || '').toLowerCase();
const isCleanEoaCode = (code: string | undefined) => !code || code === '0x';
const isEip7702Code = (code: string | undefined) => /^0xef0100[0-9a-f]{40}$/i.test(String(code || ''));

function loadSingleManifest(
  manifestPath: string | undefined,
  expectedSha: string | undefined,
  label: string,
  readFile: (p: string) => Buffer,
): { manifest: ManifestFile | null; shaVerified: boolean; warning: string | null } {
  const trimmedPath = (manifestPath || '').trim();
  if (!trimmedPath) return { manifest: null, shaVerified: false, warning: null };
  let bytes: Buffer;
  try {
    bytes = readFile(trimmedPath);
  } catch {
    return { manifest: null, shaVerified: false, warning: `${label} manifest could not be read.` };
  }
  const actualSha = createHash('sha256').update(bytes).digest('hex');
  const trimmedSha = (expectedSha || '').trim().toLowerCase();
  let shaVerified = false;
  let warning: string | null = null;
  if (!trimmedSha) {
    warning = `${label} manifest SHA-256 pin is not configured; runtime verification remains pending.`;
  } else if (!/^[0-9a-f]{64}$/.test(trimmedSha) || actualSha !== trimmedSha) {
    return {
      manifest: null,
      shaVerified: false,
      warning: `${label} manifest SHA-256 verification failed; manifest rejected.`,
    };
  } else {
    shaVerified = true;
  }
  try {
    const parsed = JSON.parse(bytes.toString('utf8')) as ManifestFile;
    if (!parsed || typeof parsed !== 'object') {
      return { manifest: null, shaVerified: false, warning: `${label} manifest is malformed.` };
    }
    return { manifest: parsed, shaVerified, warning };
  } catch {
    return { manifest: null, shaVerified: false, warning: `${label} manifest JSON could not be parsed.` };
  }
}

export function readConfiguredManifests(
  env: NodeJS.ProcessEnv = process.env,
  readFile: (p: string) => Buffer = fs.readFileSync,
): MergedManifest | null {
  const coreRes = loadSingleManifest(env.MARKET_V2_MANIFEST_PATH, env.MARKET_V2_MANIFEST_SHA256, 'Market V2', readFile);
  const ethRes = loadSingleManifest(env.ETH_REWARDS_MANIFEST_PATH, env.ETH_REWARDS_MANIFEST_SHA256, 'ETH rewards', readFile);
  const loaded = [coreRes, ethRes].filter((r) => r.manifest !== null);
  const warnings = [coreRes.warning, ethRes.warning].filter((w): w is string => Boolean(w));
  if (!loaded.length) return null;

  let chainId: number | null = null;
  let governanceSafe: `0x${string}` | null = null;
  let maxSnapshotAgeSeconds = 120;
  let shaVerified = true;
  const entries: MergedManifest['entries'] = [];
  const seenAddrs = new Set<string>();

  for (const item of loaded) {
    const m = item.manifest!;
    if (!item.shaVerified) shaVerified = false;
    if (Number.isSafeInteger(m.chainId)) {
      if (chainId != null && chainId !== Number(m.chainId)) {
        warnings.push(`Manifest chainId mismatch (${chainId} vs ${m.chainId}); verification blocked.`);
        shaVerified = false;
      } else {
        chainId = Number(m.chainId);
      }
    }
    if (m.governanceSafe && isAddress(m.governanceSafe)) {
      const safeAddr = getAddress(m.governanceSafe);
      if (governanceSafe && lower(governanceSafe) !== lower(safeAddr)) {
        warnings.push('Manifest governanceSafe mismatch across manifests; verification blocked.');
        shaVerified = false;
      } else {
        governanceSafe = safeAddr;
      }
    }
    if (Number.isSafeInteger(m.gas?.maxSnapshotAgeSeconds) && Number(m.gas?.maxSnapshotAgeSeconds) > 0) {
      maxSnapshotAgeSeconds = Math.min(maxSnapshotAgeSeconds, Number(m.gas!.maxSnapshotAgeSeconds));
    }
    for (const [key, entry] of Object.entries(m.contracts || {})) {
      if (!entry?.address || !isAddress(entry.address)) continue;
      const addr = getAddress(entry.address);
      const addrKey = lower(addr);
      if (seenAddrs.has(addrKey)) continue;
      seenAddrs.add(addrKey);
      const runtimeHash = entry.runtimeHash && HASH_RE.test(entry.runtimeHash) && lower(entry.runtimeHash) !== ZERO_HASH
        ? (lower(entry.runtimeHash) as `0x${string}`)
        : null;
      entries.push({
        key,
        artifact: entry.artifact || key,
        address: addr,
        runtimeHash,
      });
    }
  }

  // Include OMR_GAME_TOKEN_ADDRESS if not already present in manifests
  if (env.OMR_GAME_TOKEN_ADDRESS && isAddress(env.OMR_GAME_TOKEN_ADDRESS)) {
    const tokenAddr = getAddress(env.OMR_GAME_TOKEN_ADDRESS);
    if (!seenAddrs.has(lower(tokenAddr))) {
      seenAddrs.add(lower(tokenAddr));
      const tokenHash = env.OMR_GAME_TOKEN_RUNTIME_HASH && HASH_RE.test(env.OMR_GAME_TOKEN_RUNTIME_HASH) && lower(env.OMR_GAME_TOKEN_RUNTIME_HASH) !== ZERO_HASH
        ? (lower(env.OMR_GAME_TOKEN_RUNTIME_HASH) as `0x${string}`)
        : null;
      entries.push({
        key: 'omr_token',
        artifact: 'OmertaRestrictedOMRV2',
        address: tokenAddr,
        runtimeHash: tokenHash,
      });
    }
  }

  return { chainId, governanceSafe, maxSnapshotAgeSeconds, shaVerified, warnings, entries };
}

async function verifyOwnerAtBlock(
  client: DefiPublicClient,
  entry: { artifact: string; address: `0x${string}` },
  governanceSafe: `0x${string}` | null,
  manifestMap: Map<string, `0x${string}`>,
  blockNumber: bigint,
  chainId: number | null,
): Promise<boolean | null> {
  if (!governanceSafe) return null;
  if (OWNER_ARTIFACTS.has(entry.artifact)) {
    try {
      const actual = String(await client.readContract({
        address: entry.address, abi: GOVERNANCE_PROBE_ABI, functionName: 'owner', blockNumber,
      }));
      return isAddress(actual) && lower(actual) === lower(governanceSafe);
    } catch {
      return false;
    }
  }
  if (SAFE_ARTIFACTS.has(entry.artifact)) {
    try {
      const actual = String(await client.readContract({
        address: entry.address, abi: GOVERNANCE_PROBE_ABI, functionName: 'safe', blockNumber,
      }));
      return isAddress(actual) && lower(actual) === lower(governanceSafe);
    } catch {
      return false;
    }
  }
  if (IMMUTABLE_ARTIFACTS.has(entry.artifact)) {
    // Ownerless immutable contracts: verify immutable wiring against manifest where applicable.
    if (
      entry.artifact === 'OmertaHookV2'
      || entry.artifact === 'OmertaPositionManagerV2'
      || entry.artifact === 'OmertaPositionDescriptorV2'
    ) {
      const expectedMgr = manifestMap.get('OmertaPoolManagerV2');
      if (!expectedMgr) return true;
      try {
        const actual = String(await client.readContract({
          address: entry.address, abi: GOVERNANCE_PROBE_ABI, functionName: 'poolManager', blockNumber,
        }));
        return isAddress(actual) && lower(actual) === lower(expectedMgr);
      } catch {
        return false;
      }
    }
    if (entry.artifact === 'OmertaGenesisCoordinatorV2') {
      try {
        const actualTreasury = String(await client.readContract({
          address: entry.address, abi: GOVERNANCE_PROBE_ABI, functionName: 'treasury', blockNumber,
        }));
        if (!isAddress(actualTreasury) || lower(actualTreasury) !== lower(governanceSafe)) return false;
        const expectedMgr = manifestMap.get('OmertaPoolManagerV2');
        if (!expectedMgr) return true;
        const actualMgr = String(await client.readContract({
          address: entry.address, abi: GOVERNANCE_PROBE_ABI, functionName: 'poolManager', blockNumber,
        }));
        return isAddress(actualMgr) && lower(actualMgr) === lower(expectedMgr);
      } catch {
        return false;
      }
    }
    if (entry.artifact === 'OmertaGuardedAuction') {
      const expectedCoord = manifestMap.get('OmertaGenesisCoordinatorV2');
      if (!expectedCoord) return true;
      try {
        const actual = String(await client.readContract({
          address: entry.address, abi: GOVERNANCE_PROBE_ABI, functionName: 'launchGate', blockNumber,
        }));
        return isAddress(actual) && lower(actual) === lower(expectedCoord);
      } catch {
        return false;
      }
    }
    if (entry.artifact === 'OmertaWorkEscrowV2') {
      try {
        const actualUsdc = String(await client.readContract({
          address: entry.address, abi: GOVERNANCE_PROBE_ABI, functionName: 'USDC', blockNumber,
        }));
        if (!isAddress(actualUsdc) || lower(actualUsdc) === ZERO_ADDR) return false;
        const expectedUsdc = chainId != null ? CANONICAL_WORK_ESCROW_STABLECOIN[chainId] : undefined;
        return expectedUsdc ? lower(actualUsdc) === lower(expectedUsdc) : true;
      } catch {
        return false;
      }
    }
    if (entry.artifact === 'OmertaStreetDeedAccountV2') {
      // ERC-6551 TBA implementation contract has no NFT footer (address(this) == _SELF), so owner() returns address(0).
      try {
        const actual = String(await client.readContract({
          address: entry.address, abi: GOVERNANCE_PROBE_ABI, functionName: 'owner', blockNumber,
        }));
        return isAddress(actual) && lower(actual) === ZERO_ADDR;
      } catch {
        return false;
      }
    }
    if (entry.artifact === 'OmertaStreetDeedSettlementV2') {
      const expectedOmr = manifestMap.get('OmertaRestrictedOMRV2');
      if (!expectedOmr) return true;
      try {
        const actual = String(await client.readContract({
          address: entry.address, abi: GOVERNANCE_PROBE_ABI, functionName: 'RESTRICTED_OMR', blockNumber,
        }));
        return isAddress(actual) && lower(actual) === lower(expectedOmr);
      } catch {
        return false;
      }
    }
    if (entry.artifact === 'OmertaSwapRouterV2') {
      try {
        const actualSafe = String(await client.readContract({
          address: entry.address, abi: GOVERNANCE_PROBE_ABI, functionName: 'governanceSafe', blockNumber,
        }));
        if (!isAddress(actualSafe) || lower(actualSafe) !== lower(governanceSafe)) return false;
        const expectedMgr = manifestMap.get('OmertaPoolManagerV2');
        if (!expectedMgr) return true;
        const actualMgr = String(await client.readContract({
          address: entry.address, abi: GOVERNANCE_PROBE_ABI, functionName: 'manager', blockNumber,
        }));
        return isAddress(actualMgr) && lower(actualMgr) === lower(expectedMgr);
      } catch {
        return false;
      }
    }
    if (entry.artifact === 'OmertaArbitrageV2') {
      const expectedMgr = manifestMap.get('OmertaPoolManagerV2');
      if (!expectedMgr) return true;
      try {
        const actual = String(await client.readContract({
          address: entry.address, abi: GOVERNANCE_PROBE_ABI, functionName: 'manager', blockNumber,
        }));
        return isAddress(actual) && lower(actual) === lower(expectedMgr);
      } catch {
        return false;
      }
    }
    if (entry.artifact === 'OmertaMarketStateV2') {
      const expectedHook = manifestMap.get('OmertaHookV2');
      if (!expectedHook) return true;
      try {
        const actual = String(await client.readContract({
          address: entry.address, abi: GOVERNANCE_PROBE_ABI, functionName: 'source', blockNumber,
        }));
        return isAddress(actual) && lower(actual) === lower(expectedHook);
      } catch {
        return false;
      }
    }
    return true;
  }
  // Fallback for unknown artifact: probe owner() then safe() then governanceSafe()
  for (const fn of ['owner', 'safe', 'governanceSafe'] as const) {
    try {
      const actual = String(await client.readContract({
        address: entry.address, abi: GOVERNANCE_PROBE_ABI, functionName: fn, blockNumber,
      }));
      if (isAddress(actual)) return lower(actual) === lower(governanceSafe);
    } catch { /* try next */ }
  }
  return null;
}

export async function readLiveMarketV2Rpc(options: {
  address?: string | null;
  env?: NodeJS.ProcessEnv;
  readFile?: (p: string) => Buffer;
  publicClient?: DefiPublicClient;
} = {}): Promise<LiveDefiReadResult | null> {
  const env = options.env ?? process.env;
  const readFile = options.readFile ?? fs.readFileSync;
  const rpcUrl = (env.MARKET_V2_RPC_URL || env.CHAIN_RPC_URL || '').trim();
  const merged = readConfiguredManifests(env, readFile);
  if (!rpcUrl || !merged || !merged.entries.length) return null;

  const warnings: string[] = [...merged.warnings];
  const contracts: LiveDefiReadResult['contracts'] = merged.entries.map((entry) => ({
    key: entry.key,
    name: entry.artifact,
    address: entry.address,
    runtimeVerified: null,
    ownerVerified: null,
    paused: null,
  }));
  const manifestByArtifact = new Map<string, `0x${string}`>();
  for (const entry of merged.entries) manifestByArtifact.set(entry.artifact, entry.address);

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

  let blockNumber: number | null = null;
  let marketHealth: boolean | null = null;
  let onchainClaimBalanceWei: string | null = null;
  let marketStateOmrPerEthWei: string | null = null;
  let marketStateValid: boolean | null = null;
  let currentTradeFeeBps: number | null = null;
  let pendingTradeFeeBps: number | null = null;
  let tradeFeeExecutableAt: string | null = null;
  let sellLimitBps: number | null = null;
  let accountState: LiveDefiAccountState | null = null;

  try {
    const client: DefiPublicClient = options.publicClient ?? (createPublicClient({
      transport: http(rpcUrl, { timeout: 4000, retryCount: 0 }),
      cacheTime: 0,
    }) as unknown as DefiPublicClient);

    const rpcChainId = Number(await client.getChainId());
    if (merged.chainId == null || !SUPPORTED_DEFI_CHAIN_IDS.has(merged.chainId) || rpcChainId !== merged.chainId) {
      return {
        blockNumber: null,
        chainId: merged.chainId,
        contracts,
        marketHealth: null,
        staking,
        warnings: [...warnings, `Live Market V2 RPC chainId (${rpcChainId}) does not match supported manifest chainId (${merged.chainId ?? 'unset'}); showing static manifest posture.`],
      };
    }

    const bn = await client.getBlockNumber();
    blockNumber = Number(bn);
    let stakingCurrentEpoch = 0n;

    await Promise.all(merged.entries.map(async (entry, i) => {
      // 1. Runtime code verification pinned to bn
      if (merged.shaVerified && entry.runtimeHash) {
        try {
          const code = await client.getCode({ address: entry.address, blockNumber: bn });
          contracts[i].runtimeVerified = Boolean(code && code !== '0x' && lower(keccak256(code as `0x${string}`)) === entry.runtimeHash);
        } catch {
          contracts[i].runtimeVerified = false;
        }
      }
      // 2. Ownership / immutable binding verification pinned to bn
      if (merged.shaVerified && merged.governanceSafe) {
        contracts[i].ownerVerified = await verifyOwnerAtBlock(client, entry, merged.governanceSafe, manifestByArtifact, bn, merged.chainId);
      }
      // 3. Paused state on pausable contracts
      if (PAUSABLE_ARTIFACTS.has(entry.artifact)) {
        try {
          const isPaused = Boolean(await client.readContract({
            address: entry.address, abi: GOVERNANCE_PROBE_ABI, functionName: 'paused', blockNumber: bn,
          }));
          contracts[i].paused = isPaused;
        } catch { /* leave null */ }
      }

      if (entry.artifact === 'OmertaEthStakingV2') {
        try {
          const [totalStaked, totalEthFunded, totalEthClaimed, active, isPaused, curEpoch] = await Promise.all([
            client.readContract({ address: entry.address, abi: ETH_STAKING_ABI, functionName: 'totalStaked', blockNumber: bn }),
            client.readContract({ address: entry.address, abi: ETH_STAKING_ABI, functionName: 'totalEthFunded', blockNumber: bn }),
            client.readContract({ address: entry.address, abi: ETH_STAKING_ABI, functionName: 'totalEthClaimed', blockNumber: bn }),
            client.readContract({ address: entry.address, abi: ETH_STAKING_ABI, functionName: 'active', blockNumber: bn }),
            client.readContract({ address: entry.address, abi: ETH_STAKING_ABI, functionName: 'paused', blockNumber: bn }),
            client.readContract({ address: entry.address, abi: ETH_STAKING_ABI, functionName: 'currentEpoch', blockNumber: bn }).catch(() => 0n),
          ]);
          staking.totalStakedWei = String(totalStaked);
          staking.totalEthFundedWei = String(totalEthFunded);
          staking.totalEthClaimedWei = String(totalEthClaimed);
          staking.active = Boolean(active);
          staking.paused = Boolean(isPaused);
          contracts[i].paused = Boolean(isPaused);
          stakingCurrentEpoch = BigInt(String(curEpoch || 0n));
        } catch {
          warnings.push('Live OmertaEthStakingV2 read failed; staking figures remain unreported.');
        }
      } else if (entry.artifact === 'OmertaEthRewardsV2') {
        try {
          const [healthReady, healthValidUntil, isPaused] = await Promise.all([
            client.readContract({ address: entry.address, abi: ETH_REWARDS_READ_ABI, functionName: 'healthReady', blockNumber: bn }),
            client.readContract({ address: entry.address, abi: ETH_REWARDS_READ_ABI, functionName: 'healthValidUntil', blockNumber: bn }),
            client.readContract({ address: entry.address, abi: ETH_REWARDS_READ_ABI, functionName: 'paused', blockNumber: bn }),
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
      } else if (entry.artifact === 'OmertaMarketStateV2') {
        try {
          const snap = await readMarketV2OracleSnapshot(rpcUrl, entry.address, { blockNumber: bn, publicClient: client });
          if (snap) {
            marketStateOmrPerEthWei = snap.omrPerEthWei;
            marketStateValid = snap.valid;
          }
        } catch {
          warnings.push('Live OmertaMarketStateV2 snapshot read failed.');
        }
      }
    }));

    // Read live tunable trade fee (50..400 bps) and router anti-dump sell cap (3300..10000 bps)
    const omrAddr = manifestByArtifact.get('OmertaRestrictedOMRV2') ?? null;
    if (omrAddr) {
      try {
        const [curFee, pendFee, execAt] = await Promise.all([
          client.readContract({ address: omrAddr, abi: TOKEN_ABI, functionName: 'currentTradeFeeBps', blockNumber: bn }).catch(() => null),
          client.readContract({ address: omrAddr, abi: TOKEN_ABI, functionName: 'pendingTradeFeeBps', blockNumber: bn }).catch(() => null),
          client.readContract({ address: omrAddr, abi: TOKEN_ABI, functionName: 'tradeFeeExecutableAt', blockNumber: bn }).catch(() => null),
        ]);
        const f = Number(curFee);
        if (Number.isInteger(f) && f >= 50 && f <= 400) currentTradeFeeBps = f;
        const pf = Number(pendFee);
        if (Number.isInteger(pf) && pf >= 50 && pf <= 400) pendingTradeFeeBps = pf;
        const ex = Number(execAt);
        if (Number.isFinite(ex) && ex > 0) tradeFeeExecutableAt = new Date(ex * 1000).toISOString();
      } catch { /* non-fatal */ }
    }
    const routerAddr = manifestByArtifact.get('OmertaSwapRouterV2') ?? null;
    if (routerAddr) {
      try {
        const lim = Number(await client.readContract({
          address: routerAddr, abi: ROUTER_POLICY_ABI, functionName: 'sellLimitBps', blockNumber: bn,
        }).catch(() => null));
        if (Number.isInteger(lim) && lim >= 3300 && lim <= 10_000) sellLimitBps = lim;
      } catch { /* non-fatal */ }
    }

    // Read on-chain claim custody OMR balance at the same pinned block
    const custodyCandidate = manifestByArtifact.get('OmertaGameCustodyV2')
      ?? (env.OMR_CUSTODY_ADDRESS && isAddress(env.OMR_CUSTODY_ADDRESS) ? getAddress(env.OMR_CUSTODY_ADDRESS) : null)
      ?? (env.VOUCHER_CLAIM_ADDRESS && isAddress(env.VOUCHER_CLAIM_ADDRESS) ? getAddress(env.VOUCHER_CLAIM_ADDRESS) : null);
    if (omrAddr && custodyCandidate) {
      try {
        const bal = await client.readContract({
          address: omrAddr, abi: TOKEN_ABI, functionName: 'balanceOf', args: [custodyCandidate], blockNumber: bn,
        });
        onchainClaimBalanceWei = String(bal);
      } catch { /* keep null */ }
    }

    // Optional per-wallet view read pinned at the same block
    const stakingAddr = manifestByArtifact.get('OmertaEthStakingV2') ?? null;
    if (options.address && isAddress(options.address) && omrAddr && stakingAddr) {
      const walletAddr = getAddress(options.address);
      try {
        const [omrBal, allow, stakedBal, isRecip, role, holderHash, userCode, lockCnt] = await Promise.all([
          client.readContract({ address: omrAddr, abi: TOKEN_ABI, functionName: 'balanceOf', args: [walletAddr], blockNumber: bn }),
          client.readContract({ address: omrAddr, abi: TOKEN_ABI, functionName: 'allowance', args: [walletAddr, stakingAddr], blockNumber: bn }),
          client.readContract({ address: stakingAddr, abi: ETH_STAKING_ABI, functionName: 'stakedBalance', args: [walletAddr], blockNumber: bn }),
          client.readContract({ address: omrAddr, abi: TOKEN_ABI, functionName: 'isRecipient', args: [walletAddr], blockNumber: bn }),
          client.readContract({ address: omrAddr, abi: TOKEN_ABI, functionName: 'operatorRole', args: [walletAddr], blockNumber: bn }),
          client.readContract({ address: omrAddr, abi: TOKEN_ABI, functionName: 'contractHolderRuntimeHash', args: [walletAddr], blockNumber: bn }),
          client.getCode({ address: walletAddr, blockNumber: bn }),
          client.readContract({ address: stakingAddr, abi: ETH_STAKING_ABI, functionName: 'lockCount', args: [walletAddr], blockNumber: bn }),
        ]);
        let pendingRewards = 0n;
        const scanStart = stakingCurrentEpoch > 12n ? stakingCurrentEpoch - 12n : 0n;
        for (let e = stakingCurrentEpoch; e > scanStart;) {
          e--;
          try {
            const ep = await client.readContract({ address: stakingAddr, abi: ETH_STAKING_ABI, functionName: 'epoch', args: [e], blockNumber: bn }) as Record<string, unknown>;
            const finalized = Boolean(ep?.finalized ?? (ep as unknown as unknown[])?.[2]);
            if (finalized) {
              const r = await client.readContract({ address: stakingAddr, abi: ETH_STAKING_ABI, functionName: 'claimable', args: [walletAddr, e], blockNumber: bn });
              pendingRewards += BigInt(String(r || 0n));
            }
          } catch { /* ignore individual epoch read */ }
        }
        const rewardsAddr = manifestByArtifact.get('OmertaEthRewardsV2');
        const eligible = Number(role) === 0
          && lower(holderHash) === ZERO_HASH
          && (!merged.governanceSafe || lower(walletAddr) !== lower(merged.governanceSafe))
          && (!rewardsAddr || lower(walletAddr) !== lower(rewardsAddr));
        accountState = {
          address: walletAddr,
          omrBalanceWei: String(omrBal),
          allowanceWei: String(allow),
          stakedWei: String(stakedBal),
          pendingRewardsEthWei: pendingRewards.toString(),
          isRecipient: Boolean(isRecip),
          isCleanEoa: isCleanEoaCode(userCode),
          isEip7702: isEip7702Code(userCode),
          eligible,
          lockCount: String(lockCnt),
          currentEpoch: stakingCurrentEpoch.toString(),
        };
      } catch {
        warnings.push('Connected wallet balance read failed; refresh to retry.');
      }
    }

    return {
      blockNumber,
      chainId: merged.chainId,
      contracts,
      marketHealth,
      onchainClaimBalanceWei,
      marketStateOmrPerEthWei,
      marketStateValid,
      currentTradeFeeBps,
      pendingTradeFeeBps,
      tradeFeeExecutableAt,
      sellLimitBps,
      account: accountState,
      staking,
      warnings,
    };
  } catch {
    return {
      blockNumber: null,
      chainId: merged.chainId,
      contracts,
      marketHealth: null,
      staking,
      warnings: [...warnings, 'Live Market V2 RPC snapshot unavailable; showing static manifest posture.'],
    };
  }
}

function buildPublicActions(liveRpc: LiveDefiReadResult | null, isLive: boolean) {
  if (!isLive || !liveRpc) return [];
  const hasStaking = liveRpc.contracts.some((c) => c.name === 'OmertaEthStakingV2' && c.runtimeVerified === true);
  const hasToken = liveRpc.contracts.some((c) => c.name === 'OmertaRestrictedOMRV2' && c.runtimeVerified === true);
  if (!hasStaking || !hasToken) return [];

  const acct = liveRpc.account ?? null;
  const active = liveRpc.staking.active === true;
  const paused = liveRpc.staking.paused === true;

  const newPositionBlockers: string[] = [];
  if (!active) newPositionBlockers.push('staking_not_active');
  if (paused) newPositionBlockers.push('staking_paused');
  if (acct && !acct.eligible) newPositionBlockers.push('wallet_ineligible');
  if (acct && !acct.isCleanEoa) newPositionBlockers.push('eoa_required');

  const registerBlockers = [...newPositionBlockers];
  if (acct && acct.isRecipient) registerBlockers.push('already_registered');

  const stakeBlockers = [...newPositionBlockers];
  if (acct && !acct.isRecipient) stakeBlockers.push('wallet_registration_required');

  const makeDesc = (id: string, label: string, blockers: string[], inputCode?: string) => {
    const blockedBy = [...blockers, ...(blockers.length === 0 && inputCode ? [inputCode] : [])];
    return {
      id,
      kind: 'wallet_transaction',
      label,
      enabled: blockers.length === 0,
      blockedBy,
      prepare: { method: 'POST', path: `/v1/defi/actions/${id}/prepare` },
    };
  };

  return [
    makeDesc('staking.register', 'Register wallet for OMR', registerBlockers),
    makeDesc('staking.approve', 'Approve OMR', stakeBlockers, 'amount_required'),
    makeDesc('staking.stake', 'Stake OMR (30-day lock)', stakeBlockers, 'amount_required'),
    // Withdraw & claim stay unconditionally open during pause and for EIP-7702 wallets
    makeDesc('staking.withdraw', 'Withdraw matured lock', [], 'lock_id_required'),
    makeDesc('staking.claim', 'Claim native ETH rewards', [], 'epoch_id_required'),
    makeDesc('staking.relock', 'Relock matured principal', stakeBlockers, 'lock_id_required'),
    makeDesc('staking.finalize', 'Finalize closed epoch', active ? [] : ['staking_not_active'], 'epoch_id_required'),
  ];
}

function assembleDefiSnapshot(params: {
  observedAt: string;
  chainCfg: { chainId: number; verifyingContract: string } | null;
  liveRpc: LiveDefiReadResult | null;
  reserve: { availableOmr: number | null; reserveRatio: number | null; onchainClaimBalanceWei: string | null };
  oracle: Record<string, unknown> | null;
  oracleRateWei: string | null;
  oracleHealthy: boolean | null;
  oracleSource: string | null;
  swapCfg: ReturnType<typeof resolveSwapConfig>;
  viewerAddress: `0x${string}` | null;
}) {
  const { observedAt, chainCfg, liveRpc, reserve, oracle, oracleRateWei, oracleHealthy, oracleSource, swapCfg, viewerAddress } = params;
  const configured = Boolean(chainCfg || (liveRpc && liveRpc.contracts.length > 0));
  const contracts: Array<Record<string, unknown>> = [];
  if (liveRpc?.contracts?.length) {
    contracts.push(...liveRpc.contracts);
  }
  const warnings: string[] = [];
  if (chainCfg?.verifyingContract && !contracts.some((c) => lower(c.address) === lower(chainCfg.verifyingContract))) {
    if (!liveRpc?.chainId || chainCfg.chainId === liveRpc.chainId) {
      contracts.push({
        key: 'voucher_claim',
        name: 'VoucherClaim',
        address: chainCfg.verifyingContract,
        runtimeVerified: null,
        ownerVerified: null,
        paused: null,
      });
    } else {
      warnings.push(`Legacy CHAIN_ID (${chainCfg.chainId}) differs from Market V2 chainId (${liveRpc.chainId}); omitting mismatched VoucherClaim entry.`);
    }
  }

  const allVerified = Boolean(
    liveRpc
    && liveRpc.blockNumber != null
    && liveRpc.contracts.length > 0
    && liveRpc.contracts.every((c) => c.runtimeVerified === true && c.ownerVerified === true),
  );
  const isLive = configured && allVerified;

  if (!configured) {
    warnings.push('Production Market V2 deployment is dormant; wallet transactions remain disabled until verified deployment and launch approval.');
  } else if (!isLive) {
    warnings.push('Contract runtime and ownership verification checks remain pending launch approval.');
  }
  if (liveRpc?.warnings?.length) warnings.push(...liveRpc.warnings);

  const effectiveChainId = liveRpc?.chainId ?? chainCfg?.chainId ?? null;
  const chainMeta = effectiveChainId != null ? CANONICAL_CHAIN_META[effectiveChainId] ?? null : null;
  const explorerBaseUrl = configured ? (chainMeta?.explorerBaseUrl ?? null) : null;
  const networkName = configured
    ? (chainMeta?.name ?? (effectiveChainId != null ? `Chain ${effectiveChainId}` : 'Ink'))
    : null;
  const oracleState = typeof oracle?.state === 'string' ? oracle.state : null;
  const oracleAlert = typeof oracle?.alert === 'boolean' ? oracle.alert : null;
  const actions = buildPublicActions(liveRpc, isLive);

  return {
    configured,
    canonicalStack: PARAMS.canonicalStack,
    retiredLegacyStack: PARAMS.retiredLegacyStack,
    network: {
      name: networkName,
      chainId: configured ? effectiveChainId : null,
      explorerBaseUrl,
    },
    ...(viewerAddress ? { viewer: { address: viewerAddress, scope: 'public-readonly' as const } } : {}),
    status: {
      ready: isLive,
      phase: isLive ? 'live' : configured ? 'verification_pending' : 'dormant',
      reason: isLive ? null : configured ? 'verification_pending' : 'chain_unconfigured',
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
    ...(liveRpc?.account ? { account: liveRpc.account } : {}),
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
    swap: {
      available: Boolean(swapCfg && isLive),
      buyAndStakeAvailable: Boolean(swapCfg && swapCfg.ethStaking && isLive && liveRpc?.staking?.active === true && liveRpc?.staking?.paused !== true),
      router: swapCfg && isLive ? swapCfg.router.address : null,
      omr: swapCfg && isLive ? swapCfg.omr.address : null,
      quotePath: '/v1/swap/quote',
      preparePath: '/v1/swap/prepare',
      feeCurrency: PARAMS.feeCollectionCurrency ?? 'ETH',
      antiDump: {
        sellLimitBps: liveRpc?.sellLimitBps ?? PARAMS.router?.sellLimitBps ?? 3300,
        minSellLimitBps: PARAMS.router?.minSellLimitBps ?? 3300,
        windowHours: PARAMS.router?.sellWindowHours ?? 24,
        dustExitThresholdOmr: PARAMS.router?.dustExitThresholdOmr ?? 100,
      },
    },
    contracts,
    feeRouting: {
      version: PARAMS.feePolicyVersion,
      feeCurrency: PARAMS.feeCollectionCurrency ?? 'ETH',
      tradeFeeBps: liveRpc?.currentTradeFeeBps ?? PARAMS.tradeFeeBps,
      minTradeFeeBps: PARAMS.minTradeFeeBps ?? 50,
      maxTradeFeeBps: PARAMS.tradeFeeBps,
      pendingTradeFeeBps: liveRpc?.pendingTradeFeeBps ?? null,
      tradeFeeExecutableAt: liveRpc?.tradeFeeExecutableAt ?? null,
      maxProtocolChargeBps: (liveRpc?.currentTradeFeeBps ?? PARAMS.tradeFeeBps) + PARAMS.maxHookSurchargeBps,
      lpFeeBps: PARAMS.lpFeeBps,
      routes: FIXED_FEE_ROUTES,
    },
    actions,
    activity: [],
    evidence: {
      source: 'omerta-backend',
      canonicalStack: PARAMS.canonicalStack,
      releasePhase: isLive ? 'live' : configured ? 'verification_pending' : 'dormant',
      poolIdentity: null,
      observedAt,
      warnings,
    },
  };
}

export async function buildDefiSnapshot(
  pool: DbPool,
  deps: {
    readLiveRpc?: () => Promise<LiveDefiReadResult | null>;
    address?: string | null;
    env?: NodeJS.ProcessEnv;
    readFile?: (p: string) => Buffer;
    publicClient?: DefiPublicClient;
    bypassCache?: boolean;
  } = {},
) {
  const env = deps.env ?? process.env;
  const walletAddress = deps.address && isAddress(deps.address) ? getAddress(deps.address) : null;
  const canCache = !deps.readLiveRpc && !deps.publicClient && !deps.bypassCache && !walletAddress;
  const cacheFingerprint = canCache
    ? JSON.stringify([
      env.MARKET_V2_RPC_URL || '',
      env.CHAIN_RPC_URL || '',
      env.CHAIN_ID || '',
      env.MARKET_V2_MANIFEST_PATH || '',
      env.MARKET_V2_MANIFEST_SHA256 || '',
      env.ETH_REWARDS_MANIFEST_PATH || '',
      env.ETH_REWARDS_MANIFEST_SHA256 || '',
      env.OMR_CUSTODY_ADDRESS || '',
      env.VOUCHER_CLAIM_ADDRESS || '',
    ])
    : '';
  if (canCache && snapshotCache && snapshotCache.fingerprint === cacheFingerprint && Date.now() < snapshotCache.expiresAt) {
    return snapshotCache.value;
  }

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

  const liveRpc = await (deps.readLiveRpc
    ? deps.readLiveRpc()
    : readLiveMarketV2Rpc({ address: walletAddress, env, readFile: deps.readFile, publicClient: deps.publicClient }));

  let reserve: {
    availableOmr: number | null;
    reserveRatio: number | null;
    onchainClaimBalanceWei: string | null;
  } = {
    availableOmr: null,
    reserveRatio: null,
    onchainClaimBalanceWei: liveRpc?.onchainClaimBalanceWei ?? null,
  };
  if (chainCfg) {
    try {
      const status = await Chain.reserveStatus(pool) as Record<string, unknown> | null;
      const avail = Number(status?.available ?? NaN);
      const ratio = status?.reserveRatio != null ? Number(status.reserveRatio) : NaN;
      reserve = {
        availableOmr: Number.isFinite(avail) ? avail : null,
        reserveRatio: Number.isFinite(ratio) ? Math.round(ratio * 100) / 100 : null,
        onchainClaimBalanceWei: liveRpc?.onchainClaimBalanceWei ?? null,
      };
    } catch {
      /* keep null fields rather than fabricating zeroes */
    }
  }

  const oracleState = typeof oracle?.state === 'string' ? oracle.state : null;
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
  if (!oracleRateWei && liveRpc?.marketStateOmrPerEthWei) {
    oracleRateWei = liveRpc.marketStateOmrPerEthWei;
    oracleSource = 'market_state_v2';
    if (oracleHealthy === null && typeof liveRpc.marketStateValid === 'boolean') {
      oracleHealthy = liveRpc.marketStateValid;
    }
  }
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

  const swapCfg = resolveSwapConfig({ env, readFile: deps.readFile });
  const result = assembleDefiSnapshot({
    observedAt,
    chainCfg,
    liveRpc,
    reserve,
    oracle,
    oracleRateWei,
    oracleHealthy,
    oracleSource,
    swapCfg,
    viewerAddress: walletAddress,
  });

  if (canCache) {
    snapshotCache = { fingerprint: cacheFingerprint, expiresAt: Date.now() + DEFI_CACHE_TTL_MS, value: result };
  }
  return result;
}

function parseOmrAmountStrict(raw: unknown): bigint {
  const clean = String(raw ?? '').trim();
  if (!/^(?:0|[1-9]\d*)(?:\.\d{1,18})?$/.test(clean) || clean.length > 98) {
    throw new GameError('defi_input', 'Enter a positive OMR amount with at most 18 decimal places.');
  }
  const wei = parseUnits(clean, 18);
  if (wei <= 0n || wei >= (1n << 256n)) {
    throw new GameError('defi_input', 'OMR amount must be positive and within bounds.');
  }
  return wei;
}

function parseUintStrict(raw: unknown, label: string, max = (1n << 256n) - 1n): bigint {
  const clean = String(raw ?? '').trim();
  if (!/^(?:0|[1-9]\d*)$/.test(clean) || clean.length > 78) {
    throw new GameError('defi_input', `Enter a valid non-negative integer for ${label}.`);
  }
  const n = BigInt(clean);
  if (n > max) throw new GameError('defi_input', `${label} is out of range.`);
  return n;
}

function parseEpochIdsStrict(raw: unknown): bigint[] {
  const parts = Array.isArray(raw)
    ? raw.map((v) => String(v ?? '').trim())
    : String(raw ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!parts.length || parts.length > 24) {
    throw new GameError('defi_input', 'Provide between 1 and 24 epoch IDs.');
  }
  const maxU64 = (1n << 64n) - 1n;
  const ids = parts.map((p) => parseUintStrict(p, 'epochId', maxU64));
  for (let i = 1; i < ids.length; i++) {
    if (ids[i] <= ids[i - 1]) {
      throw new GameError('defi_input', 'Epoch IDs must be unique and in ascending order.');
    }
  }
  return ids;
}

export async function preparePublicDefiAction(
  actionId: string,
  body: Record<string, unknown>,
  deps: {
    env?: NodeJS.ProcessEnv;
    readFile?: (p: string) => Buffer;
    publicClient?: DefiPublicClient;
    nowSec?: () => number;
  } = {},
) {
  const env = deps.env ?? process.env;
  const readFile = deps.readFile ?? fs.readFileSync;
  const rpcUrl = (env.MARKET_V2_RPC_URL || env.CHAIN_RPC_URL || '').trim();
  const merged = readConfiguredManifests(env, readFile);
  if (!rpcUrl || !merged || !merged.shaVerified || !merged.governanceSafe || merged.chainId == null || !SUPPORTED_DEFI_CHAIN_IDS.has(merged.chainId)) {
    throw new GameError('defi_unavailable', 'Market V2 deployment is dormant or unverified.');
  }

  const omrEntry = merged.entries.find((e) => e.artifact === 'OmertaRestrictedOMRV2');
  const stakingEntry = merged.entries.find((e) => e.artifact === 'OmertaEthStakingV2');
  if (!omrEntry || !stakingEntry || !omrEntry.runtimeHash || !stakingEntry.runtimeHash) {
    throw new GameError('defi_unavailable', 'Verified OMR token and ETH staking contracts are not published.');
  }

  const supportedActions = new Set([
    'staking.register',
    'staking.approve',
    'staking.stake',
    'staking.withdraw',
    'staking.claim',
    'staking.relock',
    'staking.finalize',
  ]);
  if (!supportedActions.has(actionId)) {
    throw new GameError('defi_action_unknown', 'Unsupported Capital Desk action.');
  }

  const rawAddress = String(body?.address ?? '').trim();
  if (!isAddress(rawAddress)) {
    throw new GameError('defi_wallet_required', 'Connect a valid EVM wallet address before preparing a transaction.');
  }
  const walletAddr = getAddress(rawAddress);

  const rawConf = env.CHAIN_CONFIRMATIONS;
  const confirmations = Number(rawConf == null || String(rawConf).trim() === '' ? 5 : rawConf);
  if (!Number.isSafeInteger(confirmations) || confirmations < 1 || confirmations > 100) {
    throw new GameError('defi_unavailable', 'Invalid CHAIN_CONFIRMATIONS configuration.');
  }
  if (!deps.publicClient) {
    let endpoint: URL;
    try { endpoint = new URL(rpcUrl); } catch {
      throw new GameError('defi_unavailable', 'Market V2 RPC endpoint is malformed.');
    }
    if (endpoint.protocol !== 'https:' && !(env.NODE_ENV !== 'production' && endpoint.protocol === 'http:'
      && ['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname))) {
      throw new GameError('defi_unavailable', 'Market V2 RPC endpoint must use HTTPS.');
    }
  }

  const client: DefiPublicClient = deps.publicClient ?? (createPublicClient({
    transport: http(rpcUrl, { timeout: 8000, retryCount: 0 }),
    cacheTime: 0,
  }) as unknown as DefiPublicClient);

  const isRpcTransportError = (err: unknown) => {
    const e = err as { name?: string; message?: string; shortMessage?: string; cause?: { name?: string; message?: string } } | null;
    const text = `${e?.name || ''} ${e?.message || ''} ${e?.shortMessage || ''} ${e?.cause?.name || ''} ${e?.cause?.message || ''}`;
    return /HttpRequestError|TimeoutError|WebSocketRequestError|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|fetch failed|network|socket hang up|rpc/i.test(text);
  };
  const defiRpc = async <T>(work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (err) {
      if (err instanceof GameError) throw err;
      throw new GameError('defi_unavailable', 'Live Market V2 RPC is temporarily unavailable; try again shortly.');
    }
  };

  const rpcChainId = Number(await defiRpc(() => client.getChainId()));
  if (rpcChainId !== merged.chainId) {
    throw new GameError('defi_unavailable', `RPC chain ID (${rpcChainId}) does not match configured chain (${merged.chainId}).`);
  }

  const head = await defiRpc(() => client.getBlock({ blockTag: 'latest' }));
  if (head.number == null || BigInt(head.number) < BigInt(confirmations)) {
    throw new GameError('defi_unavailable', 'Unable to pin a confirmed chain snapshot block.');
  }
  const confirmedNumber = BigInt(head.number) - BigInt(confirmations);
  const block = await defiRpc(() => client.getBlock({ blockNumber: confirmedNumber }));
  if (block.number !== confirmedNumber || !block.hash || !HASH_RE.test(block.hash)) {
    throw new GameError('defi_unavailable', 'Unable to pin a confirmed chain snapshot block.');
  }
  const bn: bigint = block.number;
  const nowSec = BigInt(deps.nowSec ? deps.nowSec() : Math.floor(Date.now() / 1000));
  if (block.timestamp > nowSec + 15n || nowSec - block.timestamp > BigInt(merged.maxSnapshotAgeSeconds)) {
    throw new GameError('defi_stale', 'Chain snapshot is stale; refresh and try again.');
  }

  const rewardsEntry = merged.entries.find((e) => e.artifact === 'OmertaEthRewardsV2');

  // Verify runtime hashes & Safe ownership at the pinned confirmed block before encoding calldata
  for (const pin of [omrEntry, stakingEntry]) {
    const code = await defiRpc(() => client.getCode({ address: pin.address, blockNumber: bn }));
    if (!code || code === '0x' || lower(keccak256(code as `0x${string}`)) !== pin.runtimeHash) {
      throw new GameError('defi_unavailable', `Runtime verification failed for ${pin.artifact}.`);
    }
    const owner = String(await defiRpc(() => client.readContract({
      address: pin.address, abi: GOVERNANCE_PROBE_ABI, functionName: 'owner', blockNumber: bn,
    })));
    if (!isAddress(owner) || lower(owner) !== lower(merged.governanceSafe)) {
      throw new GameError('defi_unavailable', `Governance ownership verification failed for ${pin.artifact}.`);
    }
  }
  if (rewardsEntry) {
    if (!rewardsEntry.runtimeHash) {
      throw new GameError('defi_unavailable', 'Runtime hash missing for OmertaEthRewardsV2.');
    }
    const rewardsCode = await defiRpc(() => client.getCode({ address: rewardsEntry.address, blockNumber: bn }));
    if (!rewardsCode || rewardsCode === '0x' || lower(keccak256(rewardsCode as `0x${string}`)) !== rewardsEntry.runtimeHash) {
      throw new GameError('defi_unavailable', 'Runtime verification failed for OmertaEthRewardsV2.');
    }
  }

  // Parity with src/ethstaking.ts: verify OMR policySealed, vault operator status & role===2,
  // and full vault <-> token <-> governanceSafe <-> distributor cross-bindings before preparing calldata.
  const [
    policySealedRaw,
    vaultIsOpRaw,
    vaultOpRoleRaw,
    vaultOmrRaw,
    vaultGovSafeRaw,
    vaultDistributorRaw,
  ] = await defiRpc(() => Promise.all([
    client.readContract({ address: omrEntry.address, abi: TOKEN_ABI, functionName: 'policySealed', blockNumber: bn }),
    client.readContract({ address: omrEntry.address, abi: TOKEN_ABI, functionName: 'isOperator', args: [stakingEntry.address], blockNumber: bn }),
    client.readContract({ address: omrEntry.address, abi: TOKEN_ABI, functionName: 'operatorRole', args: [stakingEntry.address], blockNumber: bn }),
    client.readContract({ address: stakingEntry.address, abi: ETH_STAKING_ABI, functionName: 'omr', blockNumber: bn }),
    client.readContract({ address: stakingEntry.address, abi: ETH_STAKING_ABI, functionName: 'governanceSafe', blockNumber: bn }),
    client.readContract({ address: stakingEntry.address, abi: ETH_STAKING_ABI, functionName: 'distributor', blockNumber: bn }),
  ]));
  const vaultDistributor = String(vaultDistributorRaw || '');
  if (
    policySealedRaw !== true
    || vaultIsOpRaw !== true
    || Number(vaultOpRoleRaw) !== 2
    || !isAddress(String(vaultOmrRaw || '')) || lower(vaultOmrRaw) !== lower(omrEntry.address)
    || !isAddress(String(vaultGovSafeRaw || '')) || lower(vaultGovSafeRaw) !== lower(merged.governanceSafe)
    || !isAddress(vaultDistributor) || lower(vaultDistributor) === ZERO_ADDR
    || (rewardsEntry && lower(vaultDistributor) !== lower(rewardsEntry.address))
  ) {
    throw new GameError('defi_unavailable', 'Market V2 staking policy or contract cross-binding verification failed.');
  }
  const distributorVault = String(await defiRpc(() => client.readContract({
    address: getAddress(vaultDistributor), abi: ETH_REWARDS_READ_ABI, functionName: 'rewardVault', blockNumber: bn,
  })));
  if (!isAddress(distributorVault) || lower(distributorVault) !== lower(stakingEntry.address)) {
    throw new GameError('defi_unavailable', 'ETH rewards distributor rewardVault binding verification failed.');
  }

  const [active, paused, balanceRaw, allowanceRaw, isRecipRaw, operatorRoleRaw, holderHashRaw, userCode] = await defiRpc(() => Promise.all([
    client.readContract({ address: stakingEntry.address, abi: ETH_STAKING_ABI, functionName: 'active', blockNumber: bn }),
    client.readContract({ address: stakingEntry.address, abi: ETH_STAKING_ABI, functionName: 'paused', blockNumber: bn }),
    client.readContract({ address: omrEntry.address, abi: TOKEN_ABI, functionName: 'balanceOf', args: [walletAddr], blockNumber: bn }),
    client.readContract({ address: omrEntry.address, abi: TOKEN_ABI, functionName: 'allowance', args: [walletAddr, stakingEntry.address], blockNumber: bn }),
    client.readContract({ address: omrEntry.address, abi: TOKEN_ABI, functionName: 'isRecipient', args: [walletAddr], blockNumber: bn }),
    client.readContract({ address: omrEntry.address, abi: TOKEN_ABI, functionName: 'operatorRole', args: [walletAddr], blockNumber: bn }),
    client.readContract({ address: omrEntry.address, abi: TOKEN_ABI, functionName: 'contractHolderRuntimeHash', args: [walletAddr], blockNumber: bn }),
    client.getCode({ address: walletAddr, blockNumber: bn }),
  ]));

  const isActive = Boolean(active);
  const isPaused = Boolean(paused);
  // OmertaEthStakingV2.currentEpoch() reverts Inactive() when active == false; gate on isActive
  // so pre-activation prepare requests reach the 400 defi_paused check instead of 503 defi_unavailable.
  const currentEpoch = isActive
    ? BigInt(String(await defiRpc(() => client.readContract({
      address: stakingEntry.address, abi: ETH_STAKING_ABI, functionName: 'currentEpoch', blockNumber: bn,
    })) || 0n))
    : 0n;
  const balance = BigInt(String(balanceRaw || 0n));
  const allowance = BigInt(String(allowanceRaw || 0n));
  const isRecipient = Boolean(isRecipRaw);
  const isCleanEoa = isCleanEoaCode(userCode);
  const eligible = Number(operatorRoleRaw) === 0
    && lower(holderHashRaw) === ZERO_HASH
    && (!merged.governanceSafe || lower(walletAddr) !== lower(merged.governanceSafe))
    && lower(walletAddr) !== lower(vaultDistributor)
    && (!rewardsEntry || lower(walletAddr) !== lower(rewardsEntry.address));

  let to: `0x${string}` = stakingEntry.address;
  let abi: readonly unknown[] = ETH_STAKING_ABI;
  let functionName = '';
  let args: readonly unknown[] = [];
  let label = '';
  let summary = '';

  if (actionId === 'staking.register') {
    if (!isActive || isPaused) throw new GameError('defi_paused', 'Staking registration is currently paused.');
    if (!eligible) throw new GameError('defi_wallet', 'This wallet is not eligible for ETH staking.');
    if (isRecipient) throw new GameError('defi_wallet', 'This wallet is already registered for OMR.');
    if (!isCleanEoa) throw new GameError('defi_wallet', 'Only undelegated EOAs can self-register for OMR.');
    to = omrEntry.address;
    abi = TOKEN_ABI;
    functionName = 'registerWallet';
    args = [walletAddr];
    label = 'Register wallet for OMR';
    summary = 'Register connected EOA with OmertaRestrictedOMRV2';
  } else if (actionId === 'staking.approve') {
    if (!isActive || isPaused) throw new GameError('defi_paused', 'New stakes are currently paused.');
    if (!eligible) throw new GameError('defi_wallet', 'This wallet is not eligible for ETH staking.');
    if (!isRecipient) throw new GameError('defi_wallet', 'Register your wallet for OMR first.');
    if (!isCleanEoa) throw new GameError('defi_wallet', 'EIP-7702 delegated or contract wallets cannot open new stakes.');
    const amountWei = parseOmrAmountStrict(body.amountOmr);
    if (amountWei < MIN_STAKE_WEI) throw new GameError('defi_input', 'Minimum stake is 1 OMR.');
    if (amountWei > balance) throw new GameError('defi_balance', 'Wallet does not hold that much OMR.');
    to = omrEntry.address;
    abi = TOKEN_ABI;
    functionName = 'approve';
    args = [stakingEntry.address, amountWei];
    label = 'Approve OMR';
    summary = `Approve ${body.amountOmr} OMR for OmertaEthStakingV2`;
  } else if (actionId === 'staking.stake') {
    if (!isActive || isPaused) throw new GameError('defi_paused', 'New stakes are currently paused.');
    if (!eligible) throw new GameError('defi_wallet', 'This wallet is not eligible for ETH staking.');
    if (!isRecipient) throw new GameError('defi_wallet', 'Register your wallet for OMR first.');
    if (!isCleanEoa) throw new GameError('defi_wallet', 'EIP-7702 delegated or contract wallets cannot open new stakes.');
    const amountWei = parseOmrAmountStrict(body.amountOmr);
    if (amountWei < MIN_STAKE_WEI) throw new GameError('defi_input', 'Minimum stake is 1 OMR.');
    if (amountWei > balance) throw new GameError('defi_balance', 'Wallet does not hold that much OMR.');
    if (amountWei > allowance) throw new GameError('defi_approval', 'Approve this OMR amount first and wait for confirmation.');
    functionName = 'stake';
    args = [amountWei];
    label = 'Stake OMR (30-day lock)';
    summary = `Stake ${body.amountOmr} OMR in OmertaEthStakingV2`;
  } else if (actionId === 'staking.withdraw') {
    const lockId = parseUintStrict(body.lockId, 'lockId');
    const lockCount = BigInt(String(await defiRpc(() => client.readContract({
      address: stakingEntry.address, abi: ETH_STAKING_ABI, functionName: 'lockCount', args: [walletAddr], blockNumber: bn,
    }))));
    if (lockId >= lockCount) throw new GameError('defi_position', 'That lock ID does not belong to this wallet.');
    const pos = await defiRpc(() => client.readContract({
      address: stakingEntry.address, abi: ETH_STAKING_ABI, functionName: 'lockPosition', args: [walletAddr, lockId], blockNumber: bn,
    })) as Record<string, unknown>;
    const principal = BigInt(String(pos.amount ?? (pos as unknown as unknown[])[0] ?? 0n));
    const unlocksAt = BigInt(String(pos.unlocksAt ?? (pos as unknown as unknown[])[2] ?? 0n));
    if (principal <= 0n) throw new GameError('defi_balance', 'That lock position has no remaining principal.');
    if (block.timestamp < unlocksAt) throw new GameError('defi_locked', 'That deposit has not reached its 30-day maturity date.');
    const amountWei = body.amountOmr != null && String(body.amountOmr).trim() !== ''
      ? parseOmrAmountStrict(body.amountOmr)
      : principal;
    if (amountWei > principal) throw new GameError('defi_balance', 'Requested withdrawal exceeds lock principal.');
    functionName = 'withdraw';
    args = [lockId, amountWei, walletAddr];
    label = 'Withdraw matured lock';
    summary = `Withdraw matured principal from lock #${lockId}`;
  } else if (actionId === 'staking.relock') {
    if (!isActive || isPaused) throw new GameError('defi_paused', 'Relocking is paused while new deposits are paused.');
    if (!eligible) throw new GameError('defi_wallet', 'This wallet is not eligible for ETH staking.');
    if (!isRecipient) throw new GameError('defi_wallet', 'Register your wallet for OMR first.');
    if (!isCleanEoa) throw new GameError('defi_wallet', 'EIP-7702 delegated or contract wallets cannot open new lock positions.');
    const lockId = parseUintStrict(body.lockId, 'lockId');
    const lockCount = BigInt(String(await defiRpc(() => client.readContract({
      address: stakingEntry.address, abi: ETH_STAKING_ABI, functionName: 'lockCount', args: [walletAddr], blockNumber: bn,
    }))));
    if (lockId >= lockCount) throw new GameError('defi_position', 'That lock ID does not belong to this wallet.');
    const pos = await defiRpc(() => client.readContract({
      address: stakingEntry.address, abi: ETH_STAKING_ABI, functionName: 'lockPosition', args: [walletAddr, lockId], blockNumber: bn,
    })) as Record<string, unknown>;
    const principal = BigInt(String(pos.amount ?? (pos as unknown as unknown[])[0] ?? 0n));
    const unlocksAt = BigInt(String(pos.unlocksAt ?? (pos as unknown as unknown[])[2] ?? 0n));
    if (principal <= 0n) throw new GameError('defi_balance', 'That lock position has no remaining principal.');
    if (block.timestamp < unlocksAt) throw new GameError('defi_locked', 'That deposit has not reached its 30-day maturity date.');
    const amountWei = body.amountOmr != null && String(body.amountOmr).trim() !== ''
      ? parseOmrAmountStrict(body.amountOmr)
      : principal;
    if (amountWei < MIN_STAKE_WEI && amountWei !== principal) {
      throw new GameError('defi_input', 'Minimum partial relock is 1 OMR.');
    }
    if (amountWei > principal) throw new GameError('defi_balance', 'Requested relock exceeds lock principal.');
    functionName = 'relock';
    args = [lockId, amountWei];
    label = 'Relock matured principal';
    summary = `Relock matured principal from lock #${lockId} for 30 days`;
  } else if (actionId === 'staking.claim') {
    const epochIds = parseEpochIdsStrict(body.epochIds);
    let totalClaimable = 0n;
    for (const epId of epochIds) {
      if (epId >= currentEpoch) throw new GameError('defi_epochs', 'Reward epoch has not closed yet.');
      const ep = await defiRpc(() => client.readContract({
        address: stakingEntry.address, abi: ETH_STAKING_ABI, functionName: 'epoch', args: [epId], blockNumber: bn,
      })) as Record<string, unknown>;
      const finalized = Boolean(ep.finalized ?? (ep as unknown as unknown[])[2]);
      const alreadyClaimed = Boolean(await defiRpc(() => client.readContract({
        address: stakingEntry.address, abi: ETH_STAKING_ABI, functionName: 'claimed', args: [epId, walletAddr], blockNumber: bn,
      })));
      if (!finalized || alreadyClaimed) throw new GameError('defi_epochs', 'A selected epoch is not finalized or was already claimed.');
      const amt = BigInt(String(await defiRpc(() => client.readContract({
        address: stakingEntry.address, abi: ETH_STAKING_ABI, functionName: 'claimable', args: [walletAddr, epId], blockNumber: bn,
      }))));
      totalClaimable += amt;
    }
    if (totalClaimable <= 0n) throw new GameError('defi_epochs', 'No claimable ETH rewards in the selected epochs.');
    functionName = 'claim';
    args = [epochIds, walletAddr];
    label = 'Claim native ETH rewards';
    summary = `Claim native ETH rewards for epoch(s) ${epochIds.join(', ')}`;
  } else if (actionId === 'staking.finalize') {
    if (!isActive) throw new GameError('defi_paused', 'Staking contract is not active yet.');
    const epochId = parseUintStrict(body.epochId, 'epochId', (1n << 64n) - 1n);
    if (epochId >= currentEpoch) throw new GameError('defi_epochs', 'Epoch has not closed yet.');
    const ep = await defiRpc(() => client.readContract({
      address: stakingEntry.address, abi: ETH_STAKING_ABI, functionName: 'epoch', args: [epochId], blockNumber: bn,
    })) as Record<string, unknown>;
    if (ep.finalized ?? (ep as unknown as unknown[])[2]) {
      throw new GameError('defi_epochs', 'That epoch is already finalized.');
    }
    functionName = 'finalizeEpoch';
    args = [epochId];
    label = 'Finalize closed epoch';
    summary = `Finalize closed ETH reward epoch #${epochId}`;
  }

  try {
    await client.simulateContract({
      address: to,
      abi,
      functionName,
      args,
      account: walletAddr,
      blockNumber: bn,
    });
  } catch (err) {
    if (err instanceof GameError) throw err;
    if (isRpcTransportError(err)) {
      throw new GameError('defi_unavailable', 'Live Market V2 RPC is temporarily unavailable; try again shortly.');
    }
    throw new GameError('defi_simulation_failed', 'Transaction simulation reverted at the verified snapshot.');
  }

  // Re-verify chainId & canonical block hash after simulation to prevent preparing across a reorg
  const [postChainId, recheck] = await defiRpc(() => Promise.all([
    client.getChainId(),
    client.getBlock({ blockNumber: bn }),
  ]));
  if (Number(postChainId) !== merged.chainId || lower(recheck.hash) !== lower(block.hash)) {
    throw new GameError('defi_reorg', 'Chain reorganized during transaction simulation; prepare again.');
  }

  const data = encodeFunctionData({ abi, functionName, args });
  const validUntil = new Date(Number(block.timestamp + BigInt(merged.maxSnapshotAgeSeconds)) * 1000).toISOString();

  return {
    action: {
      id: actionId,
      kind: 'wallet_transaction',
      label,
      enabled: true,
      blockedBy: [],
      tx: {
        chainId: merged.chainId,
        to,
        data,
        value: '0x0',
        functionName,
        summary,
        snapshotBlockNumber: block.number.toString(),
        validUntil,
      },
    },
  };
}

type PublicRateLimiter = (opts: { ip: string }) => Promise<{ retryAfter?: number } | null>;

export function register(app: FastifyInstance, deps: { pool: DbPool; checkPublicRateLimit?: PublicRateLimiter }) {
  const { pool, checkPublicRateLimit } = deps;

  async function enforcePublicPostLimit(req: FastifyRequest, reply: FastifyReply) {
    if (!checkPublicRateLimit) return null;
    const ip = (req as FastifyRequest & { clientIp?: string }).clientIp || req.ip || 'unknown';
    const limited = await checkPublicRateLimit({ ip });
    if (limited) {
      return reply.code(429).header('retry-after', limited.retryAfter ?? 1).send({ error: 'rate_limited', retryAfter: limited.retryAfter ?? 1 });
    }
    return null;
  }

  app.get('/v1/defi', async (req, reply) => {
    reply.header('cache-control', 'no-store');
    const query = (req.query || {}) as Record<string, string | undefined>;
    const addr = typeof query.address === 'string' && isAddress(query.address) ? getAddress(query.address) : null;
    return buildDefiSnapshot(pool, { address: addr });
  });

  const wrapDefiHttp = async (
    reply: FastifyReply,
    unavailableCodes: readonly string[],
    fallbackCode: string,
    fallbackMsg: string,
    work: () => Promise<unknown>,
  ) => {
    try {
      return await work();
    } catch (err) {
      if (err instanceof GameError) {
        if (unavailableCodes.includes(err.code)) {
          return reply.code(503).send({ error: err.code, message: err.message });
        }
        throw err;
      }
      return reply.code(503).send({ error: fallbackCode, message: fallbackMsg });
    }
  };

  app.post('/v1/defi/actions/:id/prepare', async (req, reply) => {
    reply.header('cache-control', 'no-store');
    const limited = await enforcePublicPostLimit(req, reply);
    if (limited) return limited;
    const params = (req.params || {}) as Record<string, string | undefined>;
    const body = (req.body || {}) as Record<string, unknown>;
    const id = String(params.id || '').trim();
    return wrapDefiHttp(
      reply,
      ['defi_unavailable', 'defi_stale', 'defi_reorg'],
      'defi_unavailable',
      'Capital Desk verification is temporarily unavailable; try again shortly.',
      () => preparePublicDefiAction(id, body),
    );
  });

  app.get('/v1/swap/quote', async (req, reply) => {
    reply.header('cache-control', 'no-store');
    const query = (req.query || {}) as Record<string, string | undefined>;
    return wrapDefiHttp(
      reply,
      ['swap_unavailable', 'swap_stale', 'swap_reorg'],
      'swap_unavailable',
      'Market V2 swap service is temporarily unavailable; try again shortly.',
      () => quoteSwap({
        side: query.side,
        amount: query.amount,
        slippageBps: query.slippageBps,
        wallet: query.wallet,
      }),
    );
  });

  app.post('/v1/swap/prepare', async (req, reply) => {
    reply.header('cache-control', 'no-store');
    const limited = await enforcePublicPostLimit(req, reply);
    if (limited) return limited;
    const body = (req.body || {}) as Record<string, unknown>;
    return wrapDefiHttp(
      reply,
      ['swap_unavailable', 'swap_stale', 'swap_reorg'],
      'swap_unavailable',
      'Market V2 swap service is temporarily unavailable; try again shortly.',
      () => prepareSwapTransaction({
        action: typeof body.action === 'string' ? body.action : undefined,
        side: typeof body.side === 'string' ? body.side : undefined,
        amount: typeof body.amount === 'string' ? body.amount : undefined,
        slippageBps: typeof body.slippageBps === 'number' || typeof body.slippageBps === 'string' ? body.slippageBps : undefined,
        wallet: typeof body.wallet === 'string' ? body.wallet : undefined,
        deadlineSeconds: typeof body.deadlineSeconds === 'number' ? body.deadlineSeconds : undefined,
      }),
    );
  });
}
