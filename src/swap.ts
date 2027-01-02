// Self-routed ETH <-> OMR swap quote and unsigned transaction builder for OmertaSwapRouterV2.
// Read-only against verified Market V2 manifests and pinned chain snapshots; never holds a signing key.
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import {
  createPublicClient,
  encodeAbiParameters,
  encodeFunctionData,
  getAddress,
  http,
  isAddress,
  keccak256,
  parseAbi,
  parseUnits,
} from 'viem';
import { GameError } from './game.ts';

const SUPPORTED_SWAP_CHAIN_IDS = new Set([1, 4663, 57073]);
const HASH_RE = /^0x[0-9a-f]{64}$/i;
const ZERO_ADDR = '0x0000000000000000000000000000000000000000';
const ZERO_HASH = '0x' + '0'.repeat(64);
const MIN_SQRT_PRICE_LIMIT = 4295128740n; // TickMath.MIN_SQRT_PRICE + 1
const MAX_SQRT_PRICE_LIMIT = 1461446703485210103287273052203988822378723970341n; // TickMath.MAX_SQRT_PRICE - 1
const Q96 = 1n << 96n;
const Q192 = 1n << 192n;
const POOLS_SLOT = 6n; // Uniswap v4 StateLibrary.POOLS_SLOT
const LIQUIDITY_OFFSET = 3n; // Uniswap v4 StateLibrary.LIQUIDITY_OFFSET
const DEFAULT_SLIPPAGE_BPS = 100;
const MIN_SLIPPAGE_BPS = 10;
const MAX_SLIPPAGE_BPS = 1000;
const DEFAULT_DEADLINE_SECONDS = 300;
const BASE_PLUS_REWARDS_BPS = 400n;
const MAX_SELL_SURGE_BPS = 50n;

const TOKEN_ABI = parseAbi([
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address,address) view returns (uint256)',
  'function decimals() view returns (uint8)',
  'function isRecipient(address) view returns (bool)',
  'function isOperator(address) view returns (bool)',
  'function operatorRole(address) view returns (uint8)',
  'function contractHolderRuntimeHash(address) view returns (bytes32)',
  'function policySealed() view returns (bool)',
  'function settlementManager() view returns (address)',
  'function currentTradeFeeBps() view returns (uint16)',
  'function approvedSmartWalletCodehash(bytes32) view returns (bool)',
  'function smartWalletCodehashFrozen(bytes32) view returns (bool)',
  'function registerWallet(address)',
  'function approve(address,uint256) returns (bool)',
]);

const HOOK_ABI = parseAbi([
  'function poolKey() view returns ((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks))',
  'function initialized() view returns (bool)',
  'function sellPressureTicks() view returns (uint24)',
  'function surgeFullTicks() view returns (uint24)',
]);

const MANAGER_ABI = parseAbi([
  'function extsload(bytes32 slot) view returns (bytes32)',
  'function TRADE_FEE_BPS() view returns (uint16)',
]);

const STAKING_VAULT_BUY_ABI = parseAbi([
  'function active() view returns (bool)',
  'function paused() view returns (bool)',
  'function swapRouter() view returns (address)',
  'function owner() view returns (address)',
  'function governanceSafe() view returns (address)',
  'function distributor() view returns (address)',
]);

const ROUTER_QUOTA_ABI = parseAbi([
  'function sellLimitBps() view returns (uint16)',
  'function stakingVault() view returns (address)',
  'function sellQuota(address) view returns (uint256 holdingsNow, uint256 windowBase, uint256 maxSellable, uint256 soldInWindow, uint256 remainingSellable, uint64 windowResetsAt, uint16 limitBps)',
]);

const SWAP_ROUTER_ABI = [
  {
    type: 'function',
    name: 'swap',
    stateMutability: 'payable',
    inputs: [
      {
        name: 'key',
        type: 'tuple',
        components: [
          { name: 'currency0', type: 'address' },
          { name: 'currency1', type: 'address' },
          { name: 'fee', type: 'uint24' },
          { name: 'tickSpacing', type: 'int24' },
          { name: 'hooks', type: 'address' },
        ],
      },
      {
        name: 'params',
        type: 'tuple',
        components: [
          { name: 'zeroForOne', type: 'bool' },
          { name: 'amountSpecified', type: 'int256' },
          { name: 'sqrtPriceLimitX96', type: 'uint160' },
        ],
      },
      { name: 'minOut', type: 'uint256' },
      { name: 'maxInput', type: 'uint256' },
      { name: 'deadline', type: 'uint64' },
    ],
    outputs: [{ name: 'delta', type: 'int256' }],
  },
  {
    type: 'function',
    name: 'buyAndStake',
    stateMutability: 'payable',
    inputs: [
      {
        name: 'key',
        type: 'tuple',
        components: [
          { name: 'currency0', type: 'address' },
          { name: 'currency1', type: 'address' },
          { name: 'fee', type: 'uint24' },
          { name: 'tickSpacing', type: 'int24' },
          { name: 'hooks', type: 'address' },
        ],
      },
      {
        name: 'params',
        type: 'tuple',
        components: [
          { name: 'zeroForOne', type: 'bool' },
          { name: 'amountSpecified', type: 'int256' },
          { name: 'sqrtPriceLimitX96', type: 'uint160' },
        ],
      },
      { name: 'minOut', type: 'uint256' },
      { name: 'maxInput', type: 'uint256' },
      { name: 'deadline', type: 'uint64' },
    ],
    outputs: [
      { name: 'delta', type: 'int256' },
      { name: 'lockId', type: 'uint256' },
    ],
  },
] as const;

export interface SwapContractEntry {
  address: `0x${string}`;
  artifact: string;
  runtimeHash: `0x${string}`;
}

export interface ResolvedSwapConfig {
  chainId: number;
  rpcUrl: string;
  confirmations: number;
  maxSnapshotAgeSeconds: number;
  governanceSafe: `0x${string}` | null;
  omr: SwapContractEntry;
  poolManager: SwapContractEntry;
  hook: SwapContractEntry;
  router: SwapContractEntry;
  ethStaking: SwapContractEntry | null;
  ethRewards: SwapContractEntry | null;
}

export interface SwapPoolKey {
  currency0: `0x${string}`;
  currency1: `0x${string}`;
  fee: number;
  tickSpacing: number;
  hooks: `0x${string}`;
}

export interface SwapPublicClient {
  getChainId: () => Promise<number | bigint>;
  getBlock: (args: { blockTag?: 'latest'; blockNumber?: bigint }) => Promise<{ number: bigint | null; hash: string | null; timestamp: bigint }>;
  getCode: (args: { address: `0x${string}`; blockNumber?: bigint }) => Promise<string | undefined>;
  getBalance: (args: { address: `0x${string}`; blockNumber?: bigint }) => Promise<bigint>;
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

export interface SwapDeps {
  env?: NodeJS.ProcessEnv;
  readFile?: (filePath: string) => Buffer;
  publicClient?: SwapPublicClient;
  nowSec?: () => number;
}

interface SellQuotaSnapshot {
  holdingsNowWei: bigint;
  windowBaseWei: bigint;
  maxSellableWei: bigint;
  soldInWindowWei: bigint;
  remainingSellableWei: bigint;
  windowResetsAt: number;
  limitBps: number;
}
interface RawManifest {
  chainId?: number;
  governanceSafe?: string;
  gas?: { maxSnapshotAgeSeconds?: number };
  contracts?: Record<string, { address?: string; artifact?: string; runtimeHash?: string }>;
}

const lower = (v: unknown) => String(v || '').toLowerCase();
const isEip7702Code = (code: string | undefined) => /^0xef0100[0-9a-f]{40}$/i.test(String(code || ''));
const isCleanEoaCode = (code: string | undefined) => !code || code === '0x';

function fail(code: string, message: string): never {
  throw new GameError(code, message);
}

function readVerifiedManifest(
  manifestPath: string | undefined,
  expectedSha: string | undefined,
  readFile: (p: string) => Buffer,
): RawManifest | null {
  if (!manifestPath || !manifestPath.trim()) return null;
  if (!expectedSha || !/^[0-9a-f]{64}$/i.test(expectedSha.trim())) return null;
  let bytes: Buffer;
  try {
    bytes = readFile(manifestPath.trim());
  } catch {
    return null;
  }
  const actual = createHash('sha256').update(bytes).digest('hex');
  if (actual !== expectedSha.trim().toLowerCase()) return null;
  try {
    const parsed = JSON.parse(bytes.toString('utf8')) as RawManifest;
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export function resolveSwapConfig(deps: Pick<SwapDeps, 'env' | 'readFile'> = {}): ResolvedSwapConfig | null {
  const env = deps.env ?? process.env;
  const readFile = deps.readFile ?? fs.readFileSync;
  const core = readVerifiedManifest(env.MARKET_V2_MANIFEST_PATH, env.MARKET_V2_MANIFEST_SHA256, readFile);
  const eth = readVerifiedManifest(env.ETH_REWARDS_MANIFEST_PATH, env.ETH_REWARDS_MANIFEST_SHA256, readFile);
  const manifests = [core, eth].filter((m): m is RawManifest => m !== null);
  if (!manifests.length) return null;

  const SWAP_SINGLETON_ARTIFACTS = new Set([
    'OmertaRestrictedOMRV2',
    'OmertaPoolManagerV2',
    'OmertaHookV2',
    'OmertaSwapRouterV2',
    'OmertaEthStakingV2',
    'OmertaEthRewardsV2',
  ]);
  const merged: SwapContractEntry[] = [];
  let chainId: number | null = null;
  let governanceSafe: `0x${string}` | null = null;
  let maxSnapshotAgeSeconds = 120;
  for (const m of manifests) {
    if (Number.isSafeInteger(m.chainId)) {
      if (chainId != null && chainId !== Number(m.chainId)) return null;
      chainId = Number(m.chainId);
    }
    if (m.governanceSafe && isAddress(m.governanceSafe)) {
      const safeAddr = getAddress(m.governanceSafe);
      if (governanceSafe && lower(governanceSafe) !== lower(safeAddr)) return null;
      governanceSafe = safeAddr;
    }
    if (Number.isSafeInteger(m.gas?.maxSnapshotAgeSeconds) && Number(m.gas?.maxSnapshotAgeSeconds) > 0) {
      maxSnapshotAgeSeconds = Math.min(maxSnapshotAgeSeconds, Number(m.gas!.maxSnapshotAgeSeconds));
    }
    for (const entry of Object.values(m.contracts || {})) {
      if (!entry?.address || !entry?.artifact || !entry?.runtimeHash) continue;
      if (!SWAP_SINGLETON_ARTIFACTS.has(entry.artifact)) continue;
      if (!isAddress(entry.address) || !HASH_RE.test(entry.runtimeHash) || lower(entry.runtimeHash) === ZERO_HASH) continue;
      const addr = getAddress(entry.address);
      const existing = merged.find((x) => x.artifact === entry.artifact);
      if (existing) {
        if (lower(existing.address) !== lower(addr) || lower(existing.runtimeHash) !== lower(entry.runtimeHash)) return null;
      } else {
        merged.push({ address: addr, artifact: entry.artifact, runtimeHash: lower(entry.runtimeHash) as `0x${string}` });
      }
    }
  }
  if (chainId == null || !SUPPORTED_SWAP_CHAIN_IDS.has(chainId)) return null;

  const byArtifact = (artifact: string) => merged.find((c) => c.artifact === artifact) ?? null;
  let omr = byArtifact('OmertaRestrictedOMRV2');
  if (!omr && env.OMR_GAME_TOKEN_ADDRESS && env.OMR_GAME_TOKEN_RUNTIME_HASH
    && isAddress(env.OMR_GAME_TOKEN_ADDRESS) && HASH_RE.test(env.OMR_GAME_TOKEN_RUNTIME_HASH)) {
    omr = {
      address: getAddress(env.OMR_GAME_TOKEN_ADDRESS),
      artifact: 'OmertaRestrictedOMRV2',
      runtimeHash: lower(env.OMR_GAME_TOKEN_RUNTIME_HASH) as `0x${string}`,
    };
  }
  const poolManager = byArtifact('OmertaPoolManagerV2');
  const hook = byArtifact('OmertaHookV2');
  const router = byArtifact('OmertaSwapRouterV2');
  const ethStaking = byArtifact('OmertaEthStakingV2');
  const ethRewards = byArtifact('OmertaEthRewardsV2');
  if (!omr || !poolManager || !hook || !router) return null;

  const rawRpc = (env.MARKET_V2_RPC_URL || env.CHAIN_RPC_URL || '').trim();
  if (!rawRpc) return null;
  let parsedRpc: URL;
  try {
    parsedRpc = new URL(rawRpc);
  } catch {
    return null;
  }
  if (parsedRpc.protocol !== 'https:' && !(env.NODE_ENV !== 'production' && parsedRpc.protocol === 'http:'
    && ['127.0.0.1', 'localhost', '[::1]'].includes(parsedRpc.hostname))) {
    return null;
  }

  const rawConf = env.CHAIN_CONFIRMATIONS;
  const confirmations = Number(rawConf == null || String(rawConf).trim() === '' ? 1 : rawConf);
  if (!Number.isSafeInteger(confirmations) || confirmations < 0 || confirmations > 100) return null;

  return {
    chainId,
    rpcUrl: parsedRpc.href,
    confirmations,
    maxSnapshotAgeSeconds,
    governanceSafe,
    omr,
    poolManager,
    hook,
    router,
    ethStaking,
    ethRewards,
  };
}

export function poolIdOf(key: SwapPoolKey): `0x${string}` {
  return keccak256(encodeAbiParameters(
    [
      { type: 'address' },
      { type: 'address' },
      { type: 'uint24' },
      { type: 'int24' },
      { type: 'address' },
    ],
    [key.currency0, key.currency1, key.fee, key.tickSpacing, key.hooks],
  ));
}

export function decodeSlot0(word: string): { sqrtPriceX96: bigint; tick: number } {
  const value = BigInt(word);
  const sqrtPriceX96 = value & ((1n << 160n) - 1n);
  const rawTick = Number((value >> 160n) & 0xffffffn);
  const tick = rawTick >= 0x800000 ? rawTick - 0x1000000 : rawTick;
  return { sqrtPriceX96, tick };
}

function parseAmountWei(raw: unknown, label: string): bigint {
  const text = String(raw ?? '').trim();
  if (!/^(?:0|[1-9]\d*)(?:\.\d{1,18})?$/.test(text) || text.length > 98) {
    fail('swap_input', `Enter a positive ${label} amount with at most 18 decimals.`);
  }
  const wei = parseUnits(text, 18);
  if (wei <= 0n || wei >= (1n << 127n)) {
    fail('swap_input', `${label} amount must be positive and within pool bounds.`);
  }
  return wei;
}

function parseSlippageBps(raw: unknown): number {
  if (raw === undefined || raw === null || String(raw).trim() === '') return DEFAULT_SLIPPAGE_BPS;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < MIN_SLIPPAGE_BPS || n > MAX_SLIPPAGE_BPS) {
    fail('swap_input', `Slippage must be an integer between ${MIN_SLIPPAGE_BPS} and ${MAX_SLIPPAGE_BPS} bps.`);
  }
  return n;
}

/**
 * Constant-liquidity v4 single-range swap estimate (conservative lower bound on output).
 * Trade fees (50..400 bps) are collected strictly in native ETH on BOTH buys and sells:
 * Exact-input ETH -> OMR (zeroForOne=true):
 *   u = amountInWei * protocolFeeBps
 *   protocolFeeEth = floor(u * 7 / 80_000) + floor(u / 80_000)
 *   poolInEth = amountInWei - protocolFeeEth
 *   dx_net = poolInEth * (1e6 - lpFeePpm) / 1e6
 *   nextSqrt = floor(L * Q96 * sqrtP / (L * Q96 + dx_net * sqrtP))
 *   expectedOut1 = rawOut1 = floor(L * (sqrtP - nextSqrt) / Q96)  (0 OMR trade fee)
 * Exact-input OMR -> ETH (zeroForOne=false):
 *   dy_net = dy * (1e6 - lpFeePpm) / 1e6
 *   nextSqrt = sqrtP + floor(dy_net * Q96 / L)
 *   rawOut0 = floor(L * Q96 * (nextSqrt - sqrtP) / (sqrtP * nextSqrt))
 *   u = rawOut0 * protocolFeeBps
 *   protocolFeeEth = floor(u * 7 / 80_000) + floor(u / 80_000) + floor(rawOut0 * surgeBps / 10_000)
 *   netOut0 = rawOut0 - protocolFeeEth
 */
export function estimateExactInputSwap(params: {
  side: 'buy' | 'sell';
  amountInWei: bigint;
  sqrtPriceX96: bigint;
  liquidity: bigint;
  lpFeePpm: number;
  protocolFeeBps: bigint;
  surgeBps: bigint;
  slippageBps: number;
}) {
  const { side, amountInWei, sqrtPriceX96, liquidity, lpFeePpm, protocolFeeBps, surgeBps, slippageBps } = params;
  if (sqrtPriceX96 <= 0n || liquidity <= 0n) {
    fail('swap_no_liquidity', 'The canonical ETH/OMR pool has no active liquidity.');
  }

  let rawOutWei = 0n;
  let totalFeeWei = 0n;
  let expectedOutWei = 0n;
  let nextSqrtPriceX96 = sqrtPriceX96;

  if (side === 'buy') {
    const u = amountInWei * protocolFeeBps;
    totalFeeWei = (u * 7n) / 80_000n + u / 80_000n;
    const poolInEth = amountInWei > totalFeeWei ? amountInWei - totalFeeWei : 0n;
    const effectiveIn = (poolInEth * BigInt(1_000_000 - lpFeePpm)) / 1_000_000n;
    if (effectiveIn <= 0n) fail('swap_input', 'Input amount is too small after ETH trade and LP fees.');
    const lq = liquidity * Q96;
    const denom = lq + effectiveIn * sqrtPriceX96;
    nextSqrtPriceX96 = (lq * sqrtPriceX96) / denom;
    if (nextSqrtPriceX96 < MIN_SQRT_PRICE_LIMIT) nextSqrtPriceX96 = MIN_SQRT_PRICE_LIMIT;
    rawOutWei = (liquidity * (sqrtPriceX96 - nextSqrtPriceX96)) / Q96;
    if (rawOutWei <= 0n) fail('swap_insufficient_output', 'Swap output rounds to zero for this size.');
    expectedOutWei = rawOutWei;
  } else {
    const effectiveIn = (amountInWei * BigInt(1_000_000 - lpFeePpm)) / 1_000_000n;
    if (effectiveIn <= 0n) fail('swap_input', 'Input amount is too small after LP fee.');
    const deltaSqrt = (effectiveIn * Q96) / liquidity;
    nextSqrtPriceX96 = sqrtPriceX96 + deltaSqrt;
    if (nextSqrtPriceX96 > MAX_SQRT_PRICE_LIMIT) nextSqrtPriceX96 = MAX_SQRT_PRICE_LIMIT;
    rawOutWei = (liquidity * Q96 * (nextSqrtPriceX96 - sqrtPriceX96)) / (sqrtPriceX96 * nextSqrtPriceX96);
    if (rawOutWei <= 0n) fail('swap_insufficient_output', 'Swap output rounds to zero for this size.');
    const u = rawOutWei * protocolFeeBps;
    const baseAndRewardsFee = (u * 7n) / 80_000n + u / 80_000n;
    const surgeFee = (rawOutWei * surgeBps) / 10_000n;
    totalFeeWei = baseAndRewardsFee + surgeFee;
    expectedOutWei = rawOutWei > totalFeeWei ? rawOutWei - totalFeeWei : 0n;
    if (expectedOutWei <= 0n) fail('swap_insufficient_output', 'Swap output does not cover protocol fees.');
  }

  const minOutWei = (expectedOutWei * BigInt(10_000 - slippageBps)) / 10_000n;
  if (minOutWei <= 0n) fail('swap_insufficient_output', 'Minimum output after slippage is zero.');

  const spotOmrPerEthWei = (sqrtPriceX96 * sqrtPriceX96 * 10n ** 18n) / Q192;
  const execOmrPerEthWei = side === 'buy'
    ? (expectedOutWei * 10n ** 18n) / amountInWei
    : (amountInWei * 10n ** 18n) / expectedOutWei;
  const priceImpactBps = spotOmrPerEthWei > 0n
    ? Number(((spotOmrPerEthWei > execOmrPerEthWei ? spotOmrPerEthWei - execOmrPerEthWei : execOmrPerEthWei - spotOmrPerEthWei) * 10_000n) / spotOmrPerEthWei)
    : 0;

  return {
    rawOutWei,
    feeCurrency: 'ETH' as const,
    protocolFeeWei: totalFeeWei,
    expectedOutWei,
    minOutWei,
    spotOmrPerEthWei,
    executionOmrPerEthWei: execOmrPerEthWei,
    priceImpactBps,
    protocolFeeBps: Number(protocolFeeBps + (side === 'sell' ? surgeBps : 0n)),
    lpFeeBps: Math.round(lpFeePpm / 100),
  };
}

function isSwapRpcTransportError(err: unknown): boolean {
  const e = err as { name?: string; message?: string; shortMessage?: string; cause?: { name?: string; message?: string } } | null;
  const text = `${e?.name || ''} ${e?.message || ''} ${e?.shortMessage || ''} ${e?.cause?.name || ''} ${e?.cause?.message || ''}`;
  return /HttpRequestError|TimeoutError|WebSocketRequestError|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|fetch failed|network|socket hang up|rpc/i.test(text);
}

async function swapRpc<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (err) {
    if (err instanceof GameError) throw err;
    fail('swap_unavailable', 'Market V2 swap RPC is temporarily unavailable; try again shortly.');
  }
}

async function swapSimulate(work: () => Promise<unknown>, revertMessage: string): Promise<void> {
  try {
    await work();
  } catch (err) {
    if (err instanceof GameError) throw err;
    if (isSwapRpcTransportError(err)) {
      fail('swap_unavailable', 'Market V2 swap RPC is temporarily unavailable; try again shortly.');
    }
    fail('swap_simulation_failed', revertMessage);
  }
}

async function readSwapSnapshot(cfg: ResolvedSwapConfig, walletAddress: `0x${string}` | null, deps: SwapDeps) {
  const pub: SwapPublicClient = deps.publicClient ?? (createPublicClient({
    transport: http(cfg.rpcUrl, { retryCount: 0, timeout: 10_000 }),
    cacheTime: 0,
  }) as unknown as SwapPublicClient);

  const chainId = Number(await swapRpc(() => pub.getChainId()));
  if (chainId !== cfg.chainId) fail('swap_unavailable', `RPC chain ID (${chainId}) does not match configured Market V2 chain (${cfg.chainId}).`);

  const head = await swapRpc(() => pub.getBlock({ blockTag: 'latest' }));
  if (head.number == null || !head.hash) fail('swap_unavailable', 'Could not read chain head.');
  const targetNum = head.number > BigInt(cfg.confirmations) ? head.number - BigInt(cfg.confirmations) : head.number;
  const block = targetNum === head.number ? head : await swapRpc(() => pub.getBlock({ blockNumber: targetNum }));
  if (block.number == null || !HASH_RE.test(block.hash || '')) fail('swap_unavailable', 'Snapshot block unavailable.');
  const bn: bigint = block.number;

  const now = BigInt(deps.nowSec ? deps.nowSec() : Math.floor(Date.now() / 1000));
  if (block.timestamp > now + 15n || now - block.timestamp > BigInt(cfg.maxSnapshotAgeSeconds)) {
    fail('swap_stale', 'Chain snapshot is stale; try again shortly.');
  }

  for (const pin of [cfg.omr, cfg.poolManager, cfg.hook, cfg.router]) {
    const code = await swapRpc(() => pub.getCode({ address: pin.address, blockNumber: bn }));
    if (!code || code === '0x' || lower(keccak256(code as `0x${string}`)) !== pin.runtimeHash) {
      fail('swap_unavailable', `Verified runtime check failed for ${pin.artifact}.`);
    }
  }

  const [policySealed, settlementManager, routerIsOp, managerIsOp, hookInitialized, rawPoolKey, tradeFeeBpsRaw, liveFeeBpsRaw, sellLimitBpsRaw] = await swapRpc(() => Promise.all([
    pub.readContract({ address: cfg.omr.address, abi: TOKEN_ABI, functionName: 'policySealed', blockNumber: bn }),
    pub.readContract({ address: cfg.omr.address, abi: TOKEN_ABI, functionName: 'settlementManager', blockNumber: bn }),
    pub.readContract({ address: cfg.omr.address, abi: TOKEN_ABI, functionName: 'isOperator', args: [cfg.router.address], blockNumber: bn }),
    pub.readContract({ address: cfg.omr.address, abi: TOKEN_ABI, functionName: 'isOperator', args: [cfg.poolManager.address], blockNumber: bn }),
    pub.readContract({ address: cfg.hook.address, abi: HOOK_ABI, functionName: 'initialized', blockNumber: bn }),
    pub.readContract({ address: cfg.hook.address, abi: HOOK_ABI, functionName: 'poolKey', blockNumber: bn }),
    pub.readContract({ address: cfg.poolManager.address, abi: MANAGER_ABI, functionName: 'TRADE_FEE_BPS', blockNumber: bn }),
    pub.readContract({ address: cfg.omr.address, abi: TOKEN_ABI, functionName: 'currentTradeFeeBps', blockNumber: bn }).catch(() => null),
    pub.readContract({ address: cfg.router.address, abi: ROUTER_QUOTA_ABI, functionName: 'sellLimitBps', blockNumber: bn }).catch(() => 3300),
  ]));

  if (!policySealed || lower(settlementManager) !== lower(cfg.poolManager.address) || !routerIsOp || !managerIsOp || !hookInitialized) {
    fail('swap_unavailable', 'Market V2 pool is not sealed and initialized for trading yet.');
  }

  const pkObj = rawPoolKey as Record<string, unknown>;
  const poolKey: SwapPoolKey = {
    currency0: getAddress(String(pkObj.currency0 ?? (rawPoolKey as unknown[])[0])),
    currency1: getAddress(String(pkObj.currency1 ?? (rawPoolKey as unknown[])[1])),
    fee: Number(pkObj.fee ?? (rawPoolKey as unknown[])[2]),
    tickSpacing: Number(pkObj.tickSpacing ?? (rawPoolKey as unknown[])[3]),
    hooks: getAddress(String(pkObj.hooks ?? (rawPoolKey as unknown[])[4])),
  };
  if (lower(poolKey.currency0) !== ZERO_ADDR || lower(poolKey.currency1) !== lower(cfg.omr.address)
    || lower(poolKey.hooks) !== lower(cfg.hook.address)) {
    fail('swap_unavailable', 'Canonical pool key mismatch.');
  }

  const poolId = poolIdOf(poolKey);
  const stateSlot = keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'uint256' }], [poolId, POOLS_SLOT]));
  const liquiditySlot = ('0x' + (BigInt(stateSlot) + LIQUIDITY_OFFSET).toString(16).padStart(64, '0')) as `0x${string}`;

  const [slot0Word, liqWord, pressureTicksRaw, surgeFullTicksRaw] = await swapRpc(() => Promise.all([
    pub.readContract({ address: cfg.poolManager.address, abi: MANAGER_ABI, functionName: 'extsload', args: [stateSlot], blockNumber: bn }),
    pub.readContract({ address: cfg.poolManager.address, abi: MANAGER_ABI, functionName: 'extsload', args: [liquiditySlot], blockNumber: bn }),
    pub.readContract({ address: cfg.hook.address, abi: HOOK_ABI, functionName: 'sellPressureTicks', blockNumber: bn }).catch(() => 0),
    pub.readContract({ address: cfg.hook.address, abi: HOOK_ABI, functionName: 'surgeFullTicks', blockNumber: bn }).catch(() => 100),
  ]));

  const { sqrtPriceX96, tick } = decodeSlot0(String(slot0Word));
  const liquidity = BigInt(String(liqWord)) & ((1n << 128n) - 1n);
  const parsedLiveFee = liveFeeBpsRaw != null ? BigInt(Number(liveFeeBpsRaw)) : null;
  const tradeFeeBps = parsedLiveFee != null && parsedLiveFee >= 50n && parsedLiveFee <= 400n
    ? parsedLiveFee
    : BigInt(Number(tradeFeeBpsRaw || BASE_PLUS_REWARDS_BPS));
  const sellLimitBps = BigInt(Math.max(3300, Math.min(10_000, Number(sellLimitBpsRaw || 3300))));
  const pressureTicks = BigInt(Math.max(0, Number(pressureTicksRaw || 0)));
  const surgeFullTicks = BigInt(Math.max(1, Number(surgeFullTicksRaw || 100)));
  const currentSurgeBps = pressureTicks >= surgeFullTicks
    ? MAX_SELL_SURGE_BPS
    : (pressureTicks * MAX_SELL_SURGE_BPS) / surgeFullTicks;

  let wallet: {
    address: `0x${string}`;
    ethBalanceWei: bigint;
    omrBalanceWei: bigint;
    omrAllowanceWei: bigint;
    isRecipient: boolean;
    isCleanEoa: boolean;
    isEip7702: boolean;
    isApprovedSmartWallet: boolean;
    sellQuota: SellQuotaSnapshot | null;
  } | null = null;

  if (walletAddress) {
    const [ethBalanceWei, omrBalanceWei, omrAllowanceWei, isRecipient, userCode, rawQuota] = await swapRpc(() => Promise.all([
      pub.getBalance({ address: walletAddress, blockNumber: bn }),
      pub.readContract({ address: cfg.omr.address, abi: TOKEN_ABI, functionName: 'balanceOf', args: [walletAddress], blockNumber: bn }),
      pub.readContract({ address: cfg.omr.address, abi: TOKEN_ABI, functionName: 'allowance', args: [walletAddress, cfg.router.address], blockNumber: bn }),
      pub.readContract({ address: cfg.omr.address, abi: TOKEN_ABI, functionName: 'isRecipient', args: [walletAddress], blockNumber: bn }),
      pub.getCode({ address: walletAddress, blockNumber: bn }),
      pub.readContract({ address: cfg.router.address, abi: ROUTER_QUOTA_ABI, functionName: 'sellQuota', args: [walletAddress], blockNumber: bn }).catch(() => null),
    ]));
    const cleanEoa = isCleanEoaCode(userCode);
    const eip7702 = isEip7702Code(userCode);
    let isApprovedSmartWallet = false;
    if (!cleanEoa && !eip7702 && userCode && userCode !== '0x') {
      const codehash = keccak256(userCode as `0x${string}`);
      try {
        const [approvedRaw, frozenRaw] = await Promise.all([
          pub.readContract({
            address: cfg.omr.address,
            abi: TOKEN_ABI,
            functionName: 'approvedSmartWalletCodehash',
            args: [codehash],
            blockNumber: block.number,
          }),
          pub.readContract({
            address: cfg.omr.address,
            abi: TOKEN_ABI,
            functionName: 'smartWalletCodehashFrozen',
            args: [codehash],
            blockNumber: block.number,
          }),
        ]);
        isApprovedSmartWallet = Boolean(approvedRaw) && !frozenRaw;
      } catch {
        isApprovedSmartWallet = false;
      }
    }
    let parsedQuota: SellQuotaSnapshot | null = null;
    if (rawQuota && (Array.isArray(rawQuota) || typeof rawQuota === 'object')) {
      const q = rawQuota as Record<string, unknown>;
      const arr = Array.isArray(rawQuota) ? rawQuota : null;
      const getField = (name: string, idx: number) => (arr ? arr[idx] : q[name]);
      if (getField('remainingSellable', 4) !== undefined) {
        parsedQuota = {
          holdingsNowWei: BigInt(String(getField('holdingsNow', 0) ?? 0n)),
          windowBaseWei: BigInt(String(getField('windowBase', 1) ?? 0n)),
          maxSellableWei: BigInt(String(getField('maxSellable', 2) ?? 0n)),
          soldInWindowWei: BigInt(String(getField('soldInWindow', 3) ?? 0n)),
          remainingSellableWei: BigInt(String(getField('remainingSellable', 4) ?? 0n)),
          windowResetsAt: Number(getField('windowResetsAt', 5) ?? 0),
          limitBps: Number(getField('limitBps', 6) ?? Number(sellLimitBps)),
        };
      }
    }
    wallet = {
      address: walletAddress,
      ethBalanceWei: BigInt(ethBalanceWei),
      omrBalanceWei: BigInt(omrBalanceWei as bigint),
      omrAllowanceWei: BigInt(omrAllowanceWei as bigint),
      isRecipient: Boolean(isRecipient),
      isCleanEoa: cleanEoa,
      isEip7702: eip7702,
      isApprovedSmartWallet,
      sellQuota: parsedQuota,
    };
  }

  return {
    pub,
    block: { number: block.number, hash: block.hash!, timestamp: block.timestamp },
    poolKey,
    poolId,
    sqrtPriceX96,
    tick,
    liquidity,
    tradeFeeBps,
    sellLimitBps,
    currentSurgeBps,
    wallet,
  };
}

export async function quoteSwap(
  query: { side?: string; amount?: string; slippageBps?: string | number; wallet?: string },
  deps: SwapDeps = {},
) {
  const cfg = resolveSwapConfig(deps);
  if (!cfg) {
    return {
      available: false,
      reason: 'Market V2 swap router is dormant in this deployment.',
    };
  }
  const side = query.side === 'sell' ? 'sell' : query.side === 'buy' ? 'buy' : null;
  if (!side) fail('swap_input', 'Specify side="buy" (ETH -> OMR) or side="sell" (OMR -> ETH).');
  const amountInWei = parseAmountWei(query.amount, side === 'buy' ? 'ETH' : 'OMR');
  const slippageBps = parseSlippageBps(query.slippageBps);
  const walletAddr = query.wallet && String(query.wallet).trim()
    ? (isAddress(String(query.wallet).trim()) ? getAddress(String(query.wallet).trim()) : fail('swap_input', 'Invalid wallet address.'))
    : null;

  const snap = await readSwapSnapshot(cfg, walletAddr, deps);
  const estimate = estimateExactInputSwap({
    side,
    amountInWei,
    sqrtPriceX96: snap.sqrtPriceX96,
    liquidity: snap.liquidity,
    lpFeePpm: snap.poolKey.fee,
    protocolFeeBps: snap.tradeFeeBps,
    surgeBps: side === 'sell' ? (snap.currentSurgeBps > 0n ? snap.currentSurgeBps : MAX_SELL_SURGE_BPS) : 0n,
    slippageBps,
  });

  const buyBlockedReason = side === 'buy' && snap.wallet
    ? (snap.wallet.isEip7702
      ? 'EIP-7702 delegated wallets cannot buy OMR through the restricted router (sell exits remain unconditionally open).'
      : !snap.wallet.isRecipient && !snap.wallet.isCleanEoa && !snap.wallet.isApprovedSmartWallet
        ? 'Unregistered smart-contract wallets cannot receive OMR unless their proxy codehash is approved.'
        : null)
    : null;

  const sellBlockedReason = side === 'sell' && snap.wallet?.sellQuota && amountInWei > snap.wallet.sellQuota.remainingSellableWei
    ? `Exceeds the ${(snap.wallet.sellQuota.limitBps / 100).toFixed(0)}% / 24h anti-dump sell limit. Reduce the amount to your remaining 24h quota or wait for window reset.`
    : null;

  return {
    available: true,
    chainId: cfg.chainId,
    router: cfg.router.address,
    omr: cfg.omr.address,
    poolId: snap.poolId,
    side,
    inputAsset: side === 'buy' ? 'ETH' : 'OMR',
    outputAsset: side === 'buy' ? 'OMR' : 'ETH',
    feeCurrency: estimate.feeCurrency,
    amountInWei: amountInWei.toString(),
    rawOutWei: estimate.rawOutWei.toString(),
    protocolFeeWei: estimate.protocolFeeWei.toString(),
    expectedOutWei: estimate.expectedOutWei.toString(),
    minOutWei: estimate.minOutWei.toString(),
    slippageBps,
    lpFeeBps: estimate.lpFeeBps,
    protocolFeeBps: estimate.protocolFeeBps,
    sellLimitBps: Number(snap.sellLimitBps),
    priceImpactBps: estimate.priceImpactBps,
    spotOmrPerEthWei: estimate.spotOmrPerEthWei.toString(),
    executionOmrPerEthWei: estimate.executionOmrPerEthWei.toString(),
    tick: snap.tick,
    liquidity: snap.liquidity.toString(),
    blockNumber: snap.block.number.toString(),
    blockHash: snap.block.hash,
    observedAt: new Date(Number(snap.block.timestamp) * 1000).toISOString(),
    eip7702ExitSafe: true,
    wallet: snap.wallet ? {
      address: snap.wallet.address,
      ethBalanceWei: snap.wallet.ethBalanceWei.toString(),
      omrBalanceWei: snap.wallet.omrBalanceWei.toString(),
      omrAllowanceWei: snap.wallet.omrAllowanceWei.toString(),
      isRecipient: snap.wallet.isRecipient,
      isCleanEoa: snap.wallet.isCleanEoa,
      isEip7702: snap.wallet.isEip7702,
      isApprovedSmartWallet: snap.wallet.isApprovedSmartWallet,
      needsApproval: side === 'sell' && snap.wallet.omrAllowanceWei < amountInWei,
      autoRegistersOnBuy: side === 'buy' && !snap.wallet.isRecipient && (snap.wallet.isCleanEoa || snap.wallet.isApprovedSmartWallet),
      buyBlockedReason,
      sellBlockedReason,
      sellQuota: snap.wallet.sellQuota ? {
        holdingsNowWei: snap.wallet.sellQuota.holdingsNowWei.toString(),
        windowBaseWei: snap.wallet.sellQuota.windowBaseWei.toString(),
        maxSellableWei: snap.wallet.sellQuota.maxSellableWei.toString(),
        soldInWindowWei: snap.wallet.sellQuota.soldInWindowWei.toString(),
        remainingSellableWei: snap.wallet.sellQuota.remainingSellableWei.toString(),
        windowResetsAt: snap.wallet.sellQuota.windowResetsAt > 0
          ? new Date(snap.wallet.sellQuota.windowResetsAt * 1000).toISOString()
          : null,
        limitBps: snap.wallet.sellQuota.limitBps,
      } : null,
    } : null,
  };
}

export async function prepareSwapTransaction(
  body: { action?: string; side?: string; amount?: string; slippageBps?: string | number; wallet?: string; deadlineSeconds?: number },
  deps: SwapDeps = {},
) {
  const cfg = resolveSwapConfig(deps);
  if (!cfg) fail('swap_unavailable', 'Market V2 swap router is dormant in this deployment.');
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    fail('swap_input', 'Invalid swap request body.');
  }
  const action = String(body.action || 'swap');
  if (!['swap', 'buy_and_stake', 'approve', 'register'].includes(action)) {
    fail('swap_input', 'Supported swap actions are register, approve, swap, and buy_and_stake.');
  }
  const rawWallet = String(body.wallet || '').trim();
  if (!isAddress(rawWallet)) fail('swap_wallet', 'Connect a valid EVM wallet address first.');
  const walletAddr = getAddress(rawWallet);

  const snap = await readSwapSnapshot(cfg, walletAddr, deps);
  const w = snap.wallet!;
  const deadlineSecs = body.deadlineSeconds == null ? DEFAULT_DEADLINE_SECONDS : Number(body.deadlineSeconds);
  if (!Number.isInteger(deadlineSecs) || deadlineSecs < 30 || deadlineSecs > 1800) {
    fail('swap_input', 'Deadline must be between 30 and 1800 seconds.');
  }
  const deadline = snap.block.timestamp + BigInt(deadlineSecs);

  let to: `0x${string}` = cfg.router.address;
  let valueWei = 0n;
  let data: `0x${string}`;
  let functionName: string;
  let summary: string;
  let quoteSummary: Record<string, unknown> | null = null;

  if (action === 'register') {
    if (w.isRecipient) fail('swap_wallet', 'Wallet is already registered for OMR.');
    if (!w.isCleanEoa) fail('swap_wallet', 'Only undelegated EOAs can self-register for OMR.');
    to = cfg.omr.address;
    functionName = 'registerWallet';
    data = encodeFunctionData({ abi: TOKEN_ABI, functionName: 'registerWallet', args: [walletAddr] });
    summary = 'Register wallet with OmertaRestrictedOMRV2';
    await swapSimulate(() => snap.pub.simulateContract({
      address: to, abi: TOKEN_ABI, functionName: 'registerWallet', args: [walletAddr],
      account: walletAddr, blockNumber: snap.block.number,
    }), 'Wallet registration simulation reverted at the verified snapshot.');
  } else if (action === 'approve') {
    const amountInWei = parseAmountWei(body.amount, 'OMR');
    if (amountInWei > w.omrBalanceWei) fail('swap_balance', 'Wallet OMR balance is lower than the requested approval amount.');
    to = cfg.omr.address;
    functionName = 'approve';
    data = encodeFunctionData({ abi: TOKEN_ABI, functionName: 'approve', args: [cfg.router.address, amountInWei] });
    summary = `Approve ${body.amount} OMR for OmertaSwapRouterV2`;
    await swapSimulate(() => snap.pub.simulateContract({
      address: to, abi: TOKEN_ABI, functionName: 'approve', args: [cfg.router.address, amountInWei],
      account: walletAddr, blockNumber: snap.block.number,
    }), 'Approval simulation reverted at the verified snapshot.');
  } else if (action === 'buy_and_stake') {
    if (body.side !== undefined && body.side !== 'buy') {
      fail('swap_input', 'buy_and_stake only supports side="buy" (ETH -> OMR -> 30-day staking).');
    }
    const amountInWei = parseAmountWei(body.amount, 'ETH');
    const slippageBps = parseSlippageBps(body.slippageBps);
    if (!w.isCleanEoa) {
      fail('swap_wallet', 'Only undelegated EOAs can use single-tx buy_and_stake.');
    }
    if (amountInWei > w.ethBalanceWei) fail('swap_balance', 'Wallet ETH balance is lower than the buy amount.');
    if (!cfg.ethStaking) {
      fail('swap_unavailable', 'OmertaEthStakingV2 is not pinned in the verified manifest.');
    }
    let boundVault: `0x${string}` | null = null;
    try {
      const rawVault = await snap.pub.readContract({
        address: cfg.router.address, abi: ROUTER_QUOTA_ABI, functionName: 'stakingVault', blockNumber: snap.block.number,
      });
      if (typeof rawVault === 'string' && isAddress(rawVault) && lower(rawVault) !== ZERO_ADDR) boundVault = getAddress(rawVault);
    } catch { /* revert below */ }
    if (!boundVault) fail('swap_unavailable', 'Swap router is not bound to OmertaEthStakingV2.');
    if (lower(boundVault) !== lower(cfg.ethStaking.address)) {
      fail('swap_unavailable', 'Swap router stakingVault does not match the verified OmertaEthStakingV2 manifest pin.');
    }
    const vaultCode = await swapRpc(() => snap.pub.getCode({ address: boundVault, blockNumber: snap.block.number }));
    if (!vaultCode || vaultCode === '0x' || lower(keccak256(vaultCode as `0x${string}`)) !== cfg.ethStaking.runtimeHash) {
      fail('swap_unavailable', 'Verified runtime check failed for OmertaEthStakingV2.');
    }

    let vaultActive = false;
    let vaultPaused = true;
    let vaultRouter = '';
    let vaultOwner = '';
    let vaultGovSafe = '';
    let vaultDistributor: string | null = null;
    let operatorRole = 0;
    let holderHash = ZERO_HASH;
    try {
      const [activeRaw, pausedRaw, routerRaw, ownerRaw, govSafeRaw, distributorRaw, roleRaw, holderHashRaw] = await Promise.all([
        snap.pub.readContract({ address: boundVault, abi: STAKING_VAULT_BUY_ABI, functionName: 'active', blockNumber: snap.block.number }),
        snap.pub.readContract({ address: boundVault, abi: STAKING_VAULT_BUY_ABI, functionName: 'paused', blockNumber: snap.block.number }),
        snap.pub.readContract({ address: boundVault, abi: STAKING_VAULT_BUY_ABI, functionName: 'swapRouter', blockNumber: snap.block.number }),
        snap.pub.readContract({ address: boundVault, abi: STAKING_VAULT_BUY_ABI, functionName: 'owner', blockNumber: snap.block.number }),
        snap.pub.readContract({ address: boundVault, abi: STAKING_VAULT_BUY_ABI, functionName: 'governanceSafe', blockNumber: snap.block.number }),
        snap.pub.readContract({ address: boundVault, abi: STAKING_VAULT_BUY_ABI, functionName: 'distributor', blockNumber: snap.block.number }),
        snap.pub.readContract({ address: cfg.omr.address, abi: TOKEN_ABI, functionName: 'operatorRole', args: [walletAddr], blockNumber: snap.block.number }),
        snap.pub.readContract({ address: cfg.omr.address, abi: TOKEN_ABI, functionName: 'contractHolderRuntimeHash', args: [walletAddr], blockNumber: snap.block.number }),
      ]);
      vaultActive = Boolean(activeRaw);
      vaultPaused = Boolean(pausedRaw);
      vaultRouter = String(routerRaw || '');
      vaultOwner = String(ownerRaw || '');
      vaultGovSafe = String(govSafeRaw || '');
      vaultDistributor = distributorRaw != null ? String(distributorRaw) : null;
      operatorRole = Number(roleRaw);
      holderHash = lower(holderHashRaw);
    } catch {
      fail('swap_unavailable', 'Unable to verify OmertaEthStakingV2 readiness for buy_and_stake.');
    }
    if (!vaultActive || vaultPaused) fail('swap_unavailable', 'ETH staking is inactive or paused; buy_and_stake is temporarily unavailable.');
    if (!isAddress(vaultRouter) || lower(vaultRouter) !== lower(cfg.router.address)) {
      fail('swap_unavailable', 'OmertaEthStakingV2 is not bound to this OmertaSwapRouterV2.');
    }
    if (cfg.governanceSafe && (!isAddress(vaultOwner) || lower(vaultOwner) !== lower(cfg.governanceSafe)
      || !isAddress(vaultGovSafe) || lower(vaultGovSafe) !== lower(cfg.governanceSafe))) {
      fail('swap_unavailable', 'OmertaEthStakingV2 governance ownership verification failed.');
    }
    if (!vaultDistributor || !isAddress(vaultDistributor) || lower(vaultDistributor) === ZERO_ADDR) {
      fail('swap_unavailable', 'OmertaEthStakingV2 distributor verification failed.');
    }
    if (cfg.ethRewards && lower(vaultDistributor) !== lower(cfg.ethRewards.address)) {
      fail('swap_unavailable', 'OmertaEthStakingV2 distributor does not match the verified OmertaEthRewardsV2 manifest pin.');
    }
    const excludedStakers = [vaultOwner, vaultGovSafe, cfg.governanceSafe, vaultDistributor, cfg.ethRewards?.address]
      .filter((addr): addr is string => Boolean(addr && isAddress(addr)))
      .map(lower);
    if (operatorRole !== 0 || holderHash !== ZERO_HASH || excludedStakers.includes(lower(walletAddr))) {
      fail('swap_wallet', 'This wallet is excluded from ETH staking.');
    }

    const estimate = estimateExactInputSwap({
      side: 'buy',
      amountInWei,
      sqrtPriceX96: snap.sqrtPriceX96,
      liquidity: snap.liquidity,
      lpFeePpm: snap.poolKey.fee,
      protocolFeeBps: snap.tradeFeeBps,
      surgeBps: 0n,
      slippageBps,
    });
    if (estimate.minOutWei < 10n ** 18n) {
      fail('swap_input', 'Minimum output after slippage must be at least 1 OMR to stake.');
    }
    const swapParams = {
      zeroForOne: true,
      amountSpecified: -amountInWei,
      sqrtPriceLimitX96: MIN_SQRT_PRICE_LIMIT,
    };
    valueWei = amountInWei;
    functionName = 'buyAndStake';
    data = encodeFunctionData({
      abi: SWAP_ROUTER_ABI,
      functionName: 'buyAndStake',
      args: [snap.poolKey, swapParams, estimate.minOutWei, amountInWei, deadline],
    });
    summary = `Buy & stake OMR with ${body.amount} ETH via OmertaSwapRouterV2 (30-day lock)`;

    await swapSimulate(() => snap.pub.simulateContract({
      address: cfg.router.address,
      abi: SWAP_ROUTER_ABI,
      functionName: 'buyAndStake',
      args: [snap.poolKey, swapParams, estimate.minOutWei, amountInWei, deadline],
      account: walletAddr,
      value: valueWei,
      blockNumber: snap.block.number,
    }), 'buy_and_stake simulation reverted at the verified snapshot.');

    quoteSummary = {
      side: 'buy',
      amountInWei: amountInWei.toString(),
      expectedOutWei: estimate.expectedOutWei.toString(),
      minOutWei: estimate.minOutWei.toString(),
      protocolFeeWei: estimate.protocolFeeWei.toString(),
      slippageBps,
      priceImpactBps: estimate.priceImpactBps,
      deadline: deadline.toString(),
      stakingVault: boundVault,
    };
  } else {
    const side = body.side === 'sell' ? 'sell' : body.side === 'buy' ? 'buy' : null;
    if (!side) fail('swap_input', 'Specify side="buy" or side="sell".');
    const amountInWei = parseAmountWei(body.amount, side === 'buy' ? 'ETH' : 'OMR');
    const slippageBps = parseSlippageBps(body.slippageBps);

    if (side === 'buy') {
      if (w.isEip7702) fail('swap_wallet', 'EIP-7702 delegated wallets cannot buy OMR through the restricted router.');
      if (!w.isRecipient && !w.isCleanEoa && !w.isApprovedSmartWallet) fail('swap_wallet', 'This wallet is not eligible to receive OMR.');
      if (amountInWei > w.ethBalanceWei) fail('swap_balance', 'Wallet ETH balance is lower than the buy amount.');
    } else {
      // Sell exits remain unconditionally open for EIP-7702 and existing holders subject to the 33%/24h anti-dump cap.
      if (amountInWei > w.omrBalanceWei) fail('swap_balance', 'Wallet OMR balance is lower than the sell amount.');
      if (w.sellQuota && amountInWei > w.sellQuota.remainingSellableWei) {
        fail(
          'sell_limit_exceeded',
          `Sell amount exceeds your ${(w.sellQuota.limitBps / 100).toFixed(0)}% / 24h anti-dump quota. Reduce the amount or wait for the 24h window to reset.`,
        );
      }
      if (amountInWei > w.omrAllowanceWei) fail('swap_approval', 'Approve OMR for OmertaSwapRouterV2 first, then wait for confirmation.');
    }

    const estimate = estimateExactInputSwap({
      side,
      amountInWei,
      sqrtPriceX96: snap.sqrtPriceX96,
      liquidity: snap.liquidity,
      lpFeePpm: snap.poolKey.fee,
      protocolFeeBps: snap.tradeFeeBps,
      surgeBps: side === 'sell' ? (snap.currentSurgeBps > 0n ? snap.currentSurgeBps : MAX_SELL_SURGE_BPS) : 0n,
      slippageBps,
    });

    const zeroForOne = side === 'buy';
    const swapParams = {
      zeroForOne,
      amountSpecified: -amountInWei,
      sqrtPriceLimitX96: zeroForOne ? MIN_SQRT_PRICE_LIMIT : MAX_SQRT_PRICE_LIMIT,
    };
    valueWei = zeroForOne ? amountInWei : 0n;
    functionName = 'swap';
    data = encodeFunctionData({
      abi: SWAP_ROUTER_ABI,
      functionName: 'swap',
      args: [snap.poolKey, swapParams, estimate.minOutWei, amountInWei, deadline],
    });
    summary = zeroForOne
      ? `Buy OMR with ${body.amount} ETH via OmertaSwapRouterV2`
      : `Sell ${body.amount} OMR for ETH via OmertaSwapRouterV2`;

    await swapSimulate(() => snap.pub.simulateContract({
      address: cfg.router.address,
      abi: SWAP_ROUTER_ABI,
      functionName: 'swap',
      args: [snap.poolKey, swapParams, estimate.minOutWei, amountInWei, deadline],
      account: walletAddr,
      value: valueWei,
      blockNumber: snap.block.number,
    }), 'Swap simulation reverted at the verified snapshot.');

    quoteSummary = {
      side,
      amountInWei: amountInWei.toString(),
      expectedOutWei: estimate.expectedOutWei.toString(),
      minOutWei: estimate.minOutWei.toString(),
      protocolFeeWei: estimate.protocolFeeWei.toString(),
      slippageBps,
      priceImpactBps: estimate.priceImpactBps,
      deadline: deadline.toString(),
    };
  }

  // Re-verify canonical block hash after simulation to prevent preparing across a reorg.
  const recheck = await swapRpc(() => snap.pub.getBlock({ blockNumber: snap.block.number }));
  if (lower(recheck.hash) !== lower(snap.block.hash)) {
    fail('swap_reorg', 'Chain snapshot reorganized during simulation; prepare again.');
  }

  return {
    action,
    chainId: cfg.chainId,
    from: walletAddr,
    to,
    value: '0x' + valueWei.toString(16),
    data,
    functionName,
    summary,
    snapshotBlockNumber: snap.block.number.toString(),
    blockHash: snap.block.hash,
    validUntil: new Date(Number(deadline) * 1000).toISOString(),
    quote: quoteSummary,
  };
}
