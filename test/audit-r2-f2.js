// Round 2 Audit Fixer F2 — Deterministic regression suite for all 14 F2 findings
// (R2-H4-016, R2-H8-001 through R2-H8-013) plus §10.4 ledger invariants.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import Fastify from 'fastify';
import { encodeAbiParameters, getAddress, keccak256 } from 'viem';
import { makeDb } from '../src/db.ts';
import { buildServer } from '../src/server.ts';
import { runLedgerInvariants } from '../src/invariants.ts';
import { validateMarketV2Manifest } from '../src/marketv2keeper.ts';
import {
  buildDefiSnapshot,
  preparePublicDefiAction,
  invalidateDefiCache,
} from '../src/routes/defi.ts';
import {
  resolveSwapConfig,
  prepareSwapTransaction,
  poolIdOf,
} from '../src/swap.ts';
import { readGenesisAuction } from '../src/genesisauction.ts';
import { register as registerGenesisAuction } from '../src/routes/genesisauction.ts';
import { prepareGenesisAuctionOperations } from '../tools/genesis-auction-operations.js';
import { ethRewardsWorkerConfig } from '../src/ethrewardsworker.ts';
import { preflight, legacyV1EnvConflicts } from '../src/preflight.ts';
import * as Chain from '../src/chain.ts';
import { syncDeedTransferEvents } from '../src/watcher.ts';
import * as Bonds from '../src/bonds.ts';
import * as Bank from '../src/bank.ts';
import * as Drop from '../src/drop.ts';
import * as Treasury from '../src/treasury.ts';
import { earlySurcharge } from '../src/tax.ts';

process.env.RATE_LIMIT = 'off';
process.env.MOD_KEY = 'f2-audit-test-mod-key-0123456789';
process.env.EARLY_SELL_TAX_BPS = '5000';
process.env.FRESH_WINDOW_MS = String(48 * 3600 * 1000);
process.env.WITHDRAW_TAX_BPS = '200';

const A = (n) => getAddress(`0x${BigInt(n).toString(16).padStart(40, '0')}`);
const H = (n) => `0x${BigInt(n).toString(16).padStart(64, '0')}`;
const ZERO = A(0);
const E = 10n ** 18n;
const sha256 = (b) => createHash('sha256').update(b).digest('hex');

let passed = 0;
async function check(name, fn) {
  await fn();
  passed++;
  console.log(`PASS ${name}`);
}

const SAFE = A(0x1001);
const KEEPER = A(0x1002);
const OMR = A(0x2001);
const POOL_MGR = A(0x2002);
const HOOK = A(0x2003);
const ROUTER = A(0x2004);
const STAKING = A(0x2005);
const REWARDS = A(0x2006);
const MARKET_STATE = A(0x2007);
const CUSTODY = A(0x2008);
const POSITION_MGR = A(0x2009);
const POSITION_DESC = A(0x200a);
const COORDINATOR = A(0x200b);
const AUCTION = A(0x200c);
const WORK_ESCROW = A(0x200d);
const DEED_ACCOUNT = A(0x200e);
const DEED_SETTLEMENT = A(0x200f);
const PERMIT2 = A(0x2010);
const INK_USDC = getAddress('0x2D270e6886d130D724215A266106e6832161EAEd');
const USER = A(0x3001);
const EXCLUDED_OP = A(0x3002);
const EXCLUDED_HOLDER = A(0x3003);
const EXCLUDED_DIST = A(0x3004);

const CODES = {
  [OMR]: '0x60016001',
  [POOL_MGR]: '0x60026002',
  [HOOK]: '0x60036003',
  [ROUTER]: '0x60046004',
  [STAKING]: '0x60056005',
  [REWARDS]: '0x60066006',
  [MARKET_STATE]: '0x60076007',
  [CUSTODY]: '0x60086008',
  [POSITION_MGR]: '0x60096009',
  [POSITION_DESC]: '0x600a600a',
  [COORDINATOR]: '0x600b600b',
  [AUCTION]: '0x600c600c',
  [WORK_ESCROW]: '0x600d600d',
  [DEED_ACCOUNT]: '0x600e600e',
  [DEED_SETTLEMENT]: '0x600f600f',
  [PERMIT2]: '0x60106010',
};

const UNIFIED_INK_MANIFEST = {
  schemaVersion: 2,
  chainId: 57073,
  keeper: KEEPER,
  governanceSafe: SAFE,
  ethAutomation: { enabled: true, productionEnabled: true },
  gas: {
    maxGas: '500000',
    maxFeePerGas: '1000000000',
    maxPriorityFeePerGas: '100000000',
    dailyBudget: '100000000000000000',
    confirmations: 1,
    maxSnapshotAgeSeconds: 120,
  },
  contracts: {
    omr: { address: OMR, artifact: 'OmertaRestrictedOMRV2', runtimeHash: keccak256(CODES[OMR]) },
    poolManager: { address: POOL_MGR, artifact: 'OmertaPoolManagerV2', runtimeHash: keccak256(CODES[POOL_MGR]) },
    hook: { address: HOOK, artifact: 'OmertaHookV2', runtimeHash: keccak256(CODES[HOOK]) },
    router: { address: ROUTER, artifact: 'OmertaSwapRouterV2', runtimeHash: keccak256(CODES[ROUTER]) },
    ethStaking: { address: STAKING, artifact: 'OmertaEthStakingV2', runtimeHash: keccak256(CODES[STAKING]) },
    ethRewards: { address: REWARDS, artifact: 'OmertaEthRewardsV2', runtimeHash: keccak256(CODES[REWARDS]) },
    marketState: { address: MARKET_STATE, artifact: 'OmertaMarketStateV2', runtimeHash: keccak256(CODES[MARKET_STATE]) },
    custody: { address: CUSTODY, artifact: 'OmertaGameCustodyV2', runtimeHash: keccak256(CODES[CUSTODY]) },
    positionManager: { address: POSITION_MGR, artifact: 'OmertaPositionManagerV2', runtimeHash: keccak256(CODES[POSITION_MGR]) },
    positionDescriptor: { address: POSITION_DESC, artifact: 'OmertaPositionDescriptorV2', runtimeHash: keccak256(CODES[POSITION_DESC]) },
    genesisCoordinator: { address: COORDINATOR, artifact: 'OmertaGenesisCoordinatorV2', runtimeHash: keccak256(CODES[COORDINATOR]) },
    guardedAuction: { address: AUCTION, artifact: 'OmertaGuardedAuction', runtimeHash: keccak256(CODES[AUCTION]) },
    workEscrow: { address: WORK_ESCROW, artifact: 'OmertaWorkEscrowV2', runtimeHash: keccak256(CODES[WORK_ESCROW]) },
    deedAccount: { address: DEED_ACCOUNT, artifact: 'OmertaStreetDeedAccountV2', runtimeHash: keccak256(CODES[DEED_ACCOUNT]) },
    deedSettlement: { address: DEED_SETTLEMENT, artifact: 'OmertaStreetDeedSettlementV2', runtimeHash: keccak256(CODES[DEED_SETTLEMENT]) },
  },
  jobs: [
    { id: 'refresh_market', kind: 'refresh', target: 'marketState', intervalSeconds: 60 },
    { id: 'eth_collect_fees', kind: 'eth_collect', target: 'ethRewards', intervalSeconds: 60 },
    { id: 'eth_fund_vault', kind: 'eth_fund', target: 'ethRewards', intervalSeconds: 60 },
    { id: 'eth_finalize_epoch', kind: 'eth_finalize', target: 'ethStaking', intervalSeconds: 60 },
  ],
};
const UNIFIED_INK_BYTES = Buffer.from(JSON.stringify(UNIFIED_INK_MANIFEST));
const UNIFIED_INK_SHA = sha256(UNIFIED_INK_BYTES);

const POOL_KEY = {
  currency0: ZERO,
  currency1: OMR,
  fee: 3000,
  tickSpacing: 60,
  hooks: HOOK,
};
const POOL_ID = poolIdOf(POOL_KEY);
const STATE_SLOT = keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'uint256' }], [POOL_ID, 6n]));
const LIQ_SLOT = `0x${(BigInt(STATE_SLOT) + 3n).toString(16).padStart(64, '0')}`;
const SQRT_P = 100n * (1n << 96n);
const LIQUIDITY = 1_000_000n * E;

function makeUnifiedInkClient(overrides = {}) {
  const nowSec = 2_000_000_000n;
  const state = {
    active: true,
    paused: false,
    stakingVaultOnRouter: STAKING,
    stakingRuntimeCode: CODES[STAKING],
    stakingDistributor: REWARDS,
    workEscrowUsdc: INK_USDC,
    deedAccountOwner: ZERO,
    coordinatorTreasury: SAFE,
    settlementRestrictedOmr: OMR,
    lockPrincipalWei: 500n * E,
    simulations: [],
    ...overrides,
  };
  const pub = {
    getChainId: async () => 57073,
    getBlockNumber: async () => 500n,
    getBlock: async ({ blockNumber } = {}) => ({ number: blockNumber ?? 500n, hash: H(blockNumber ?? 500n), timestamp: nowSec }),
    getCode: async ({ address }) => {
      const addr = getAddress(address);
      if (addr === STAKING) return state.stakingRuntimeCode;
      if (addr === USER || addr === EXCLUDED_OP || addr === EXCLUDED_HOLDER || addr === EXCLUDED_DIST || addr === SAFE) return '0x';
      return CODES[addr] ?? '0x';
    },
    getBalance: async () => 10n * E,
    readContract: async ({ address, functionName, args = [] }) => {
      const addr = getAddress(address);
      // Match real Solidity ABI surfaces for the 6 Wave 1 immutable artifacts
      if (addr === POSITION_DESC) {
        if (functionName === 'poolManager') return POOL_MGR;
        throw new Error(`OmertaPositionDescriptorV2 has no ${functionName}()`);
      }
      if (addr === COORDINATOR) {
        if (functionName === 'treasury') return state.coordinatorTreasury;
        if (functionName === 'poolManager') return POOL_MGR;
        throw new Error(`OmertaGenesisCoordinatorV2 has no ${functionName}()`);
      }
      if (addr === AUCTION) {
        if (functionName === 'launchGate') return COORDINATOR;
        throw new Error(`OmertaGuardedAuction has no ${functionName}()`);
      }
      if (addr === WORK_ESCROW) {
        if (functionName === 'USDC') return state.workEscrowUsdc;
        throw new Error(`OmertaWorkEscrowV2 has no ${functionName}()`);
      }
      if (addr === DEED_ACCOUNT) {
        if (functionName === 'owner') return state.deedAccountOwner;
        throw new Error(`OmertaStreetDeedAccountV2 has no ${functionName}()`);
      }
      if (addr === DEED_SETTLEMENT) {
        if (functionName === 'RESTRICTED_OMR') return state.settlementRestrictedOmr;
        throw new Error(`OmertaStreetDeedSettlementV2 has no ${functionName}()`);
      }
      if (addr === OMR) {
        if (functionName === 'owner') return SAFE;
        if (functionName === 'policySealed') return true;
        if (functionName === 'settlementManager') return POOL_MGR;
        if (functionName === 'isOperator') return true;
        if (functionName === 'balanceOf') return 100_000n * E;
        if (functionName === 'allowance') return 50_000n * E;
        if (functionName === 'isRecipient') return true;
        if (functionName === 'operatorRole') {
          const target = getAddress(args[0]);
          if (target === STAKING) return 2;
          return target === EXCLUDED_OP ? 1 : 0;
        }
        if (functionName === 'smartWalletCodehashFrozen') return false;
        if (functionName === 'contractHolderRuntimeHash') return getAddress(args[0]) === EXCLUDED_HOLDER ? H(77) : H(0);
        if (functionName === 'currentTradeFeeBps') return 400;
        if (functionName === 'pendingTradeFeeBps') return 0;
        if (functionName === 'tradeFeeExecutableAt') return 0n;
        if (functionName === 'approvedSmartWalletCodehash') return false;
      }
      if (addr === POOL_MGR) {
        if (functionName === 'owner') return SAFE;
        if (functionName === 'TRADE_FEE_BPS') return 400;
        if (functionName === 'extsload') {
          const slot = String(args[0]).toLowerCase();
          if (slot === STATE_SLOT.toLowerCase()) return `0x${SQRT_P.toString(16).padStart(64, '0')}`;
          if (slot === LIQ_SLOT.toLowerCase()) return `0x${LIQUIDITY.toString(16).padStart(64, '0')}`;
          return H(0);
        }
      }
      if (addr === HOOK) {
        if (functionName === 'poolManager') return POOL_MGR;
        if (functionName === 'initialized') return true;
        if (functionName === 'poolKey') return POOL_KEY;
        if (functionName === 'sellPressureTicks') return 0;
        if (functionName === 'surgeFullTicks') return 100;
      }
      if (addr === POSITION_MGR) {
        if (functionName === 'poolManager') return POOL_MGR;
      }
      if (addr === ROUTER) {
        if (functionName === 'governanceSafe') return SAFE;
        if (functionName === 'manager') return POOL_MGR;
        if (functionName === 'sellLimitBps') return 3300;
        if (functionName === 'stakingVault') return state.stakingVaultOnRouter;
        if (functionName === 'sellQuota') return [100_000n * E, 100_000n * E, 33_000n * E, 0n, 33_000n * E, 0n, 3300];
      }
      if (addr === STAKING) {
        if (functionName === 'owner' || functionName === 'governanceSafe') return SAFE;
        if (functionName === 'omr') return OMR;
        if (functionName === 'distributor') return state.stakingDistributor;
        if (functionName === 'swapRouter') return ROUTER;
        if (functionName === 'active') return state.active;
        if (functionName === 'paused') return state.paused;
        if (functionName === 'currentEpoch') {
          if (!state.active) throw new Error('Inactive()');
          return 3n;
        }
        if (functionName === 'totalStaked') return 100_000n * E;
        if (functionName === 'totalEthFunded') return 5n * E;
        if (functionName === 'totalEthClaimed') return 1n * E;
        if (functionName === 'stakedBalance') return state.lockPrincipalWei;
        if (functionName === 'lockCount') return 1n;
        if (functionName === 'lockPosition') {
          return { amount: state.lockPrincipalWei, lockedAt: nowSec - 35n * 86400n, unlocksAt: nowSec - 5n * 86400n };
        }
        if (functionName === 'epoch') return { budget: E, totalStakeSeconds: 1000n, finalized: true };
        if (functionName === 'claimed') return false;
        if (functionName === 'claimable') return 0n;
      }
      if (addr === REWARDS) {
        if (functionName === 'safe') return SAFE;
        if (functionName === 'rewardVault') return STAKING;
        if (functionName === 'omr') return OMR;
        if (functionName === 'healthReady') return true;
        if (functionName === 'healthValidUntil') return nowSec + 5n * 86400n;
        if (functionName === 'paused') return false;
      }
      if (addr === MARKET_STATE) {
        if (functionName === 'source') return HOOK;
        if (functionName === 'snapshot') {
          return {
            epoch: 10n, observedAt: nowSec - 10n, meanTick: 92103, volatilityTicks: 5,
            minLiquidity: LIQUIDITY, omrPerEth: 10_000n * E, stressBps: 0, sellImbalanceBps: 0, valid: true,
          };
        }
      }
      if (addr === CUSTODY) {
        if (functionName === 'owner') return SAFE;
      }
      throw new Error(`Unexpected mock readContract(${addr}, ${functionName})`);
    },
    simulateContract: async (req) => {
      state.simulations.push(req);
      return {};
    },
  };
  return { pub, state, nowSec: () => Number(nowSec) };
}

const INK_ENV = {
  NODE_ENV: 'test',
  MARKET_V2_RPC_URL: 'https://rpc-gel.inkonchain.com',
  MARKET_V2_MANIFEST_PATH: 'ink-wave1.json',
  MARKET_V2_MANIFEST_SHA256: UNIFIED_INK_SHA,
  OMR_GAME_TOKEN_ADDRESS: OMR,
  OMR_GAME_TOKEN_RUNTIME_HASH: keccak256(CODES[OMR]),
  CHAIN_CONFIRMATIONS: '1',
};

const unitPool = await makeDb();
try {
  // ── 1. R2-H8-001: Unified 15-contract Ink (57073) Wave 1 manifest reaches isLive=true on /v1/defi ──
  await check('R2-H8-001: unified 15-contract Ink Wave 1 manifest verifies all 6 immutable artifacts and marks /v1/defi live', async () => {
    invalidateDefiCache();
    assert.equal(validateMarketV2Manifest(UNIFIED_INK_MANIFEST).chainId, 57073);
    const mock = makeUnifiedInkClient();
    const snap = await buildDefiSnapshot(unitPool, {
      env: INK_ENV, readFile: () => UNIFIED_INK_BYTES, publicClient: mock.pub, address: USER, bypassCache: true,
    });
    assert.equal(snap.contracts.length, 15, 'all 15 unified Wave 1 contracts present');
    for (const c of snap.contracts) {
      assert.equal(c.runtimeVerified, true, `${c.name} runtimeVerified`);
      assert.equal(c.ownerVerified, true, `${c.name} ownerVerified`);
    }
    assert.equal(snap.status.ready, true);
    assert.equal(snap.status.phase, 'live');
    assert.equal(snap.actions.length, 7);
    assert.equal(snap.swap.available, true);
    assert.equal(snap.swap.buyAndStakeAvailable, true);

    // Fail-closed negative checks for Wave 1 immutable wiring
    for (const [label, override] of [
      ['wrong WorkEscrow USDC', { workEscrowUsdc: A(0x9999) }],
      ['non-zero DeedAccount implementation owner()', { deedAccountOwner: SAFE }],
      ['wrong Coordinator treasury', { coordinatorTreasury: A(0x9999) }],
      ['wrong DeedSettlement RESTRICTED_OMR', { settlementRestrictedOmr: A(0x9999) }],
    ]) {
      const badMock = makeUnifiedInkClient(override);
      const badSnap = await buildDefiSnapshot(unitPool, {
        env: INK_ENV, readFile: () => UNIFIED_INK_BYTES, publicClient: badMock.pub, bypassCache: true,
      });
      assert.equal(badSnap.status.ready, false, `${label} must fail closed`);
    }
  });

  // ── 2. R2-H8-006: pre-activation currentEpoch() Inactive() revert returns defi_paused (400), not defi_unavailable (503) ──
  await check('R2-H8-006: preparePublicDefiAction handles active=false without hitting currentEpoch() Inactive() revert', async () => {
    const mock = makeUnifiedInkClient({ active: false });
    await assert.rejects(
      () => preparePublicDefiAction('staking.stake', { address: USER, amountOmr: '10' }, {
        env: INK_ENV, readFile: () => UNIFIED_INK_BYTES, publicClient: mock.pub, nowSec: mock.nowSec,
      }),
      (err) => err.code === 'defi_paused',
      'inactive staking must throw defi_paused (400), not defi_unavailable (503)',
    );
  });

  // ── 3. R2-H8-012: staking.relock permits full-principal relock under 1 OMR while rejecting partial relock < 1 OMR ──
  await check('R2-H8-012: staking.relock allows full-principal relock < 1 OMR and still rejects partial < 1 OMR', async () => {
    const halfOmr = 5n * 10n ** 17n;
    const mock = makeUnifiedInkClient({ lockPrincipalWei: halfOmr });
    const fullImplicit = await preparePublicDefiAction('staking.relock', { address: USER, lockId: '0' }, {
      env: INK_ENV, readFile: () => UNIFIED_INK_BYTES, publicClient: mock.pub, nowSec: mock.nowSec,
    });
    assert.equal(fullImplicit.action.tx.functionName, 'relock');

    const fullExplicit = await preparePublicDefiAction('staking.relock', { address: USER, lockId: '0', amountOmr: '0.5' }, {
      env: INK_ENV, readFile: () => UNIFIED_INK_BYTES, publicClient: mock.pub, nowSec: mock.nowSec,
    });
    assert.equal(fullExplicit.action.tx.functionName, 'relock');

    await assert.rejects(
      () => preparePublicDefiAction('staking.relock', { address: USER, lockId: '0', amountOmr: '0.25' }, {
        env: INK_ENV, readFile: () => UNIFIED_INK_BYTES, publicClient: mock.pub, nowSec: mock.nowSec,
      }),
      (err) => err.code === 'defi_input',
      'partial relock below 1 OMR must still reject',
    );
  });

  // ── 4. R2-H8-007: prepareSwapTransaction(buy_and_stake) enforces manifest address, runtimeHash, and excluded-staker checks ──
  await check('R2-H8-007: buy_and_stake pins OmertaEthStakingV2 manifest address & runtimeHash and pre-checks excluded stakers', async () => {
    // 4a. Manifest without OmertaEthStakingV2 rejects buy_and_stake
    const noStakingManifest = {
      ...UNIFIED_INK_MANIFEST,
      contracts: Object.fromEntries(Object.entries(UNIFIED_INK_MANIFEST.contracts).filter(([k]) => k !== 'ethStaking')),
    };
    const noStakingBytes = Buffer.from(JSON.stringify(noStakingManifest));
    const noStakingEnv = { ...INK_ENV, MARKET_V2_MANIFEST_SHA256: sha256(noStakingBytes) };
    const baseMock = makeUnifiedInkClient();
    assert.equal(resolveSwapConfig({ env: noStakingEnv, readFile: () => noStakingBytes })?.ethStaking, null);
    await assert.rejects(
      () => prepareSwapTransaction({ action: 'buy_and_stake', side: 'buy', amount: '1', wallet: USER }, {
        env: noStakingEnv, readFile: () => noStakingBytes, publicClient: baseMock.pub, nowSec: baseMock.nowSec,
      }),
      (err) => err.code === 'swap_unavailable',
    );

    // 4b. Unpinned stakingVault address returned by router fails closed
    const wrongVaultMock = makeUnifiedInkClient({ stakingVaultOnRouter: A(0x57005) });
    await assert.rejects(
      () => prepareSwapTransaction({ action: 'buy_and_stake', side: 'buy', amount: '1', wallet: USER }, {
        env: INK_ENV, readFile: () => UNIFIED_INK_BYTES, publicClient: wrongVaultMock.pub, nowSec: wrongVaultMock.nowSec,
      }),
      (err) => err.code === 'swap_unavailable',
    );

    // 4c. Runtime code mismatch on stakingVault fails closed
    const wrongCodeMock = makeUnifiedInkClient({ stakingRuntimeCode: '0x60ff60ff' });
    await assert.rejects(
      () => prepareSwapTransaction({ action: 'buy_and_stake', side: 'buy', amount: '1', wallet: USER }, {
        env: INK_ENV, readFile: () => UNIFIED_INK_BYTES, publicClient: wrongCodeMock.pub, nowSec: wrongCodeMock.nowSec,
      }),
      (err) => err.code === 'swap_unavailable',
    );

    // 4d. Excluded stakers rejected before simulation
    for (const [badWallet, overrides] of [
      [EXCLUDED_OP, {}],
      [EXCLUDED_HOLDER, {}],
      [SAFE, {}],
      [EXCLUDED_DIST, { stakingDistributor: EXCLUDED_DIST }],
    ]) {
      const m = makeUnifiedInkClient(overrides);
      const manifestForTest = badWallet === EXCLUDED_DIST
        ? {
          ...UNIFIED_INK_MANIFEST,
          contracts: Object.fromEntries(Object.entries(UNIFIED_INK_MANIFEST.contracts).filter(([k]) => k !== 'ethRewards')),
        }
        : UNIFIED_INK_MANIFEST;
      const bytesForTest = Buffer.from(JSON.stringify(manifestForTest));
      const envForTest = { ...INK_ENV, MARKET_V2_MANIFEST_SHA256: sha256(bytesForTest) };
      await assert.rejects(
        () => prepareSwapTransaction({ action: 'buy_and_stake', side: 'buy', amount: '1', wallet: badWallet }, {
          env: envForTest, readFile: () => bytesForTest, publicClient: m.pub, nowSec: m.nowSec,
        }),
        (err) => err.code === 'swap_wallet',
        `excluded wallet ${badWallet} rejected with swap_wallet`,
      );
      assert.equal(m.state.simulations.length, 0, 'rejected before simulation');
    }

    // 4e. Valid pinned stakingVault + eligible EOA succeeds
    const goodMock = makeUnifiedInkClient();
    const ok = await prepareSwapTransaction({ action: 'buy_and_stake', side: 'buy', amount: '1', wallet: USER }, {
      env: INK_ENV, readFile: () => UNIFIED_INK_BYTES, publicClient: goodMock.pub, nowSec: goodMock.nowSec,
    });
    assert.equal(ok.functionName, 'buyAndStake');
    assert.equal(ok.quote.stakingVault, STAKING);
  });

  // ── 5. R2-H8-002 & R2-H8-013: Route B ungraduated recoverTokenDust + malformed lpTokenAmountWei => 503 invalid_configuration ──
  await check('R2-H8-002 & R2-H8-013: Route B ungraduated operations recover 30.001M OMR dust & malformed lpTokenAmountWei maps to 503 invalid_configuration', async () => {
    const devRecipient = getAddress('0xA87b7A7eEcB6f4c771445f5cBa5bb0d4b29E5ceD');
    const routeBContracts = {
      auction: { address: AUCTION, runtimeCodeHash: keccak256(CODES[AUCTION]) },
      coordinator: { address: COORDINATOR, runtimeCodeHash: keccak256(CODES[COORDINATOR]) },
      omr: { address: OMR, runtimeCodeHash: keccak256(CODES[OMR]) },
      ethRewards: { address: REWARDS, runtimeCodeHash: keccak256(CODES[REWARDS]) },
      ethStaking: { address: STAKING, runtimeCodeHash: keccak256(CODES[STAKING]) },
    };
    const routeBDeps = {
      poolManager: { address: POOL_MGR, runtimeCodeHash: keccak256(CODES[POOL_MGR]) },
      positionManager: { address: POSITION_MGR, runtimeCodeHash: keccak256(CODES[POSITION_MGR]) },
      permit2: { address: PERMIT2, runtimeCodeHash: keccak256(CODES[PERMIT2]) },
      hook: { address: HOOK, runtimeCodeHash: keccak256(CODES[HOOK]) },
    };
    const routeBPolicy = {
      totalSupplyWei: '100000000000000000000000000',
      decimals: 18,
      saleTokenAmountWei: '60000000000000000000000000',
      lpTokenAmountWei: '30001000000000000000000000',
      minimumRaiseWei: '20000000000000000000',
      lpProceedsBps: 5000,
      claimsAtAuctionEnd: true,
      familySafe: SAFE,
      liquidityOwner: SAFE,
      unsoldRecipient: SAFE,
    };
    const routeBHookPolicy = {
      baseTradeBps: 350, rewardsTradeBps: 50, totalTradeBps: 400, maxSurgeBps: 50,
      developerBps: 127, rwaBps: 51, communityBps: 76, polBps: 96,
      rewardsRecipient: REWARDS,
      recipients: [devRecipient, SAFE, A(0x81), A(0x82), A(0x83)],
    };
    const routeBManifest = {
      chainId: 57073,
      route: 'route-b',
      contracts: routeBContracts,
      dependencies: routeBDeps,
      policy: routeBPolicy,
      hookPolicy: routeBHookPolicy,
    };

    // R2-H8-013: malformed/missing policy.lpTokenAmountWei throws invalid_configuration (HTTP 503), NOT invalid_input (HTTP 400)
    for (const badLp of [undefined, null, 'not-a-uint', 30001000, '-1']) {
      const badManifest = { ...routeBManifest, policy: { ...routeBPolicy, lpTokenAmountWei: badLp } };
      await assert.rejects(
        () => readGenesisAuction({ manifest: badManifest, account: USER, client: {} }),
        (err) => err.code === 'invalid_configuration',
        `lpTokenAmountWei=${String(badLp)} must throw invalid_configuration`,
      );
      const httpApp = Fastify();
      registerGenesisAuction(httpApp, { manifest: badManifest, client: {} });
      const res = await httpApp.inject(`/v1/genesis-auction?account=${USER}`);
      assert.equal(res.statusCode, 503);
      assert.equal(res.json().error, 'genesis_verification_failed');
      await httpApp.close();
    }

    // R2-H8-002: ungraduated Route B auction where checkpointAuction reverts plans recoverTokenDust()
    const saleAmount = BigInt(routeBPolicy.saleTokenAmountWei);
    const ceilFloor = ((BigInt(routeBPolicy.minimumRaiseWei) << 96n) + saleAmount - 1n) / saleAmount;
    const tick = (ceilFloor + 99n) / 100n;
    const floor = tick * 100n;
    const makeRouteBOpsClient = ({ checkpointReverts = true, coordinatorOmr = 30_001_000n * E } = {}) => ({
      getChainId: async () => 57073,
      getBlock: async () => ({ number: 2000n, timestamp: 1000n, hash: H(2000) }),
      getCode: async ({ address }) => CODES[getAddress(address)] ?? '0x',
      readContract: async ({ address, functionName, args = [] }) => {
        const addr = getAddress(address);
        if (addr === POOL_MGR) {
          if (functionName === 'revenuePolicyId') return keccak256(new TextEncoder().encode('OMERTA_RESTRICTED_LP_REVENUE_V2_350_BASE_50_ETH_STAKERS_BOTH_DIRECTIONS'));
          if (functionName === 'TRADE_FEE_BPS') return 400n;
          if (functionName === 'omr') return OMR;
          if (functionName === 'developerRecipient') return routeBHookPolicy.recipients[0];
          if (functionName === 'rwaRecipient') return routeBHookPolicy.recipients[1];
          if (functionName === 'communityRecipient') return routeBHookPolicy.recipients[2];
          if (functionName === 'polRecipient') return routeBHookPolicy.recipients[3];
          if (functionName === 'rewardsRecipient') return REWARDS;
        }
        if (addr === POSITION_MGR && functionName === 'poolManager') return POOL_MGR;
        if (addr === HOOK) {
          if (functionName === 'BASE_SELL_BPS') return 350n;
          if (functionName === 'MAX_SURGE_BPS') return 50n;
          if (functionName === 'REWARDS_BPS') return 50n;
          if (functionName === 'rewardsRecipient') return REWARDS;
          if (functionName === 'managerCollectsRevenue') return true;
          if (functionName === 'recipients') return routeBHookPolicy.recipients[Number(args[0])];
        }
        if (addr === OMR) {
          if (functionName === 'totalSupply') return BigInt(routeBPolicy.totalSupplyWei);
          if (functionName === 'decimals') return 18;
          if (functionName === 'balanceOf') return coordinatorOmr;
        }
        if (addr === REWARDS) {
          if (functionName === 'safe') return SAFE;
          if (functionName === 'omr') return OMR;
          if (functionName === 'manager') return POOL_MGR;
          if (functionName === 'rewardVault') return STAKING;
          if (functionName === 'rewardVaultRuntimeHash') return keccak256(CODES[STAKING]);
          if (functionName === 'omrRuntimeHash') return keccak256(CODES[OMR]);
          if (functionName === 'managerRuntimeHash') return keccak256(CODES[POOL_MGR]);
          if (functionName === 'canonicalHookRuntimeHash') return keccak256(CODES[HOOK]);
          if (functionName === 'poolKey') return [ZERO, OMR, 3000, 60, HOOK];
        }
        if (addr === STAKING) {
          if (functionName === 'omr') return OMR;
          if (functionName === 'owner' || functionName === 'governanceSafe') return SAFE;
          if (functionName === 'distributor') return REWARDS;
          if (functionName === 'distributorRuntimeHash') return keccak256(CODES[REWARDS]);
          if (functionName === 'EPOCH_DURATION' || functionName === 'LOCK_DURATION') return 2592000n;
        }
        if (addr === AUCTION) {
          if (functionName === 'token') return OMR;
          if (functionName === 'currency' || functionName === 'validationHook') return ZERO;
          if (functionName === 'launchGate' || functionName === 'fundsRecipient') return COORDINATOR;
          if (functionName === 'launchGateCodeHash') return keccak256(CODES[COORDINATOR]);
          if (functionName === 'tokensRecipient') return SAFE;
          if (functionName === 'totalSupply') return saleAmount;
          if (functionName === 'requiredCurrencyRaised') return BigInt(routeBPolicy.minimumRaiseWei);
          if (functionName === 'launchChainId') return 57073n;
          if (functionName === 'blockNumberish') return 2000n;
          if (functionName === 'startBlock') return 1000n;
          if (functionName === 'endBlock' || functionName === 'claimBlock') return 1500n;
          if (functionName === 'floorPrice') return floor;
          if (functionName === 'tickSpacing') return tick;
          if (functionName === 'MAX_BID_PRICE') return 10n ** 30n;
          if (functionName === 'isGraduated') return false;
          if (functionName === 'currencyRaised') return 5n * E;
          if (functionName === 'clearingPrice') return floor;
        }
        if (addr === COORDINATOR) {
          if (functionName === 'auction') return AUCTION;
          if (functionName === 'omr') return OMR;
          if (functionName === 'auctionCodeHash') return keccak256(CODES[AUCTION]);
          if (functionName === 'treasury' || functionName === 'liquidityOwner' || functionName === 'vig') return SAFE;
          if (functionName === 'founder') return devRecipient;
          if (functionName === 'publicOnly') return true;
          if (functionName === 'tokenReserve') return BigInt(routeBPolicy.lpTokenAmountWei);
          if (functionName === 'poolManager') return POOL_MGR;
          if (functionName === 'positionManager') return POSITION_MGR;
          if (functionName === 'permit2') return PERMIT2;
          if (functionName === 'poolKey') return [ZERO, OMR, 3000, 60, HOOK];
          if (functionName === 'hookCodeHash') return keccak256(CODES[HOOK]);
          if (functionName === 'chainId') return 57073n;
          if (functionName === 'playerMigrationSucceeded' || functionName === 'playerClaimsOpen' || functionName === 'genesisBidsOpen') return false;
          if (functionName === 'playerPriceX96' || functionName === 'liquidityPriceX96') return 0n;
        }
        throw new Error(`Unexpected Route B read(${addr}, ${functionName})`);
      },
      simulateContract: async ({ functionName }) => {
        if (checkpointReverts && functionName === 'checkpointAuction') throw new Error('NotGraduated()');
        return {};
      },
    });

    const ungradRes = await prepareGenesisAuctionOperations({
      manifest: routeBManifest, account: SAFE, client: makeRouteBOpsClient({ checkpointReverts: true, coordinatorOmr: 30_001_000n * E }), nowMs: 1_000_000,
    });
    assert.equal(ungradRes.phase, 'auction_not_graduated');
    assert.deepEqual(ungradRes.gates, ['auction_graduation']);
    assert.deepEqual(ungradRes.transactions.map((t) => t.functionName), ['recoverTokenDust']);

    const ungradEmpty = await prepareGenesisAuctionOperations({
      manifest: routeBManifest, account: SAFE, client: makeRouteBOpsClient({ checkpointReverts: true, coordinatorOmr: 0n }), nowMs: 1_000_000,
    });
    assert.equal(ungradEmpty.phase, 'auction_not_graduated');
    assert.deepEqual(ungradEmpty.transactions, []);

    const staleBool = await prepareGenesisAuctionOperations({
      manifest: routeBManifest, account: SAFE, client: makeRouteBOpsClient({ checkpointReverts: false }), nowMs: 1_000_000,
    });
    assert.equal(staleBool.phase, 'auction_checkpoint_ready');
    assert.deepEqual(staleBool.transactions.map((t) => t.functionName), ['checkpointAuction']);
  });

  // ── 6. R2-H8-003: ethRewardsWorkerConfig accepts unified manifest and filters jobs to eth_* ──
  await check('R2-H8-003: ethRewardsWorkerConfig accepts unified Wave 1 manifest and filters to eth_* jobs', () => {
    const keys = ['ETH_REWARDS_AUTOMATION_ENABLED', 'ETH_REWARDS_MANIFEST_PATH', 'ETH_REWARDS_MANIFEST_SHA256', 'DATABASE_URL'];
    const prev = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    try {
      process.env.ETH_REWARDS_AUTOMATION_ENABLED = 'on';
      process.env.ETH_REWARDS_MANIFEST_PATH = 'ink-wave1.json';
      process.env.ETH_REWARDS_MANIFEST_SHA256 = UNIFIED_INK_SHA;
      process.env.DATABASE_URL = 'postgres://unused.invalid/test';
      const cfg = ethRewardsWorkerConfig({ readFile: () => UNIFIED_INK_BYTES });
      assert.equal(cfg.enabled, true);
      assert.equal(cfg.manifest.chainId, 57073);
      assert.deepEqual(cfg.manifest.jobs.map((j) => j.kind), ['eth_collect', 'eth_fund', 'eth_finalize']);

      // Core-only manifest (zero eth_* jobs) still rejects with eth_manifest_domain_mismatch
      const coreOnly = Buffer.from(JSON.stringify({
        ...UNIFIED_INK_MANIFEST,
        jobs: [{ id: 'refresh_market', kind: 'refresh', target: 'marketState', intervalSeconds: 60 }],
      }));
      process.env.ETH_REWARDS_MANIFEST_SHA256 = sha256(coreOnly);
      assert.throws(() => ethRewardsWorkerConfig({ readFile: () => coreOnly }), { keeperCode: 'eth_manifest_domain_mismatch' });
    } finally {
      for (const k of keys) {
        if (prev[k] === undefined) delete process.env[k];
        else process.env[k] = prev[k];
      }
    }
  });

  // ── 7. R2-H8-004: legacyV1EnvConflicts catches all 8 omitted legacy V1 env vars ──
  await check('R2-H8-004: legacyV1EnvConflicts & preflight reject all 8 newly isolated legacy V1 env vars on Ink/Market V2', () => {
    const baseProd = {
      NODE_ENV: 'production',
      LEGAL_OPERATOR_NAME: 'Omerta Ops LLC',
      LEGAL_POSTAL_ADDRESS: '100 Main St, Miami, FL 33131',
      PRIVACY_CONTACT_EMAIL: 'privacy@omerta.fun',
      DMCA_AGENT_NAME: 'Omerta Legal',
      DMCA_AGENT_EMAIL: 'dmca@omerta.fun',
      DMCA_AGENT_ADDRESS: '100 Main St, Miami, FL 33131',
      DMCA_AGENT_PHONE: '+1-305-555-0100',
      DMCA_AGENT_REGISTERED: 'true',
      PAYMENT_REFUND_POLICY: 'All digital goods are final unless required by law.',
      JWT_SECRET: 'super-high-entropy-jwt-secret-0123456789',
      MARKET_SEED: 'super-high-entropy-market-seed-0123456789',
      MOD_KEY: 'super-high-entropy-mod-key-0123456789',
      SOCIAL_VERIFY_MODE: 'off',
      CHAIN_ID: '57073',
      OMR_CUSTODY_ADDRESS: CUSTODY,
      OMR_GAME_TOKEN_ADDRESS: OMR,
    };
    assert.deepEqual(legacyV1EnvConflicts(baseProd), []);
    assert.deepEqual(preflight(baseProd).errors, []);
    const omitted8 = [
      'OMR_ADDRESS', 'OMERTA_HOOK_ADDRESS', 'POSITION_MANAGER_ADDRESS', 'STATE_VIEW_ADDRESS',
      'DEX_BOT_PK', 'POL_BOT_PK', 'STOCK_VAULT_ADDRESS', 'STOCK_KEEPER_PK',
    ];
    for (const key of omitted8) {
      const env = { ...baseProd, [key]: '0x' + '11'.repeat(20) };
      assert(legacyV1EnvConflicts(env).includes(key), `legacyV1EnvConflicts must catch ${key}`);
      assert(preflight(env).errors.some((e) => e.includes(key)), `preflight must reject ${key}`);
    }
  });

  // ── 8. R2-H4-016: reclaimExpiredVouchers locks account_persistent BEFORE vouchers on kind='omr' ──
  await check('R2-H4-016: reclaimExpiredVouchers enforces canonical account_persistent -> vouchers lock order', async () => {
    const aid = 'f2-reclaim-acct';
    await unitPool.query("INSERT INTO accounts (id, auth_provider, auth_subject, status) VALUES ($1, 'guest', $2, 'active')", [aid, aid]);
    await unitPool.query('INSERT INTO account_persistent (account_id, omr, minted, wallet_address) VALUES ($1, 10, true, $2)', [aid, USER]);
    await unitPool.query(
      "INSERT INTO transactions (id, account_id, currency, amount, reason, at) VALUES ('f2-init', $1, 'omr', 60, 'mission:m1', $2), ('f2-wd', $1, 'omr', -50, 'withdraw:omr', $2)",
      [aid, new Date(0)],
    );
    await unitPool.query(
      `INSERT INTO vouchers (id, account_id, kind, amount, nonce, to_address, deadline, status, claimed_onchain)
       VALUES ('f2-v1', $1, 'omr', 50, 9101, $2, $3, 'signed', false)`,
      [aid, USER, Math.floor(Date.now() / 1000) - 7200],
    );
    const lockOrder = [];
    const wrappedPool = {
      query: (...args) => unitPool.query(...args),
      connect: async () => {
        const c = await unitPool.connect();
        return {
          release: () => c.release(),
          query: async (sql, params) => {
            if (typeof sql === 'string' && /FOR UPDATE/i.test(sql)) {
              if (/FROM account_persistent/i.test(sql)) lockOrder.push('account_persistent');
              if (/FROM vouchers/i.test(sql)) lockOrder.push('vouchers');
            }
            return c.query(sql, params);
          },
        };
      },
    };
    const res = await Chain.reclaimExpiredVouchers(wrappedPool, {
      nonceState: async () => ({ used: false, expired: true }),
    });
    assert.equal(res.omrReclaimed, 50);
    assert.deepEqual(lockOrder, ['account_persistent', 'vouchers'], 'must lock account_persistent BEFORE vouchers');
    const bal = Number((await unitPool.query('SELECT omr FROM account_persistent WHERE account_id=$1', [aid])).rows[0].omr);
    assert.equal(bal, 60);
  });

  // ── 9. R2-H8-005: recordDeedTransfer guards account_id LIKE 'onchain:%' and monotonic (blockNumber, logIndex) ──
  await check('R2-H8-005: recordDeedTransfer blocks state-2 clobbering and enforces monotonic (blockNumber, logIndex)', async () => {
    const alice = 'f2-deed-alice';
    const carol = 'f2-deed-carol';
    const W1 = A(0x4001), W2 = A(0x4002), W3 = A(0x4003);
    for (const [id, w] of [[alice, W1], [carol, W3]]) {
      await unitPool.query("INSERT INTO accounts (id, auth_provider, auth_subject, status) VALUES ($1, 'guest', $2, 'active')", [id, id]);
      await unitPool.query('INSERT INTO account_persistent (account_id, wallet_address, minted) VALUES ($1, $2, true)', [id, w]);
    }
    // Scenario B: state-2 extraction-pending deed (account_id = carol, NOT onchain:%) must ignore delayed Transfer
    const pendingToken = '880001';
    await unitPool.query(
      "INSERT INTO street_deeds (account_id, name, name_lc, district, onchain_token_id, onchain_owner) VALUES ($1, 'Pending Ave', 'pending ave', 'docks', $2, NULL)",
      [carol, pendingToken],
    );
    const clobber = await Chain.recordDeedTransfer(unitPool, { tokenId: pendingToken, from: W1, to: W2, blockNumber: '100', logIndex: 0 });
    assert.equal(clobber.changed, false, 'delayed Transfer must not mutate state-2 non-onchain row');
    const pendingRow = (await unitPool.query('SELECT onchain_owner FROM street_deeds WHERE onchain_token_id=$1', [pendingToken])).rows[0];
    assert.equal(pendingRow.onchain_owner, null);

    // Invalid partial log position rejected
    await assert.rejects(() => Chain.recordDeedTransfer(unitPool, { tokenId: pendingToken, from: W1, to: W2, blockNumber: '100' }));

    // Apply the Wave 2/3 watermark column migration to test full monotonic rollback protection
    await unitPool.query('ALTER TABLE street_deeds ADD COLUMN IF NOT EXISTS last_transfer_block BIGINT');
    await unitPool.query('ALTER TABLE street_deeds ADD COLUMN IF NOT EXISTS last_transfer_log_index BIGINT');
    const liveToken = '880002';
    await unitPool.query(
      "INSERT INTO street_deeds (account_id, name, name_lc, district, onchain_token_id, extracted_by_account) VALUES ($1, 'Noir Blvd', 'noir blvd', 'docks', $2, $3)",
      [`onchain:${liveToken}`, liveToken, alice],
    );
    const t1 = await Chain.recordDeedTransfer(unitPool, { tokenId: liveToken, from: W1, to: W2, blockNumber: '100', logIndex: 1 });
    assert.equal(t1.changed, true);
    const t2 = await Chain.recordDeedTransfer(unitPool, { tokenId: liveToken, from: W2, to: W3, blockNumber: '101', logIndex: 0 });
    assert.equal(t2.changed, true);
    // Replay older Transfer(W1->W2) at (100, 1) -> must be rejected as stale, owner stays W3, no duplicate legend row
    const stale = await Chain.recordDeedTransfer(unitPool, { tokenId: liveToken, from: W1, to: W2, blockNumber: '100', logIndex: 1 });
    assert.equal(stale.changed, false);
    assert.equal(stale.stale, true);
    const samePos = await Chain.recordDeedTransfer(unitPool, { tokenId: liveToken, from: W3, to: W1, blockNumber: '101', logIndex: 0 });
    assert.equal(samePos.stale, true);
    const after = (await unitPool.query('SELECT onchain_owner, last_transfer_block, last_transfer_log_index FROM street_deeds WHERE onchain_token_id=$1', [liveToken])).rows[0];
    assert.equal(after.onchain_owner, W3.toLowerCase());
    assert.equal(String(after.last_transfer_block), '101');
    assert.equal(String(after.last_transfer_log_index), '0');
    const legendCount = Number((await unitPool.query("SELECT COUNT(*) c FROM street_deed_history WHERE account_id=$1 AND kind='sold'", [`onchain:${liveToken}`])).rows[0].c);
    assert.equal(legendCount, 2, 'no 3rd duplicate sold legend row');
    await assert.rejects(() => Chain.recordDeedTransfer(unitPool, { tokenId: liveToken, from: W3, to: W1 }), /canonical Transfer log position/);

    // syncDeedTransferEvents forwards blockNumber and logIndex
    await syncDeedTransferEvents(unitPool, {
      head: async () => 110,
      deedTransferLogs: async () => [{ tokenId: liveToken, from: W3, to: W1, blockNumber: '105', logIndex: 2 }],
    }, { confirmations: 1, startBlock: 100 });
    const afterSync = (await unitPool.query('SELECT onchain_owner, last_transfer_block, last_transfer_log_index FROM street_deeds WHERE onchain_token_id=$1', [liveToken])).rows[0];
    assert.equal(afterSync.onchain_owner, W1.toLowerCase());
    assert.equal(String(afterSync.last_transfer_block), '105');
    assert.equal(String(afterSync.last_transfer_log_index), '2');
  });

  // ── 10. R2-H8-009: omr:deposit principal is exempt from 50% early-exit surcharge while earned OMR stays LIFO-taxed ──
  await check('R2-H8-009: omr:deposit principal escapes 50% early-exit surcharge while newly earned OMR stays LIFO-taxed', async () => {
    const depAcct = 'f2-dep-acct';
    const depWallet = A(0x5001);
    await unitPool.query("INSERT INTO accounts (id, auth_provider, auth_subject, status) VALUES ($1, 'guest', $2, 'active')", [depAcct, depAcct]);
    await unitPool.query('INSERT INTO account_persistent (account_id, omr, minted, wallet_address) VALUES ($1, 0, true, $2)', [depAcct, depWallet]);
    const dep = await Chain.recordOmrDeposit(unitPool, {
      ref: '0xdep:0', sender: depWallet, amountWei: String(100n * E), txHash: '0x' + 'aa'.repeat(32),
    });
    assert.equal(dep.recorded, true);
    assert.equal(dep.amount, 100);

    // Pure deposited principal withdrawn immediately -> 0 early surcharge
    const s0 = await earlySurcharge(unitPool, depAcct, 100, 100);
    assert.equal(s0.surcharge, 0, 'deposited external OMR pays zero early-exit surcharge');
    assert.equal(s0.freshSold, 0);

    // Mix: 100 deposited + 20 freshly earned -> withdrawing 30 taxes the 20 earned via LIFO and leaves 10 deposited surcharge-free
    await unitPool.query("UPDATE account_persistent SET omr = omr + 20 WHERE account_id=$1", [depAcct]);
    await unitPool.query(
      "INSERT INTO transactions (id, account_id, currency, amount, reason, at) VALUES ('f2-earn-20', $1, 'omr', 20, 'mission:m1', now())",
      [depAcct],
    );
    const sMix = await earlySurcharge(unitPool, depAcct, 120, 30);
    assert.equal(sMix.freshSold, 20, 'LIFO taxes all 20 freshly earned OMR');
    assert(sMix.surcharge >= 9.9 && sMix.surcharge <= 10.01, `expected ~10 OMR surcharge on 20 fresh, got ${sMix.surcharge}`);
  });

  // ── 11. R2-H8-010: Bonds.recordBond refuses onchainPayout without txHash, keeping bond invariants clean ──
  await check('R2-H8-010: Bonds.recordBond rejects onchainPayout with null txHash and keeps runBondInvariants green', async () => {
    await Bonds.fundBondTranche(unitPool, 10_000);
    await assert.rejects(
      () => Bonds.recordBond(unitPool, {
        nonce: 99001, principalEth: 1, onchainPayout: 1000,
        onchainPol: 0.375, onchainDev: 0.15, onchainRwa: 0.25, onchainVig: 0.225, txHash: null,
      }),
      (err) => err.code === 'tx_hash',
    );
    const inv = await Bonds.runBondInvariants(unitPool);
    assert.equal(inv.ok, true, `bond invariants clean: ${JSON.stringify(inv.checks.filter((c) => !c.ok))}`);

    const ledgerInv = await runLedgerInvariants(unitPool, { alert: false });
    assert.equal(ledgerInv.ok, true, `unitPool §10.4 invariants clean: ${JSON.stringify(ledgerInv.checks.filter((c) => !c.ok))}`);
  });
} finally {
  await unitPool.end();
}

// ── 12 & 13. Full HTTP server tests for R2-H8-008 (Store.payPackagePlex state gates), R2-H8-011 (boolean coercion), and §10.4 invariants ──
const app = await buildServer();
const pool = app.pool;
const call = async (method, url, { token, mod, body } = {}) => {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (mod) headers['x-mod-key'] = process.env.MOD_KEY;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const r = await app.inject({ method, url, headers, payload: body });
  let parsed = null;
  try { parsed = r.json(); } catch { parsed = r.body; }
  return { code: r.statusCode, body: parsed };
};

try {
  // R2-H8-008: Store.payPackagePlex enforces jailed, hospitalized, safeHoused, witproActive
  await check('R2-H8-008: POST /v1/store/plex/:sku enforces jailed, hospitalized, safeHoused, and witproActive', async () => {
    const reg = await call('POST', '/v1/auth/guest', { body: {} });
    assert.equal(reg.code, 200, JSON.stringify(reg.body));
    const token = reg.body.token;
    const ch = await call('POST', '/v1/character', { token, body: { name: 'StoreGateGuy' } });
    assert.equal(ch.code, 200, JSON.stringify(ch.body));
    const cid = ch.body.character?.id ?? ch.body.id;
    assert(cid, `character id returned: ${JSON.stringify(ch.body)}`);
    const aid = (await pool.query('SELECT account_id FROM characters WHERE id=$1', [cid])).rows[0].account_id;
    // Grant ledgered OMR via mission:m1 so §10.4 conservation stays exact
    await pool.query('UPDATE account_persistent SET omr = omr + 500000 WHERE account_id=$1', [aid]);
    await pool.query("INSERT INTO transactions (id, account_id, currency, amount, reason) VALUES ('f2-store-omr', $1, 'omr', 500000, 'mission:m1')", [aid]);

    const cases = [
      ['jail_until', 'jailed', 'revive_3'],
      ['hosp_until', 'hosp', 'revive_5'],
      ['safe_until', 'safe', 'season_pass'],
      ['witpro_until', 'witpro', 'wire_month'],
    ];
    for (const [col, expectedErr, sku] of cases) {
      await pool.query('UPDATE characters SET jail_until=NULL, hosp_until=NULL, safe_until=NULL, witpro_until=NULL WHERE id=$1', [cid]);
      await pool.query(`UPDATE characters SET ${col} = now() + interval '15 minutes' WHERE id=$1`, [cid]);
      const res = await call('POST', `/v1/store/plex/${sku}`, { token });
      assert.equal(res.code, 400, `${col} must block /v1/store/plex/${sku}`);
      assert.equal(res.body.error, expectedErr);
    }
    const acctAfter = (await pool.query('SELECT omr, respawn_tokens FROM account_persistent WHERE account_id=$1', [aid])).rows[0];
    assert.equal(Number(acctAfter.omr), 500000, 'zero OMR burned on blocked attempts');
    assert.equal(Number(acctAfter.respawn_tokens), 0, 'zero respawn tokens granted');

    // Clear gates -> valid purchase succeeds
    await pool.query('UPDATE characters SET jail_until=NULL, hosp_until=NULL, safe_until=NULL, witpro_until=NULL WHERE id=$1', [cid]);
    const okRes = await call('POST', '/v1/store/plex/revive_3', { token });
    assert.equal(okRes.code, 200, JSON.stringify(okRes.body));
    const acctDone = (await pool.query('SELECT respawn_tokens FROM account_persistent WHERE account_id=$1', [aid])).rows[0];
    assert.equal(Number(acctDone.respawn_tokens), 3);
  });

  // R2-H8-011: Boolean / blank coercion rejected across mod/financial endpoints & domain functions
  await check('R2-H8-011: boolean and blank numeric inputs rejected across bond/bank/drop/treasury endpoints', async () => {
    await Bonds.fundBondTranche(pool, 100_000);
    // 1. /v1/mod/bond/simulate
    for (const payload of [
      { nonce: 1, principalEth: true, price: 5000, discountBps: 500 },
      { nonce: 2, principalEth: 1, price: true, discountBps: 500 },
      { nonce: 3, principalEth: 1, price: 5000, discountBps: false },
      { nonce: 4, principalEth: '   ', price: 5000 },
    ]) {
      const r = await call('POST', '/v1/mod/bond/simulate', { mod: true, body: payload });
      assert.equal(r.code, 400, `bond/simulate must reject ${JSON.stringify(payload)}, got ${r.code}`);
    }
    // 2. /v1/mod/bank/buy
    for (const payload of [
      { ref: 'b-bool-1', spent: true, omr: 100 },
      { ref: 'b-bool-2', spent: 100, omr: true },
      { ref: 'b-bool-3', spent: '', omr: 100 },
      { ref: 'b-bool-4', spent: [10], omr: 100 },
    ]) {
      const r = await call('POST', '/v1/mod/bank/buy', { mod: true, body: payload });
      assert.equal(r.code, 400, `bank/buy must reject ${JSON.stringify(payload)}, got ${r.code}`);
    }
    // 3. /v1/mod/drop/load
    for (const badOmr of [true, false, null, '', '   ', [], {}]) {
      const r = await call('POST', '/v1/mod/drop/load', { mod: true, body: { rows: [{ wallet: USER, omr: badOmr }] } });
      assert.equal(r.code, 400, `drop/load must reject omr=${JSON.stringify(badOmr)}, got ${r.code}`);
    }
    // 4. /v1/mod/treasury/keeper (priceEthPerUnit boolean/blank/array coercion)
    await pool.query("INSERT INTO rwa_revenue (source, ref, rwa_eth) VALUES ('bond', 'f2-rwa-1', 5)");
    await Treasury.recordStockBuy(pool, { ref: 'f2-seed-tsla', ticker: 'TSLA', units: 1, ethSpent: 1, txHash: '0x' + 'bb'.repeat(32), bootstrap: true });
    for (const payload of [
      { ticker: 'TSLA', price: true, maxEth: 0.5 },
      { ticker: 'TSLA', price: '', maxEth: 0.5 },
      { ticker: 'TSLA', price: [1], maxEth: 0.5 },
      { ticker: 'TSLA', price: 1, maxEth: true },
      { ticker: 'TSLA', price: 1, maxEth: '   ' },
    ]) {
      const r = await call('POST', '/v1/mod/treasury/keeper', { mod: true, body: payload });
      assert.equal(r.code, 400, `treasury/keeper must reject ${JSON.stringify(payload)}, got ${r.code}`);
    }
    // Direct domain checks as well
    await assert.rejects(() => Bank.recordBankBuy(pool, { ref: 'direct-bool', spent: true, omrBought: true }));
    await assert.rejects(() => Drop.loadAllocations(pool, [{ wallet: USER, omr: true }]));
    await assert.rejects(() => Treasury.runStockBuyback(pool, { ticker: 'TSLA', priceEthPerUnit: true }));
  });

  // §10.4 Invariants check on full server DB
  await check('§10.4 ledger invariants stay drift-0 after all F2 flows', async () => {
    const inv = await runLedgerInvariants(pool, { alert: false });
    assert.equal(inv.ok, true, `all §10.4 invariants must pass: ${JSON.stringify(inv.checks.filter((c) => !c.ok))}`);
    for (const name of ['$OMR conservation', 'reason vocabulary', 'omr deposits backed', 'plex mint retired']) {
      const c = inv.checks.find((x) => x.name === name);
      assert(c, `invariant "${name}" exists`);
      assert.equal(c.ok, true, `invariant "${name}" ok: ${JSON.stringify(c)}`);
    }
  });
} finally {
  await app.close();
}

console.log(`✅ Round 2 F2 audit regression suite passed (${passed} checks)`);
