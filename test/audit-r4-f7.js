// Round 4 Audit Fixer R4-F7 — Exhaustive deterministic regression suite
// Covers: R4-H5-001..006, R4-H5-008..013, R4-H7-010, R4-H7-018, R4-H8-001, R4-H9-010 + §10.4 zero-drift invariants.
process.env.NODE_ENV = 'test';
process.env.RATE_LIMIT = 'off';
process.env.MOD_KEY = 'r4-f7-mod-key-0123456789';
process.env.JWT_SECRET = 'r4-f7-jwt-secret-0123456789abcdef0123456789abcdef';
process.env.VOUCHER_SIGNER_PK = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
process.env.CHAIN_ID = '4663';
process.env.VOUCHER_CLAIM_ADDRESS = '0x1111111111111111111111111111111111111111';
process.env.OMR_CUSTODY_ADDRESS = '0x1111111111111111111111111111111111111111';
process.env.STREET_DEED_ADDRESS = '0x2222222222222222222222222222222222222222';
process.env.WITHDRAW_TAX_BPS = '200';
process.env.EARLY_SELL_TAX_BPS = '0';

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { encodeAbiParameters, getAddress, keccak256, parseEther } from 'viem';
import { makeDb } from '../src/db.ts';
import { runLedgerInvariants } from '../src/invariants.ts';
import { dayOf, PACING } from '../src/rules.ts';
import * as Chain from '../src/chain.ts';
import * as Fees from '../src/fees.ts';
import * as Store from '../src/store.ts';
import * as Bonds from '../src/bonds.ts';
import { syncDeedExtractedEvents, syncDeedTransferEvents, getCursor } from '../src/watcher.ts';
import { deedTargetRows } from '../src/stockdeliver.ts';
import { rewardDeeds, upgradeWeights } from '../src/deed-upgrades.ts';
import { recordDeedBenefitEligibility, recordDeedBenefitEligibilityById, deedBenefitEligibilityAt } from '../src/deedbenefits.ts';
import { quoteSwap, prepareSwapTransaction, poolIdOf } from '../src/swap.ts';
import { preparePublicDefiAction } from '../src/routes/defi.ts';
import * as Push from '../src/push.ts';
import { loadInventoryBondCheckout, inventoryBondTransaction } from '../src/inventorybond.ts';
import { tokenHealth } from '../src/tokenhealth.ts';
import { getSqrtPriceAtTick, getAmount0Delta, receiptModifyLiquidityEthConsumed } from '../src/dexbot.ts';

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

async function seedAccount(id, { wallet = null, minted = true, omr = 0, withChar = true, charName = null, respect = 0 } = {}) {
  await pool.query("INSERT INTO accounts (id, auth_provider, auth_subject, status) VALUES ($1, 'guest', $2, 'active')", [id, `sub-${id}`]);
  await pool.query(
    'INSERT INTO account_persistent (account_id, omr, minted, wallet_address) VALUES ($1, $2, $3, $4)',
    [id, omr, minted, wallet],
  );
  if (omr > 0) {
    await pool.query(
      "INSERT INTO transactions (id, account_id, currency, amount, reason, at) VALUES ($1, $2, 'omr', $3, 'prize:omr', $4)",
      [crypto.randomUUID(), id, omr, new Date(0)],
    );
  }
  let charId = null;
  if (withChar) {
    charId = `char-${id}`;
    await pool.query(
      "INSERT INTO characters (id, account_id, name, season, loc, cash, ammo, respect, alive) VALUES ($1, $2, $3, 1, 'docks', 500, 25, $4, true)",
      [charId, id, charName || `Char ${id}`, respect],
    );
  }
  return { accountId: id, charId };
}

try {
  // ── 1. R4-H5-001: Wallet rotation race protection across all 4 reconcile* functions ──
  await check('R4-H5-001: reconcileFees, reconcileStore, reconcileBonds, reconcileOmrDeposits re-verify wallet ownership under wallet_link lock', async () => {
    const W1 = A(0xf701);
    const W2 = A(0xf702);
    const acctA = (await seedAccount('r4-f7-a', { wallet: W2 })).accountId; // A already rotated away from W1 -> W2
    const acctB = (await seedAccount('r4-f7-b', { wallet: W1 })).accountId; // B now owns W1

    // Park real payments/deposits from W1 (account_id NULL / uncredited / ungranted)
    await pool.query(
      "INSERT INTO fee_payments (nonce, kind, payer_address, amount_wei, credited) VALUES (47001, 'respawn', $1, '100000000000000000', false)",
      [W1],
    );
    await pool.query(
      "INSERT INTO store_payments (nonce, sku, payer_address, amount_wei, granted) VALUES (47002, 'patron', $1, '100000000000000000', false)",
      [W1],
    );
    await Bonds.fundBondTranche(pool, 50_000);
    await pool.query(
      "INSERT INTO bonds (id, nonce, account_id, payer_address, principal_eth, payout_omr, oracle_price, discount_bps, vest_ms) VALUES ('r4-f7-bond1', 47003, NULL, $1, 1, 2000, 2000, 0, 3600000)",
      [W1],
    );
    await pool.query(
      "INSERT INTO omr_deposits (id, ref, account_id, sender_address, amount, tx_hash, real) VALUES ('r4-f7-dep1', '0xr4dep:0', NULL, $1, 25, '0xdeadbeef', true)",
      [W1],
    );

    // Stale in-flight reconciliations for Account A (no longer owner of W1) MUST abort with 0 credited!
    assert.equal((await Fees.reconcileFees(pool, acctA, W1)).credited, 0, 'stale account cannot claim W1 fee');
    assert.equal((await Store.reconcileStore(pool, acctA, W1)).granted, 0, 'stale account cannot claim W1 store package');
    assert.equal((await Bonds.reconcileBonds(pool, acctA, W1)).attributed, 0, 'stale account cannot claim W1 bond');
    const staleDep = await Chain.reconcileOmrDeposits(pool, acctA, W1);
    assert.equal(staleDep.credited, 0, 'stale account cannot claim W1 OMR deposit');
    assert.equal(staleDep.omr, 0);

    const aRow = (await pool.query('SELECT omr, respawn_tokens, patron FROM account_persistent WHERE account_id=$1', [acctA])).rows[0];
    assert.equal(Number(aRow.omr), 0);
    assert.equal(Number(aRow.respawn_tokens), 0);
    assert.equal(aRow.patron, false);

    // Current owner Account B reconciles cleanly and receives all 4 parked credits
    assert.equal((await Fees.reconcileFees(pool, acctB, W1)).credited, 1);
    assert.equal((await Store.reconcileStore(pool, acctB, W1)).granted, 1);
    assert.equal((await Bonds.reconcileBonds(pool, acctB, W1)).attributed, 1);
    const okDep = await Chain.reconcileOmrDeposits(pool, acctB, W1);
    assert.equal(okDep.credited, 1);
    assert.equal(okDep.omr, 25);

    const bRow = (await pool.query('SELECT omr, respawn_tokens, patron FROM account_persistent WHERE account_id=$1', [acctB])).rows[0];
    assert.equal(Number(bRow.omr), 25);
    assert.equal(Number(bRow.respawn_tokens), 1);
    assert.equal(bRow.patron, true);
    const bondOwner = (await pool.query("SELECT account_id FROM bonds WHERE id='r4-f7-bond1'")).rows[0].account_id;
    assert.equal(bondOwner, acctB);
  });

  // ── 2. R4-H5-002: Clamped syncDeedTransferEvents & State-2 mint guard ──
  await check('R4-H5-002: syncDeedTransferEvents clamps to deed_extracted cursor when configured and never drops mint/sale Transfer events', async () => {
    const WSeller = A(0xf711);
    const WBuyer = A(0xf712);
    const seller = (await seedAccount('r4-f7-seller', { wallet: WSeller })).accountId;
    const buyer = (await seedAccount('r4-f7-buyer', { wallet: WBuyer })).accountId;
    const tokenId = '470201';
    const nonce = 47201;

    // Seed State-2 extraction-pending deed + signed extraction voucher
    await pool.query(
      "INSERT INTO street_deeds (account_id, name, name_lc, district, onchain_token_id, home_authority_token) VALUES ($1, 'Clamp Street', 'clamp street', 'docks', $2, 'tok-clamp')",
      [seller, tokenId],
    );
    await pool.query(
      "INSERT INTO vouchers (id, account_id, kind, amount, gear_id, nonce, to_address, deadline, status) VALUES ('v-deed-clamp', $1, 'deed', 1, $2, $3, $4, 9999999999, 'signed')",
      [seller, tokenId, nonce, WSeller],
    );

    const extractedEvents = [{ block: 105, nonce, tokenId }];
    const transferEvents = [
      { block: 105, tokenId, from: ZERO, to: WSeller, blockNumber: '105', logIndex: 1 },
      { block: 105, tokenId, from: WSeller, to: WBuyer, blockNumber: '105', logIndex: 2 },
    ];
    let head = 110;
    const source = {
      head: async () => head,
      deedExtractedLogs: async (from, to) => extractedEvents.filter((e) => e.block >= from && e.block <= to),
      deedTransferLogs: async (from, to) => transferEvents.filter((e) => e.block >= from && e.block <= to),
    };

    // Case A: deed_extracted cursor does not exist yet (e.g. initial sync failed transiently) -> clamped transfer sync is a safe no-op
    const beforeInit = await syncDeedTransferEvents(pool, source, { confirmations: 1, startBlock: 100, maxBlockFromCursor: 'deed_extracted' });
    assert.equal(beforeInit.processed, 0, 'must not advance when deed_extracted cursor is missing');
    assert.equal((await pool.query("SELECT 1 FROM chain_cursor WHERE stream='deed_transfer'")).rowCount, 0);

    // Case B: seed deed_extracted cursor at block 102 (lagging behind head=110 due to transient error)
    await pool.query("INSERT INTO chain_cursor (stream, last_block) VALUES ('deed_extracted', 102)");
    const clamped = await syncDeedTransferEvents(pool, source, { confirmations: 1, startBlock: 100, maxBlockFromCursor: 'deed_extracted' });
    assert.equal(clamped.to, 102, 'deed_transfer clamped strictly to deed_extracted cursor (102)');
    assert.equal(await getCursor(pool, 'deed_transfer', 100), 102);

    // Defense-in-depth: even if recordDeedTransfer receives the mint directly while State-2 with active signed voucher, it throws retryably
    await assert.rejects(
      () => Chain.recordDeedTransfer(pool, { tokenId, from: ZERO, to: WSeller, blockNumber: '105', logIndex: 1 }),
      /Extracted provenance is pending/,
    );
    // While delayed non-mint Transfer from a prior life on a State-2 deed still returns { changed: false } without clobbering
    const delayed = await Chain.recordDeedTransfer(pool, { tokenId, from: WSeller, to: WBuyer, blockNumber: '100', logIndex: 0 });
    assert.equal(delayed.changed, false);

    // Case C: deed_extracted recovers through block 109 (processing block 105 Extracted) -> clamped deed_transfer now processes 103..109
    const extRes = await syncDeedExtractedEvents(pool, source, { confirmations: 1, startBlock: 100 });
    assert.equal(extRes.processed, 1);
    const txRes = await syncDeedTransferEvents(pool, source, { confirmations: 1, startBlock: 100, maxBlockFromCursor: 'deed_extracted' });
    assert.equal(txRes.processed, 2);
    assert.equal(txRes.to, 109);

    const deedAfter = (await pool.query('SELECT account_id, onchain_owner FROM street_deeds WHERE onchain_token_id=$1', [tokenId])).rows[0];
    assert.equal(deedAfter.account_id, `onchain:${tokenId}`);
    assert.equal(deedAfter.onchain_owner, WBuyer.toLowerCase(), 'secondary sale owner preserved instead of NULL');

    // Verify stockdeliver and deed-upgrades both route to buyer, NOT seller
    const targets = await deedTargetRows(pool);
    const tgt = targets.find((t) => t.tokenId === tokenId);
    assert.equal(tgt?.accountId, buyer, 'stockdeliver routes to buyer');
    const rDeeds = await rewardDeeds(pool);
    const rd = rDeeds.find((d) => String(d.onchain_token_id) === tokenId);
    assert.equal(rd?.rewardAccount, buyer, 'deed-upgrades routes to buyer');
  });

  // ── 3. R4-H5-003: requestWithdraw TOCTOU wallet rotation check ──
  await check('R4-H5-003: requestWithdraw aborts with wallet_changed if linked wallet rotates during recipient verification RPC', async () => {
    const W1 = A(0xf721);
    const W2 = A(0xf722);
    const aid = (await seedAccount('r4-f7-toctou', { wallet: W1, omr: 100 })).accountId;
    const devBefore = Number((await pool.query('SELECT omr FROM dev_fund WHERE id=1')).rows[0]?.omr || 0);
    const famBefore = Number((await pool.query('SELECT balance FROM family_yield_pool WHERE id=1')).rows[0]?.balance || 0);

    await assert.rejects(
      () => Chain.requestWithdraw(pool, aid, 50, null, {
        checkRecipient: async (addr) => {
          assert.equal(addr, W1);
          // Simulate concurrent POST /v1/wallet/verify rotating W1 -> W2 while RPC is in flight
          await pool.query('UPDATE account_persistent SET wallet_address=$2 WHERE account_id=$1', [aid, W2]);
          return true;
        },
      }),
      (e) => e.code === 'wallet_changed',
      'mid-RPC wallet rotation must throw wallet_changed before debiting OMR or tolls',
    );
    const omrAfter = Number((await pool.query('SELECT omr FROM account_persistent WHERE account_id=$1', [aid])).rows[0].omr);
    const devAfter = Number((await pool.query('SELECT omr FROM dev_fund WHERE id=1')).rows[0]?.omr || 0);
    const famAfter = Number((await pool.query('SELECT balance FROM family_yield_pool WHERE id=1')).rows[0]?.balance || 0);
    const vCount = Number((await pool.query('SELECT COUNT(*) c FROM vouchers WHERE account_id=$1', [aid])).rows[0].c);
    assert.equal(omrAfter, 100, 'zero OMR deducted');
    assert.equal(devAfter, devBefore, 'zero dev toll collected');
    assert.equal(famAfter, famBefore, 'zero family toll collected');
    assert.equal(vCount, 0, 'zero voucher created');
  });

  // ── 4. R4-H5-004, R4-H5-005 & R4-H5-012: Swap distributor fail-closed, frozen smart-wallet codehash, & public DeFi parity ──
  await check('R4-H5-004, R4-H5-012, R4-H5-005: fail-closed distributor(), frozen smart-wallet codehash, and confirmed/policy-verified preparePublicDefiAction', async () => {
    const SAFE = A(0x7001), OMR = A(0x7002), POOL_MGR = A(0x7003), HOOK = A(0x7004);
    const ROUTER = A(0x7005), STAKING = A(0x7006), REWARDS = A(0x7007), USER = A(0x7008);
    const SMART_WALLET = A(0x7009);
    const CODES = {
      [OMR]: '0x60016001',
      [POOL_MGR]: '0x60026002',
      [HOOK]: '0x60036003',
      [ROUTER]: '0x60046004',
      [STAKING]: '0x60056005',
      [REWARDS]: '0x60066006',
      [SMART_WALLET]: '0x6080604052', // non-7702 smart wallet bytecode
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
      },
    };
    const mBytes = Buffer.from(JSON.stringify(manifest));
    const mSha = sha256(mBytes);
    const env = {
      NODE_ENV: 'test',
      MARKET_V2_RPC_URL: 'https://rpc.ink.invalid',
      MARKET_V2_MANIFEST_PATH: 'ink-r4.json',
      MARKET_V2_MANIFEST_SHA256: mSha,
      OMR_GAME_TOKEN_ADDRESS: OMR,
      OMR_GAME_TOKEN_RUNTIME_HASH: keccak256(CODES[OMR]),
      CHAIN_CONFIRMATIONS: '3',
    };
    const pk = { currency0: ZERO, currency1: OMR, fee: 3000, tickSpacing: 60, hooks: HOOK };
    const pid = poolIdOf(pk);
    const stateSlot = keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'uint256' }], [pid, 6n]));
    const liqSlot = `0x${(BigInt(stateSlot) + 3n).toString(16).padStart(64, '0')}`;
    const sqrtP = 100n * (1n << 96n);
    const liq = 1_000_000n * E;
    const nowSec = 2_000_000_000n;

    const makeMock = (ov = {}) => {
      const st = {
        distributorThrows: false,
        distributorAddr: REWARDS,
        smartApproved: true,
        smartFrozen: true,
        policySealed: true,
        vaultIsOperator: true,
        vaultOperatorRole: 2,
        vaultOmr: OMR,
        vaultGovSafe: SAFE,
        rewardsVault: STAKING,
        chainId: 57073,
        postSimChainId: null,
        simCount: 0,
        ...ov,
      };
      const pub = {
        getChainId: async () => (st.simCount > 0 && st.postSimChainId != null ? st.postSimChainId : st.chainId),
        getBlock: async ({ blockNumber } = {}) => ({ number: blockNumber ?? 500n, hash: H(blockNumber ?? 500n), timestamp: nowSec }),
        getCode: async ({ address }) => CODES[getAddress(address)] ?? '0x',
        getBalance: async () => 10n * E,
        readContract: async ({ address, functionName, args = [] }) => {
          const addr = getAddress(address);
          if (addr === OMR) {
            if (functionName === 'owner') return SAFE;
            if (functionName === 'policySealed') return st.policySealed;
            if (functionName === 'settlementManager') return POOL_MGR;
            if (functionName === 'isOperator') return getAddress(args[0]) === STAKING ? st.vaultIsOperator : true;
            if (functionName === 'operatorRole') return getAddress(args[0]) === STAKING ? st.vaultOperatorRole : 0;
            if (functionName === 'balanceOf') return 10_000n * E;
            if (functionName === 'allowance') return 10_000n * E;
            if (functionName === 'isRecipient') return getAddress(args[0]) === USER;
            if (functionName === 'contractHolderRuntimeHash') return H(0);
            if (functionName === 'currentTradeFeeBps') return 400;
            if (functionName === 'approvedSmartWalletCodehash') return st.smartApproved;
            if (functionName === 'smartWalletCodehashFrozen') return st.smartFrozen;
          }
          if (addr === POOL_MGR) {
            if (functionName === 'TRADE_FEE_BPS') return 400;
            if (functionName === 'extsload') {
              const s = String(args[0]).toLowerCase();
              if (s === stateSlot.toLowerCase()) return `0x${sqrtP.toString(16).padStart(64, '0')}`;
              if (s === liqSlot.toLowerCase()) return `0x${liq.toString(16).padStart(64, '0')}`;
            }
          }
          if (addr === HOOK) {
            if (functionName === 'initialized') return true;
            if (functionName === 'poolKey') return pk;
            if (functionName === 'sellPressureTicks') return 0;
            if (functionName === 'surgeFullTicks') return 100;
          }
          if (addr === ROUTER) {
            if (functionName === 'sellLimitBps') return 3300;
            if (functionName === 'stakingVault') return STAKING;
            if (functionName === 'sellQuota') return [10_000n * E, 10_000n * E, 3_300n * E, 0n, 3_300n * E, 0n, 3300];
          }
          if (addr === STAKING) {
            if (functionName === 'owner') return SAFE;
            if (functionName === 'governanceSafe') return st.vaultGovSafe;
            if (functionName === 'omr') return st.vaultOmr;
            if (functionName === 'swapRouter') return ROUTER;
            if (functionName === 'active') return true;
            if (functionName === 'paused') return false;
            if (functionName === 'currentEpoch') return 3n;
            if (functionName === 'distributor') {
              if (st.distributorThrows) throw new Error('RPC timeout on distributor()');
              return st.distributorAddr;
            }
          }
          if (addr === REWARDS) {
            if (functionName === 'rewardVault') return st.rewardsVault;
          }
          throw new Error(`Unexpected mock read ${addr}.${functionName}`);
        },
        simulateContract: async () => { st.simCount++; return {}; },
      };
      return { pub, st };
    };

    // R4-H5-004: distributor() RPC error or zero address MUST fail closed (not fall back to manifest pin)
    const distErr = makeMock({ distributorThrows: true });
    await assert.rejects(
      () => prepareSwapTransaction({ action: 'buy_and_stake', side: 'buy', amount: '1', wallet: USER }, {
        env, readFile: () => mBytes, publicClient: distErr.pub, nowSec: () => Number(nowSec),
      }),
      (e) => e.code === 'swap_unavailable',
      'R4-H5-004: distributor() RPC error fails closed with swap_unavailable',
    );
    const distZero = makeMock({ distributorAddr: ZERO });
    await assert.rejects(
      () => prepareSwapTransaction({ action: 'buy_and_stake', side: 'buy', amount: '1', wallet: USER }, {
        env, readFile: () => mBytes, publicClient: distZero.pub, nowSec: () => Number(nowSec),
      }),
      (e) => e.code === 'swap_unavailable',
      'R4-H5-004: distributor() === ZERO fails closed',
    );

    // R4-H5-012: frozen smart wallet codehash must NOT report as approved / auto-registerable
    const frozenMock = makeMock({ smartApproved: true, smartFrozen: true });
    const qFrozen = await quoteSwap({ side: 'buy', amount: '1', wallet: SMART_WALLET }, {
      env, readFile: () => mBytes, publicClient: frozenMock.pub, nowSec: () => Number(nowSec),
    });
    assert.equal(qFrozen.wallet.isApprovedSmartWallet, false, 'frozen codehash is NOT approved');
    assert.equal(qFrozen.wallet.autoRegistersOnBuy, false, 'frozen codehash does NOT auto-register');
    assert.ok(qFrozen.wallet.buyBlockedReason, 'frozen codehash surfaces buyBlockedReason');
    await assert.rejects(
      () => prepareSwapTransaction({ action: 'swap', side: 'buy', amount: '1', wallet: SMART_WALLET }, {
        env, readFile: () => mBytes, publicClient: frozenMock.pub, nowSec: () => Number(nowSec),
      }),
      (e) => e.code === 'swap_wallet',
    );
    // Unfrozen approved smart wallet IS approved
    const unfrozenMock = makeMock({ smartApproved: true, smartFrozen: false });
    const qOkSmart = await quoteSwap({ side: 'buy', amount: '1', wallet: SMART_WALLET }, {
      env, readFile: () => mBytes, publicClient: unfrozenMock.pub, nowSec: () => Number(nowSec),
    });
    assert.equal(qOkSmart.wallet.isApprovedSmartWallet, true);
    assert.equal(qOkSmart.wallet.autoRegistersOnBuy, true);

    // R4-H5-005: preparePublicDefiAction pins confirmed block (500 - 3 = 497) and enforces policySealed, isOperator, operatorRole===2, cross-bindings
    const okDefi = makeMock();
    const prepOk = await preparePublicDefiAction('staking.approve', { address: USER, amountOmr: '10' }, {
      env, readFile: () => mBytes, publicClient: okDefi.pub, nowSec: () => Number(nowSec),
    });
    assert.equal(prepOk.action.tx.snapshotBlockNumber, '497', 'confirmed depth 3 behind head 500 -> block 497');

    for (const [label, ov] of [
      ['unsealed policy', { policySealed: false }],
      ['emergency frozen vault (isOperator=false)', { vaultIsOperator: false }],
      ['wrong vault operatorRole (!= 2)', { vaultOperatorRole: 1 }],
      ['mismatched vault.omr()', { vaultOmr: A(0x9991) }],
      ['mismatched vault.governanceSafe()', { vaultGovSafe: A(0x9992) }],
      ['mismatched vault.distributor()', { distributorAddr: A(0x9993) }],
      ['mismatched rewards.rewardVault()', { rewardsVault: A(0x9994) }],
    ]) {
      const bad = makeMock(ov);
      await assert.rejects(
        () => preparePublicDefiAction('staking.approve', { address: USER, amountOmr: '10' }, {
          env, readFile: () => mBytes, publicClient: bad.pub, nowSec: () => Number(nowSec),
        }),
        (e) => e.code === 'defi_unavailable',
        `R4-H5-005: ${label} must fail closed on staking.approve`,
      );
      assert.equal(bad.st.simCount, 0, `${label} rejected before simulation`);
    }
    const postReorg = makeMock({ postSimChainId: 1 });
    await assert.rejects(
      () => preparePublicDefiAction('staking.approve', { address: USER, amountOmr: '10' }, {
        env, readFile: () => mBytes, publicClient: postReorg.pub, nowSec: () => Number(nowSec),
      }),
      (e) => e.code === 'defi_reorg',
    );
  });

  // ── 5. R4-H5-006 & R4-H8-001: Push IPv6 RFC 6890 SSRF hardening + shared-device endpoint reassignment ──
  await check('R4-H5-006 & R4-H8-001: canonical IPv6 RFC 6890 SSRF blocklist, IP/port/userinfo rejection, and clean shared-device subscription transfer', async () => {
    for (const badIp of [
      '2002:7f00:1::', '2002:a9fe:a9fe::', '2002:a00:1::',
      '2001::1', '2001:2::1', '2001:10::1', '2001:20::1', '2001:db8::1',
      '0::1', '0:0::1', '0064:ff9b::127.0.0.1', '64:ff9b:1::1',
      '0000:0000:0000:0000:0000:ffff:7f00:0001', '::ffff:169.254.169.254',
      '::127.0.0.1', '100::1', 'fc00::1', 'fe80::1', 'fec0::1', 'ff02::1',
      '192.88.99.1', '169.254.169.254', '127.0.0.1', 'fe80::1%eth0',
    ]) {
      assert.equal(Push.isPrivateAddr(badIp), true, `R4-H5-006: must block ${badIp}`);
    }
    for (const goodIp of ['8.8.8.8', '1.1.1.1', '2001:4860:4860::8888', '2606:4700:4700::1111']) {
      assert.equal(Push.isPrivateAddr(goodIp), false, `R4-H5-006: must allow public ${goodIp}`);
    }
    for (const badEp of [
      'https://8.8.8.8/push',
      'https://[2001:4860:4860::8888]/push',
      'https://[2002:7f00:1::]:8443/push',
      'https://push.example:8443/push',
      'https://user:pass@push.example/push',
      'https://redis/push',
      'http://push.example/push',
    ]) {
      assert.equal(await Push.endpointAllowed(badEp), false, `R4-H5-006: endpointAllowed must reject ${badEp}`);
    }
    assert.equal(await Push.endpointAllowed('https://push.example/sub'), true);
    assert.equal(await Push.endpointAllowed('https://push.example:443/sub'), true);

    // R4-H8-001: shared device logout + re-login cleanly transfers endpoint to new account without 400 bad_sub or cross-account push leak
    const u1 = await seedAccount('r4-f7-push-1');
    const u2 = await seedAccount('r4-f7-push-2');
    const sharedEp = 'https://push.example/shared-browser-device';
    await Push.saveSubscription(pool, u1.accountId, { endpoint: sharedEp, keys: { p256dh: 'k1', auth: 'a1' } });
    const res2 = await Push.saveSubscription(pool, u2.accountId, { endpoint: sharedEp, keys: { p256dh: 'k2', auth: 'a2' } });
    assert.equal(res2.subscribed, true, 'new account on same browser succeeds cleanly');
    const rows = (await pool.query('SELECT account_id, p256dh, auth FROM push_subscriptions WHERE endpoint=$1', [sharedEp])).rows;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].account_id, u2.accountId, 'endpoint ownership transferred to new account');
    assert.equal(rows[0].p256dh, 'k2');
    assert.equal(rows[0].auth, 'a2');
  });

  // ── 6. R4-H5-008: recordDeedBenefitEligibility handles direct-SQL respect grants cleanly ──
  await check('R4-H5-008: recordDeedBenefitEligibility & recordDeedBenefitEligibilityById stamp and preserve level-25 eligibility clock', async () => {
    const lvl25Respect = PACING.LEVEL_DIVISOR * 24 ** 2;
    const u = await seedAccount('r4-f7-deedben', { respect: 0 });
    await recordDeedBenefitEligibility(pool, { id: u.charId, alive: true, respect: 0 });
    assert.equal(await deedBenefitEligibilityAt(pool, { id: u.charId, alive: true, respect: 0 }), null);

    // Direct SQL respect update -> recordDeedBenefitEligibility stamps t1
    const t1 = Date.now() - 3600_000;
    const updated = (await pool.query(
      'UPDATE characters SET respect=$2 WHERE id=$1 AND alive RETURNING id, alive, respect',
      [u.charId, lvl25Respect],
    )).rows[0];
    await recordDeedBenefitEligibility(pool, updated, t1);
    const elig1 = await deedBenefitEligibilityAt(pool, updated, Date.now());
    assert.equal(elig1?.getTime(), t1, 'records initial level-25 timestamp');

    // Subsequent call must NOT overwrite earlier timestamp
    await recordDeedBenefitEligibilityById(pool, u.charId, Date.now());
    const elig2 = await deedBenefitEligibilityAt(pool, updated, Date.now());
    assert.equal(elig2?.getTime(), t1, 'preserves original level-25 timestamp (no corner income loss)');
  });

  // ── 7. R4-H5-009: recordDeedTransfer preserves ownership_since_day on self-extraction mint ──
  await check('R4-H5-009: self-extraction mint Transfer(0x0 -> ownerWallet) preserves ownership_since_day while secondary sale resets it', async () => {
    const WOrig = A(0xf731);
    const WNext = A(0xf732);
    const orig = (await seedAccount('r4-f7-deedorig', { wallet: WOrig })).accountId;
    const next = (await seedAccount('r4-f7-deednext', { wallet: WNext })).accountId;
    const today = dayOf();
    const oldDay = today - 30;
    const tokenId = '470901';
    await pool.query('UPDATE account_persistent SET reward_wallet_since_day=$2 WHERE account_id=$1', [orig, oldDay]);
    await pool.query(
      `INSERT INTO street_deeds (account_id, name, name_lc, district, onchain_token_id, extracted_by_account, extracted_at, onchain_owner, ownership_since_day, home_authority_token)
       VALUES ($1, 'Vintage Row', 'vintage row', 'neon', $2, $3, now(), NULL, $4, 'tok-vintage')`,
      [`onchain:${tokenId}`, tokenId, orig, oldDay],
    );
    await pool.query(
      "INSERT INTO deed_upgrades (deed_name, level, bonus_bps, cost_omr, account_id, effective_from_day) VALUES ('Vintage Row', 5, 2500, 1000, $1, $2)",
      [orig, oldDay],
    );

    // Self-extraction mint Transfer(0x0 -> WOrig)
    const mintRes = await Chain.recordDeedTransfer(pool, { tokenId, from: ZERO, to: WOrig });
    assert.equal(mintRes.changed, true);
    const afterMint = (await pool.query('SELECT onchain_owner, ownership_since_day FROM street_deeds WHERE onchain_token_id=$1', [tokenId])).rows[0];
    assert.equal(afterMint.onchain_owner, WOrig.toLowerCase());
    assert.equal(Number(afterMint.ownership_since_day), oldDay, 'self-extraction mint preserves ownership_since_day');
    assert.equal((await upgradeWeights(pool, today - 6)).get(orig), 2500, 'full +2500 bps broker bonus preserved across active epoch');

    // Secondary sale Transfer(WOrig -> WNext) MUST still reset ownership_since_day = today + 1
    const saleRes = await Chain.recordDeedTransfer(pool, { tokenId, from: WOrig, to: WNext });
    assert.equal(saleRes.changed, true);
    const afterSale = (await pool.query('SELECT onchain_owner, ownership_since_day FROM street_deeds WHERE onchain_token_id=$1', [tokenId])).rows[0];
    assert.equal(afterSale.onchain_owner, WNext.toLowerCase());
    assert.equal(Number(afterSale.ownership_since_day), today + 1, 'secondary sale resets ownership_since_day to tomorrow');
    assert.equal((await upgradeWeights(pool, today - 6)).get(next), 0, 'secondary buyer cannot earn pre-acquisition epoch bonus');
  });

  // ── 8. R4-H5-010: Inventory bond HTTPS prod guard, confirmed depth, EIP-7702/smart-wallet pre-checks, post-sim reorg check ──
  await check('R4-H5-010: inventorybond enforces production HTTPS RPC, confirmed block depth, EIP-7702/revocable smart-wallet pre-checks, and post-sim reorg recheck', async () => {
    const SAFE = A(0x8001), BOND = A(0x8002), MSTATE = A(0x8003), OMR = A(0x8004), MGR = A(0x8005);
    const BUYER_EOA = A(0x8010), BUYER_7702 = A(0x8011), BUYER_REVOCABLE = A(0x8012), BUYER_PINNED = A(0x8013);
    const CODE = '0x6001';
    const HCODE = keccak256(CODE);
    const manifest = {
      chainId: 57073,
      approval: 'inventory-bond-purchases',
      contract: 'OmertaInventoryBondV2',
      poolId: H(101),
      safe: SAFE,
      proceedsRecipient: SAFE,
      contracts: {
        bond: { address: BOND, runtimeCodeHash: HCODE },
        marketState: { address: MSTATE, runtimeCodeHash: HCODE },
        omr: { address: OMR, runtimeCodeHash: HCODE },
        manager: { address: MGR, runtimeCodeHash: HCODE },
      },
    };
    const tmpFile = path.join(os.tmpdir(), `invbond-r4-${process.pid}.json`);
    const mBytes = Buffer.from(JSON.stringify(manifest));
    fs.writeFileSync(tmpFile, mBytes);
    try {
      const mSha = sha256(mBytes);
      assert.throws(
        () => loadInventoryBondCheckout({
          NODE_ENV: 'production',
          INVENTORY_BOND_MANIFEST_PATH: tmpFile,
          INVENTORY_BOND_MANIFEST_SHA256: mSha,
          CHAIN_RPC_URL: 'http://rpc.example.invalid',
        }),
        /HTTPS/i,
        'production rejects cleartext http:// RPC URL',
      );
      const loaded = loadInventoryBondCheckout({
        NODE_ENV: 'production',
        INVENTORY_BOND_MANIFEST_PATH: tmpFile,
        INVENTORY_BOND_MANIFEST_SHA256: mSha,
        CHAIN_RPC_URL: 'https://rpc.example.invalid',
        CHAIN_CONFIRMATIONS: '4',
      });
      assert.equal(loaded?.confirmations, 4);
    } finally {
      fs.rmSync(tmpFile, { force: true });
    }

    const nowMs = 2_000_000_000_000;
    const nowSec = BigInt(Math.floor(nowMs / 1000));
    const makeBondClient = (ov = {}) => {
      const st = { reorgAfterSim: false, postChainId: null, simCalls: 0, ...ov };
      const client = {
        getChainId: async () => (st.simCalls > 0 && st.postChainId != null ? st.postChainId : 57073),
        getBlock: async ({ blockNumber } = {}) => {
          const n = blockNumber ?? 200n;
          const hash = st.simCalls > 0 && st.reorgAfterSim ? H(999999) : H(n);
          return { number: n, hash, timestamp: nowSec - 2n };
        },
        getCode: async ({ address }) => {
          const a = getAddress(address);
          if (a === BUYER_EOA) return '0x';
          if (a === BUYER_7702) return `0xef0100${'aa'.repeat(20)}`;
          if (a === BUYER_REVOCABLE || a === BUYER_PINNED) return '0x6080604052';
          return CODE;
        },
        readContract: async ({ address, functionName, args = [] }) => {
          const a = getAddress(address);
          if (a === BOND) {
            if (functionName === 'safe' || functionName === 'proceedsRecipient') return SAFE;
            if (functionName === 'omr') return OMR;
            if (functionName === 'marketState') return MSTATE;
            if (functionName === 'manager') return MGR;
            if (functionName === 'poolId') return H(101);
            if (functionName === 'paused') return false;
            if (functionName === 'availableInventory') return 100_000n * E;
            if (functionName === 'outstandingClaims') return 0n;
            if (functionName === 'vestingSeconds') return 86400;
            if (functionName === 'discountBps') return 500;
            if (functionName === 'quote') return 10_000n * E;
          }
          if (a === OMR) {
            if (functionName === 'balanceOf') return 200_000n * E;
            if (functionName === 'policySealed') return true;
            if (functionName === 'isRecipient') return true;
            if (functionName === 'operatorRole') return 2;
            if (functionName === 'isOperator') return true;
            if (functionName === 'registeredSmartWallet') return getAddress(args[0]) === BUYER_REVOCABLE || getAddress(args[0]) === BUYER_PINNED;
            if (functionName === 'contractHolderRuntimeHash') return getAddress(args[0]) === BUYER_PINNED ? H(77) : H(0);
          }
          if (a === MSTATE && functionName === 'snapshot') {
            return { epoch: 5n, observedAt: nowSec - 10n, meanTick: 0, volatilityTicks: 0, minLiquidity: 1n, omrPerEth: 10_000n * E, stressBps: 0, sellImbalanceBps: 0, valid: true };
          }
          throw new Error(`Unexpected bond read ${a}.${functionName}`);
        },
        simulateContract: async ({ args, account }) => {
          st.simCalls++;
          const noteId = keccak256(encodeAbiParameters(
            [{ type: 'uint256' }, { type: 'address' }, { type: 'address' }, { type: 'bytes32' }],
            [57073n, BOND, account, args[3]],
          ));
          return { result: [noteId, 10_000n * E] };
        },
      };
      return { client, st };
    };

    // Confirmed depth (200 - 4 = 196)
    const ok = makeBondClient();
    const q = await inventoryBondTransaction({ manifest, client: ok.client, confirmations: 4 }, BUYER_EOA, { principalEth: '1' }, { now: nowMs });
    assert.equal(q.blockNumber, '196', 'pins confirmed block 200 - 4 = 196');

    // EIP-7702 & revocable smart wallet rejected cleanly with GameError('wallet') BEFORE simulation
    const m7702 = makeBondClient();
    await assert.rejects(
      () => inventoryBondTransaction({ manifest, client: m7702.client, confirmations: 4 }, BUYER_7702, { principalEth: '1' }, { now: nowMs }),
      (e) => e.code === 'wallet',
    );
    assert.equal(m7702.st.simCalls, 0);

    const mRev = makeBondClient();
    await assert.rejects(
      () => inventoryBondTransaction({ manifest, client: mRev.client, confirmations: 4 }, BUYER_REVOCABLE, { principalEth: '1' }, { now: nowMs }),
      (e) => e.code === 'wallet',
    );
    assert.equal(mRev.st.simCalls, 0);

    // Safe-pinned contract holder remains eligible
    const mPin = makeBondClient();
    const qPin = await inventoryBondTransaction({ manifest, client: mPin.client, confirmations: 4 }, BUYER_PINNED, { principalEth: '1' }, { now: nowMs });
    assert.equal(qPin.blockNumber, '196');

    // Mid-simulation reorg or chainId drift fails closed
    const mReorg = makeBondClient({ reorgAfterSim: true });
    await assert.rejects(
      () => inventoryBondTransaction({ manifest, client: mReorg.client, confirmations: 4 }, BUYER_EOA, { principalEth: '1' }, { now: nowMs }),
      (e) => e.code === 'bond_unavailable',
    );
    const mChain = makeBondClient({ postChainId: 1 });
    await assert.rejects(
      () => inventoryBondTransaction({ manifest, client: mChain.client, confirmations: 4 }, BUYER_EOA, { principalEth: '1' }, { now: nowMs }),
      (e) => e.code === 'bond_unavailable',
    );
  });

  // ── 9. R4-H5-013: dexbot ModifyLiquidity ETH derivation (immune to same-block external ETH inflow) ──
  await check('R4-H5-013: receiptModifyLiquidityEthConsumed derives exact ETH from ModifyLiquidity log without EOA balance delta', async () => {
    const pm = A(0x9001);
    const poolManager = A(0x9002);
    const poolId = H(4242);
    const tickLower = -887220;
    const tickUpper = 887220;
    const sqrtP = 100n * (1n << 96n); // 10,000 OMR/ETH
    const amountEth = parseEther('1');
    const L = (amountEth * sqrtP) / (1n << 96n);
    const sqrtLower = getSqrtPriceAtTick(tickLower);
    const sqrtUpper = getSqrtPriceAtTick(tickUpper);
    const expectedEth = getAmount0Delta(sqrtP, sqrtUpper, L, true);
    const expectedOmr = (L * (sqrtP - sqrtLower) + (1n << 96n) - 1n) / (1n << 96n);

    const encInt256 = (v) => (v < 0n ? (1n << 256n) + v : v).toString(16).padStart(64, '0');
    const data = '0x' + encInt256(BigInt(tickLower)) + encInt256(BigInt(tickUpper)) + encInt256(L) + '0'.repeat(64);
    const receipt = {
      logs: [{
        address: poolManager,
        topics: [
          '0xf208f4912782fd25c7f114ca3723a2d5dd6f3bcc3ac8db5af63baa85f711d5ec',
          poolId,
          '0x' + pm.slice(2).toLowerCase().padStart(64, '0'),
        ],
        data,
      }],
    };
    const derived = receiptModifyLiquidityEthConsumed(receipt, {
      poolId,
      sender: pm,
      sqrtPriceX96: sqrtP,
      omrConsumedWei: expectedOmr,
      poolManager,
    });
    assert.ok(derived > 0n && derived <= amountEth, `derived ETH (${derived}) within [1 wei, 1 ETH]`);
    const diff = derived > expectedEth ? derived - expectedEth : expectedEth - derived;
    assert.ok(diff <= 10n, `exact to within 10 wei of SqrtPriceMath.getAmount0Delta (diff=${diff})`);

    // Static regression check: addLiquidityOnchain must NOT compute ethBefore - ethAfter - gas
    const dexSrc = fs.readFileSync(new URL('../src/dexbot.ts', import.meta.url), 'utf8');
    assert.equal(/ethBefore\s*-\s*ethAfter/.test(dexSrc), false, 'raw EOA balance delta removed from dexbot.ts');
  });

  // ── 10. R4-H7-018: requestWithdraw status gates + sleep_until wake + post-death allowance ──
  await check('R4-H7-018: requestWithdraw blocks inHole/jailed/safeHoused/witproActive/indicted_at, clears sleep_until, and allows dead/characterless accounts', async () => {
    const W = A(0xf741);
    const u = await seedAccount('r4-f7-gates', { wallet: W, omr: 500 });
    let rpcCalls = 0;
    const countRpc = async () => { rpcCalls++; return true; };

    const gateCases = [
      ["hole_until = now() + interval '1 hour', jail_until = now() + interval '1 hour'", 'hole'],
      ["jail_until = now() + interval '1 hour'", 'jailed'],
      ["safe_until = now() + interval '1 hour'", 'safe'],
      ["witpro_until = now() + interval '1 hour'", 'witpro'],
      ['indicted_at = now()', 'indicted'],
    ];
    for (const [setExpr, expectedCode] of gateCases) {
      await pool.query('UPDATE characters SET hole_until=NULL, jail_until=NULL, safe_until=NULL, witpro_until=NULL, indicted_at=NULL WHERE id=$1', [u.charId]);
      await pool.query(`UPDATE characters SET ${setExpr} WHERE id=$1`, [u.charId]);
      await assert.rejects(
        () => Chain.requestWithdraw(pool, u.accountId, 10, W, { checkRecipient: countRpc }),
        (e) => e.code === expectedCode,
        `status (${setExpr}) must block withdraw with ${expectedCode}`,
      );
    }
    assert.equal(rpcCalls, 0, 'blocked characters fail BEFORE outbound RPC check');

    // Clear gates, arm sleep_until -> withdraw succeeds AND clears sleep_until to NULL
    await pool.query(
      "UPDATE characters SET hole_until=NULL, jail_until=NULL, safe_until=NULL, witpro_until=NULL, indicted_at=NULL, sleep_until = now() + interval '4 hours' WHERE id=$1",
      [u.charId],
    );
    const wSleep = await Chain.requestWithdraw(pool, u.accountId, 10, W, { checkRecipient: async () => true });
    assert.equal(wSleep.status, 'signed'); // reserve was funded by 25 OMR deposit earlier
    const sleepAfter = (await pool.query('SELECT sleep_until FROM characters WHERE id=$1', [u.charId])).rows[0].sleep_until;
    assert.equal(sleepAfter, null, 'active sleep_until shield cleared upon withdrawal');

    // Post-death account (no living character) can still withdraw cleanly
    const dead = await seedAccount('r4-f7-dead', { wallet: A(0xf742), omr: 100, withChar: false });
    const wDead = await Chain.requestWithdraw(pool, dead.accountId, 10, A(0xf742), { checkRecipient: async () => true });
    assert.ok(wDead.status === 'signed' || wDead.status === 'queued', 'characterless/post-death account not trapped');
  });

  // ── 11. R4-H7-010: drainQueue skips & auto-cancels banned accounts' queued withdrawals ──
  await check('R4-H7-010: drainQueue skips and auto-cancels banned accounts so honest FIFO queue is never starved', async () => {
    const rs0 = await Chain.reserveStatus(pool);
    const gross = Math.max(100, Math.ceil(rs0.available) + 50);
    const WBan = A(0xf751), WHonest = A(0xf752);
    const bannedUser = await seedAccount('r4-f7-banq', { wallet: WBan, omr: gross + 50 });
    const honestUser = await seedAccount('r4-f7-honq', { wallet: WHonest, omr: gross + 50 });

    const qBan = await Chain.requestWithdraw(pool, bannedUser.accountId, gross, WBan, { checkRecipient: async () => true });
    const qHon = await Chain.requestWithdraw(pool, honestUser.accountId, gross, WHonest, { checkRecipient: async () => true });
    assert.equal(qBan.status, 'queued');
    assert.equal(qHon.status, 'queued');
    const netAmt = qHon.net;

    // Ban bannedUser directly (simulating ban before modtools handoff is wired)
    await pool.query("UPDATE accounts SET status='banned' WHERE id=$1", [bannedUser.accountId]);

    // Fund exact delta so reserve can cover ONLY ONE withdrawal -> must cancel bannedUser's voucher and sign honestUser's voucher!
    const delta = Math.max(0.000001, Math.round((netAmt - rs0.available) * 1e6) / 1e6);
    const drain = await Chain.fundReserve(pool, delta);
    assert.equal(drain.signed, 1, 'honest queued withdrawal signed');
    const vBanRow = (await pool.query('SELECT status FROM vouchers WHERE id=$1', [qBan.id])).rows[0];
    const vHonRow = (await pool.query('SELECT status FROM vouchers WHERE id=$1', [qHon.id])).rows[0];
    assert.equal(vBanRow.status, 'cancelled', 'banned account queued voucher auto-cancelled');
    assert.equal(vHonRow.status, 'signed', 'honest queuer behind banned account signed instead of starved');

    // Also test exported cancelQueuedWithdrawalsForAccount helper directly (used by modtools /v1/mod/ban handoff)
    const ban2 = await seedAccount('r4-f7-banh', { wallet: A(0xf753), omr: 100 });
    const q2 = await Chain.requestWithdraw(pool, ban2.accountId, 50, A(0xf753), { checkRecipient: async () => true });
    assert.equal(q2.status, 'queued');
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      const res = await Chain.cancelQueuedWithdrawalsForAccount(c, ban2.accountId);
      await c.query('COMMIT');
      assert.equal(res.cancelled, 1);
      assert.equal(res.refunded, q2.net);
    } finally { c.release(); }
    assert.equal((await pool.query('SELECT status FROM vouchers WHERE id=$1', [q2.id])).rows[0].status, 'cancelled');
  });

  // ── 12. R4-H5-011: tokenHealth excludes queued/cancelled/expired withdrawals and aligns OMR float/system buckets ──
  await check('R4-H5-011: tokenHealth excludes queued/cancelled/expired withdrawals and includes escrowed player OMR & all system pools', async () => {
    const thBefore = await tokenHealth(pool);
    const W = A(0xf761);
    const u = await seedAccount('r4-f7-th', { wallet: W, omr: 200 });

    // Queue + cancel a withdrawal -> withdrawn sink MUST NOT increase!
    const q = await Chain.requestWithdraw(pool, u.accountId, 50, W, { checkRecipient: async () => true });
    assert.equal(q.status, 'queued');
    assert.equal((await tokenHealth(pool)).sinks.withdrawn, thBefore.sinks.withdrawn, 'queued withdrawal does not inflate withdrawn sink');
    await Chain.cancelQueuedWithdraw(pool, u.accountId, q.id);
    assert.equal((await tokenHealth(pool)).sinks.withdrawn, thBefore.sinks.withdrawn, 'cancelled withdrawal does not inflate withdrawn sink');

    // Fund reserve, sign withdrawal, then expire + reclaim -> withdrawn sink returns to baseline!
    await Chain.fundReserve(pool, 100);
    const s = await Chain.requestWithdraw(pool, u.accountId, 50, W, { checkRecipient: async () => true });
    assert.equal(s.status, 'signed');
    const thSigned = await tokenHealth(pool);
    assert.equal(Math.round((thSigned.sinks.withdrawn - thBefore.sinks.withdrawn) * 1e6) / 1e6, s.net, 'signed withdrawal counts in withdrawn sink');
    await pool.query('UPDATE vouchers SET deadline=$2 WHERE id=$1', [s.id, Math.floor(Date.now() / 1000) - 99999]);
    await Chain.reclaimExpiredVouchers(pool, { usedNonce: async () => false });
    assert.equal((await tokenHealth(pool)).sinks.withdrawn, thBefore.sinks.withdrawn, 'expired & reclaimed withdrawal excluded from withdrawn sink');

    // Float & system pool bucket alignment
    const th = await tokenHealth(pool);
    assert.equal(typeof th.float.player.escrowed, 'number', 'float.player.escrowed present');
    for (const k of ['stakePool', 'ammPool', 'rwaDividendPool', 'rwaFamilyDividendPool', 'vigPrizePool', 'bankCityPool']) {
      assert.equal(typeof th.float.system[k], 'number', `float.system.${k} present`);
    }
  });

  // ── 13. R4-H9-010: setBondOffering day cap prevents INT4 overflow (PG 22003 -> HTTP 500) ──
  await check('R4-H9-010: setBondOffering bounds day to safe INT4 horizon instead of throwing PG 22003', async () => {
    const today = dayOf();
    for (const badDay of [3000000000, 2147483648, today + 3651, today - 1, NaN, Infinity, true, '']) {
      await assert.rejects(
        () => Bonds.setBondOffering(pool, 100, badDay),
        (e) => e.code === 'day',
        `bad day=${String(badDay)} rejected cleanly with GameError('day')`,
      );
    }
    const okToday = await Bonds.setBondOffering(pool, 500, today);
    assert.equal(okToday.offeredOmr, 500);
    const okFuture = await Bonds.setBondOffering(pool, 250, today + 30);
    assert.equal(okFuture.offeredOmr, 250);
    assert.equal(await Bonds.offeringOf(pool, 3000000000), null, 'offeringOf safely returns null on out-of-range INT4 day');
  });

  // ── 14. §10.4 Zero-Drift Invariants across all F7 mutations ──
  await check('§10.4 ledger invariants stay drift-0 across all F7 mutations', async () => {
    const inv = await runLedgerInvariants(pool, { alert: false });
    const failed = inv.checks.filter((c) => !c.ok);
    assert.equal(inv.ok, true, `§10.4 zero-drift invariants failed: ${JSON.stringify(failed)}`);
  });

  console.log(`✅ Round 4 F7 audit regression suite passed (${passed} checks)`);
} finally {
  await pool.end();
}
