// Wave 30 regression suite — Round 2 Keepers, Watchers, Bridges & Tokenomics Precision
// Covers Round 2 items #17, #18, #57, #58, #59, #60, #61, #62, #63, #95.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { privateKeyToAccount } from 'viem/accounts';
import { encodeEventTopics, encodeAbiParameters, parseUnits } from 'viem';
import { buildServer } from './server-fixture.js';
import * as Chain from '../src/chain.ts';
import * as Watcher from '../src/watcher.ts';
import * as Vig from '../src/vig.ts';
import * as Desk from '../src/desk.ts';
import * as DexBot from '../src/dexbot.ts';
import * as StockDeliver from '../src/stockdeliver.ts';
import * as V4OracleKeeper from '../src/v4oraclekeeper.ts';
import * as Exchange from '../src/exchange.ts';
import * as Bonds from '../src/bonds.ts';

const app = await buildServer();
const pool = app.pool;
const req = async (method, url, token, payload) => {
  const headers = token ? { authorization: `Bearer ${token}` } : {};
  const r = await app.inject({ method, url, headers, payload });
  let json = null;
  try { json = r.json(); } catch {}
  return { status: r.statusCode, json, body: r.body };
};
const signup = async (name) => {
  const a = await req('POST', '/v1/auth/guest');
  assert.equal(a.status, 200);
  const c = await req('POST', '/v1/character', a.json.token, { name });
  assert.equal(c.status, 200);
  const sess = await req('GET', '/v1/session', a.json.token);
  return { token: a.json.token, charId: c.json.id, accountId: sess.json.accountId };
};

// ── 1. #17: Unlinked $OMR deposits are parked & reconciled on SIWE walletVerify, + worker wires syncOmrDepositEvents ──
{
  const workerSrc = fs.readFileSync('src/worker.ts', 'utf8');
  assert.match(workerSrc, /syncOmrDepositEvents/, 'worker.ts imports and runs syncOmrDepositEvents');
  const watcherSrc = fs.readFileSync('src/watcher.ts', 'utf8');
  assert.ok(!watcherSrc.includes("'unlinked_wallet'"), 'watcher.ts no longer treats unlinked_wallet as permanent POISON');

  const depositor = privateKeyToAccount('0x' + '11'.repeat(32));
  const dep = await Chain.recordOmrDeposit(pool, {
    ref: 'w30-parked-dep-1',
    sender: depositor.address,
    amountWei: '2500000000000000000', // 2.5 OMR
    txHash: '0x' + 'aa'.repeat(32),
  });
  assert.equal(dep.recorded, true, 'unlinked real deposit is recorded');
  assert.equal(dep.parked, true, 'unlinked real deposit is parked');
  assert.equal(dep.accountId, null, 'parked deposit has NULL account_id');

  // Re-submitting same ref is idempotent and stays parked
  const dup = await Chain.recordOmrDeposit(pool, {
    ref: 'w30-parked-dep-1',
    sender: depositor.address,
    amountWei: '2500000000000000000',
    txHash: '0x' + 'aa'.repeat(32),
  });
  assert.equal(dup.duplicate, true);
  assert.equal(dup.parked, true);

  // When the user later SIWE-links that wallet, parked deposit is automatically reconciled & reserve funded
  const u = await signup('W30Depositor');
  const omrBefore = Number((await pool.query('SELECT omr FROM account_persistent WHERE account_id=$1', [u.accountId])).rows[0].omr);
  const resBefore = Number((await pool.query('SELECT funded_omr FROM chain_reserve WHERE id=1')).rows[0].funded_omr);
  const chal = await req('POST', '/v1/wallet/challenge', u.token, { address: depositor.address });
  assert.equal(chal.status, 200, chal.body);
  const signature = await depositor.signMessage({ message: chal.json.message });
  const ver = await req('POST', '/v1/wallet/verify', u.token, { address: depositor.address, signature });
  assert.equal(ver.status, 200, ver.body);

  const omrAfter = Number((await pool.query('SELECT omr FROM account_persistent WHERE account_id=$1', [u.accountId])).rows[0].omr);
  const resAfter = Number((await pool.query('SELECT funded_omr FROM chain_reserve WHERE id=1')).rows[0].funded_omr);
  assert.ok(Math.abs((omrAfter - omrBefore) - 2.5) < 1e-6, `reconciled parked +2.5 OMR on SIWE link (got ${omrAfter - omrBefore})`);
  assert.ok(Math.abs((resAfter - resBefore) - 2.5) < 1e-6, `reconciled parked +2.5 OMR into chain_reserve`);
  const row = (await pool.query('SELECT account_id FROM omr_deposits WHERE ref=$1', ['w30-parked-dep-1'])).rows[0];
  assert.equal(row.account_id, u.accountId, 'parked deposit row updated to linked account_id');
}

// ── 2. #18: dexbot receiptErc20TransferTotal ignores dusting & shared lock + RPC timeouts ──
{
  const token = '0x00000000000000000000000000000000000000aa';
  const bot = '0x00000000000000000000000000000000000000bb';
  const other = '0x00000000000000000000000000000000000000cc';
  const transferAbi = [{
    type: 'event', name: 'Transfer',
    inputs: [
      { indexed: true, name: 'from', type: 'address' },
      { indexed: true, name: 'to', type: 'address' },
      { indexed: false, name: 'value', type: 'uint256' },
    ],
  }];
  const logs = [
    {
      address: token,
      topics: encodeEventTopics({ abi: transferAbi, eventName: 'Transfer', args: { from: other, to: bot } }),
      data: encodeAbiParameters([{ type: 'uint256' }], [parseUnits('12.5', 18)]),
    },
    {
      address: '0x00000000000000000000000000000000000000dd', // unrelated token
      topics: encodeEventTopics({ abi: transferAbi, eventName: 'Transfer', args: { from: other, to: bot } }),
      data: encodeAbiParameters([{ type: 'uint256' }], [parseUnits('999', 18)]),
    },
    {
      address: token,
      topics: encodeEventTopics({ abi: transferAbi, eventName: 'Transfer', args: { from: bot, to: other } }),
      data: encodeAbiParameters([{ type: 'uint256' }], [parseUnits('4.25', 18)]),
    },
  ];
  assert.equal(DexBot.receiptErc20TransferTotal({ logs }, token, 'in', bot), parseUnits('12.5', 18), 'counts only matching token inbound transfers');
  assert.equal(DexBot.receiptErc20TransferTotal({ logs }, token, 'out', bot), parseUnits('4.25', 18), 'counts only matching token outbound transfers');

  const src = fs.readFileSync('src/dexbot.ts', 'utf8');
  assert.match(src, /DEX_RPC_TIMEOUT_MS/, 'dexbot enforces RPC timeout');
  assert.match(src, /DEX_RECEIPT_TIMEOUT_MS/, 'dexbot enforces receipt timeout');
  assert.match(src, /dedicatedPolKey \? POL_LOCK_CLASS : DEXBOT_LOCK_CLASS/, 'runPolPairing shares DEXBOT_LOCK_CLASS when using same EOA');
}

// ── 3. #57: reclaimExpiredVouchers & sweepDeedVouchers require confirmed block timestamp > deadline ──
{
  const u = await signup('W30VoucherUser');
  await pool.query('UPDATE account_persistent SET omr = 100 WHERE account_id = $1', [u.accountId]);
  const pastDeadline = Math.floor(Date.now() / 1000) - 86400;
  const nonce = 990001;
  await pool.query(
    `INSERT INTO vouchers (id, account_id, kind, amount, to_address, nonce, deadline, signed_payload, status, claimed_onchain)
     VALUES ('w30-v-1', $1, 'omr', 10, '0x0000000000000000000000000000000000000011', $2, $3, '{}', 'signed', false)`,
    [u.accountId, nonce, pastDeadline],
  );
  // Lagging RPC where confirmed block timestamp <= deadline must NOT refund yet!
  const laggingReader = {
    async nonceState() { return { used: false, expired: false }; },
    async usedNonce() { return false; },
  };
  const r1 = await Chain.reclaimExpiredVouchers(pool, laggingReader);
  assert.equal(r1.omrReclaimed, 0, 'lagging confirmed block <= deadline refuses refund');
  assert.equal(r1.skipped, 1, 'lagging confirmed block increments skipped');
  const vStillSigned = (await pool.query("SELECT status FROM vouchers WHERE id='w30-v-1'")).rows[0];
  assert.equal(vStillSigned.status, 'signed', 'voucher remains signed when chain block has not passed deadline');

  // Once confirmed block timestamp > deadline and used == false at that block, refund succeeds
  const confirmedReader = {
    async nonceState() { return { used: false, expired: true }; },
    async usedNonce() { return false; },
  };
  const r2 = await Chain.reclaimExpiredVouchers(pool, confirmedReader);
  assert.equal(r2.omrReclaimed, 10, 'confirmed past-deadline unused voucher refunds 10 OMR');
  const vExpired = (await pool.query("SELECT status FROM vouchers WHERE id='w30-v-1'")).rows[0];
  assert.equal(vExpired.status, 'expired');
}

// ── 4. #58: runVigBuyback txHash idempotency & atomic markSwapRef ──
{
  await Vig.recordVigRevenue(pool, { source: 'w30', amountWei: '1500000000000000000', ref: 'w30-vig-rev-1' });
  await pool.query(
    `INSERT INTO dex_swaps (ref, eth_spent, omr_received, price_omr_per_eth, real, booked)
     VALUES ('w30-swap-1', 0.5, 5000, 10000, true, false)`,
  );
  const b1 = await Vig.runVigBuyback(pool, {
    priceOmrPerEth: 10000,
    maxEth: 0.5,
    txHash: '0x' + 'AB'.repeat(32), // mixed case
    markSwapRef: 'w30-swap-1',
  });
  assert.ok(b1 && b1.real === true && b1.ethSpent > 0, 'first buyback books real ETH');
  assert.equal(b1.duplicate, undefined);
  const swapRow = (await pool.query("SELECT booked FROM dex_swaps WHERE ref='w30-swap-1'")).rows[0];
  assert.equal(swapRow.booked, true, 'dex_swaps marked booked atomically inside runVigBuyback tx');

  // Replaying the same tx_hash (different case) must be idempotent and NOT double-book!
  const b2 = await Vig.runVigBuyback(pool, {
    priceOmrPerEth: 10000,
    maxEth: 0.5,
    txHash: '0x' + 'ab'.repeat(32),
    markSwapRef: 'w30-swap-1',
  });
  assert.equal(b2.duplicate, true, 'duplicate tx_hash buyback rejected idempotently');
  assert.equal(b2.ethSpent, b1.ethSpent);
}

// ── 5. #59: runDeskBuyback !real zero-booking gate & feeLogs error propagation ──
{
  await Desk.recordPolFees(pool, { eth: 2.0, ref: 'w30-pol-1', txHash: '0x' + '34'.repeat(32) });
  // Duplicate recordPolFees ref must cleanly report duplicate without 500
  const dupPol = await Desk.recordPolFees(pool, { eth: 2.0, ref: 'w30-pol-1', txHash: '0x' + '34'.repeat(32) });
  assert.equal(dupPol.recorded, false);
  assert.equal(dupPol.duplicate, true);

  // Simulated (!real, no txHash) desk buyback must book 0 ETH and 0 OMR
  const invBefore = Number((await pool.query('SELECT balance FROM desk_inventory WHERE id=1')).rows[0].balance);
  const sim = await Desk.runDeskBuyback(pool, { ref: 'w30-desk-sim-1', ethToSpend: 0.25, priceEthPerOmr: 0.00008, txHash: null });
  assert.equal(sim.bought, true);
  assert.equal(sim.real, false);
  assert.equal(sim.eth, 0, '!real desk buyback books 0 ETH');
  assert.equal(sim.omr, 0, '!real desk buyback books 0 OMR');
  const invAfter = Number((await pool.query('SELECT balance FROM desk_inventory WHERE id=1')).rows[0].balance);
  assert.equal(invAfter, invBefore, '!real desk buyback does not inflate desk_inventory');

  // Verify watcher.feeLogs does not silently swallow packageRouting errors
  const watcherSrc = fs.readFileSync('src/watcher.ts', 'utf8');
  assert.ok(!watcherSrc.includes('catch { routing = null; }'), 'watcher.feeLogs no longer swallows packageRouting errors');
}

// ── 6. #60 & #61: deedTargetRows excludes burned deeds, recoverStrandedDeed re-issues after expiry, floorDecimalForToken floors down ──
{
  assert.equal(StockDeliver.floorDecimalForToken('1.999999', 2), '1.99', 'floors strictly down for 2-decimal token');
  assert.equal(StockDeliver.floorDecimalForToken('1.999999', 0), '1', 'floors strictly down for 0-decimal token');
  assert.equal(StockDeliver.floorDecimalForToken('1.250000', 6), '1.25', 'trims trailing zeros');

  const u = await signup('W30DeedOwner');
  const tokenId = '777777777777';
  await pool.query(
    `INSERT INTO street_deeds (account_id, name, name_lc, district, onchain_token_id, extracted_by_account, extracted_at, onchain_owner)
     VALUES ($1, 'W30 Burned Way', 'w30 burned way', 'docks', $2, $3, now(), '0x0000000000000000000000000000000000000055')`,
    ['onchain:' + tokenId, tokenId, u.accountId],
  );
  await pool.query("UPDATE account_persistent SET wallet_address = '0x0000000000000000000000000000000000000055' WHERE account_id = $1", [u.accountId]);
  const rowsBeforeBurn = await StockDeliver.deedTargetRows(pool);
  assert.ok(rowsBeforeBurn.some(r => r.tokenId === tokenId), 'live extracted deed is eligible for stock delivery');

  await pool.query(
    `INSERT INTO deed_reimports (ref, wallet_address, token_id, status, created_at)
     VALUES ('w30-burn-1', '0x0000000000000000000000000000000000000055', $1, 'pending', now() - interval '40 days')`,
    [tokenId],
  );
  const rowsAfterBurn = await StockDeliver.deedTargetRows(pool);
  assert.ok(!rowsAfterBurn.some(r => r.tokenId === tokenId), 'burned deed with pending reimport is excluded from stock delivery');

  // Verify recoverStrandedDeed can re-issue after an earlier recovery voucher expired
  const prevEnv = {
    DEED_RECOVERY_ADDRESS: process.env.DEED_RECOVERY_ADDRESS,
    CHAIN_ID: process.env.CHAIN_ID,
    STREET_DEED_ADDRESS: process.env.STREET_DEED_ADDRESS,
    VOUCHER_SIGNER_PK: process.env.VOUCHER_SIGNER_PK,
  };
  try {
    process.env.DEED_RECOVERY_ADDRESS = '0x0000000000000000000000000000000000000099';
    process.env.CHAIN_ID = '4663';
    process.env.STREET_DEED_ADDRESS = '0x0000000000000000000000000000000000000088';
    process.env.VOUCHER_SIGNER_PK = '0x' + '22'.repeat(32);
    const rec1 = await Chain.recoverStrandedDeed(pool, { tokenId });
    assert.ok(rec1.voucher && rec1.signature, 'first recovery voucher issued');
    // Second call while active must refuse 'pending'
    await assert.rejects(() => Chain.recoverStrandedDeed(pool, { tokenId }), err => err?.code === 'pending');
    // Simulate confirmed expiry of first recovery voucher
    await pool.query("UPDATE vouchers SET status='expired' WHERE id=$1", [rec1.id]);
    // Re-issuance after expiry must succeed (not permanently brick with 'not_burned')!
    const rec2 = await Chain.recoverStrandedDeed(pool, { tokenId });
    assert.ok(rec2.voucher && rec2.id !== rec1.id, 'recovery voucher re-issued cleanly after expiry');
  } finally {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

// ── 7. #62: v4oraclekeeper marks cancelled/wrong-to replacement as 'replaced' & recovers evicted 'submitted' tx ──
{
  const oracleAddr = '0x0000000000000000000000000000000000000777';
  const keeperAddr = '0x0000000000000000000000000000000000000888';
  const submittedHash = '0x' + '77'.repeat(32);
  await pool.query(
    `INSERT INTO v4_oracle_keeper_attempts (oracle_address, baseline_timestamp, status, claimed_at, sent_at, tx_hash, nonce)
     VALUES ($1, 1000, 'submitted', now() - interval '10 minutes', now() - interval '10 minutes', $2, 5)`,
    [oracleAddr, submittedHash],
  );
  const makePublicClient = ({ waitBehavior, latestNonce = 6 }) => ({
    getChainId: async () => 4663,
    getCode: async () => '0x6000',
    getBlock: async () => ({ timestamp: 1650n, number: 9n, hash: '0x' + 'a'.repeat(64) }),
    readContract: async ({ functionName }) => {
      if (functionName === 'PERIOD') return 600n;
      if (functionName === 'MAX_WINDOW_MULT') return 4n;
      if (functionName === 'baselineInitialized') return true;
      if (functionName === 'source') return '0x' + '4'.repeat(40);
      if (functionName === 'poolId') return '0x' + '5'.repeat(64);
      if (functionName === 'currentTickCumulative') return [0n, 1650n, true];
      if (functionName === 'blockTimestampLast') return 1000n;
      if (functionName === 'priceAverage') return 2000n * 10n ** 18n;
      if (functionName === 'lastUpdate') return 1000n;
      throw new Error(`unexpected read ${functionName}`);
    },
    waitForTransactionReceipt: waitBehavior,
    getTransactionReceipt: async () => null,
    getTransactionCount: async () => latestNonce,
    getTransaction: async () => null,
  });

  const cfg = {
    rpcUrl: 'https://rpc.example',
    chainId: 4663,
    oracleAddress: oracleAddr,
    bondAddress: null,
    keeperPk: null,
    confirmations: 1,
    timeoutMs: 100,
    leaseMs: 60_000,
    maxFeeGwei: null,
    maxPriorityGwei: null,
  };

  // Case A: waitForTransactionReceipt times out, latest nonce > open.nonce -> unwedged to 'replaced'
  const outA = await V4OracleKeeper.runV4OracleKeeper(pool, {
    config: cfg,
    clients: {
      account: { address: keeperAddr },
      publicClient: makePublicClient({
        waitBehavior: async () => { throw new Error('Timed out waiting for receipt'); },
        latestNonce: 6,
      }),
      walletClient: { account: { address: keeperAddr } },
    },
  });
  assert.equal(outA.action, 'replaced', 'superseded submitted tx transitions to replaced');
  const rowA = (await pool.query('SELECT status FROM v4_oracle_keeper_attempts WHERE oracle_address=$1 AND baseline_timestamp=1000', [oracleAddr])).rows[0];
  assert.equal(rowA.status, 'replaced', 'journal status updated to replaced');

  // Case B: onReplaced fires with reason='cancelled' -> marked 'replaced', NOT 'confirmed'
  await pool.query(
    `UPDATE v4_oracle_keeper_attempts SET status='submitted', sent_at=now(), tx_hash=$2, nonce=6 WHERE oracle_address=$1 AND baseline_timestamp=1000`,
    [oracleAddr, '0x' + '88'.repeat(32)],
  );
  const outB = await V4OracleKeeper.runV4OracleKeeper(pool, {
    config: cfg,
    clients: {
      account: { address: keeperAddr },
      publicClient: makePublicClient({
        waitBehavior: async ({ onReplaced }) => {
          onReplaced?.({ reason: 'cancelled', transaction: { hash: '0x' + '99'.repeat(32) } });
          return { status: 'success', to: keeperAddr, blockNumber: 10n };
        },
        latestNonce: 6,
      }),
      walletClient: { account: { address: keeperAddr } },
    },
  });
  assert.equal(outB.action, 'replaced', 'cancelled replacement tx is marked replaced, never confirmed');
  const rowB = (await pool.query('SELECT status FROM v4_oracle_keeper_attempts WHERE oracle_address=$1 AND baseline_timestamp=1000', [oracleAddr])).rows[0];
  assert.equal(rowB.status, 'replaced');
}

// ── 8. #63: GET /v1/defi exposes oracle.state/alert/oracleHealthy/oracleRateWei + exact BigInt requestWithdraw ──
{
  const defiSrc = fs.readFileSync('src/routes/defi.ts', 'utf8');
  assert.match(defiSrc, /oracleState === 'healthy'/, 'defi.ts derives oracleHealthy from oracle.state');
  assert.match(defiSrc, /oracle\?\.priceAverage/, 'defi.ts derives oracleRateWei from oracle.priceAverage');

  const res = await req('GET', '/v1/defi');
  assert.equal(res.status, 200, res.body);
  assert.ok(res.json?.market?.oracle && 'state' in res.json.market.oracle && 'alert' in res.json.market.oracle, '/v1/defi returns market.oracle with state & alert');

  const chainSrc = fs.readFileSync('src/chain.ts', 'utf8');
  assert.match(chainSrc, /micros\(committedRaw\) \+ micros\(net\) <= micros\(res\.funded_omr\)/, 'requestWithdraw checks reserve solvency in exact BigInt micros');
  assert.match(chainSrc, /parseUnits\(net\.toFixed\(6\), 18\) > capBig/, 'requestWithdraw checks DAILY_CAP_OMR in exact BigInt wei');
}

// ── 9. #95: Exchange tier boundary, Bonds transactional syncLpDepth, & MarketV2 exact BigInt TickMath ──
{
  // Strict half-open downward tier integration at exact tier boundary (bal === above + step)
  const above = 1000000;
  const step = 2500;
  const atBoundary = Exchange.windowCashForUnits(above + step, 1_000_000n);
  const justBelow = Exchange.windowCashForUnits(above + step - 1, 1_000_000n);
  assert.equal(atBoundary, justBelow, 'windowCashForUnits has no upward rate jump at exact tierFloor boundary');

  // Bonds syncLpDepth uses PG advisory lock + ON CONFLICT upsert + case-insensitive lookup
  const bondsSrc = fs.readFileSync('src/bonds.ts', 'utf8');
  assert.match(bondsSrc, /pg_try_advisory_xact_lock/, 'syncLpDepth serializes with PG advisory xact lock');
  assert.match(bondsSrc, /ON CONFLICT \(wallet_address\) DO UPDATE/, 'syncLpDepth handles concurrent inserts atomically');
  Bonds.__setLpReader(async () => [{ wallet: '0xAbCdEf0000000000000000000000000000000001', liquidityEth: 2.5 }]);
  try {
    const lpOut = await Bonds.syncLpDepth(pool, Date.now());
    assert.equal(lpOut.touched, 1);
  } finally {
    Bonds.__setLpReader(null);
  }

  // MarketV2 exact BigInt TickMath + no L1 block fallback + walletClient timeout
  const mkSrc = fs.readFileSync('src/marketv2keeper.ts', 'utf8');
  assert.match(mkSrc, /function getSqrtPriceAtTick\(tick: number\): bigint/, 'marketv2keeper uses exact BigInt TickMath');
  assert.ok(!mkSrc.includes('l1BlockNumber'), 'marketv2keeper does not fall back to L1 block numbers');
  const msSrc = fs.readFileSync('src/marketv2solver.ts', 'utf8');
  assert.ok(!msSrc.includes('l1BlockNumber'), 'marketv2solver does not fall back to L1 block numbers');
}

await app.close();
console.log('wave30 PASS');
