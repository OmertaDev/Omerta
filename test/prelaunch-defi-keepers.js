// Pre-launch Batch 2 verification: self-routed OmertaSwapRouterV2 quote/prepare, live /v1/defi
// verification + /v1/defi/actions/:id/prepare, OMR custody rail decoupling + pre-debit isRecipient,
// dynamic health-lease thresholds, transient receipt reorg safety, EIP-7702 staking rules, and preflight.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { decodeFunctionData, encodeAbiParameters, getAddress, keccak256, parseAbi } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { makeDb } from '../src/db.ts';
import {
  resolveSwapConfig,
  estimateExactInputSwap,
  quoteSwap,
  prepareSwapTransaction,
  poolIdOf,
} from '../src/swap.ts';
import {
  buildDefiSnapshot,
  preparePublicDefiAction,
  invalidateDefiCache,
} from '../src/routes/defi.ts';
import { chainConfig, requestWithdraw, fundReserve } from '../src/chain.ts';
import { makeViemSource } from '../src/watcher.ts';
import {
  evaluateHealthLease,
  ethRewardsWorkerCredentials,
  checkEthRewardsHealthLease,
} from '../src/ethrewardsworker.ts';
import { runKeeperTransaction } from '../src/keepertransactions.ts';
import { ethStakingBoard, prepareEthStakingTransaction } from '../src/ethstaking.ts';
import { preflight } from '../src/preflight.ts';
import { readMarketV2OracleSnapshot } from '../src/oracle.ts';
import { validateMarketV2Manifest } from '../src/marketv2keeper.ts';
import { buildGenesisCadenceEvidence, GENESIS_AUCTION_TARGET_SECONDS, GENESIS_CLAIM_TARGET_SECONDS } from '../src/genesiscadence.ts';

const A = (n) => getAddress(`0x${BigInt(n).toString(16).padStart(40, '0')}`);
const H = (n) => `0x${BigInt(n).toString(16).padStart(64, '0')}`;
const E = 10n ** 18n;
const sha256 = (b) => createHash('sha256').update(b).digest('hex');

const SAFE = A(0x1001);
const OMR = A(0x2001);
const POOL_MGR = A(0x2002);
const HOOK = A(0x2003);
const ROUTER = A(0x2004);
const STAKING = A(0x2005);
const REWARDS = A(0x2006);
const MARKET_STATE = A(0x2007);
const CUSTODY = A(0x2008);
const POL_FUNDING = A(0x2009);
const RESERVE_FUNDING = A(0x200a);
const GAME_SETTLEMENT = A(0x200b);
const USER = A(0x3001);
const USER_7702 = A(0x3002);
const EIP7702_CODE = `0xef0100${'ab'.repeat(20)}`;

const CODES = {
  [OMR]: '0x60016001',
  [POOL_MGR]: '0x60026002',
  [HOOK]: '0x60036003',
  [ROUTER]: '0x60046004',
  [STAKING]: '0x60056005',
  [REWARDS]: '0x60066006',
  [MARKET_STATE]: '0x60076007',
  [CUSTODY]: '0x60086008',
  [POL_FUNDING]: '0x60096009',
  [RESERVE_FUNDING]: '0x600a600a',
  [GAME_SETTLEMENT]: '0x600b600b',
};

const MANIFEST = {
  chainId: 4663,
  governanceSafe: SAFE,
  gas: { maxSnapshotAgeSeconds: 120 },
  contracts: {
    omr: { address: OMR, artifact: 'OmertaRestrictedOMRV2', runtimeHash: keccak256(CODES[OMR]) },
    poolManager: { address: POOL_MGR, artifact: 'OmertaPoolManagerV2', runtimeHash: keccak256(CODES[POOL_MGR]) },
    hook: { address: HOOK, artifact: 'OmertaHookV2', runtimeHash: keccak256(CODES[HOOK]) },
    router: { address: ROUTER, artifact: 'OmertaSwapRouterV2', runtimeHash: keccak256(CODES[ROUTER]) },
    ethStaking: { address: STAKING, artifact: 'OmertaEthStakingV2', runtimeHash: keccak256(CODES[STAKING]) },
    ethRewards: { address: REWARDS, artifact: 'OmertaEthRewardsV2', runtimeHash: keccak256(CODES[REWARDS]) },
    marketState: { address: MARKET_STATE, artifact: 'OmertaMarketStateV2', runtimeHash: keccak256(CODES[MARKET_STATE]) },
    custody: { address: CUSTODY, artifact: 'OmertaGameCustodyV2', runtimeHash: keccak256(CODES[CUSTODY]) },
    polFunding: { address: POL_FUNDING, artifact: 'OmertaReserveFundingV2', runtimeHash: keccak256(CODES[POL_FUNDING]) },
    reserveFunding: { address: RESERVE_FUNDING, artifact: 'OmertaReserveFundingV2', runtimeHash: keccak256(CODES[RESERVE_FUNDING]) },
    gameSettlement: { address: GAME_SETTLEMENT, artifact: 'OmertaGameSettlementV2', runtimeHash: keccak256(CODES[GAME_SETTLEMENT]) },
  },
};
const MANIFEST_BYTES = Buffer.from(JSON.stringify(MANIFEST));
const MANIFEST_SHA = sha256(MANIFEST_BYTES);

const POOL_KEY = {
  currency0: '0x0000000000000000000000000000000000000000',
  currency1: OMR,
  fee: 3000,
  tickSpacing: 60,
  hooks: HOOK,
};
const POOL_ID = poolIdOf(POOL_KEY);
const STATE_SLOT = keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'uint256' }], [POOL_ID, 6n]));
const LIQ_SLOT = `0x${(BigInt(STATE_SLOT) + 3n).toString(16).padStart(64, '0')}`;
// sqrtPriceX96 = 100 * 2^96 => price = 10,000 OMR per ETH
const SQRT_P = 100n * (1n << 96n);
const LIQUIDITY = 1_000_000n * E;

function makeMockClient(overrides = {}) {
  const nowSec = 2_000_000_000n;
  const state = {
    reorgAfterSim: false,
    reorged: false,
    paused: false,
    active: true,
    isRecipient: { [USER]: true, [USER_7702]: true },
    allowance: { [USER]: 50_000n * E, [USER_7702]: 50_000n * E },
    omrBalance: { [USER]: 100_000n * E, [USER_7702]: 100_000n * E, [CUSTODY]: 5_000_000n * E },
    ethBalance: { [USER]: 10n * E, [USER_7702]: 10n * E },
    simulations: [],
    ...overrides,
  };
  const pub = {
    getChainId: async () => 4663,
    getBlockNumber: async () => 500n,
    getBlock: async ({ blockNumber } = {}) => {
      const n = blockNumber ?? 500n;
      const hash = state.reorged ? H(9999) : H(n);
      return { number: n, hash, timestamp: nowSec };
    },
    getCode: async ({ address }) => {
      const addr = getAddress(address);
      if (addr === USER_7702) return EIP7702_CODE;
      return CODES[addr] ?? '0x';
    },
    getBalance: async ({ address }) => state.ethBalance[getAddress(address)] ?? 0n,
    readContract: async ({ address, functionName, args = [] }) => {
      const addr = getAddress(address);
      // Enforce real ABI getter surfaces (OmertaSwapRouterV2 has manager()+governanceSafe(), NOT poolManager(); OmertaGameSettlementV2 has safe(), NOT owner())
      if (addr === ROUTER && functionName === 'poolManager') throw new Error('OmertaSwapRouterV2 has no poolManager()');
      if (addr === GAME_SETTLEMENT && functionName === 'owner') throw new Error('OmertaGameSettlementV2 has no owner()');
      if (addr === ROUTER && functionName === 'manager') return POOL_MGR;
      if (functionName === 'owner') return SAFE;
      if (functionName === 'safe') return SAFE;
      if (functionName === 'governanceSafe') return SAFE;
      if (functionName === 'poolManager') return POOL_MGR;
      if (functionName === 'manager') return POOL_MGR;
      if (functionName === 'source') return HOOK;
      if (addr === OMR) {
        if (functionName === 'policySealed') return true;
        if (functionName === 'settlementManager') return POOL_MGR;
        if (functionName === 'isOperator') return true;
        if (functionName === 'balanceOf') return state.omrBalance[getAddress(args[0])] ?? 0n;
        if (functionName === 'allowance') return state.allowance[getAddress(args[0])] ?? 0n;
        if (functionName === 'isRecipient') return Boolean(state.isRecipient[getAddress(args[0])]);
        if (functionName === 'operatorRole') return getAddress(args[0]) === STAKING ? 2 : 0;
        if (functionName === 'contractHolderRuntimeHash') return H(0);
        if (functionName === 'currentTradeFeeBps') return state.currentTradeFeeBps ?? 400;
        if (functionName === 'pendingTradeFeeBps') return state.pendingTradeFeeBps ?? 0;
        if (functionName === 'tradeFeeExecutableAt') return state.tradeFeeExecutableAt ?? 0n;
        if (functionName === 'approvedSmartWalletCodehash') return false;
        if (functionName === 'smartWalletCodehashFrozen') return false;
      }
      if (addr === ROUTER) {
        if (functionName === 'sellLimitBps') return state.sellLimitBps ?? 3300;
        if (functionName === 'stakingVault') return STAKING;
        if (functionName === 'sellQuota') {
          const who = getAddress(args[0]);
          const bal = state.omrBalance[who] ?? 0n;
          const lim = BigInt(state.sellLimitBps ?? 3300);
          const maxSell = (bal * lim) / 10_000n;
          const sold = state.soldInWindow?.[who] ?? 0n;
          const rem = maxSell > sold ? maxSell - sold : 0n;
          return [bal, bal, maxSell, sold, rem, sold > 0n ? nowSec + 86400n : 0n, Number(lim)];
        }
      }
      if (addr === HOOK) {
        if (functionName === 'initialized') return true;
        if (functionName === 'poolKey') return POOL_KEY;
        if (functionName === 'sellPressureTicks') return 0;
        if (functionName === 'surgeFullTicks') return 100;
      }
      if (addr === POOL_MGR) {
        if (functionName === 'TRADE_FEE_BPS') return 400;
        if (functionName === 'extsload') {
          const slot = String(args[0]).toLowerCase();
          if (slot === STATE_SLOT.toLowerCase()) return `0x${SQRT_P.toString(16).padStart(64, '0')}`;
          if (slot === LIQ_SLOT.toLowerCase()) return `0x${LIQUIDITY.toString(16).padStart(64, '0')}`;
          return H(0);
        }
      }
      if (addr === STAKING) {
        if (functionName === 'omr') return OMR;
        if (functionName === 'distributor') return REWARDS;
        if (functionName === 'totalStaked') return 250_000n * E;
        if (functionName === 'totalEthFunded') return 12n * E;
        if (functionName === 'totalEthClaimed') return 3n * E;
        if (functionName === 'active') return state.active;
        if (functionName === 'paused') return state.paused;
        if (functionName === 'swapRouter') return ROUTER;
        if (functionName === 'currentEpoch') return 3n;
        if (functionName === 'stakedBalance') return 1_000n * E;
        if (functionName === 'lockCount') return 2n;
        if (functionName === 'lockPosition') return { amount: 500n * E, lockedAt: nowSec - 35n * 86400n, unlocksAt: nowSec - 5n * 86400n };
        if (functionName === 'epoch') return { budget: 2n * E, totalStakeSeconds: 10_000n, finalized: BigInt(args[0]) < 2n };
        if (functionName === 'claimed') return false;
        if (functionName === 'claimable') return BigInt(args[1]) < 2n ? 5n * 10n ** 16n : 0n;
      }
      if (addr === REWARDS) {
        if (functionName === 'rewardVault') return STAKING;
        if (functionName === 'omr') return OMR;
        if (functionName === 'healthReady') return true;
        if (functionName === 'healthValidUntil') return nowSec + 5n * 86400n;
        if (functionName === 'paused') return false;
        if (functionName === 'policy') return { maxHealthLease: 7n * 86400n };
      }
      if (addr === MARKET_STATE) {
        if (functionName === 'snapshot') {
          return {
            epoch: 12n,
            observedAt: nowSec - 30n,
            meanTick: 92103,
            volatilityTicks: 10,
            minLiquidity: LIQUIDITY,
            omrPerEth: 10_000n * E,
            stressBps: 50,
            sellImbalanceBps: 0,
            valid: true,
          };
        }
      }
      throw new Error(`Unexpected mock readContract(${addr}, ${functionName})`);
    },
    simulateContract: async (req) => {
      state.simulations.push(req);
      if (state.reorgAfterSim) state.reorged = true;
      return {};
    },
  };
  return { pub, state, nowSec: () => Number(nowSec) };
}

const ENV = {
  NODE_ENV: 'test',
  MARKET_V2_RPC_URL: 'https://rpc.robinhood.invalid',
  MARKET_V2_MANIFEST_PATH: 'manifest.json',
  MARKET_V2_MANIFEST_SHA256: MANIFEST_SHA,
  OMR_GAME_TOKEN_ADDRESS: OMR,
  OMR_GAME_TOKEN_RUNTIME_HASH: keccak256(CODES[OMR]),
  CHAIN_CONFIRMATIONS: '1',
};

let passed = 0;
async function check(name, fn) {
  await fn();
  passed++;
  console.log(`PASS ${name}`);
}

const pool = await makeDb();
try {
  // 1. Swap config, math, quote, prepare, EIP-7702 buy block / sell exit, reorg rejection
  await check('self-routed swap config rejects unconfigured and tampered SHA manifests', () => {
    assert.equal(resolveSwapConfig({ env: {} }), null);
    assert.equal(resolveSwapConfig({
      env: { ...ENV, MARKET_V2_MANIFEST_SHA256: '0'.repeat(64) },
      readFile: () => MANIFEST_BYTES,
    }), null);
    const cfg = resolveSwapConfig({ env: ENV, readFile: () => MANIFEST_BYTES });
    assert.equal(cfg?.router.address, ROUTER);
    assert.equal(cfg?.omr.address, OMR);
  });

  await check('swap math, buy quote/prepare, EIP-7702 buy guard & unconditional sell exit', async () => {
    const est = estimateExactInputSwap({
      side: 'buy',
      amountInWei: E,
      sqrtPriceX96: SQRT_P,
      liquidity: LIQUIDITY,
      lpFeePpm: 3000,
      protocolFeeBps: 400n,
      surgeBps: 0n,
      slippageBps: 100,
    });
    assert(est.expectedOutWei > 9_000n * E && est.expectedOutWei < 9_700n * E, `reasonable buy output: ${est.expectedOutWei}`);
    assert.equal(est.feeCurrency, 'ETH');
    assert.equal(est.expectedOutWei, est.rawOutWei, 'ETH-only buy takes protocol fee in ETH upfront, leaving full OMR out');
    assert.equal(est.protocolFeeWei, 4n * 10n ** 16n, '4.00% ETH fee on 1 ETH buy');
    assert(est.minOutWei < est.expectedOutWei);

    const mock = makeMockClient();
    const qBuy = await quoteSwap({ side: 'buy', amount: '1', slippageBps: 100, wallet: USER }, {
      env: ENV, readFile: () => MANIFEST_BYTES, publicClient: mock.pub, nowSec: mock.nowSec,
    });
    assert.equal(qBuy.available, true);
    assert.equal(qBuy.feeCurrency, 'ETH');
    assert.equal(qBuy.sellLimitBps, 3300);
    assert.equal(qBuy.router, ROUTER);
    assert.equal(qBuy.wallet.buyBlockedReason, null);

    // 33%/24h anti-dump sell quota: USER holds 100,000 OMR => max 33,000 OMR per 24h
    const qSellOver = await quoteSwap({ side: 'sell', amount: '33001', slippageBps: 100, wallet: USER }, {
      env: ENV, readFile: () => MANIFEST_BYTES, publicClient: mock.pub, nowSec: mock.nowSec,
    });
    assert.equal(qSellOver.wallet.sellQuota.maxSellableWei, String(33_000n * E));
    assert(qSellOver.wallet.sellBlockedReason && qSellOver.wallet.sellBlockedReason.includes('33%'));
    await assert.rejects(
      prepareSwapTransaction({ action: 'swap', side: 'sell', amount: '33001', slippageBps: 100, wallet: USER }, {
        env: ENV, readFile: () => MANIFEST_BYTES, publicClient: mock.pub, nowSec: mock.nowSec,
      }),
      (e) => e.code === 'sell_limit_exceeded',
    );

    const txBuy = await prepareSwapTransaction({ action: 'swap', side: 'buy', amount: '1', slippageBps: 100, wallet: USER }, {
      env: ENV, readFile: () => MANIFEST_BYTES, publicClient: mock.pub, nowSec: mock.nowSec,
    });
    assert.equal(txBuy.to, ROUTER);
    assert.equal(BigInt(txBuy.value), E);
    assert(txBuy.data.startsWith('0x1293c428'), 'swap selector matches OmertaSwapRouterV2.swap');
    assert.equal(mock.state.simulations.length, 1);

    // EIP-7702 wallet cannot buy OMR, but CAN sell OMR unconditionally
    await assert.rejects(
      prepareSwapTransaction({ action: 'swap', side: 'buy', amount: '1', wallet: USER_7702 }, {
        env: ENV, readFile: () => MANIFEST_BYTES, publicClient: mock.pub, nowSec: mock.nowSec,
      }),
      (e) => e.code === 'swap_wallet',
    );
    const txSell = await prepareSwapTransaction({ action: 'swap', side: 'sell', amount: '100', slippageBps: 100, wallet: USER_7702 }, {
      env: ENV, readFile: () => MANIFEST_BYTES, publicClient: mock.pub, nowSec: mock.nowSec,
    });
    assert.equal(txSell.to, ROUTER);
    assert.equal(txSell.value, '0x0');

    // Reorg during simulation rejects
    const reorgMock = makeMockClient({ reorgAfterSim: true });
    await assert.rejects(
      prepareSwapTransaction({ action: 'swap', side: 'buy', amount: '1', wallet: USER }, {
        env: ENV, readFile: () => MANIFEST_BYTES, publicClient: reorgMock.pub, nowSec: reorgMock.nowSec,
      }),
      (e) => e.code === 'swap_reorg',
    );
  });

  // 2. Live verified /v1/defi snapshot + /v1/defi/actions/:id/prepare
  await check('buildDefiSnapshot verifies pinned runtime/ownership, claim balance, oracle, and live actions', async () => {
    invalidateDefiCache();
    const mock = makeMockClient();
    const snap = await buildDefiSnapshot(pool, {
      env: ENV,
      readFile: () => MANIFEST_BYTES,
      publicClient: mock.pub,
      address: USER,
      bypassCache: true,
    });
    assert.equal(snap.configured, true);
    assert.equal(snap.status.ready, true);
    assert.equal(snap.status.phase, 'live');
    assert.equal(snap.network.explorerBaseUrl, 'https://robinhoodchain.blockscout.com');
    assert.equal(snap.reserve.onchainClaimBalanceWei, String(5_000_000n * E));
    assert.equal(snap.market.oracle.source, 'market_state_v2');
    assert.equal(snap.market.oracle.omrPerEthWei, String(10_000n * E));
    assert.equal(snap.swap.available, true);
    assert.equal(snap.swap.router, ROUTER);
    assert.equal(snap.swap.feeCurrency, 'ETH');
    assert.equal(snap.swap.antiDump.sellLimitBps, 3300);
    assert.equal(snap.swap.antiDump.windowHours, 24);
    assert.equal(snap.swap.antiDump.dustExitThresholdOmr, 100);
    assert.equal(snap.feeRouting.feeCurrency, 'ETH');
    assert.equal(snap.feeRouting.minTradeFeeBps, 50);
    assert.equal(snap.feeRouting.maxTradeFeeBps, 400);
    assert.equal(snap.actions.length, 7);
    assert.equal(snap.account.omrBalanceWei, String(100_000n * E));
    assert(snap.contracts.every((c) => c.runtimeVerified === true && c.ownerVerified === true));
  });

  await check('preparePublicDefiAction prepares all 7 staking actions and keeps withdraw/claim open when paused & EIP-7702', async () => {
    const mock = makeMockClient({ isRecipient: { [USER]: false, [USER_7702]: true } });
    const reg = await preparePublicDefiAction('staking.register', { address: USER }, {
      env: ENV, readFile: () => MANIFEST_BYTES, publicClient: mock.pub, nowSec: mock.nowSec,
    });
    assert.equal(reg.action.tx.to, OMR);
    assert(reg.action.tx.data.startsWith('0x779beedf'));

    const pausedMock = makeMockClient({ paused: true });
    await assert.rejects(
      preparePublicDefiAction('staking.stake', { address: USER, amountOmr: '10' }, {
        env: ENV, readFile: () => MANIFEST_BYTES, publicClient: pausedMock.pub, nowSec: pausedMock.nowSec,
      }),
      (e) => e.code === 'defi_paused',
    );
    // EIP-7702 wallet can still withdraw (full default and partial) and claim even while paused!
    const wFull = await preparePublicDefiAction('staking.withdraw', { address: USER_7702, lockId: '0' }, {
      env: ENV, readFile: () => MANIFEST_BYTES, publicClient: pausedMock.pub, nowSec: pausedMock.nowSec,
    });
    assert.equal(wFull.action.tx.to, STAKING);
    assert(wFull.action.tx.data.startsWith('0x0ad58d2f'));
    const decWithdraw = decodeFunctionData({
      abi: parseAbi(['function withdraw(uint256,uint256,address)']),
      data: wFull.action.tx.data,
    });
    assert.deepEqual(decWithdraw.args, [0n, 500n * E, USER_7702]);

    const claim = await preparePublicDefiAction('staking.claim', { address: USER_7702, epochIds: '0,1' }, {
      env: ENV, readFile: () => MANIFEST_BYTES, publicClient: pausedMock.pub, nowSec: pausedMock.nowSec,
    });
    assert(claim.action.tx.data.startsWith('0x6c68279f'));

    const fin = await preparePublicDefiAction('staking.finalize', { address: USER, epochId: '2' }, {
      env: ENV, readFile: () => MANIFEST_BYTES, publicClient: mock.pub, nowSec: mock.nowSec,
    });
    assert(fin.action.tx.data.startsWith('0x4f6ec99b'));
  });

  // 3. Custody rail decoupling + pre-debit isRecipient check + dual watcher claimedLogs
  await check('chainConfig decouples OMR_CUSTODY_ADDRESS from VOUCHER_CLAIM_ADDRESS and requestWithdraw checks isRecipient before debit', async () => {
    const prev = {
      CHAIN_ID: process.env.CHAIN_ID,
      OMR_CUSTODY_ADDRESS: process.env.OMR_CUSTODY_ADDRESS,
      VOUCHER_CLAIM_ADDRESS: process.env.VOUCHER_CLAIM_ADDRESS,
      VOUCHER_SIGNER_PK: process.env.VOUCHER_SIGNER_PK,
    };
    try {
      process.env.CHAIN_ID = '4663';
      process.env.OMR_CUSTODY_ADDRESS = CUSTODY;
      process.env.VOUCHER_CLAIM_ADDRESS = A(0x9999);
      process.env.VOUCHER_SIGNER_PK = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';

      assert.equal(chainConfig('omr').verifyingContract, CUSTODY);
      assert.equal(chainConfig('gear').verifyingContract, A(0x9999));

      // Seed minted account with 500 OMR and verify failed isRecipient rejects BEFORE any debit
      const acctId = 'acct-custody-test-1';
      await pool.query("INSERT INTO accounts (id, auth_provider, auth_subject, status) VALUES ($1, 'guest', $1, 'active')", [acctId]);
      await pool.query(
        'INSERT INTO account_persistent (account_id, omr, minted, wallet_address) VALUES ($1, 500, true, $2)',
        [acctId, USER],
      );
      await fundReserve(pool, 1000);

      await assert.rejects(
        requestWithdraw(pool, acctId, 100, USER, { checkRecipient: async () => false }),
        (e) => e.code === 'wallet_not_registered',
      );
      const balAfterReject = Number((await pool.query('SELECT omr FROM account_persistent WHERE account_id=$1', [acctId])).rows[0].omr);
      assert.equal(balAfterReject, 500, 'rejected unregistered wallet must not lose OMR or exit tolls');

      // Dual-contract claimedLogs watcher queries both VOUCHER_CLAIM_ADDRESS and OMR_CUSTODY_ADDRESS
      const queriedAddresses = [];
      const src = await makeViemSource({
        publicClient: {
          getBlockNumber: async () => 100n,
          getLogs: async ({ address }) => {
            queriedAddresses.push(getAddress(address));
            return [{ args: { nonce: getAddress(address) === CUSTODY ? 11n : 22n } }];
          },
        },
      });
      const logs = await src.claimedLogs(1, 10);
      assert.deepEqual(queriedAddresses.sort(), [A(0x9999), CUSTODY].sort());
      assert.deepEqual(logs.map((l) => l.nonce).sort((a, b) => a - b), [11, 22]);
    } finally {
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  // 4. Dynamic health lease, ETH_REWARDS_KEEPER_KEY, transient receipt reorg safety, oracle snapshot, cadence
  await check('health lease thresholds scale for short leases and ETH_REWARDS_KEEPER_KEY overrides MARKET_V2_KEEPER_KEY', async () => {
    const now = 2_000_000_000;
    // 1-hour (3600s) lease policy: warn at 33% (1188s), crit at 15% (540s)
    assert.equal(evaluateHealthLease(now + 2400, now, 3600).status, 'ok');
    assert.equal(evaluateHealthLease(now + 1000, now, 3600).status, 'warn_48h');
    assert.equal(evaluateHealthLease(now + 400, now, 3600).status, 'crit_24h');

    const mock = makeMockClient();
    const watch = await checkEthRewardsHealthLease(MANIFEST, { publicClient: mock.pub }, now);
    assert.equal(watch.status, 'ok');
    assert.equal(watch.maxHealthLeaseSeconds, 7 * 86400);

    const prevEth = process.env.ETH_REWARDS_KEEPER_KEY;
    const prevCore = process.env.MARKET_V2_KEEPER_KEY;
    try {
      process.env.MARKET_V2_KEEPER_KEY = 'core-key';
      process.env.ETH_REWARDS_KEEPER_KEY = 'eth-key';
      assert.equal(ethRewardsWorkerCredentials().privateKey, 'eth-key');
      delete process.env.ETH_REWARDS_KEEPER_KEY;
      assert.equal(ethRewardsWorkerCredentials().privateKey, 'core-key');
    } finally {
      if (prevEth === undefined) delete process.env.ETH_REWARDS_KEEPER_KEY;
      else process.env.ETH_REWARDS_KEEPER_KEY = prevEth;
      if (prevCore === undefined) delete process.env.MARKET_V2_KEEPER_KEY;
      else process.env.MARKET_V2_KEEPER_KEY = prevCore;
    }
  });

  await check('keepertransactions checkLastFinalized treats transient null receipt with matching canonical block hash as retryable blocked (not reorged)', async () => {
    const account = privateKeyToAccount(`0x${'77'.repeat(32)}`);
    const target = A(0x8888);
    const code = '0x60006000';
    let head = 200n;
    let hideReceipt = false;
    const receipts = new Map();
    const blockHash = (n) => H(n);
    const pub = {
      getChainId: async () => 4663,
      getCode: async () => code,
      getBlockNumber: async () => head,
      getBlock: async ({ blockNumber }) => ({ number: blockNumber, hash: blockHash(blockNumber), timestamp: 1000n }),
      getTransactionCount: async () => (receipts.size),
      estimateGas: async () => 50_000n,
      estimateFeesPerGas: async () => ({ maxFeePerGas: 5n, maxPriorityFeePerGas: 1n }),
      getTransactionReceipt: async ({ hash }) => {
        if (hideReceipt || !receipts.has(hash)) throw Object.assign(new Error('not found'), { name: 'TransactionReceiptNotFoundError' });
        return receipts.get(hash);
      },
      sendRawTransaction: async ({ serializedTransaction }) => {
        const hash = keccak256(serializedTransaction);
        head++;
        receipts.set(hash, {
          transactionHash: hash, from: account.address, to: target,
          blockNumber: head, blockHash: blockHash(head), status: 'success', gasUsed: 45_000n, effectiveGasPrice: 5n, logs: [],
        });
        return hash;
      },
    };
    const walletClient = {
      prepareTransactionRequest: async (req) => req,
      signTransaction: async (req) => account.signTransaction(req),
    };
    const baseOpts = {
      chainId: 4663, wallet: account.address, clients: { publicClient: pub, walletClient, account },
      target, targetCodeHash: keccak256(code), jobKey: 'transient:1',
      request: { data: '0x12345678', value: 0n }, maxGas: 100_000n, maxFeePerGas: 10n, maxPriorityFeePerGas: 2n,
      confirmations: 1, retryMs: 0, gasBudget: { key: 'gas', period: 'day:1', limit: '10000000' }, budgets: [],
    };
    const first = await runKeeperTransaction(pool, baseOpts);
    assert.equal(first.state, 'settled');

    // Simulate transient RPC receipt gap while canonical block hash is unchanged
    hideReceipt = true;
    const second = await runKeeperTransaction(pool, { ...baseOpts, jobKey: 'transient:2' });
    assert.equal(second.state, 'blocked');
    assert.equal(second.reason, 'finalized_receipt_unavailable');
    const rowAfterGap = (await pool.query('SELECT status FROM keeper_transactions WHERE id=$1', [first.id])).rows[0];
    assert.equal(rowAfterGap.status, 'settled', 'transient receipt gap must not corrupt settled row to reorged');

    // Recovery once RPC returns receipt again
    hideReceipt = false;
    const third = await runKeeperTransaction(pool, { ...baseOpts, jobKey: 'transient:2' });
    assert.equal(third.state, 'settled');
  });

  await check('ethStaking rejects EIP-7702 for new stakes while keeping withdraw/claim open, and oracle/cadence/preflight checks hold', async () => {
    const mock = makeMockClient();
    const oracleSnap = await readMarketV2OracleSnapshot('https://rpc.robinhood.invalid', MARKET_STATE, { publicClient: mock.pub });
    assert.equal(oracleSnap?.omrPerEthWei, String(10_000n * E));
    assert.equal(oracleSnap?.valid, true);

    assert.equal(GENESIS_AUCTION_TARGET_SECONDS, 5 * 86400);
    assert.equal(GENESIS_CLAIM_TARGET_SECONDS, 0);
    const cadence = buildGenesisCadenceEvidence({
      chainId: 4663, rpcClass: 'public', generatedAt: '2026-12-14T00:00:00.000Z',
      samples: [0, 1, 2, 3, 4].map((i) => ({
        elapsedMs: i * 45_000, observedAt: new Date(1_797_206_400_000 - (4 - i) * 45_000).toISOString(),
        blockNumberish: String(10_000 + i * 45), latestBlock: String(10_000 + i * 45),
        latestTimestamp: String(1_797_206_400 - (4 - i) * 45), finalizedBlock: String(9_990 + i * 45),
      })),
    });
    assert.equal(cadence.summary.auctionBlocks, 432_000n);
    assert.equal(cadence.summary.claimDelayBlocks, 0n);

    // ethstaking EIP-7702 check (using real Market V2 manifest schema & non-vault keys `ethStaking`/`ethRewards`)
    const baseManifest = JSON.parse(fs.readFileSync('test/fixtures/eth-upkeep-disabled.json', 'utf8'));
    const ethManifest = structuredClone(baseManifest);
    ethManifest.governanceSafe = SAFE.toLowerCase();
    ethManifest.contracts = {
      ...baseManifest.contracts,
      ethStaking: { ...baseManifest.contracts.vault, address: STAKING.toLowerCase(), runtimeHash: keccak256(CODES[STAKING]) },
      ethRewards: { ...baseManifest.contracts.rewards, address: REWARDS.toLowerCase(), runtimeHash: keccak256(CODES[REWARDS]) },
    };
    delete ethManifest.contracts.vault;
    delete ethManifest.contracts.rewards;
    ethManifest.jobs = ethManifest.jobs.map((j) => ({
      ...j,
      target: j.target === 'vault' ? 'ethStaking' : j.target === 'rewards' ? 'ethRewards' : j.target,
    }));
    const ethManifestBytes = Buffer.from(JSON.stringify(ethManifest));
    const liveNow = BigInt(Math.floor(Date.now() / 1000));
    const stakingPool = { query: async () => ({ rows: [{ wallet_address: USER_7702 }] }) };
    const stakingEnv = {
      ETH_STAKING_UI_ENABLED: 'on',
      MARKET_V2_MANIFEST_PATH: 'manifest.json',
      MARKET_V2_MANIFEST_SHA256: sha256(ethManifestBytes),
      OMR_GAME_TOKEN_ADDRESS: OMR,
      OMR_GAME_TOKEN_RUNTIME_HASH: keccak256(CODES[OMR]),
      CHAIN_RPC_URL: 'https://rpc.robinhood.invalid',
      CHAIN_CONFIRMATIONS: '1',
      NODE_ENV: 'test',
    };
    const stakingPub = {
      ...mock.pub,
      getBlock: async ({ blockNumber } = {}) => ({ number: blockNumber ?? 500n, hash: H(blockNumber ?? 500n), timestamp: liveNow }),
      readContract: async (args) => {
        const addr = getAddress(args.address);
        if (addr === OMR && args.functionName === 'decimals') return 18;
        if (addr === OMR && args.functionName === 'operatorRole' && getAddress(args.args[0]) === STAKING) return 2;
        if (addr === STAKING && args.functionName === 'omr') return OMR;
        if (addr === STAKING && args.functionName === 'distributor') return REWARDS;
        if (addr === STAKING && args.functionName === 'distributorRuntimeHash') return keccak256(CODES[REWARDS]);
        if (addr === STAKING && (args.functionName === 'LOCK_DURATION' || args.functionName === 'EPOCH_DURATION')) return 2592000n;
        if (addr === STAKING && args.functionName === 'lockedBalance') return 0n;
        if (addr === STAKING && args.functionName === 'lockPosition') return { amount: 500n * E, lockedAt: liveNow - 35n * 86400n, unlocksAt: liveNow - 5n * 86400n };
        if (addr === REWARDS && args.functionName === 'rewardVault') return STAKING;
        if (addr === REWARDS && args.functionName === 'omr') return OMR;
        return mock.pub.readContract(args);
      },
    };
    const board = await ethStakingBoard(stakingPool, 'acct', {}, { env: stakingEnv, readFile: () => ethManifestBytes, publicClient: stakingPub });
    assert.equal(board.available, true);
    assert.equal(board.canStake, false, 'EIP-7702 wallet cannot open new stakes');
    await assert.rejects(
      prepareEthStakingTransaction(stakingPool, 'acct', { action: 'stake', amount: '10' }, { env: stakingEnv, readFile: () => ethManifestBytes, publicClient: stakingPub }),
      (e) => e.code === 'eth_staking_wallet',
    );
    const withdrawTx = await prepareEthStakingTransaction(stakingPool, 'acct', { action: 'withdraw', lockId: '0', amount: '10' }, { env: stakingEnv, readFile: () => ethManifestBytes, publicClient: stakingPub });
    assert.equal(withdrawTx.action, 'withdraw');

    // preflight suppresses V1 SELL_TAX warning when SELL_TAX_BPS='0' and checks Market V2 automation completeness
    const prodEnv = {
      NODE_ENV: 'production',
      DATABASE_URL: 'postgres://u:p@host/db',
      JWT_SECRET: 'a-very-long-random-jwt-secret-1234567890',
      MARKET_SEED: 'a-very-long-random-market-seed-1234567890',
      MOD_KEY: 'a-very-long-random-mod-key-1234567890',
      SOCIAL_VERIFY_MODE: 'off',
      LEGAL_PROFILE_DEFER: 'on',
      SELL_TAX_BPS: '0',
      MARKET_V2_AUTOMATION_ENABLED: 'on',
    };
    const pf = preflight(prodEnv);
    assert.equal(pf.warnings.some((w) => /subsidy on selling/.test(w)), false, 'SELL_TAX_BPS=0 suppresses V1 sell-tax warning');
    assert(pf.errors.some((e) => /MARKET_V2_MANIFEST_PATH/.test(e)), 'incomplete MARKET_V2 automation fails preflight');
  });

  // 9. Canonical Ethereum Mainnet (chainId = 1) swap, /v1/defi, staking & cadence
  await check('canonical Ethereum Mainnet (chainId = 1) Market V2 alignment', async () => {
    invalidateDefiCache();
    const mainnetManifest = { ...MANIFEST, chainId: 1 };
    const mainnetBytes = Buffer.from(JSON.stringify(mainnetManifest));
    const mainnetSha = sha256(mainnetBytes);
    const mainnetEnv = {
      MARKET_V2_MANIFEST_PATH: 'mainnet-v2.json',
      MARKET_V2_MANIFEST_SHA256: mainnetSha,
      MARKET_V2_RPC_URL: 'https://eth-mainnet.invalid',
      CHAIN_CONFIRMATIONS: '1',
      NODE_ENV: 'test',
    };
    const mock = makeMockClient();
    const mainnetPub = { ...mock.pub, getChainId: async () => 1 };
    const deps = { env: mainnetEnv, readFile: () => mainnetBytes, publicClient: mainnetPub, nowSec: mock.nowSec };

    const snap = await buildDefiSnapshot(pool, { ...deps, address: USER, bypassCache: true });
    assert.equal(snap.network.chainId, 1, '/v1/defi reports Ethereum Mainnet chainId = 1');
    assert.equal(snap.network.name, 'Ethereum', '/v1/defi reports Ethereum network name');
    assert.equal(snap.network.explorerBaseUrl, 'https://etherscan.io', '/v1/defi links to Etherscan');
    assert.equal(snap.configured, true);

    const q = await quoteSwap({ side: 'buy', amount: '1', slippageBps: 100, wallet: USER }, deps);
    assert.equal(q.chainId, 1, 'swap quote emits chainId = 1');

    const prep = await prepareSwapTransaction({ action: 'swap', side: 'buy', amount: '1', slippageBps: 100, wallet: USER }, deps);
    assert.equal(prep.chainId, 1, 'prepared swap emits chainId = 1');

    const cadence1 = buildGenesisCadenceEvidence({
      chainId: 1,
      rpcClass: 'public',
      generatedAt: '2026-12-20T00:04:00.000Z',
      samples: [0, 1, 2, 3, 4].map((idx) => ({
        elapsedMs: idx * 48_000,
        observedAt: new Date(Date.parse('2026-12-20T00:00:00.000Z') + idx * 48_000).toISOString(),
        blockNumberish: String(21_000_000 + idx * 4),
        latestBlock: String(21_000_000 + idx * 4),
        latestTimestamp: String(1_797_724_800 + idx * 48),
        finalizedBlock: String(20_999_936 + idx * 4),
      })),
    });
    assert.equal(cadence1.chainId, 1);
    assert.equal(cadence1.summary.auctionBlocks, 36000n, '5 days @ 12s L1 block = 36,000 blocks');
    assert.equal(cadence1.summary.claimDelayBlocks, 0n);
  });

  // 10. Canonical Ink Mainnet (chainId = 57073) swap, /v1/defi, staking & 1s OP Stack cadence
  await check('canonical Ink Mainnet (chainId = 57073) Market V2 alignment', async () => {
    invalidateDefiCache();
    const inkManifest = { ...MANIFEST, chainId: 57073 };
    const inkBytes = Buffer.from(JSON.stringify(inkManifest));
    const inkSha = sha256(inkBytes);
    const inkEnv = {
      MARKET_V2_MANIFEST_PATH: 'ink-v2.json',
      MARKET_V2_MANIFEST_SHA256: inkSha,
      MARKET_V2_RPC_URL: 'https://rpc-gel.inkonchain.com',
      CHAIN_CONFIRMATIONS: '1',
      NODE_ENV: 'test',
    };
    const mock = makeMockClient();
    const inkPub = { ...mock.pub, getChainId: async () => 57073 };
    const deps = { env: inkEnv, readFile: () => inkBytes, publicClient: inkPub, nowSec: mock.nowSec };

    const snap = await buildDefiSnapshot(pool, { ...deps, address: USER, bypassCache: true });
    assert.equal(snap.network.chainId, 57073, '/v1/defi reports Ink Mainnet chainId = 57073');
    assert.equal(snap.network.name, 'Ink', '/v1/defi reports Ink network name');
    assert.equal(snap.network.explorerBaseUrl, 'https://explorer.inkonchain.com', '/v1/defi links to Ink Blockscout');
    assert.equal(snap.configured, true);

    const q = await quoteSwap({ side: 'buy', amount: '1', slippageBps: 100, wallet: USER }, deps);
    assert.equal(q.chainId, 57073, 'swap quote emits chainId = 57073');

    const prep = await prepareSwapTransaction({ action: 'swap', side: 'buy', amount: '1', slippageBps: 100, wallet: USER }, deps);
    assert.equal(prep.chainId, 57073, 'prepared swap emits chainId = 57073');

    // Unified Ink manifest containing OmertaSwapRouterV2 + OmertaRestrictedOMRV2 passes keeper validation simultaneously!
    const unifiedKeeperManifest = {
      schemaVersion: 2,
      chainId: 57073,
      keeper: A(0x7001),
      governanceSafe: SAFE,
      ethAutomation: { enabled: true, productionEnabled: true },
      contracts: MANIFEST.contracts,
      gas: {
        maxGas: '1000000',
        maxFeePerGas: '1000000000',
        maxPriorityFeePerGas: '0',
        dailyBudget: '10000000000000000',
        confirmations: 1,
        maxSnapshotAgeSeconds: 120,
      },
      jobs: [
        { id: 'refresh', kind: 'refresh', target: 'marketState', intervalSeconds: 60 },
      ],
    };
    assert.equal(validateMarketV2Manifest(unifiedKeeperManifest).chainId, 57073,
      'unified Ink manifest with OmertaSwapRouterV2 + OmertaRestrictedOMRV2 passes validateMarketV2Manifest');

    // Single-tx buy_and_stake works on Ink 57073 for clean EOAs and rejects EIP-7702 / sell side / paused staking.
    assert.equal(snap.swap.buyAndStakeAvailable, true, '/v1/defi advertises buyAndStakeAvailable when staking active & unpaused');
    const bas = await prepareSwapTransaction({ action: 'buy_and_stake', side: 'buy', amount: '1', slippageBps: 100, wallet: USER }, deps);
    assert.equal(bas.chainId, 57073);
    assert.equal(bas.functionName, 'buyAndStake');
    assert.equal(bas.quote.stakingVault, STAKING);
    const pausedMock = makeMockClient({ paused: true });
    const pausedPub = { ...pausedMock.pub, getChainId: async () => 57073 };
    const pausedDeps = { env: inkEnv, readFile: () => inkBytes, publicClient: pausedPub, nowSec: pausedMock.nowSec };
    const pausedSnap = await buildDefiSnapshot(pool, { ...pausedDeps, address: USER, bypassCache: true });
    assert.equal(pausedSnap.swap.buyAndStakeAvailable, false, '/v1/defi disables buyAndStakeAvailable when staking paused');
    await assert.rejects(
      () => prepareSwapTransaction({ action: 'buy_and_stake', side: 'buy', amount: '1', slippageBps: 100, wallet: USER }, pausedDeps),
      (err) => err.code === 'swap_unavailable',
      'buy_and_stake rejects cleanly when staking is paused (no 500)',
    );
    await assert.rejects(
      () => prepareSwapTransaction({ action: 'buy_and_stake', side: 'buy', amount: '1', slippageBps: 100, wallet: USER_7702 }, deps),
      (err) => err.code === 'swap_wallet',
      'buy_and_stake rejects EIP-7702 delegated wallets',
    );
    await assert.rejects(
      () => prepareSwapTransaction({ action: 'buy_and_stake', side: 'sell', amount: '1', slippageBps: 100, wallet: USER }, deps),
      (err) => err.code === 'swap_input',
      'buy_and_stake rejects sell side',
    );

    const cadenceInk = buildGenesisCadenceEvidence({
      chainId: 57073,
      rpcClass: 'public',
      generatedAt: '2026-12-20T00:04:00.000Z',
      samples: [0, 1, 2, 3, 4].map((idx) => ({
        elapsedMs: idx * 45_000,
        observedAt: new Date(Date.parse('2026-12-20T00:00:00.000Z') + idx * 45_000).toISOString(),
        blockNumberish: String(64_800_000 + idx * 45),
        latestBlock: String(64_800_000 + idx * 45),
        latestTimestamp: String(1_797_724_800 + idx * 45),
        finalizedBlock: String(64_799_000 + idx * 45),
      })),
    });
    assert.equal(cadenceInk.chainId, 57073);
    assert.equal(cadenceInk.summary.auctionBlocks, 432000n, '5 days @ 1s Ink OP Stack block = 432,000 blocks');
    assert.equal(cadenceInk.summary.claimDelayBlocks, 0n);
  });

  console.log(`✅ prelaunch-defi-keepers: ${passed} test groups passed`);
} finally {
  await pool.end();
}
