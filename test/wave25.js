// Wave 25 regression suite — covers audit bugs #66, #67 (TS), #68, #69, #70, #72, #97 (TS).
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { encodeFunctionData, getAddress, parseUnits, toEventHash, toHex, zeroAddress } from 'viem';

if (process.env.DATABASE_URL) {
  const url = new URL(process.env.DATABASE_URL);
  assert.ok(['localhost', '127.0.0.1'].includes(url.hostname), 'test/wave25.js refuses non-local DB');
}

const { makeDb } = await import('../src/db.ts');
const { buildLiquidityPlanningContext } = await import('../src/liquiditypolicy.ts');
const { CHAIN_PARAMS, buildParamTx } = await import('../src/chainparams.ts');
const { recordFeePayment } = await import('../src/fees.ts');
const { makeViemSource, syncFeeEvents, syncOmrDepositEvents } = await import('../src/watcher.ts');
const { runV4OracleKeeper } = await import('../src/v4oraclekeeper.ts');
const { fundReserve, requestWithdraw, drainQueue } = await import('../src/chain.ts');

async function seedAcct(pool, wallet = null) {
  const id = crypto.randomUUID();
  const addr = wallet ? getAddress(wallet) : null;
  await pool.query("INSERT INTO accounts (id, auth_provider, auth_subject) VALUES ($1, 'guest', $1)", [id]);
  await pool.query(
    'INSERT INTO account_persistent (account_id, omr, wallet_address, minted) VALUES ($1, 500, $2, $3) ON CONFLICT (account_id) DO UPDATE SET omr=500, wallet_address=$2, minted=$3',
    [id, addr, !!addr],
  );
  return id;
}

const pool = await makeDb();
const savedEnv = { ...process.env };
let passed = 0;
const check = async (name, fn) => {
  await fn();
  passed++;
  console.log(`PASS ${name}`);
};

try {
  // #66 — Scientific notation band.anchor (e.g. 5e-7 at 2,000,000 OMR/ETH) must not crash parseUnits
  await check('#66 liquiditypolicy formats scientific-notation anchor without crashing', async () => {
    const now = Date.now();
    await pool.query(
      `INSERT INTO vig_buyback (id, eth_spent, omr_bought, price_omr_per_eth, to_reserve, to_prize, real, created_at)
       VALUES ('w25-sci-anchor', 1, 2000000, 2000000, 0, 0, true, $1)`,
      [new Date(now - 5_000)],
    );
    const manifest = { chainId: 4663, jobs: [{ id: 'desk', kind: 'buyback', stream: 1 }] };
    const snapshot = {
      health: true,
      genesisPhase: 5,
      readAt: now,
      blockNumber: '500',
      blockHash: `0x${'22'.repeat(32)}`,
      oracle: { omrPerEth: parseUnits('2500000', 18).toString() },
      jobs: { desk: { amount: parseUnits('0.1', 18).toString() } },
      bond: { ready: true, dailyCapOmrWei: parseUnits('1000', 18).toString() },
    };
    const ctx = await buildLiquidityPlanningContext(pool, manifest, snapshot, { persist: false });
    assert.ok(ctx.desk.desk, 'desk buyback context populated');
    assert.equal(ctx.desk.desk.anchorEthPerOmr, 5e-7, 'anchor is 5e-7 (scientific notation in JS String)');
    assert.ok(BigInt(ctx.desk.desk.minOutWei) > 0n, 'minOutWei computed cleanly');
  });

  // #72 — chainparams ABI types (uint16, address zero normalization) + GEARVAULT_ADDRESS env
  await check('#72 chainparams encodes uint16 bank params, normalizes zero address, and uses GEARVAULT_ADDRESS', async () => {
    const gear = CHAIN_PARAMS.find((p) => p.key === 'gear.cap');
    assert.equal(gear?.env, 'GEARVAULT_ADDRESS', 'gear.cap reads GEARVAULT_ADDRESS');

    process.env.ALCHEMIST_ADDRESS = '0x1111111111111111111111111111111111111111';
    process.env.OMR_ADDRESS = '0x2222222222222222222222222222222222222222';
    process.env.OMERTA_BOND_ADDRESS = '0x3333333333333333333333333333333333333333';

    const ltvTx = await buildParamTx('alchemist.ltv', { bps: '5000' });
    const expectedLtv = encodeFunctionData({
      abi: [{ type: 'function', name: 'setLtvBps', stateMutability: 'nonpayable', inputs: [{ name: 'bps', type: 'uint16' }], outputs: [] }],
      functionName: 'setLtvBps',
      args: [5000],
    });
    assert.equal(ltvTx.data, expectedLtv, 'setLtvBps uses uint16 selector');

    const minterZeroTx = await buildParamTx('omr.minter', { minter: '0' });
    const expectedMinter = encodeFunctionData({
      abi: [{ type: 'function', name: 'setMinter', stateMutability: 'nonpayable', inputs: [{ name: 'minter', type: 'address' }], outputs: [] }],
      functionName: 'setMinter',
      args: [zeroAddress],
    });
    assert.equal(minterZeroTx.data, expectedMinter, 'setMinter("0") encodes address(0)');

    await assert.rejects(() => buildParamTx('alchemist.ltv', { bps: '70000' }), /uint16/i);
  });

  // #72 — recordFeePayment honors package routing (toVig/toTreasury/toCommunity)
  await check('#72 recordFeePayment records community/treasury/vig splits from routing metadata', async () => {
    const payer = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    await seedAcct(pool, payer);
    const res = await recordFeePayment(pool, {
      nonce: 777,
      payer,
      kind: 'respawn',
      amountWei: 1_000_000_000_000_000_000n,
      txHash: `0x${'cc'.repeat(32)}`,
      routing: {
        route: 'router',
        toVig: 500_000_000_000_000_000n,
        toTreasury: 300_000_000_000_000_000n,
        toCommunity: 200_000_000_000_000_000n,
      },
    });
    assert.equal(res.recorded, true);
    assert.equal(res.credited, true);
    const vig = (await pool.query("SELECT vig_eth FROM vig_revenue WHERE source='fee' AND ref='777'")).rows[0];
    const rwa = (await pool.query("SELECT rwa_eth FROM rwa_revenue WHERE source='fee' AND ref='777'")).rows[0];
    const comm = (await pool.query("SELECT amount FROM community_revenue WHERE source='fee' AND ref='777'")).rows[0];
    assert.equal(Number(vig.vig_eth), 0.5);
    assert.equal(Number(rwa.rwa_eth), 0.3);
    assert.equal(Number(comm.amount), 0.2);
  });

  // #68 & #70 — watcher omrDepositLogs + chunking + inclusive startBlock + safeHead < 0 guard
  await check('#68/#70 watcher parses omrDepositLogs, chunks log queries, and handles startBlock inclusively', async () => {
    process.env.OMR_CUSTODY_ADDRESS = '0x4444444444444444444444444444444444444444';
    const payer = '0x5555555555555555555555555555555555555555';
    const topic0 = toEventHash('Deposited(address,uint256)');
    const topic1 = `0x000000000000000000000000${payer.slice(2)}`;
    const amountWei = 123n * 10n ** 18n;
    const ranges = [];
    let seenEvent = null;
    const fakePublicClient = {
      getBlockNumber: async () => 5000n,
      getLogs: async ({ event, fromBlock, toBlock }) => {
        seenEvent = event;
        ranges.push([Number(fromBlock), Number(toBlock)]);
        if (Number(fromBlock) === 100) {
          return [{
            blockNumber: 100n,
            logIndex: 0,
            transactionHash: `0x${'ab'.repeat(32)}`,
            args: { payer, amount: amountWei },
            topics: [topic0, topic1],
            data: toHex(amountWei, { size: 32 }),
          }];
        }
        return [];
      },
    };
    const src = await makeViemSource({ publicClient: fakePublicClient });
    assert.equal(typeof src.omrDepositLogs, 'function', 'makeViemSource exposes omrDepositLogs');
    const logs = await src.omrDepositLogs(100, 100);
    assert.equal(seenEvent?.name, 'Deposited', 'omrDepositLogs filters Deposited event');
    assert.equal(logs.length, 1);
    assert.equal(logs[0].sender.toLowerCase(), payer.toLowerCase());
    assert.equal(logs[0].amount, amountWei.toString());

    // Chunking + inclusive startBlock + safeHead < 0 guard
    const scannedRanges = [];
    const chunkSrc = {
      head: async () => 5000,
      omrDepositLogs: async (from, to) => { scannedRanges.push([from, to]); return []; },
    };
    await syncOmrDepositEvents(pool, chunkSrc, { confirmations: 5, startBlock: 100 });
    assert.deepEqual(scannedRanges[0], [101, 2100], 'startBlock=100 seeds cursor at 100 and chunks scan [101, 2100] by WATCHER_MAX_LOG_CHUNK (2000)');

    const zeroHeadSrc = {
      head: async () => 2,
      feeLogs: async () => { throw new Error('should not query logs when safeHead < 0'); },
    };
    const r0 = await syncFeeEvents(pool, zeroHeadSrc, { confirmations: 5 });
    assert.equal(r0.processed, 0, 'safeHead < 0 exits safely without scanning');
  });

  // #70 — v4oraclekeeper marks superseded nonce 'replaced' and base-fee rejection 'failed'
  await check('#70 v4oraclekeeper transitions nonce-too-low superseded tx to replaced and permanent fee rejection to failed', async () => {
    const ORACLE = '0x6666666666666666666666666666666666666666';
    const BOND = '0x7777777777777777777777777777777777777777';
    const KEEPER = '0x8888888888888888888888888888888888888888';
    const config = {
      rpcUrl: 'https://rpc.example/', chainId: 4663, oracleAddress: ORACLE, bondAddress: BOND,
      privateKey: null, confirmations: 1, timeoutMs: 1, leaseMs: 60_000,
    };
    const makeClients = (sendErr, chainNonce) => ({
      account: { address: KEEPER },
      publicClient: {
        getChainId: async () => 4663,
        getCode: async () => '0x6001',
        getBlock: async () => ({ number: 10n, hash: `0x${'11'.repeat(32)}`, timestamp: 5000n }),
        readContract: async ({ functionName }) => {
          if (functionName === 'oracle') return ORACLE;
          if (functionName === 'maxOracleAge') return 1800n;
          if (functionName === 'PERIOD') return 600n;
          if (functionName === 'MAX_WINDOW_MULT') return 4n;
          if (functionName === 'source') return '0x9999999999999999999999999999999999999999';
          if (functionName === 'poolId') return `0x${'33'.repeat(32)}`;
          if (functionName === 'currentTickCumulative') return [0n, 5000n, true];
          if (functionName === 'baselineInitialized') return true;
          if (functionName === 'blockTimestampLast') return 4000n;
          if (functionName === 'priceAverage') return 1000n * 10n ** 18n;
          if (functionName === 'lastUpdate') return 4000n;
          throw new Error(`unexpected ${functionName}`);
        },
        simulateContract: async () => ({}),
        getTransactionReceipt: async () => null,
        getTransactionCount: async () => chainNonce,
        waitForTransactionReceipt: async () => { throw new Error('should not wait for replaced/failed tx'); },
      },
      walletClient: {
        account: { address: KEEPER },
        prepareTransactionRequest: async (req) => ({ ...req, nonce: 5n }),
        signTransaction: async () => '0x01020304',
        sendRawTransaction: async () => { throw new Error(sendErr); },
      },
    });

    await pool.query('DELETE FROM v4_oracle_keeper_attempts');
    const replaced = await runV4OracleKeeper(pool, { config, clients: makeClients('nonce too low', 7) });
    assert.equal(replaced.action, 'replaced', 'consumed nonce transitions to replaced');

    await pool.query('DELETE FROM v4_oracle_keeper_attempts');
    const feeErr = await runV4OracleKeeper(pool, { config, clients: makeClients('max fee per gas less than block base fee', 5) });
    assert.equal(feeErr.action, 'failed', 'permanent fee rejection transitions to failed');
  });

  // #97 — WITHDRAW_TTL_SEC is 23h (strictly below OmertaGameCustodyV2 MAX_VOUCHER_TTL = 24h)
  await check('#97 withdrawal voucher deadline stays strictly under 24h MAX_VOUCHER_TTL', async () => {
    process.env.VOUCHER_SIGNER_PK = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
    process.env.VOUCHER_CLAIM_ADDRESS = '0x9999999999999999999999999999999999999999';
    process.env.CHAIN_ID = '4663';
    const wallet = '0x1234567890123456789012345678901234567890';
    const acctId = await seedAcct(pool, wallet);
    await fundReserve(pool, 1000);
    const beforeSec = Math.floor(Date.now() / 1000);
    const req = await requestWithdraw(pool, acctId, 100, wallet);
    await drainQueue(pool);
    const row = (await pool.query('SELECT deadline FROM vouchers WHERE id=$1', [req.id])).rows[0];
    const ttl = Number(row.deadline) - beforeSec;
    assert.ok(ttl > 22 * 3600 && ttl <= 23 * 3600 + 30, `voucher TTL (${ttl}s) is ~23h (< 24h MAX_VOUCHER_TTL)`);
  });

  // Static invariant checks for #67/#69/#97 keeper hardening
  await check('#67/#69/#97 dexbot, stockdeliver, marketv2keeper & marketv2solver invariants hold', async () => {
    const dex = fs.readFileSync('src/dexbot.ts', 'utf8');
    assert.match(dex, /rcpt\?\.status\s*!==\s*'success'/, 'dexbot asserts receipt.status === success');
    assert.match(dex, /getPoolAndPositionInfo/, 'dexbot reads canonical ticks from PositionManager');
    assert.match(dex, /sender:\s*pm\s*\}/, 'dexbot filters ModifyLiquidity by PositionManager sender');

    const stock = fs.readFileSync('src/stockdeliver.ts', 'utf8');
    assert.match(stock, /sent_at IS NULL/, 'stockdeliver guards in-flight deliveries against tba/deed mutation');
    assert.match(stock, /Math\.min\((?:3540|3600)/, 'stockdeliver clamps auth TTL strictly within 3600s MAX_AUTH_TTL');
    assert.match(stock, /serializeDelivery/, 'stockdeliver serializes nonce assignment');

    const keeper = fs.readFileSync('src/marketv2keeper.ts', 'utf8');
    assert.match(keeper, /currentBlock/, 'marketv2keeper reads ArbSys-aware currentBlock()');
    assert.match(keeper, /recoveryInterval/, 'marketv2keeper checks recoveryInterval before lp_recover');
    assert.match(keeper, /sqrtPriceX96/, 'marketv2keeper checks sqrtPriceX96 on upside lp_finalize boundary');

    const solver = fs.readFileSync('src/marketv2solver.ts', 'utf8');
    assert.match(solver, /currentBlock/, 'marketv2solver reads ArbSys-aware currentBlock()');
  });

  console.log(`✅ Wave 25 suite passed (${passed} checks)`);
} finally {
  for (const k of Object.keys(process.env)) {
    if (!(k in savedEnv)) delete process.env[k];
  }
  Object.assign(process.env, savedEnv);
  await pool.end();
}
