// Round 3 Audit Fixer R3-F2 — Comprehensive deterministic regression suite for all 16 findings:
// R3-H2-001..013, R3-H3-004, R3-H10-008, R3-H10-009 + §10.4 / treasury invariant checks.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { encodeAbiParameters, getAddress, keccak256, parseTransaction, recoverTransactionAddress, zeroAddress } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { makeDb } from '../src/db.ts';
import {
  KEEPER_PUBLIC_CODES,
  KEEPER_PUBLIC_STATES,
  reconcileKeeperTransactions,
  runKeeperTransaction,
} from '../src/keepertransactions.ts';
import {
  prepareMarketV2SolverAction,
  quoteMarketV2Solver,
  validateMarketV2SolverManifest,
} from '../src/marketv2solver.ts';
import { planMarketV2 } from '../src/marketv2keeper.ts';
import { createMarketV2KeeperWorker } from '../src/marketv2worker.ts';
import {
  createEthRewardsWorker,
  HEALTH_LEASE_ALERT_REMINDER_MS,
} from '../src/ethrewardsworker.ts';
import { runV4OracleKeeper } from '../src/v4oraclekeeper.ts';
import { drainLiquidityQueue } from '../src/liquidityqueue.ts';
import { buildLiquidityManifestExample } from '../tools/liquidity-manifest-example.js';
import {
  __clearDecimalsCache,
  __setTbaResolver,
  __setTxSender,
  confirmStockDelivered,
  deliveryIdFor,
  deliveryKeeperReady,
  runStockDeliveryKeeper,
  stageStockDelivery,
  vaultHistoryFor,
} from '../src/stockdeliver.ts';
import { runStockBuyback, runTreasuryInvariants } from '../src/treasury.ts';
import {
  getCursor,
  makeViemSource,
  syncBondEvents,
  syncFeeEvents,
  syncStockDeliveredEvents,
  WATCHER_FAIL_CLOSED_WAIVERS,
  WATCHER_POISON_CODES,
  WATCHER_QUARANTINE_CODES,
} from '../src/watcher.ts';
import { prepareGenesisAuctionOperations } from '../tools/genesis-auction-operations.js';
import { buildDefiSnapshot, invalidateDefiCache } from '../src/routes/defi.ts';
import { poolIdOf } from '../src/swap.ts';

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

const pool = await makeDb();
try {
  // ── 1. R3-H2-001: Transient RPC head lag must not deadlock settled keeper rows ──
  await check('R3-H2-001: transient RPC head lag pauses as finalized_head_lagging without corrupting settled row to reorged', async () => {
    const account = privateKeyToAccount(`0x${'19'.repeat(32)}`);
    const target = A(0xd101);
    const code = '0x60006000';
    let head = 100n;
    let nonce = 0;
    const receipts = new Map();
    const blocks = new Map();
    const pub = {
      getChainId: async () => 4663,
      getCode: async () => code,
      getBlockNumber: async () => head,
      getBlock: async ({ blockNumber }) => ({
        number: blockNumber,
        hash: blocks.get(String(blockNumber)) || H(blockNumber),
        timestamp: 1_800_000_000n,
      }),
      getTransactionCount: async () => nonce,
      estimateGas: async () => 50_000n,
      getTransactionReceipt: async ({ hash }) => {
        if (!receipts.has(hash)) throw Object.assign(new Error('not found'), { name: 'TransactionReceiptNotFoundError' });
        return receipts.get(hash);
      },
      sendRawTransaction: async ({ serializedTransaction }) => {
        const hash = keccak256(serializedTransaction);
        const tx = parseTransaction(serializedTransaction);
        head += 1n;
        nonce = Number(tx.nonce) + 1;
        const bh = H(head);
        blocks.set(String(head), bh);
        receipts.set(hash, {
          transactionHash: hash,
          from: await recoverTransactionAddress({ serializedTransaction }),
          to: tx.to,
          blockNumber: head,
          blockHash: bh,
          status: 'success',
          gasUsed: 45_000n,
          effectiveGasPrice: 1n,
          logs: [],
        });
        return hash;
      },
    };
    const walletClient = {
      prepareTransactionRequest: async (req) => req,
      signTransaction: async (req) => account.signTransaction(req),
    };
    const clients = { publicClient: pub, walletClient, account };
    const opts = (extra = {}) => ({
      chainId: 4663,
      wallet: account.address,
      clients,
      target,
      targetCodeHash: keccak256(code),
      jobKey: 'r3-h2-001:job1',
      request: { data: '0x12345678', value: 0n },
      maxGas: 100_000n,
      maxFeePerGas: 10n,
      maxPriorityFeePerGas: 1n,
      confirmations: 5,
      retryMs: 0,
      gasBudget: { key: 'r3-h2-001-gas', period: 'day:20833', limit: '10000000' },
      budgets: [],
      ...extra,
    });

    // Mine at block 101, then finalize at head=105 (101 + 5 - 1 = 105)
    const mined = await runKeeperTransaction(pool, opts());
    assert.equal(mined.state, 'mined');
    head = 105n;
    const settled = await reconcileKeeperTransactions(pool, {
      chainId: 4663,
      wallet: account.address,
      clients,
      allowedTargets: { [target.toLowerCase()]: keccak256(code) },
      retryMs: 0,
    });
    assert.equal(settled.state, 'settled');

    // Simulate a load-balanced RPC replica lagging by 1 block (head=104) while block 101 hash is unchanged
    head = 104n;
    const recLag = await reconcileKeeperTransactions(pool, {
      chainId: 4663,
      wallet: account.address,
      clients,
      allowedTargets: { [target.toLowerCase()]: keccak256(code) },
      retryMs: 0,
    });
    assert.equal(recLag.state, 'blocked');
    assert.equal(recLag.reason, 'finalized_head_lagging');

    // Re-running the same settled jobKey under head lag also pauses without corrupting status
    const acceptLag = await runKeeperTransaction(pool, opts());
    assert.equal(acceptLag.state, 'blocked');
    assert.equal(acceptLag.reason, 'finalized_head_lagging');

    // DB status must remain 'settled' (never overwritten to 'reorged')
    const rowAfterLag = (await pool.query('SELECT status, last_error FROM keeper_transactions WHERE id=$1', [settled.id])).rows[0];
    assert.equal(rowAfterLag.status, 'settled');

    // Once replica catches up, reconciliation returns idle (not settled_reorg_requires_review) and next job succeeds
    head = 200n;
    const recovered = await reconcileKeeperTransactions(pool, {
      chainId: 4663,
      wallet: account.address,
      clients,
      allowedTargets: { [target.toLowerCase()]: keccak256(code) },
      retryMs: 0,
    });
    assert.equal(recovered.state, 'idle');
    assert.equal(recovered.alert, false);

    const job2 = await runKeeperTransaction(pool, opts({ jobKey: 'r3-h2-001:job2', confirmations: 1 }));
    assert.equal(job2.state, 'settled');

    // Genuine canonical block hash mismatch MUST still flip to reorged
    blocks.set(String(job2.blockNumber), `0x${'ff'.repeat(32)}`);
    const realReorg = await reconcileKeeperTransactions(pool, {
      chainId: 4663,
      wallet: account.address,
      clients,
      allowedTargets: { [target.toLowerCase()]: keccak256(code) },
      retryMs: 0,
    });
    assert.equal(realReorg.state, 'reorged');
    assert.equal(realReorg.reason, 'finalized_chain_changed');
  });

  // ── 2. R3-H2-002: Solver enforces COMMITMENT_TTL + commitmentTimestamp instead of 64 blocks ──
  await check('R3-H2-002: marketv2solver uses COMMITMENT_TTL & commitmentTimestamp (not hardcoded 64 blocks)', async () => {
    const now = 1_800_000_000;
    const code = '0x60006000';
    const rh = keccak256(code);
    const pin = (n) => ({ address: A(n), runtimeHash: rh });
    const canonical = { currency0: zeroAddress, currency1: A(0x5007), fee: 3000, tickSpacing: 60, hooks: A(0x5003) };
    const manifest = validateMarketV2SolverManifest({
      upkeep: {
        schemaVersion: 2,
        chainId: 4663,
        keeper: A(0x5001),
        governanceSafe: A(0x5002),
        contracts: {
          hook: { ...pin(0x5003), artifact: 'OmertaHookV2' },
          arbitrage: { ...pin(0x5004), artifact: 'OmertaArbitrageV2' },
        },
        jobs: [],
        gas: { maxGas: '100000', maxFeePerGas: '1', maxPriorityFeePerGas: '0', dailyBudget: '10000000', confirmations: 2, maxSnapshotAgeSeconds: 60 },
      },
      quoter: pin(0x5005),
      poolManager: pin(0x5006),
      omr: pin(0x5007),
      alternatives: [{ ...canonical, fee: 500, hooks: zeroAddress }],
      sizes: ['100000', '200000'],
      maxCycleGas: '300000',
      minNetProfit: '1000',
      dailyCollateralBudget: '1000000',
      deadlineSeconds: 180,
      networkFeeReserveWei: '250',
    });

    const makeSolverFixture = () => {
      let head = { number: 100n, timestamp: BigInt(now), hash: H(100) };
      const blocks = new Map([[100n, head]]);
      let commitment = [`0x${'00'.repeat(32)}`, 0n];
      let committedAt = 0n;
      const reads = [];
      return {
        reads,
        setHead: (n, ts) => { head = { number: BigInt(n), timestamp: BigInt(ts), hash: H(n) }; blocks.set(head.number, head); },
        commit: (hash, n, ts) => { commitment = [hash, BigInt(n)]; committedAt = BigInt(ts); },
        publicClient: {
          getChainId: async () => 4663,
          getBlock: async (o) => (o.blockNumber !== undefined ? blocks.get(o.blockNumber) : head),
          getCode: async () => code,
          readContract: async (req) => {
            reads.push(req.functionName);
            const map = {
              manager: A(0x5006),
              omr: A(0x5007),
              poolKey: canonical,
              reserveProfitBps: 2000,
              maxInput: 1_000_000n,
              poolManager: A(0x5006),
              commitments: commitment,
              commitmentTimestamp: committedAt,
              COMMITMENT_TTL: 300n,
              currentBlock: head.number,
            };
            assert.ok(req.functionName in map, `unexpected read ${req.functionName}`);
            return map[req.functionName];
          },
          simulateContract: async (req) => {
            if (req.functionName === 'quoteExactInput') {
              const p = req.args[0];
              const profit = p.path[0].hooks.toLowerCase() === A(0x5003).toLowerCase() ? p.exactAmount * 10n : -1n;
              return { result: [p.exactAmount + profit, 10_000n] };
            }
            return { result: 1_000_000n };
          },
        },
      };
    };

    const f = makeSolverFixture();
    const quoted = await quoteMarketV2Solver(manifest, f, { now });
    assert.equal(quoted.state, 'quoted');

    // Commit at block 100, ts = now. Advance 65 blocks (past obsolete 64-block cap) with only 20s elapsed (< 300s TTL)
    f.commit(quoted.record.planHash, 100, now);
    f.setHead(165, now + 20);
    const execAction = await prepareMarketV2SolverAction(manifest, quoted.record, f, 'execute', { now: now + 20 });
    assert.equal(execAction.request.value, '200000');
    assert.ok(f.reads.includes('commitmentTimestamp') && f.reads.includes('COMMITMENT_TTL'));

    // A different plan must be blocked by another_live_commitment even at +65 blocks while within 300s TTL
    const otherPlan = await quoteMarketV2Solver(manifest, f, { now: now + 20 });
    assert.notEqual(otherPlan.record.planHash, quoted.record.planHash);
    await assert.rejects(
      () => prepareMarketV2SolverAction(manifest, otherPlan.record, f, 'commit', { now: now + 20 }),
      /another_live_commitment/,
    );

    // Slow chain: only +1 block elapsed, but committedAt was >300s ago -> execute rejects and new commit is allowed
    const slow = makeSolverFixture();
    slow.setHead(101, now + 20);
    slow.commit(quoted.record.planHash, 100, now - 281); // (now+20) - (now-281) = 301s > 300s TTL
    await assert.rejects(
      () => prepareMarketV2SolverAction(manifest, quoted.record, slow, 'execute', { now: now + 20 }),
      /commitment_not_executable/,
    );
    const freshPlan = await quoteMarketV2Solver(manifest, slow, { now: now + 20 });
    const commitAfterTtl = await prepareMarketV2SolverAction(manifest, freshPlan.record, slow, 'commit', { now: now + 20 });
    assert.equal(commitAfterTtl.request.value, '0');
  });

  // ── 3. R3-H2-003: eth_refresh schedules at epoch + 2 without maxMarketAge blackout ──
  await check('R3-H2-003: eth_refresh schedules immediately when epoch + 2 begins even if policy.maxMarketAge >> epochDuration', async () => {
    const code = '0x60006000';
    const hash = keccak256(code);
    const manifest = {
      schemaVersion: 2,
      chainId: 4663,
      keeper: A(0x6001),
      governanceSafe: A(0x6002),
      ethAutomation: { enabled: true, productionEnabled: true },
      contracts: {
        hook: { address: A(0x6003), runtimeHash: hash, artifact: 'OmertaHookV2' },
        marketState: { address: A(0x6004), runtimeHash: hash, artifact: 'OmertaMarketStateV2' },
        rewards: { address: A(0x6005), runtimeHash: hash, artifact: 'OmertaEthRewardsV2' },
        vault: { address: A(0x6006), runtimeHash: hash, artifact: 'OmertaEthStakingV2' },
        manager: { address: A(0x6007), runtimeHash: hash, artifact: 'OmertaPoolManagerV2' },
      },
      gas: { maxGas: '1000000', maxFeePerGas: '1000000000', maxPriorityFeePerGas: '0', dailyBudget: '10000000000000000', confirmations: 2, maxSnapshotAgeSeconds: 60 },
      jobs: [{ id: 'eth-refresh', kind: 'eth_refresh', target: 'marketState', intervalSeconds: 60 }],
    };
    const makeClient = (blockTs) => ({
      publicClient: {
        getChainId: async () => 4663,
        getBlock: async () => ({ number: 100n, timestamp: BigInt(blockTs), hash: H(100) }),
        getCode: async () => code,
        readContract: async ({ address, functionName }) => {
          const a = getAddress(address);
          if (a === A(0x6005)) {
            if (functionName === 'marketState') return A(0x6004);
            if (functionName === 'safe') return A(0x6002);
            if (functionName === 'keeper') return A(0x6001);
            if (functionName === 'policy') return { maxMarketAge: 3600n }; // 1h >> 5m epochDuration!
          }
          if (a === A(0x6004)) {
            if (functionName === 'snapshot') return { valid: true, epoch: 100n, observedAt: 30300n };
            if (functionName === 'source') return A(0x6003);
          }
          if (a === A(0x6003) && functionName === 'epochDuration') return 300n;
          throw new Error(`unexpected read ${a}.${functionName}`);
        },
        simulateContract: async () => ({ result: undefined }),
      },
    });

    // Epoch 102 started at 30600 (30605 / 300 = 102 > 100 + 1; age = 305s << 3600 - 60 = 3540s)
    const planAt102 = await planMarketV2(manifest, makeClient(30605), { now: 30605 });
    assert.deepEqual(planAt102.actions.map((a) => a.functionName), ['refresh']);

    // Exact boundary at 30600 (age = 300s) also refreshes immediately
    const planAtBoundary = await planMarketV2(manifest, makeClient(30600), { now: 30600 });
    assert.deepEqual(planAtBoundary.actions.map((a) => a.functionName), ['refresh']);

    // Still in epoch 101 (30599 / 300 = 101 <= 100 + 1): must NOT refresh early
    const planAt101 = await planMarketV2(manifest, makeClient(30599), { now: 30599 });
    assert.equal(planAt101.actions.length, 0);
  });

  // ── 4. R3-H2-004: <6dp stock token truncation & sub-unit infinite loop protection ──
  await check('R3-H2-004: stockDeliveredLogs & confirmStockDelivered credit exact on-chain units for <6dp tokens and skip sub-unit allocations cleanly', async () => {
    __clearDecimalsCache();
    const FAKE_TBA = (id) => `0x${BigInt(id).toString(16).padStart(40, '0')}`;
    __setTbaResolver(async (id) => FAKE_TBA(id));
    const TOKEN_0DP = A(0x7001);
    const TOKEN_2DP = A(0x7002);
    const acct = 'r3-h2-004-acct';
    await pool.query("INSERT INTO account_persistent (account_id) VALUES ($1)", [acct]);
    await pool.query(
      "INSERT INTO street_deeds (account_id, name, name_lc, district, onchain_token_id, extracted_by_account, extracted_at) VALUES ('onchain:4040','Decimal Ave','decimal ave','docks','4040',$1,now())",
      [acct],
    );
    await pool.query("INSERT INTO rwa_revenue (source, ref, rwa_eth) VALUES ('bond','r3-seed-eth',10)");
    await pool.query("INSERT INTO stock_buys (ref, ticker, units, eth_spent, price_eth_per_unit, tx_hash, real) VALUES ('r3-buy-0dp','ZDP',10,1,0.1,'0xr3zdp',true), ('r3-buy-2dp','TDP',10,1,0.1,'0xr3tdp',true)");
    await pool.query("INSERT INTO stock_allocations (epoch_id, account_id, ticker, units) VALUES ('r3-ep4','r3-h2-004-acct','ZDP',1.567891), ('r3-ep4','r3-h2-004-acct','TDP',2.567891)");

    const s0 = await stageStockDelivery(pool, { epochId: 'r3-ep4', accountId: acct, ticker: 'ZDP', units: 1.567891 });
    const s2 = await stageStockDelivery(pool, { epochId: 'r3-ep4', accountId: acct, ticker: 'TDP', units: 2.567891 });

    // Exercise real makeViemSource().stockDeliveredLogs() decoding 0dp (raw=1n) and 2dp (raw=256n)
    const prevVault = process.env.STOCK_VAULT_ADDRESS;
    process.env.STOCK_VAULT_ADDRESS = A(0x70ff);
    try {
      const mockClient = {
        getBlockNumber: async () => 50n,
        readContract: async ({ address, functionName }) => {
          assert.equal(functionName, 'decimals');
          if (getAddress(address) === TOKEN_0DP) return 0;
          if (getAddress(address) === TOKEN_2DP) return 2;
          throw new Error(`unexpected token ${address}`);
        },
        getLogs: async () => [
          { args: { deliveryId: BigInt(s0.deliveryId), token: TOKEN_0DP, to: FAKE_TBA('4040'), units: 1n }, transactionHash: H(4041) },
          { args: { deliveryId: BigInt(s2.deliveryId), token: TOKEN_2DP, to: FAKE_TBA('4040'), units: 256n }, transactionHash: H(4042) },
        ],
      };
      const viemSrc = await makeViemSource({ publicClient: mockClient });
      const res = await syncStockDeliveredEvents(pool, viemSrc, { startBlock: 0, confirmations: 1 });
      assert.equal(res.processed, 2);
    } finally {
      if (prevVault === undefined) delete process.env.STOCK_VAULT_ADDRESS;
      else process.env.STOCK_VAULT_ADDRESS = prevVault;
    }

    const a0 = (await pool.query("SELECT units, delivered_units, delivered FROM stock_allocations WHERE epoch_id='r3-ep4' AND account_id=$1 AND ticker='ZDP'", [acct])).rows[0];
    const a2 = (await pool.query("SELECT units, delivered_units, delivered FROM stock_allocations WHERE epoch_id='r3-ep4' AND account_id=$1 AND ticker='TDP'", [acct])).rows[0];
    assert.equal(Number(a0.delivered_units), 1, '0dp token credits exactly 1 (not 1.567891)');
    assert.equal(a0.delivered, false, '0.567891 fractional remainder stays open');
    assert.equal(Number(a2.delivered_units), 2.56, '2dp token credits exactly 2.56 (not 2.567891)');
    assert.equal(a2.delivered, false, '0.007891 fractional remainder stays open');

    const d0 = (await pool.query('SELECT units FROM stock_deliveries WHERE delivery_id=$1', [s0.deliveryId])).rows[0];
    assert.equal(Number(d0.units), 1);
    const inv = await runTreasuryInvariants(pool);
    assert.equal(inv.ok, true, `treasury invariants must remain green: ${JSON.stringify(inv.checks.filter((c) => !c.ok))}`);

    // Sub-unit remainder (0.567891 on 0dp, 0.007891 on 2dp) must skip cleanly as below_token_unit without throwing or staging
    const sentCalls = [];
    __setTxSender(async (args) => { sentCalls.push(args); return H(9999); });
    try {
      const kRes = await runStockDeliveryKeeper(pool, {
        tokens: { ZDP: TOKEN_0DP, TDP: TOKEN_2DP },
        decimals: { ZDP: 0, TDP: 2 },
      });
      assert.equal(sentCalls.length, 0);
      assert.ok(kRes.skipped.some((s) => s.ticker === 'ZDP' && s.why === 'below_token_unit'));
      assert.ok(kRes.skipped.some((s) => s.ticker === 'TDP' && s.why === 'below_token_unit'));
    } finally {
      __setTxSender(null);
      __clearDecimalsCache();
    }
  });

  // ── 5. R3-H2-005 & R3-H2-006: Ambiguous broadcast locking + strict CHAIN_ID fail-closed ──
  await check('R3-H2-005 & R3-H2-006: pre-signed tx_hash persists before broadcast, holds TBA on ambiguous failure, rebroadcasts same raw tx, preserves R30 F3, and enforces strict CHAIN_ID', async () => {
    const keeperPk = `0x${'2a'.repeat(32)}`;
    const keeperAddr = privateKeyToAccount(keeperPk).address;
    const vaultAddr = A(0x7100);
    const stockToken = A(0x7101);
    const TBA_A = A(0x71a1);
    const TBA_B = A(0x71b2);
    const envKeys = ['CHAIN_RPC_URL', 'STOCK_VAULT_ADDRESS', 'STOCK_KEEPER_PK', 'CHAIN_ID', 'STOCK_ALLOCATION_SIGNER_PK'];
    const savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));

    // R3-H2-006: deliveryKeeperReady must fail closed for unset, '', '0', negative, NaN, float CHAIN_ID
    try {
      process.env.CHAIN_RPC_URL = 'http://127.0.0.1:1';
      process.env.STOCK_VAULT_ADDRESS = vaultAddr;
      process.env.STOCK_KEEPER_PK = keeperPk;
      delete process.env.STOCK_ALLOCATION_SIGNER_PK;
      for (const bad of [undefined, '', '0', '-5', 'not-a-number', '4663.5', '0x1237']) {
        if (bad === undefined) delete process.env.CHAIN_ID;
        else process.env.CHAIN_ID = bad;
        assert.equal(deliveryKeeperReady(), false, `CHAIN_ID=${String(bad)} must fail closed`);
        assert.equal((await runStockDeliveryKeeper(pool)).dormant, true);
      }
      process.env.CHAIN_ID = '4663';
      assert.equal(deliveryKeeperReady(), true);
    } finally {
      for (const k of envKeys) {
        if (savedEnv[k] === undefined) delete process.env[k];
        else process.env[k] = savedEnv[k];
      }
    }

    // Spin up a real local JSON-RPC server to exercise real sendDeliverOnchain end-to-end!
    const rawBroadcasts = [];
    let rpcChainId = 4663;
    let failBroadcastAmbiguous = true;
    const receipts = new Map();
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        const parsed = JSON.parse(body);
        const handleOne = (rpc) => {
          const { id, method, params = [] } = rpc;
          if (method === 'eth_chainId') return { jsonrpc: '2.0', id, result: `0x${rpcChainId.toString(16)}` };
          if (method === 'eth_call') {
            // decimals() -> 6
            return { jsonrpc: '2.0', id, result: `0x${(6).toString(16).padStart(64, '0')}` };
          }
          if (method === 'eth_getTransactionCount') return { jsonrpc: '2.0', id, result: '0x0' };
          if (method === 'eth_estimateGas') return { jsonrpc: '2.0', id, result: '0x186a0' };
          if (method === 'eth_gasPrice') return { jsonrpc: '2.0', id, result: '0x3b9aca00' };
          if (method === 'eth_maxPriorityFeePerGas') return { jsonrpc: '2.0', id, result: '0x5f5e100' };
          if (method === 'eth_getBlockByNumber') {
            return {
              jsonrpc: '2.0',
              id,
              result: {
                number: '0x64',
                hash: H(100),
                parentHash: H(99),
                timestamp: '0x67000000',
                baseFeePerGas: '0x3b9aca00',
                gasLimit: '0x1c9c380',
                gasUsed: '0x0',
                miner: ZERO,
                transactions: [],
              },
            };
          }
          if (method === 'eth_getTransactionReceipt') {
            const h = String(params[0] || '').toLowerCase();
            return { jsonrpc: '2.0', id, result: receipts.get(h) || null };
          }
          if (method === 'eth_sendRawTransaction') {
            const raw = params[0];
            rawBroadcasts.push(raw);
            if (failBroadcastAmbiguous) {
              return { jsonrpc: '2.0', id, error: { code: -32000, message: 'gateway timeout after mempool relay' } };
            }
            return { jsonrpc: '2.0', id, result: keccak256(raw) };
          }
          return { jsonrpc: '2.0', id, result: '0x0' };
        };
        const out = Array.isArray(parsed) ? parsed.map(handleOne) : handleOne(parsed);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(out));
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    const acct = 'r3-h2-005-acct';
    const walletA = A(0x710a);
    const walletBuyer = A(0x710b);
    __clearDecimalsCache();
    __setTbaResolver(async (tokenId) => (String(tokenId) === '5101' ? TBA_A : String(tokenId) === '5202' ? TBA_B : null));
    __setTxSender(null);

    try {
      await pool.query('INSERT INTO account_persistent (account_id, wallet_address) VALUES ($1, $2)', [acct, walletA.toLowerCase()]);
      await pool.query(
        "INSERT INTO street_deeds (account_id, name, name_lc, district, onchain_token_id, extracted_by_account, extracted_at) VALUES ('onchain:5101','Ambiguous Row','ambiguous row','docks','5101',$1,now())",
        [acct],
      );
      await pool.query("INSERT INTO stock_buys (ref, ticker, units, eth_spent, price_eth_per_unit, tx_hash, real) VALUES ('r3-buy-amb','AMB',10,1,0.1,'0xr3amb',true)");
      await pool.query("INSERT INTO stock_allocations (epoch_id, account_id, ticker, units) VALUES ('r3-ep5',$1,'AMB',5)", [acct]);

      process.env.CHAIN_RPC_URL = `http://127.0.0.1:${port}`;
      process.env.STOCK_VAULT_ADDRESS = vaultAddr;
      process.env.STOCK_KEEPER_PK = keeperPk;
      process.env.CHAIN_ID = '4663';
      delete process.env.STOCK_ALLOCATION_SIGNER_PK;

      // Also verify R3-H2-006 wrong-chain rejection on live sendDeliverOnchain
      rpcChainId = 57073;
      const wrongChainRun = await runStockDeliveryKeeper(pool, { tokens: { AMB: stockToken } });
      assert.equal(rawBroadcasts.length, 0, 'wrong RPC chain must refuse before signing/broadcasting');
      assert.ok(wrongChainRun.skipped.some((s) => s.why === 'send_failed' && /CHAIN_ID/.test(s.error || '')));

      // Now align RPC chainId and trigger post-signing ambiguous broadcast error
      rpcChainId = 4663;
      const tick1 = await runStockDeliveryKeeper(pool, { tokens: { AMB: stockToken } });
      assert.equal(rawBroadcasts.length, 1);
      assert.ok(tick1.skipped.some((s) => s.why === 'broadcast_ambiguous'));
      const tx1Hash = keccak256(rawBroadcasts[0]);
      const parsedTx1 = parseTransaction(rawBroadcasts[0]);
      assert.equal(parsedTx1.nonce, 0);
      assert.equal((await recoverTransactionAddress({ serializedTransaction: rawBroadcasts[0] })).toLowerCase(), keeperAddr.toLowerCase());

      // Verify stock_deliveries kept sent_at NON-NULL and persisted tx_hash BEFORE broadcast
      const row1 = (await pool.query("SELECT delivery_id, tba, deed_token_id, sent_at, tx_hash, status FROM stock_deliveries WHERE epoch_id='r3-ep5'")).rows[0];
      assert.ok(row1.sent_at, 'ambiguous post-signing broadcast must NOT clear sent_at');
      assert.equal(row1.tx_hash, tx1Hash, 'pre-signed tx_hash persisted before broadcast');
      assert.equal(row1.tba, TBA_A);
      assert.equal(row1.deed_token_id, '5101');
      assert.equal(row1.status, 'pending');

      // Pending pre-signed tx_hash must NOT leak into vaultHistoryFor before delivery confirms
      const histPending = await vaultHistoryFor(pool, ['Ambiguous Row']);
      assert.equal(histPending.size, 0, 'pending tx_hash must not show in vaultHistoryFor');

      // Player transfers Deed 5101 to buyer and extracts Deed 5202 (TBA_B)
      await pool.query("UPDATE street_deeds SET onchain_owner=$1 WHERE onchain_token_id='5101'", [walletBuyer.toLowerCase()]);
      await pool.query(
        "INSERT INTO street_deeds (account_id, name, name_lc, district, onchain_token_id, extracted_by_account, extracted_at) VALUES ('onchain:5202','New Target Way','new target way','brick','5202',$1,now())",
        [acct],
      );

      // Re-staging MUST NOT overwrite tba/deed_token_id while sent_at/tx_hash are locked
      const restaged = await stageStockDelivery(pool, { epochId: 'r3-ep5', accountId: acct, ticker: 'AMB', units: 5 });
      assert.equal(restaged.tba, TBA_A);
      assert.equal(restaged.deedTokenId, '5101');

      // Even after RESEND_MS (resendMs: 0), keeper rebroadcasts byte-identical rawTx #1 (same nonce, same TBA_A)
      failBroadcastAmbiguous = false;
      const tick2 = await runStockDeliveryKeeper(pool, { tokens: { AMB: stockToken }, resendMs: 0 });
      assert.equal(tick2.sent.length, 1);
      assert.equal(rawBroadcasts.length, 2);
      assert.equal(rawBroadcasts[1], rawBroadcasts[0], 'retry must rebroadcast exact same signed raw tx, never minting a fresh nonce/TBA tx');

      // Custody reconciliation: even if a row were somehow pointing at TBA_B, Delivered(to=TBA_A) reconciles to TBA_A / Deed 5101
      const id2 = await deliveryIdFor('r3-ep5-reconcile', acct, 'AMB', 0);
      await pool.query("INSERT INTO stock_allocations (epoch_id, account_id, ticker, units) VALUES ('r3-ep5-reconcile',$1,'AMB',2)", [acct]);
      await pool.query(
        "INSERT INTO stock_deliveries (delivery_id, epoch_id, account_id, ticker, units, deed_token_id, tba, status) VALUES ($1,'r3-ep5-reconcile',$2,'AMB',2,'5202',$3,'pending')",
        [id2, acct, TBA_B],
      );
      const rec = await confirmStockDelivered(pool, { deliveryId: id2, txHash: H(5101), to: TBA_A, units: 2 });
      assert.equal(rec.confirmed, true);
      assert.equal(rec.tba, TBA_A);
      assert.equal(rec.deedTokenId, '5101');
      const recRow = (await pool.query('SELECT tba, deed_token_id FROM stock_deliveries WHERE delivery_id=$1', [id2])).rows[0];
      assert.equal(recRow.tba, TBA_A);
      assert.equal(recRow.deed_token_id, '5101');
    } finally {
      server.close();
      __setTxSender(null);
      __clearDecimalsCache();
      for (const k of envKeys) {
        if (savedEnv[k] === undefined) delete process.env[k];
        else process.env[k] = savedEnv[k];
      }
    }
  });

  // ── 6. R3-H2-007: Worker allowlists preserve real keeper states & critical fault reasons ──
  await check('R3-H2-007: marketv2worker & ethrewardsworker preserve all real keeper states and fault codes while redacting secrets', async () => {
    const manifest = { chainId: 4663, keeper: A(0x8001), contracts: {}, jobs: [] };
    const fakePool = { query: async () => ({ rows: [] }), connect: async () => ({ query: async () => ({ rows: [] }), release() {} }) };
    const cases = [
      { state: 'submitted', reason: null, alert: false },
      { state: 'mined', reason: null, alert: false },
      { state: 'reorged', reason: 'finalized_chain_changed', alert: true },
      { state: 'reorged', reason: 'settled_reorg_requires_review', alert: true },
      { state: 'nonce_conflict', reason: 'nonce_consumed_without_receipt', alert: true },
      { state: 'ambiguous', reason: 'broadcast_result_unknown', alert: true },
      { state: 'blocked', reason: 'finalized_head_lagging', alert: true },
      { state: 'reverted', reason: 'transaction_reverted', alert: true },
    ];
    for (const [label, createFn, fallbackCode] of [
      ['marketv2worker', createMarketV2KeeperWorker, 'market_v2_upkeep_unavailable'],
      ['ethrewardsworker', createEthRewardsWorker, 'eth_upkeep_unavailable'],
    ]) {
      let nextResult = cases[0];
      const reports = [];
      const worker = createFn(fakePool, {
        config: () => ({ enabled: true, manifest }),
        peerConfig: () => ({ enabled: false }),
        credentials: () => ({ rpcUrl: 'https://unused.invalid', privateKey: '0x' + '11'.repeat(32) }),
        makeClients: () => ({}),
        run: async () => nextResult,
        postgres: () => true,
        report: (r) => reports.push(r),
      });
      for (const c of cases) {
        assert.ok(KEEPER_PUBLIC_STATES.has(c.state), `KEEPER_PUBLIC_STATES includes ${c.state}`);
        if (c.reason) assert.ok(KEEPER_PUBLIC_CODES.has(c.reason), `KEEPER_PUBLIC_CODES includes ${c.reason}`);
        nextResult = c;
        const out = await worker.tick();
        assert.equal(out.state, c.state, `${label} preserves state ${c.state}`);
        assert.equal(out.reason, c.reason, `${label} preserves reason ${c.reason}`);
        assert.equal(out.alert, c.alert, `${label} preserves alert for ${c.state}`);
      }
      // Secret/unallowlisted error still maps to generic fallback
      nextResult = { state: 'blocked', reason: 'secret-dsn-password', alert: true };
      const redacted = await worker.tick();
      assert.equal(redacted.reason, fallbackCode);
      assert.equal(JSON.stringify(reports).includes('secret-dsn-password'), false);
    }
  });

  // ── 7. R3-H2-008: Advisory lock uniqueness between stockdeliver & treasury + static scan ──
  await check('R3-H2-008: stockdeliver and treasury use distinct advisory lock classes and all src/ lock classes are unique', async () => {
    const heldLocks = new Set();
    const lockPool = {
      connect: async () => {
        const myLocks = new Set();
        return {
          query: async (sql, params = []) => {
            if (/pg_try_advisory_lock/i.test(sql)) {
              const key = `${params[0]}:${params[1]}`;
              if (heldLocks.has(key)) return { rows: [{ ok: false }] };
              heldLocks.add(key);
              myLocks.add(key);
              return { rows: [{ ok: true }] };
            }
            if (/pg_advisory_unlock/i.test(sql)) {
              const key = `${params[0]}:${params[1]}`;
              heldLocks.delete(key);
              myLocks.delete(key);
              return { rows: [{ unlocked: true }] };
            }
            return pool.query(sql, params);
          },
          release() {},
        };
      },
      query: (...args) => pool.query(...args),
    };

    const prevDb = process.env.DATABASE_URL;
    process.env.DATABASE_URL = 'postgres://unused.invalid/lock-test';
    let releaseDeliver;
    const holdDeliver = new Promise((resolve) => { releaseDeliver = resolve; });
    const acct = 'r3-h2-008-acct';
    await pool.query('INSERT INTO account_persistent (account_id) VALUES ($1)', [acct]);
    await pool.query(
      "INSERT INTO street_deeds (account_id, name, name_lc, district, onchain_token_id, extracted_by_account, extracted_at) VALUES ('onchain:8008','Lock Lane','lock lane','docks','8008',$1,now())",
      [acct],
    );
    await pool.query("INSERT INTO stock_buys (ref, ticker, units, eth_spent, price_eth_per_unit, tx_hash, real) VALUES ('r3-lock-buy','LCK',10,1,0.1,'0xr3lck',true)");
    await pool.query("INSERT INTO stock_allocations (epoch_id, account_id, ticker, units) VALUES ('r3-ep8',$1,'LCK',1)", [acct]);
    __setTbaResolver(async () => A(0x8008));
    let deliverEntered;
    const enteredPromise = new Promise((resolve) => { deliverEntered = resolve; });
    __setTxSender(async () => {
      deliverEntered();
      await holdDeliver;
      return H(8008);
    });
    try {
      const deliverPromise = runStockDeliveryKeeper(lockPool, { tokens: { LCK: A(0x8080) } });
      await enteredPromise;
      // While delivery keeper holds 0x53544b02, runStockBuyback (0x53544b01) must NOT see 'locked'
      const buyRes = await runStockBuyback(lockPool, { ticker: 'LCK', priceEthPerUnit: 0.1 });
      assert.notEqual(buyRes.reason, 'locked', 'runStockBuyback must not collide on advisory lock with runStockDeliveryKeeper');
      releaseDeliver();
      await deliverPromise;
    } finally {
      __setTxSender(null);
      if (prevDb === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = prevDb;
    }

    // Static uniqueness check across src/*.ts for *_LOCK_CLASS constants
    const srcDir = path.resolve('src');
    const seenClasses = new Map();
    for (const file of fs.readdirSync(srcDir).filter((f) => f.endsWith('.ts'))) {
      const text = fs.readFileSync(path.join(srcDir, file), 'utf8');
      for (const m of text.matchAll(/\b([A-Z0-9_]+LOCK_CLASS)\s*=\s*(0x[0-9a-fA-F]+|\d+)/g)) {
        const val = Number(m[2]);
        assert.ok(!seenClasses.has(val), `Advisory lock class collision 0x${val.toString(16)}: ${file}:${m[1]} vs ${seenClasses.get(val)}`);
        seenClasses.set(val, `${file}:${m[1]}`);
      }
    }
    assert.ok(seenClasses.size >= 4, 'verified multiple advisory lock classes in src/');
  });

  // ── 8. R3-H2-009: v4oraclekeeper preserves reverted/replaced/pending on baseline shift ──
  await check('R3-H2-009: runV4OracleKeeper preserves reverted, replaced, and still-pending submitted journals when baseline shifts', async () => {
    const ORACLE = A(0x9001);
    const ACCOUNT = { address: A(0x9003) };
    const cfg = { rpcUrl: 'https://rpc.invalid', chainId: 4663, oracleAddress: ORACLE, bondAddress: null, privateKey: null, confirmations: 1, timeoutMs: 1, leaseMs: 60_000 };
    const makeOracleClients = ({ receiptMode, minedNonce = 8 }) => {
      let signed = 0;
      return {
        get signed() { return signed; },
        clients: {
          account: ACCOUNT,
          walletClient: {
            prepareTransactionRequest: async (r) => ({ ...r, nonce: BigInt(minedNonce) }),
            signTransaction: async () => { signed++; return '0x01'; },
            sendRawTransaction: async () => H(9000),
          },
          publicClient: {
            getChainId: async () => 4663,
            getCode: async () => '0x6000',
            getBlock: async () => ({ number: 10n, hash: H(10), timestamp: 2500n }),
            getTransactionCount: async () => minedNonce,
            getTransaction: async () => ({ hash: H(9002) }),
            readContract: async ({ functionName }) => {
              const map = {
                PERIOD: 600n,
                MAX_WINDOW_MULT: 4n,
                blockTimestampLast: 1800n, // externally advanced baseline!
                priceAverage: 2000n * E,
                lastUpdate: 1800n,
                baselineInitialized: true,
                source: A(0x9004),
                poolId: H(9005),
                currentTickCumulative: [0n, 2500n, true],
              };
              return map[functionName];
            },
            simulateContract: async () => ({}),
            waitForTransactionReceipt: async ({ hash, onReplaced }) => {
              if (receiptMode === 'reverted') return { status: 'reverted', blockNumber: 10n, transactionHash: hash, to: ORACLE };
              if (receiptMode === 'replaced') {
                onReplaced?.({ reason: 'cancelled', transaction: { hash: H(9099) } });
                return { status: 'success', blockNumber: 10n, transactionHash: H(9099), to: ACCOUNT.address };
              }
              throw new Error('receipt timeout');
            },
          },
        },
      };
    };

    // Case A: reverted receipt must stay 'reverted' (NOT clobbered to 'superseded')
    await pool.query('DELETE FROM v4_oracle_keeper_attempts WHERE lower(oracle_address)=lower($1)', [ORACLE]);
    await pool.query(
      "INSERT INTO v4_oracle_keeper_attempts (oracle_address, baseline_timestamp, status, tx_hash, raw_tx, nonce, claimed_at, sent_at) VALUES ($1, 1000, 'submitted', $2, '0x01', 8, now(), now())",
      [ORACLE.toLowerCase(), H(9001)],
    );
    const revMock = makeOracleClients({ receiptMode: 'reverted' });
    const revOut = await runV4OracleKeeper(pool, { config: cfg, clients: revMock.clients });
    assert.equal(revOut.action, 'reverted');
    const revRow = (await pool.query('SELECT status, last_error FROM v4_oracle_keeper_attempts WHERE lower(oracle_address)=lower($1) AND baseline_timestamp=1000', [ORACLE])).rows[0];
    assert.equal(revRow.status, 'reverted');
    assert.ok(revRow.last_error);

    // Case B: cancelled/replaced receipt must stay 'replaced' (NOT clobbered to 'superseded')
    await pool.query('DELETE FROM v4_oracle_keeper_attempts WHERE lower(oracle_address)=lower($1)', [ORACLE]);
    await pool.query(
      "INSERT INTO v4_oracle_keeper_attempts (oracle_address, baseline_timestamp, status, tx_hash, raw_tx, nonce, claimed_at, sent_at) VALUES ($1, 1050, 'submitted', $2, '0x01', 8, now(), now())",
      [ORACLE.toLowerCase(), H(9003)],
    );
    const repMock = makeOracleClients({ receiptMode: 'replaced' });
    const repOut = await runV4OracleKeeper(pool, { config: cfg, clients: repMock.clients });
    assert.equal(repOut.action, 'replaced');
    const repRow = (await pool.query('SELECT status, last_error FROM v4_oracle_keeper_attempts WHERE lower(oracle_address)=lower($1) AND baseline_timestamp=1050', [ORACLE])).rows[0];
    assert.equal(repRow.status, 'replaced');
    assert.ok(repRow.last_error);

    // Case C: still pending in mempool (nonce 8 not consumed) must keep status='submitted' and NOT sign a conflicting tx
    await pool.query('DELETE FROM v4_oracle_keeper_attempts WHERE lower(oracle_address)=lower($1)', [ORACLE]);
    await pool.query(
      "INSERT INTO v4_oracle_keeper_attempts (oracle_address, baseline_timestamp, status, tx_hash, raw_tx, nonce, claimed_at, sent_at) VALUES ($1, 1100, 'submitted', $2, '0x01', 8, now(), now())",
      [ORACLE.toLowerCase(), H(9002)],
    );
    const pendMock = makeOracleClients({ receiptMode: 'pending', minedNonce: 8 });
    const pendOut = await runV4OracleKeeper(pool, { config: cfg, clients: pendMock.clients });
    assert.equal(pendOut.action, 'pending');
    assert.equal(pendMock.signed, 0);
    const pendRow = (await pool.query('SELECT status FROM v4_oracle_keeper_attempts WHERE lower(oracle_address)=lower($1) AND baseline_timestamp=1100', [ORACLE])).rows[0];
    assert.equal(pendRow.status, 'submitted');

    // Case D: never-broadcast 'prepared' row on shifted baseline STILL supersedes cleanly
    await pool.query('DELETE FROM v4_oracle_keeper_attempts WHERE lower(oracle_address)=lower($1)', [ORACLE]);
    await pool.query(
      "INSERT INTO v4_oracle_keeper_attempts (oracle_address, baseline_timestamp, status, tx_hash, raw_tx, nonce, claimed_at) VALUES ($1, 1200, 'prepared', $2, '0x01', 8, now())",
      [ORACLE.toLowerCase(), H(9004)],
    );
    const prepMock = makeOracleClients({ receiptMode: 'pending', minedNonce: 8 });
    await runV4OracleKeeper(pool, { config: cfg, clients: prepMock.clients });
    const prepRow = (await pool.query('SELECT status FROM v4_oracle_keeper_attempts WHERE lower(oracle_address)=lower($1) AND baseline_timestamp=1200', [ORACLE])).rows[0];
    assert.equal(prepRow.status, 'superseded');
  });

  // ── 9. R3-H2-010: day: period prefix enables 7-day SQL pruning & scoped gasBudget keys avoid collision ──
  await check('R3-H2-010: marketv2keeper & marketv2solver emit day: periods (7-day SQL pruning) and role-scoped gas budget keys', async () => {
    const code = '0x60006000';
    const hash = keccak256(code);
    const now = 1_800_000_300;
    const expectedPeriod = `day:${BigInt(now) / 86400n}`;
    const sharedKeeperAccount = privateKeyToAccount(`0x${'3b'.repeat(32)}`);
    const sharedKeeper = sharedKeeperAccount.address;

    const coreManifest = {
      schemaVersion: 2,
      chainId: 4663,
      keeper: sharedKeeper,
      governanceSafe: A(0xa002),
      contracts: {
        hook: { address: A(0xa003), runtimeHash: hash, artifact: 'OmertaHookV2' },
        state: { address: A(0xa004), runtimeHash: hash, artifact: 'OmertaMarketStateV2' },
      },
      gas: { maxGas: '100000', maxFeePerGas: '10', maxPriorityFeePerGas: '0', dailyBudget: '500000000', confirmations: 1, maxSnapshotAgeSeconds: 60 },
      jobs: [{ id: 'core-refresh', kind: 'refresh', target: 'state', intervalSeconds: 60 }],
    };
    const ethManifest = {
      schemaVersion: 2,
      chainId: 4663,
      keeper: sharedKeeper,
      governanceSafe: A(0xa002),
      ethAutomation: { enabled: true, productionEnabled: true },
      contracts: {
        hook: { address: A(0xa003), runtimeHash: hash, artifact: 'OmertaHookV2' },
        state: { address: A(0xa004), runtimeHash: hash, artifact: 'OmertaMarketStateV2' },
        rewards: { address: A(0xa005), runtimeHash: hash, artifact: 'OmertaEthRewardsV2' },
      },
      gas: { maxGas: '100000', maxFeePerGas: '10', maxPriorityFeePerGas: '0', dailyBudget: '200000000', confirmations: 1, maxSnapshotAgeSeconds: 60 },
      jobs: [{ id: 'eth-refresh', kind: 'eth_refresh', target: 'state', intervalSeconds: 60 }],
    };
    let head = 100n;
    let nonce = 0;
    const receipts = new Map();
    const pub = {
      getChainId: async () => 4663,
      getBlockNumber: async () => head,
      getBlock: async ({ blockNumber } = {}) => ({ number: blockNumber ?? head, timestamp: BigInt(now), hash: H(blockNumber ?? head) }),
      getCode: async () => code,
      getTransactionCount: async () => nonce,
      estimateGas: async () => 50_000n,
      getTransactionReceipt: async ({ hash: h }) => {
        if (!receipts.has(h)) throw Object.assign(new Error('not found'), { name: 'TransactionReceiptNotFoundError' });
        return receipts.get(h);
      },
      readContract: async ({ address, functionName }) => {
        const a = getAddress(address);
        if (a === A(0xa004)) return functionName === 'source' ? A(0xa003) : { epoch: BigInt(now) / 60n - 2n, observedAt: BigInt(now) - 60n, valid: true };
        if (a === A(0xa003)) return 60n;
        if (a === A(0xa005)) {
          if (functionName === 'marketState') return A(0xa004);
          if (functionName === 'safe') return A(0xa002);
          if (functionName === 'keeper') return sharedKeeper;
          if (functionName === 'policy') return { maxMarketAge: 600n };
        }
        throw new Error(`unexpected ${a}.${functionName}`);
      },
      simulateContract: async () => ({ result: undefined }),
      sendRawTransaction: async ({ serializedTransaction }) => {
        const h = keccak256(serializedTransaction);
        const tx = parseTransaction(serializedTransaction);
        head += 1n;
        nonce = Number(tx.nonce) + 1;
        receipts.set(h, {
          transactionHash: h,
          from: await recoverTransactionAddress({ serializedTransaction }),
          to: tx.to,
          blockNumber: head,
          blockHash: H(head),
          status: 'success',
          gasUsed: 45_000n,
          effectiveGasPrice: 10n,
          logs: [],
        });
        return h;
      },
    };
    const clients = {
      publicClient: pub,
      account: sharedKeeperAccount,
      walletClient: {
        prepareTransactionRequest: async (req) => req,
        signTransaction: async (req) => sharedKeeperAccount.signTransaction(req),
      },
    };

    const corePlan = await planMarketV2(coreManifest, clients, { now });
    const ethPlan = await planMarketV2(ethManifest, clients, { now });
    assert.equal(corePlan.actions[0].gasBudget.key, 'market-v2-core-gas');
    assert.equal(corePlan.actions[0].gasBudget.period, expectedPeriod);
    assert.equal(ethPlan.actions[0].gasBudget.key, 'market-v2-eth-gas');
    assert.equal(ethPlan.actions[0].gasBudget.period, expectedPeriod);

    // Spy on SQL executed inside enforceBudgets to verify 7-day created_at pruning + zero budget_policy_changed collision
    const budgetQueries = [];
    const spyPool = {
      query: (...args) => pool.query(...args),
      connect: async () => {
        const c = await pool.connect();
        return {
          release: (err) => c.release(err),
          query: async (sql, params) => {
            if (typeof sql === 'string' && /SELECT budget_json,status FROM keeper_transactions/i.test(sql)) {
              budgetQueries.push(sql);
            }
            return c.query(sql, params);
          },
        };
      },
    };

    const r1 = await runKeeperTransaction(spyPool, {
      ...corePlan.actions[0],
      chainId: 4663,
      wallet: sharedKeeper,
      clients,
      maxGas: coreManifest.gas.maxGas,
      maxFeePerGas: coreManifest.gas.maxFeePerGas,
      maxPriorityFeePerGas: coreManifest.gas.maxPriorityFeePerGas,
      confirmations: 1,
      retryMs: 0,
    });
    assert.equal(r1.state, 'settled');
    const r2 = await runKeeperTransaction(spyPool, {
      ...ethPlan.actions[0],
      chainId: 4663,
      wallet: sharedKeeper,
      clients,
      maxGas: ethManifest.gas.maxGas,
      maxFeePerGas: ethManifest.gas.maxFeePerGas,
      maxPriorityFeePerGas: ethManifest.gas.maxPriorityFeePerGas,
      confirmations: 1,
      retryMs: 0,
    });
    assert.equal(r2.state, 'settled', 'distinct dailyBudget on shared wallet core vs eth manifest must not fail with budget_policy_changed');
    assert.equal(budgetQueries.length, 2);
    assert.ok(budgetQueries.every((sql) => /created_at >= \$3/i.test(sql)), 'enforceBudgets must use 7-day pruned SQL window');
  });

  // ── 10. R3-H2-011: drainLiquidityQueue checks OmertaGameCustodyV2.activated() ──
  await check('R3-H2-011: drainLiquidityQueue refuses pre-activation OmertaGameCustodyV2 with claim_not_activated and signs once activated', async () => {
    const manifest = buildLiquidityManifestExample({ placeholders: false });
    const signerKey = `0x${'0'.repeat(63)}1`;
    const signerAddr = privateKeyToAccount(signerKey).address;
    const envKeys = ['VOUCHER_SIGNER_PK', 'OMR_CUSTODY_ADDRESS', 'VOUCHER_CLAIM_ADDRESS', 'CHAIN_ID'];
    const saved = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
    await pool.query('DELETE FROM vouchers');
    await pool.query('UPDATE chain_reserve SET funded_omr=500 WHERE id=1');
    await pool.query(
      "INSERT INTO vouchers (id, account_id, kind, amount, nonce, to_address, deadline, status, claimed_onchain) VALUES ('r3-v-custody','r3-custody-acct','omr',50,88001,$1,1,'queued',false)",
      [A(0xb001)],
    );

    const makeCustodyClient = (activated) => {
      const now = BigInt(Math.floor(Date.now() / 1000));
      const reads = [];
      return {
        reads,
        publicClient: {
          getChainId: async () => manifest.chainId,
          getBlock: async () => ({ number: 100n, hash: H(100), timestamp: now }),
          getCode: async () => '0x60006000',
          readContract: async ({ functionName }) => {
            reads.push(functionName);
            if (functionName === 'signer') return signerAddr;
            if (functionName === 'owner') return manifest.governanceSafe;
            if (functionName === 'omr') return manifest.contracts.omr.address;
            if (functionName === 'paused') return false;
            if (functionName === 'activated') return activated;
            if (functionName === 'balanceOf') return 1000n * E;
            throw new Error(`unexpected read ${functionName}`);
          },
        },
      };
    };

    try {
      process.env.VOUCHER_SIGNER_PK = signerKey;
      process.env.OMR_CUSTODY_ADDRESS = manifest.contracts.claim.address;
      delete process.env.VOUCHER_CLAIM_ADDRESS;
      process.env.CHAIN_ID = String(manifest.chainId);

      const unactivated = makeCustodyClient(false);
      const blocked = await drainLiquidityQueue(pool, {
        manifest,
        clients: unactivated,
        indexed: { caughtUp: true },
        keeperResult: { state: 'idle', alert: false },
      });
      assert.equal(blocked.enabled, true);
      assert.equal(blocked.signed, 0);
      assert.equal(blocked.reason, 'claim_not_activated');
      assert.ok(unactivated.reads.includes('activated'));
      assert.equal((await pool.query("SELECT status FROM vouchers WHERE id='r3-v-custody'")).rows[0].status, 'queued');

      const activatedClient = makeCustodyClient(true);
      const ok = await drainLiquidityQueue(pool, {
        manifest,
        clients: activatedClient,
        indexed: { caughtUp: true },
        keeperResult: { state: 'idle', alert: false },
      });
      assert.equal(ok.enabled, true);
      assert.equal(ok.signed, 1);
      assert.equal((await pool.query("SELECT status FROM vouchers WHERE id='r3-v-custody'")).rows[0].status, 'signed');
    } finally {
      for (const k of envKeys) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    }
  });

  // ── 11. R3-H2-012: Health lease alert dedup & single-worker ownership when ETH automation is on ──
  await check('R3-H2-012: health_lease alerts deduplicate across ticks, fire on escalation/reminder, and skip marketv2worker when ETH automation is enabled', async () => {
    const manifest = {
      chainId: 4663,
      keeper: A(0xc001),
      contracts: { ethRewards: { address: A(0xc002), artifact: 'OmertaEthRewardsV2' } },
      jobs: [],
    };
    const fakePool = { query: async () => ({ rows: [] }), connect: async () => ({ query: async () => ({ rows: [] }), release() {} }) };
    let nowMs = 2_000_000_000_000;
    let remainingSec = 30 * 3600; // warn_48h
    const makeLeaseClient = () => ({
      publicClient: {
        readContract: async ({ functionName }) => {
          if (functionName === 'healthValidUntil') return BigInt(Math.floor(nowMs / 1000) + remainingSec);
          if (functionName === 'policy') return { maxHealthLease: BigInt(7 * 86400) };
          return 0n;
        },
      },
    });

    const coreReports = [];
    const ethReports = [];
    const coreWorker = createMarketV2KeeperWorker(fakePool, {
      ethAutomationEnabled: () => true,
      config: () => ({ enabled: true, manifest }),
      peerConfig: () => ({ enabled: false }),
      credentials: () => ({ rpcUrl: 'https://unused.invalid', privateKey: '0x' + '11'.repeat(32) }),
      makeClients: makeLeaseClient,
      run: async () => ({ state: 'idle', alert: false }),
      postgres: () => true,
      now: () => nowMs,
      report: (r) => coreReports.push(r),
    });
    const ethWorker = createEthRewardsWorker(fakePool, {
      config: () => ({ enabled: true, manifest }),
      peerConfig: () => ({ enabled: false }),
      credentials: () => ({ rpcUrl: 'https://unused.invalid', privateKey: '0x' + '11'.repeat(32) }),
      makeClients: makeLeaseClient,
      run: async () => ({ state: 'idle', alert: false }),
      postgres: () => true,
      now: () => nowMs,
      report: (r) => ethReports.push(r),
    });

    // 4 consecutive 60s ticks in warn_48h -> coreWorker emits 0 health_lease alerts, ethWorker emits 1
    for (let i = 0; i < 4; i++) {
      await coreWorker.tick();
      await ethWorker.tick();
      nowMs += 60_000;
    }
    assert.equal(coreReports.filter((r) => r.state === 'health_lease').length, 0, 'marketv2worker skips health_lease when eth automation is on');
    assert.equal(ethReports.filter((r) => r.state === 'health_lease').length, 1, 'ethrewardsworker deduplicates repeated warn_48h ticks');

    // Escalation warn_48h -> crit_24h emits immediately
    remainingSec = 10 * 3600;
    await ethWorker.tick();
    assert.equal(ethReports.filter((r) => r.state === 'health_lease').length, 2);
    assert.equal(ethReports.filter((r) => r.state === 'health_lease').at(-1).reason, 'crit_24h');

    // Advancing clock by HEALTH_LEASE_ALERT_REMINDER_MS emits 1 reminder
    nowMs += HEALTH_LEASE_ALERT_REMINDER_MS;
    await ethWorker.tick();
    assert.equal(ethReports.filter((r) => r.state === 'health_lease').length, 3);

    // Recovery to ok resets state so re-entering warn_48h alerts immediately
    remainingSec = 6 * 86400;
    await ethWorker.tick();
    remainingSec = 30 * 3600;
    nowMs += 60_000;
    await ethWorker.tick();
    assert.equal(ethReports.filter((r) => r.state === 'health_lease').length, 4);

    // Standalone marketv2worker (ethAutomationEnabled=false) deduplicates health_lease alerts too
    const standaloneReports = [];
    const standaloneCore = createMarketV2KeeperWorker(fakePool, {
      ethAutomationEnabled: () => false,
      config: () => ({ enabled: true, manifest }),
      peerConfig: () => ({ enabled: false }),
      credentials: () => ({ rpcUrl: 'https://unused.invalid', privateKey: '0x' + '11'.repeat(32) }),
      makeClients: makeLeaseClient,
      run: async () => ({ state: 'idle', alert: false }),
      postgres: () => true,
      now: () => nowMs,
      report: (r) => standaloneReports.push(r),
    });
    await standaloneCore.tick();
    nowMs += 60_000;
    await standaloneCore.tick();
    assert.equal(standaloneReports.filter((r) => r.state === 'health_lease').length, 1);
  });

  // ── 12. R3-H2-013: Destroy pooled connection on pg_advisory_unlock / acquisition failure ──
  await check('R3-H2-013: keepertransactions.withWalletLock & treasury.runStockBuyback call release(true) on advisory unlock failure', async () => {
    const prevDb = process.env.DATABASE_URL;
    process.env.DATABASE_URL = 'postgres://unused.invalid/unlock-test';
    const makeUnlockFailPool = ({ unlockThrows = true, unlockReturnsFalse = false, acquireThrows = false } = {}) => {
      const releaseArgs = [];
      const mockPool = {
        connect: async () => ({
          query: async (sql) => {
            if (/pg_try_advisory_lock/i.test(sql)) {
              if (acquireThrows) throw new Error('lock timeout');
              return { rows: [{ acquired: true, ok: true }] };
            }
            if (/pg_advisory_unlock/i.test(sql)) {
              if (unlockThrows) throw new Error('unlock failed');
              return { rows: [{ unlocked: !unlockReturnsFalse }] };
            }
            return { rows: [] };
          },
          release: (destroy) => { releaseArgs.push(destroy); },
        }),
        query: async () => ({ rows: [{ s: 0 }] }),
      };
      return { mockPool, releaseArgs };
    };
    const acct = privateKeyToAccount(`0x${'4c'.repeat(32)}`);
    const clients = {
      account: acct,
      walletClient: {},
      publicClient: { getChainId: async () => 4663 },
    };
    try {
      for (const cfg of [{ unlockThrows: true }, { unlockThrows: false, unlockReturnsFalse: true }, { acquireThrows: true }]) {
        const kp = makeUnlockFailPool(cfg);
        await reconcileKeeperTransactions(kp.mockPool, { chainId: 4663, wallet: acct.address, clients });
        assert.deepEqual(kp.releaseArgs, [true], `withWalletLock must destroy connection for ${JSON.stringify(cfg)}`);

        const tp = makeUnlockFailPool(cfg);
        await runStockBuyback(tp.mockPool, { ticker: 'AAPL', priceEthPerUnit: 0.1 }).catch(() => {});
        assert.deepEqual(tp.releaseArgs, [true], `runStockBuyback must destroy connection for ${JSON.stringify(cfg)}`);
      }
      // Healthy unlock returns connection cleanly (release(undefined))
      const healthyKp = makeUnlockFailPool({ unlockThrows: false });
      await reconcileKeeperTransactions(healthyKp.mockPool, { chainId: 4663, wallet: acct.address, clients });
      assert.deepEqual(healthyKp.releaseArgs, [undefined]);
      const healthyTp = makeUnlockFailPool({ unlockThrows: false });
      await runStockBuyback(healthyTp.mockPool, { ticker: 'AAPL', priceEthPerUnit: 0.1 });
      assert.deepEqual(healthyTp.releaseArgs, [undefined]);
    } finally {
      if (prevDb === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = prevDb;
    }
  });

  // ── 13. R3-H3-004: Watcher poison & quarantine handling + static completeness gate ──
  await check('R3-H3-004: watcher skips bad_amount/tx_hash, durably quarantines bad_routing without stalling valid logs, and classifies all recorder GameError codes', async () => {
    const payer = A(0xd001);
    const acct = 'r3-h3-004-acct';
    await pool.query("INSERT INTO accounts (id, auth_provider, auth_subject, status) VALUES ($1,'guest',$1,'active')", [acct]);
    await pool.query('INSERT INTO account_persistent (account_id, wallet_address) VALUES ($1, $2)', [acct, payer.toLowerCase()]);

    const feeSource = {
      head: async () => 50n,
      feeLogs: async () => [
        { kind: 'mint', nonce: 99001, payer, amount: '-5', txHash: H(99001) }, // bad_amount -> POISON skip
        {
          kind: 'respawn',
          nonce: 99002,
          payer,
          amount: '2000000000000000',
          txHash: H(99002),
          routing: { route: A(0xd0ff), toVig: '500000000000000000', toTreasury: '500000000000000000', toCommunity: '0' },
        }, // bad_routing -> QUARANTINE + alertDrift
        { kind: 'mint', nonce: 99003, payer, amount: '10000000000000000', txHash: H(99003) }, // valid mint -> MUST CREDIT
      ],
    };
    const feeRes = await syncFeeEvents(pool, feeSource, { startBlock: 0, confirmations: 1 });
    assert.equal(feeRes.processed, 1);
    assert.equal(feeRes.quarantined, 1);
    assert.ok((await getCursor(pool, 'fees')) >= 49);

    const credits = Number((await pool.query('SELECT mint_credits FROM account_persistent WHERE account_id=$1', [acct])).rows[0].mint_credits);
    assert.equal(credits, 1, 'valid mint log behind bad_amount and bad_routing must receive its credit');
    assert.equal(Number((await pool.query('SELECT COUNT(*) c FROM fee_payments WHERE nonce=99002')).rows[0].c), 0);

    const qRows = (await pool.query("SELECT event, props FROM telemetry WHERE event='fees_invariant_drift'")).rows;
    assert.ok(qRows.some((r) => String(r.props).includes('bad_routing') && String(r.props).includes('99002')),
      'bad_routing must be durably quarantined in telemetry via alertDrift');

    // Bond tx_hash poison skip: log #1 missing txHash must not block log #2
    const bondSource = {
      head: async () => 50n,
      bondLogs: async () => [
        { nonce: 99101, payer, principalEth: 1, payoutOmr: 1000, polEth: 0.5, devEth: 0.2, rwaEth: 0.2, vigEth: 0.1, txHash: null },
        { nonce: 99102, payer, principalEth: 1, payoutOmr: 1000, polEth: 0.5, devEth: 0.2, rwaEth: 0.2, vigEth: 0.1, txHash: H(99102) },
      ],
    };
    const bondRes = await syncBondEvents(pool, bondSource, { startBlock: 0, confirmations: 1 });
    assert.equal(bondRes.processed, 1);
    assert.equal(Number((await pool.query('SELECT COUNT(*) c FROM bonds WHERE nonce=99102')).rows[0].c), 1);

    // Static completeness gate: every pre-tx GameError code in watcher recorders is classified
    const allClassified = new Set([...WATCHER_POISON_CODES, ...WATCHER_QUARANTINE_CODES, ...WATCHER_FAIL_CLOSED_WAIVERS]);
    const recorderTargets = [
      ['src/fees.ts', 'canonicalWei'],
      ['src/fees.ts', 'recordFeePayment'],
      ['src/store.ts', 'canonicalWei'],
      ['src/store.ts', 'recordStorePurchase'],
      ['src/bonds.ts', 'recordBond'],
      ['src/treasury.ts', 'recordHarvestFee'],
      ['src/stockdeliver.ts', 'confirmStockDelivered'],
      ['src/chain.ts', 'recordOmrDeposit'],
    ];
    for (const [file, fnName] of recorderTargets) {
      const src = fs.readFileSync(file, 'utf8');
      const fnIdx = src.indexOf(`function ${fnName}(`);
      assert.ok(fnIdx >= 0, `found ${fnName} in ${file}`);
      const slice = src.slice(fnIdx);
      const beginIdx = slice.indexOf("query('BEGIN')");
      const nextExportIdx = slice.indexOf('\nexport ', 10);
      const endIdx = beginIdx >= 0 && (nextExportIdx < 0 || beginIdx < nextExportIdx)
        ? beginIdx
        : (nextExportIdx >= 0 ? nextExportIdx : slice.length);
      const preTxBody = slice.slice(0, endIdx);
      for (const m of preTxBody.matchAll(/new GameError\(\s*'([^']+)'/g)) {
        assert.ok(allClassified.has(m[1]), `Unclassified pre-tx watcher GameError code '${m[1]}' in ${file}:${fnName}`);
      }
    }
  });

  // ── 14. R3-H10-008: Non-graduated recoverTokenDust Safe gate for Route A, permissionless for Route B ──
  await check('R3-H10-008: prepareGenesisAuctionOperations gates Route A non-graduated recoverTokenDust on familySafe while keeping Route B permissionless', async () => {
    const SAFE = A(0xe001);
    const NON_SAFE = A(0xe002);
    const DEV = getAddress('0xa87b7a7eecb6f4c771445f5cba5bb0d4b29e5ced');
    const mkCode = (i) => `0x60${i.toString(16).padStart(2, '0')}`;

    // Route A fixture (OmertaAuctionCoordinatorV2: recoverTokenDust reverts WrongPhase for non-Safe when !migrationSucceeded)
    const namesA = ['auction', 'coordinator', 'characterNft', 'omr', 'validator', 'ethRewards', 'ethStaking'];
    const contractsA = Object.fromEntries(namesA.map((n, i) => [n, { address: A(0xe100 + i), runtimeCodeHash: keccak256(mkCode(i + 1)) }]));
    const depsA = Object.fromEntries(['poolManager', 'positionManager', 'permit2', 'hook'].map((n, i) => [n, { address: A(0xe200 + i), runtimeCodeHash: keccak256(mkCode(i + 21)) }]));
    const policyA = {
      totalSupplyWei: '100000000000000000000000000',
      decimals: 18,
      saleTokenAmountWei: '40000000000000000000000000',
      lpTokenAmountWei: '20000000000000000000000000',
      bondTokenAmountWei: '40000000000000000000000000',
      familySafe: SAFE,
      liquidityOwner: SAFE,
      unsoldRecipient: SAFE,
      bondReserveCustodian: SAFE,
      minimumRaiseWei: '10000000000000000000',
      lpProceedsBps: 5000,
      claimsAtAuctionEnd: true,
    };
    const hookPolicyA = {
      baseTradeBps: 350, rewardsTradeBps: 50, totalTradeBps: 400, maxSurgeBps: 50,
      developerBps: 127, rwaBps: 51, communityBps: 76, polBps: 96,
      rewardsRecipient: contractsA.ethRewards.address,
      recipients: [DEV, SAFE, A(0xe301), A(0xe302), A(0xe303)],
    };
    const ceilFloorA = ((10n ** 19n << 96n) + BigInt(policyA.saleTokenAmountWei) - 1n) / BigInt(policyA.saleTokenAmountWei);
    const tickA = (ceilFloorA + 99n) / 100n;
    const floorA = tickA * 100n;
    const codesA = {};
    namesA.forEach((n, i) => { codesA[contractsA[n].address.toLowerCase()] = mkCode(i + 1); });
    Object.keys(depsA).forEach((n, i) => { codesA[depsA[n].address.toLowerCase()] = mkCode(i + 21); });
    const makeClientA = (dustWei) => ({
      getChainId: async () => 4663,
      getBlock: async () => ({ number: 120n, timestamp: 1000n, hash: H(120) }),
      getCode: async ({ address }) => codesA[address.toLowerCase()],
      readContract: async ({ address, functionName, args = [] }) => {
        const a = getAddress(address);
        if (a === depsA.poolManager.address) {
          return {
            revenuePolicyId: keccak256(new TextEncoder().encode('OMERTA_RESTRICTED_LP_REVENUE_V2_350_BASE_50_ETH_STAKERS_BOTH_DIRECTIONS')),
            TRADE_FEE_BPS: 400n, omr: contractsA.omr.address,
            developerRecipient: hookPolicyA.recipients[0], rwaRecipient: hookPolicyA.recipients[1],
            communityRecipient: hookPolicyA.recipients[2], polRecipient: hookPolicyA.recipients[3],
            rewardsRecipient: contractsA.ethRewards.address,
          }[functionName];
        }
        if (a === depsA.hook.address) {
          if (functionName === 'recipients') return hookPolicyA.recipients[Number(args[0])];
          return { BASE_SELL_BPS: 350n, REWARDS_BPS: 50n, rewardsRecipient: contractsA.ethRewards.address, MAX_SURGE_BPS: 50n, managerCollectsRevenue: true }[functionName];
        }
        if (a === depsA.positionManager.address) return depsA.poolManager.address;
        if (a === contractsA.omr.address) return { balanceOf: dustWei, totalSupply: BigInt(policyA.totalSupplyWei), decimals: 18 }[functionName];
        if (a === contractsA.validator.address) {
          return {
            characterNft: contractsA.characterNft.address, characterNftCodeHash: contractsA.characterNft.runtimeCodeHash,
            eligibilityChainId: 4663n, omr: contractsA.omr.address, omrCodeHash: contractsA.omr.runtimeCodeHash,
            approvedSupply: BigInt(policyA.totalSupplyWei),
          }[functionName];
        }
        if (a === contractsA.ethRewards.address) {
          return {
            safe: SAFE, omr: contractsA.omr.address, manager: depsA.poolManager.address,
            rewardVault: contractsA.ethStaking.address, rewardVaultRuntimeHash: contractsA.ethStaking.runtimeCodeHash,
            omrRuntimeHash: contractsA.omr.runtimeCodeHash, managerRuntimeHash: depsA.poolManager.runtimeCodeHash,
            canonicalHookRuntimeHash: depsA.hook.runtimeCodeHash,
            poolKey: [ZERO, contractsA.omr.address, 3000, 60, depsA.hook.address],
          }[functionName];
        }
        if (a === contractsA.ethStaking.address) {
          return {
            owner: SAFE, governanceSafe: SAFE, omr: contractsA.omr.address,
            distributor: contractsA.ethRewards.address, distributorRuntimeHash: contractsA.ethRewards.runtimeCodeHash,
            EPOCH_DURATION: 2592000n, LOCK_DURATION: 2592000n,
          }[functionName];
        }
        if (a === contractsA.auction.address) {
          return {
            characterNft: contractsA.characterNft.address, token: contractsA.omr.address, currency: ZERO,
            launchGate: contractsA.coordinator.address, fundsRecipient: contractsA.coordinator.address,
            launchGateCodeHash: contractsA.coordinator.runtimeCodeHash, launchChainId: 4663n,
            validationHook: contractsA.validator.address, blockNumberish: 120n, startBlock: 110n, endBlock: 120n, claimBlock: 120n,
            floorPrice: floorA, tickSpacing: tickA, MAX_BID_PRICE: 10n ** 30n, isGraduated: false,
            totalSupply: BigInt(policyA.saleTokenAmountWei), tokensRecipient: SAFE,
            minimumRaiseWei: BigInt(policyA.minimumRaiseWei), currencyRaised: 1n, clearingPrice: floorA,
          }[functionName];
        }
        if (a === contractsA.coordinator.address) {
          return {
            auction: contractsA.auction.address, characterNft: contractsA.characterNft.address,
            characterNftCodeHash: contractsA.characterNft.runtimeCodeHash, validatorCodeHash: contractsA.validator.runtimeCodeHash,
            omr: contractsA.omr.address, auctionCodeHash: contractsA.auction.runtimeCodeHash,
            poolManager: depsA.poolManager.address, positionManager: depsA.positionManager.address, permit2: depsA.permit2.address,
            poolKey: [ZERO, contractsA.omr.address, 3000, 60, depsA.hook.address], hookCodeHash: depsA.hook.runtimeCodeHash,
            chainId: 4663n, safe: SAFE, familyYieldTreasury: SAFE, liquidityOwner: SAFE,
            tokenReserve: BigInt(policyA.lpTokenAmountWei), poolPriceX96: 0n, lpNativeBudget: 0n,
            publicProceeds: 0n, migrationSucceeded: false, playerClaimsOpen: false, auctionPriceX96: 0n,
          }[functionName];
        }
        throw new Error(`unexpected Route A read ${a}.${functionName}`);
      },
      simulateContract: async ({ account, functionName }) => {
        if (functionName === 'checkpointAuction') throw new Error('NotGraduated()');
        if (functionName === 'recoverTokenDust' && account.toLowerCase() !== SAFE.toLowerCase()) {
          throw new Error('WrongPhase()');
        }
        return {};
      },
    });

    const manifestA = { chainId: 4663, contracts: contractsA, dependencies: depsA, policy: policyA, hookPolicy: hookPolicyA };
    const routeANonSafe = await prepareGenesisAuctionOperations({
      manifest: manifestA, account: NON_SAFE, client: makeClientA(20_000_000n * E), nowMs: 1_000_000,
    });
    assert.equal(routeANonSafe.phase, 'auction_not_graduated');
    assert.deepEqual(routeANonSafe.gates, ['auction_graduation', 'safe_required']);
    assert.deepEqual(routeANonSafe.transactions, []);

    const routeASafe = await prepareGenesisAuctionOperations({
      manifest: manifestA, account: SAFE, client: makeClientA(20_000_000n * E), nowMs: 1_000_000,
    });
    assert.equal(routeASafe.phase, 'auction_not_graduated');
    assert.deepEqual(routeASafe.gates, ['auction_graduation']);
    assert.deepEqual(routeASafe.transactions.map((t) => t.functionName), ['recoverTokenDust']);

    // Route B (OmertaGenesisCoordinatorV2): permissionless recoverTokenDust works for NON_SAFE too
    const namesB = ['auction', 'coordinator', 'omr', 'ethRewards', 'ethStaking'];
    const contractsB = Object.fromEntries(namesB.map((n, i) => [n, { address: A(0xe400 + i), runtimeCodeHash: keccak256(mkCode(i + 41)) }]));
    const policyB = {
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
    const hookPolicyB = { ...hookPolicyA, rewardsRecipient: contractsB.ethRewards.address };
    const ceilFloorB = ((20n * E << 96n) + BigInt(policyB.saleTokenAmountWei) - 1n) / BigInt(policyB.saleTokenAmountWei);
    const tickB = (ceilFloorB + 99n) / 100n;
    const floorB = tickB * 100n;
    const codesB = { ...codesA };
    namesB.forEach((n, i) => { codesB[contractsB[n].address.toLowerCase()] = mkCode(i + 41); });
    const clientB = {
      getChainId: async () => 57073,
      getBlock: async () => ({ number: 200n, timestamp: 1000n, hash: H(200) }),
      getCode: async ({ address }) => codesB[address.toLowerCase()],
      readContract: async ({ address, functionName, args = [] }) => {
        const a = getAddress(address);
        if (a === depsA.poolManager.address) {
          return {
            revenuePolicyId: keccak256(new TextEncoder().encode('OMERTA_RESTRICTED_LP_REVENUE_V2_350_BASE_50_ETH_STAKERS_BOTH_DIRECTIONS')),
            TRADE_FEE_BPS: 400n, omr: contractsB.omr.address,
            developerRecipient: hookPolicyB.recipients[0], rwaRecipient: hookPolicyB.recipients[1],
            communityRecipient: hookPolicyB.recipients[2], polRecipient: hookPolicyB.recipients[3],
            rewardsRecipient: contractsB.ethRewards.address,
          }[functionName];
        }
        if (a === depsA.hook.address) {
          if (functionName === 'recipients') return hookPolicyB.recipients[Number(args[0])];
          return { BASE_SELL_BPS: 350n, REWARDS_BPS: 50n, rewardsRecipient: contractsB.ethRewards.address, MAX_SURGE_BPS: 50n, managerCollectsRevenue: true }[functionName];
        }
        if (a === depsA.positionManager.address) return depsA.poolManager.address;
        if (a === contractsB.omr.address) return { balanceOf: 30_001_000n * E, totalSupply: BigInt(policyB.totalSupplyWei), decimals: 18, isRecipient: true }[functionName];
        if (a === contractsB.ethRewards.address) {
          return {
            safe: SAFE, omr: contractsB.omr.address, manager: depsA.poolManager.address,
            rewardVault: contractsB.ethStaking.address, rewardVaultRuntimeHash: contractsB.ethStaking.runtimeCodeHash,
            omrRuntimeHash: contractsB.omr.runtimeCodeHash, managerRuntimeHash: depsA.poolManager.runtimeCodeHash,
            canonicalHookRuntimeHash: depsA.hook.runtimeCodeHash,
            poolKey: [ZERO, contractsB.omr.address, 3000, 60, depsA.hook.address],
          }[functionName];
        }
        if (a === contractsB.ethStaking.address) {
          return {
            owner: SAFE, governanceSafe: SAFE, omr: contractsB.omr.address,
            distributor: contractsB.ethRewards.address, distributorRuntimeHash: contractsB.ethRewards.runtimeCodeHash,
            EPOCH_DURATION: 2592000n, LOCK_DURATION: 2592000n,
          }[functionName];
        }
        if (a === contractsB.auction.address) {
          return {
            token: contractsB.omr.address, currency: ZERO, validationHook: ZERO,
            launchGate: contractsB.coordinator.address, fundsRecipient: contractsB.coordinator.address,
            launchGateCodeHash: contractsB.coordinator.runtimeCodeHash, launchChainId: 57073n,
            blockNumberish: 200n, startBlock: 100n, endBlock: 150n, claimBlock: 150n,
            floorPrice: floorB, tickSpacing: tickB, MAX_BID_PRICE: 10n ** 30n, isGraduated: false,
            totalSupply: BigInt(policyB.saleTokenAmountWei), tokensRecipient: SAFE,
            requiredCurrencyRaised: BigInt(policyB.minimumRaiseWei), currencyRaised: 5n * E, clearingPrice: floorB,
          }[functionName];
        }
        if (a === contractsB.coordinator.address) {
          return {
            auction: contractsB.auction.address, omr: contractsB.omr.address, auctionCodeHash: contractsB.auction.runtimeCodeHash,
            treasury: SAFE, liquidityOwner: SAFE, vig: SAFE, founder: DEV, publicOnly: true,
            tokenReserve: BigInt(policyB.lpTokenAmountWei),
            poolManager: depsA.poolManager.address, positionManager: depsA.positionManager.address, permit2: depsA.permit2.address,
            poolKey: [ZERO, contractsB.omr.address, 3000, 60, depsA.hook.address], hookCodeHash: depsA.hook.runtimeCodeHash,
            chainId: 57073n, playerMigrationSucceeded: false, playerClaimsOpen: false, genesisBidsOpen: false,
            playerPriceX96: 0n, liquidityPriceX96: 0n,
          }[functionName];
        }
        throw new Error(`unexpected Route B read ${a}.${functionName}`);
      },
      simulateContract: async ({ functionName }) => {
        if (functionName === 'checkpointAuction') throw new Error('NotGraduated()');
        return {};
      },
    };
    const manifestB = { route: 'route-b', chainId: 57073, contracts: contractsB, dependencies: depsA, policy: policyB, hookPolicy: hookPolicyB };
    const routeBNonSafe = await prepareGenesisAuctionOperations({
      manifest: manifestB, account: NON_SAFE, client: clientB, nowMs: 1_000_000,
    });
    assert.equal(routeBNonSafe.phase, 'auction_not_graduated');
    assert.deepEqual(routeBNonSafe.transactions.map((t) => t.functionName), ['recoverTokenDust']);
  });

  // ── 15. R3-H10-009: OmertaGameCustodyV2 paused() probed live in /v1/defi ──
  await check('R3-H10-009: buildDefiSnapshot probes OmertaGameCustodyV2.paused() live and reports true/false accurately', async () => {
    const SAFE = A(0xf001);
    const OMR = A(0xf002);
    const POOL_MGR = A(0xf003);
    const HOOK = A(0xf004);
    const ROUTER = A(0xf005);
    const STAKING = A(0xf006);
    const REWARDS = A(0xf007);
    const MARKET_STATE = A(0xf008);
    const CUSTODY = A(0xf009);
    const CODES = {
      [OMR]: '0x60016001',
      [POOL_MGR]: '0x60026002',
      [HOOK]: '0x60036003',
      [ROUTER]: '0x60046004',
      [STAKING]: '0x60056005',
      [REWARDS]: '0x60066006',
      [MARKET_STATE]: '0x60076007',
      [CUSTODY]: '0x60086008',
    };
    const manifest = {
      chainId: 57073,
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
      },
    };
    const bytes = Buffer.from(JSON.stringify(manifest));
    const env = {
      NODE_ENV: 'test',
      MARKET_V2_RPC_URL: 'https://rpc.ink.invalid',
      MARKET_V2_MANIFEST_PATH: 'ink.json',
      MARKET_V2_MANIFEST_SHA256: sha256(bytes),
      CHAIN_CONFIRMATIONS: '1',
    };
    const POOL_KEY = { currency0: ZERO, currency1: OMR, fee: 3000, tickSpacing: 60, hooks: HOOK };
    const POOL_ID = poolIdOf(POOL_KEY);
    const STATE_SLOT = keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'uint256' }], [POOL_ID, 6n]));
    const LIQ_SLOT = `0x${(BigInt(STATE_SLOT) + 3n).toString(16).padStart(64, '0')}`;
    const SQRT_P = 100n * (1n << 96n);
    const LIQUIDITY = 1_000_000n * E;
    const nowSec = 2_000_000_000n;

    const runWithCustodyPaused = async (custodyPaused) => {
      invalidateDefiCache();
      let custodyPausedProbed = false;
      const pub = {
        getChainId: async () => 57073,
        getBlockNumber: async () => 500n,
        getBlock: async ({ blockNumber } = {}) => ({ number: blockNumber ?? 500n, hash: H(blockNumber ?? 500n), timestamp: nowSec }),
        getCode: async ({ address }) => CODES[getAddress(address)] ?? '0x',
        readContract: async ({ address, functionName, args = [] }) => {
          const a = getAddress(address);
          if (a === CUSTODY && functionName === 'paused') {
            custodyPausedProbed = true;
            return custodyPaused;
          }
          if (functionName === 'owner' || functionName === 'safe' || functionName === 'governanceSafe') return SAFE;
          if (functionName === 'manager' || functionName === 'poolManager') return POOL_MGR;
          if (functionName === 'source') return HOOK;
          if (a === OMR) {
            if (functionName === 'policySealed' || functionName === 'isOperator' || functionName === 'isRecipient') return true;
            if (functionName === 'settlementManager') return POOL_MGR;
            if (functionName === 'balanceOf') return 1_000_000n * E;
            if (functionName === 'currentTradeFeeBps') return 400;
            if (functionName === 'pendingTradeFeeBps') return 0;
            if (functionName === 'tradeFeeExecutableAt') return 0n;
          }
          if (a === POOL_MGR) {
            if (functionName === 'TRADE_FEE_BPS') return 400;
            if (functionName === 'extsload') {
              const slot = String(args[0]).toLowerCase();
              if (slot === STATE_SLOT.toLowerCase()) return `0x${SQRT_P.toString(16).padStart(64, '0')}`;
              if (slot === LIQ_SLOT.toLowerCase()) return `0x${LIQUIDITY.toString(16).padStart(64, '0')}`;
              return H(0);
            }
          }
          if (a === HOOK) {
            if (functionName === 'initialized') return true;
            if (functionName === 'poolKey') return POOL_KEY;
            if (functionName === 'sellPressureTicks') return 0;
            if (functionName === 'surgeFullTicks') return 100;
          }
          if (a === ROUTER) {
            if (functionName === 'sellLimitBps') return 3300;
            if (functionName === 'stakingVault') return STAKING;
          }
          if (a === STAKING) {
            if (functionName === 'totalStaked') return 100_000n * E;
            if (functionName === 'totalEthFunded') return 5n * E;
            if (functionName === 'totalEthClaimed') return 1n * E;
            if (functionName === 'active') return true;
            if (functionName === 'paused') return false;
            if (functionName === 'currentEpoch') return 2n;
          }
          if (a === REWARDS) {
            if (functionName === 'healthReady') return true;
            if (functionName === 'healthValidUntil') return nowSec + 5n * 86400n;
            if (functionName === 'paused') return false;
          }
          if (a === MARKET_STATE && functionName === 'snapshot') {
            return { epoch: 10n, observedAt: nowSec - 30n, meanTick: 92103, volatilityTicks: 10, minLiquidity: LIQUIDITY, omrPerEth: 10_000n * E, stressBps: 50, sellImbalanceBps: 0, valid: true };
          }
          throw new Error(`unexpected defi read ${a}.${functionName}`);
        },
      };
      const snap = await buildDefiSnapshot(pool, { env, readFile: () => bytes, publicClient: pub, bypassCache: true });
      assert.equal(custodyPausedProbed, true, 'OmertaGameCustodyV2.paused() must be probed live');
      const custodyEntry = snap.contracts.find((c) => c.name === 'OmertaGameCustodyV2' || c.key === 'custody');
      assert.ok(custodyEntry);
      assert.equal(custodyEntry.paused, custodyPaused);
    };

    await runWithCustodyPaused(true);
    await runWithCustodyPaused(false);
  });

  console.log(`✅ audit-r3-f2: all ${passed} verification groups (covering all 16 R3-F2 findings) passed`);
} finally {
  await pool.end();
}
