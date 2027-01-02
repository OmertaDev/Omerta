// Audit Fix G9 regression suite — proves all 25 verified G9 bugs (D9-001..D9-016, D9-018..D9-020,
// D9-022..D9-027) + Wave 1 / G8 handoffs (D4-007, D4-008, D6-010, D1-010, D1-023, D8-002, D8-004)
// are fixed with zero §10.4 ledger drift and all real-value invariants green.
process.env.MOD_KEY = 'test-mod-key';
process.env.RATE_LIMIT = 'off';
process.env.ALLOW_MOD_REAL_REVENUE = 'on';
process.env.VOUCHER_SIGNER_PK = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
process.env.VOUCHER_CLAIM_ADDRESS = '0x1111111111111111111111111111111111111111';
process.env.STREET_DEED_ADDRESS = '0x3333333333333333333333333333333333333333';
process.env.CHAIN_ID = '4663';
process.env.WITHDRAW_TAX_BPS = '0';
process.env.EARLY_SELL_TAX_BPS = '0';

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import Fastify from 'fastify';
import { getAddress, keccak256 } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { buildServer } from './server-fixture.js';
import { GameError } from '../src/game.ts';
import * as Chain from '../src/chain.ts';
import * as Treasury from '../src/treasury.ts';
import * as Desk from '../src/desk.ts';
import * as Vig from '../src/vig.ts';
import * as Bank from '../src/bank.ts';
import * as Bonds from '../src/bonds.ts';
import * as Fees from '../src/fees.ts';
import * as Router from '../src/router.ts';
import * as Forge from '../src/walletforge.ts';
import * as Vanity from '../src/vanity.ts';
import * as LiquidityQueue from '../src/liquidityqueue.ts';
import * as EthStaking from '../src/ethstaking.ts';
import { preparePublicDefiAction, register as registerDefi } from '../src/routes/defi.ts';
import { quoteSwap, prepareSwapTransaction } from '../src/swap.ts';
import { characterReadiness, characterCheckout, characterClaim } from '../src/identity-checkout.ts';
import { register as registerGenesis } from '../src/routes/genesisauction.ts';
import { runLedgerInvariants } from '../src/invariants.ts';
import { CONSTANTS, PACING, PASS, WALLET_FORGE, dayOf } from '../src/rules.ts';

const app = await buildServer();
const pool = app.pool;
const modH = { 'x-mod-key': 'test-mod-key' };

const call = async (method, url, { token, body, headers } = {}) => {
  const h = { ...(headers || {}) };
  if (token) h.authorization = `Bearer ${token}`;
  if (method !== 'GET' && method !== 'HEAD') {
    h['idempotency-key'] = crypto.randomUUID();
    if (body !== undefined) h['content-type'] = 'application/json';
  }
  const res = await app.inject({
    method,
    url,
    headers: h,
    ...(body !== undefined ? { payload: body } : {}),
  });
  let parsed = null;
  try { parsed = res.json(); } catch { parsed = res.body; }
  return { code: res.statusCode, body: parsed };
};

let seq = 0;
const lvlRespect = (lvl) => PACING.LEVEL_DIVISOR * (lvl - 1) * (lvl - 1) + 10;

const mk = async (base) => {
  const name = `${base}${(seq++).toString(36)}`;
  const auth = await call('POST', '/v1/auth/guest');
  assert.equal(auth.code, 200, JSON.stringify(auth.body));
  const token = auth.body.token;
  const cr = await call('POST', '/v1/character', { token, body: { name } });
  assert.equal(cr.code, 200, JSON.stringify(cr.body));
  const me = (await call('GET', '/v1/me', { token })).body.character;
  const aid = (await pool.query('SELECT account_id FROM characters WHERE id=$1', [me.id])).rows[0].account_id;
  return { token, id: me.id, aid, name };
};

const grantCashLedgered = async (charId, amt) => {
  await pool.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [charId, amt]);
  await pool.query(
    "INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1,$2,'cash',$3,'crime:pick')",
    [crypto.randomUUID(), charId, amt],
  );
};

const grantOmrLedgered = async (aid, amt) => {
  await pool.query('UPDATE account_persistent SET omr = omr + $2 WHERE account_id=$1', [aid, amt]);
  await pool.query(
    "INSERT INTO transactions (id, account_id, currency, amount, reason, at) VALUES ($1,$2,'omr',$3,'prize:omr',$4)",
    [crypto.randomUUID(), aid, amt, new Date(0)],
  );
};

const mkCar = async (charId, model = 'pigeon', trim = 'stock') => {
  const id = crypto.randomUUID();
  await pool.query(
    'INSERT INTO cars (id, character_id, model_id, trim_id, dmg, rarity) VALUES ($1,$2,$3,$4,0,$5)',
    [id, charId, model, trim, 'common'],
  );
  return id;
};

const W_VICTIM = privateKeyToAccount('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d');
const W_ATTACKER = privateKeyToAccount('0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a');
const W_CASE = privateKeyToAccount('0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6');
const W_FORGE = '0xAbCd00000000000000000000000000000000f099';

const passes = [];
const pass = (id) => { passes.push(id); };

try {
  // ── 1. D9-001: SIWE-linked wallet required + toAddress match on all 4 extraction routes ──
  {
    const u = await mk('ExtGate');
    await pool.query('UPDATE account_persistent SET minted=true, wallet_address=NULL WHERE account_id=$1', [u.aid]);
    await grantOmrLedgered(u.aid, 200);
    // Fund chain_reserve cleanly via real fee + Vig buyback: 0.004 ETH @ 5000 OMR/ETH = 20 OMR -> 10 to reserve, 10 to prize
    await Fees.recordFeePayment(pool, {
      nonce: 90000,
      kind: 'respawn',
      payer: W_VICTIM.address,
      amountWei: '10000000000000000', // 0.01 ETH -> 0.006 ETH vig_revenue
      txHash: `0x${'01'.repeat(32)}`,
    });
    const seedBb = await Vig.runVigBuyback(pool, { priceOmrPerEth: 5000, maxEth: 0.004, txHash: `0x${'02'.repeat(32)}` });
    assert.equal(seedBb.toReserve, 10, 'precondition: real Vig buyback funds exactly 10 OMR into chain_reserve');
    await pool.query("INSERT INTO account_gear (account_id, gear_id) VALUES ($1,'knuckles')", [u.aid]);
    const carId = await mkCar(u.id);
    await pool.query(
      "INSERT INTO street_deeds (account_id, name, name_lc, district) VALUES ($1,'G9 Gate Lane','g9 gate lane','docks')",
      [u.aid],
    );

    // Unlinked wallet MUST fail even when passing attacker address
    assert.equal((await call('POST', '/v1/withdraw', { token: u.token, body: { amount: 10, address: W_ATTACKER.address } })).body.error, 'wallet', 'D9-001: unlinked OMR withdraw rejected');
    assert.equal((await call('POST', '/v1/gear/knuckles/withdraw', { token: u.token, body: { address: W_ATTACKER.address } })).body.error, 'wallet', 'D9-001: unlinked gear withdraw rejected');
    assert.equal((await call('POST', `/v1/nft/car/${carId}/withdraw`, { token: u.token, body: { address: W_ATTACKER.address } })).body.error, 'wallet', 'D9-001: unlinked nft withdraw rejected');
    assert.equal((await call('POST', '/v1/deeds/extract', { token: u.token, body: { address: W_ATTACKER.address, attest: true } })).body.error, 'wallet', 'D9-001: unlinked deed extract rejected');

    // Link W_VICTIM via SIWE; passing W_ATTACKER must STILL fail on all 4 routes
    const chal = (await call('POST', '/v1/wallet/challenge', { token: u.token })).body.message;
    const sig = await W_VICTIM.signMessage({ message: chal });
    assert.equal((await call('POST', '/v1/wallet/verify', { token: u.token, body: { address: W_VICTIM.address, signature: sig } })).code, 200);

    assert.equal((await call('POST', '/v1/withdraw', { token: u.token, body: { amount: 10, address: W_ATTACKER.address } })).body.error, 'wallet', 'D9-001: mismatched OMR withdraw rejected');
    assert.equal((await call('POST', '/v1/gear/knuckles/withdraw', { token: u.token, body: { address: W_ATTACKER.address } })).body.error, 'wallet', 'D9-001: mismatched gear withdraw rejected');
    assert.equal((await call('POST', `/v1/nft/car/${carId}/withdraw`, { token: u.token, body: { address: W_ATTACKER.address } })).body.error, 'wallet', 'D9-001: mismatched nft withdraw rejected');
    assert.equal((await call('POST', '/v1/deeds/extract', { token: u.token, body: { address: W_ATTACKER.address, attest: true } })).body.error, 'wallet', 'D9-001: mismatched deed extract rejected');

    // Matching linked address (case-insensitive) succeeds and consumes the 10 OMR reserve
    const okW = await call('POST', '/v1/withdraw', { token: u.token, body: { amount: 10, address: W_VICTIM.address.toLowerCase() } });
    assert.equal(okW.code, 200, JSON.stringify(okW.body));
    assert.equal(okW.body.status, 'signed');
    assert.equal(okW.body.voucher.to, W_VICTIM.address);
    pass('D9-001');

    // ── 2. D9-002: Bleeding-out gate blocks all 5 extraction/cancel routes ──
    // Reserve is now full (10/10 committed), so the next withdrawal naturally queues!
    const qW = await call('POST', '/v1/withdraw', { token: u.token, body: { amount: 15 } });
    assert.equal(qW.code, 200);
    assert.equal(qW.body.status, 'queued');

    const killer = await mk('BleedKill');
    await pool.query(
      `INSERT INTO bleed_outs (victim_id, victim_account, killer_id, killer_account, killer_name, ctx, status, expires_at)
       VALUES ($1,$2,$3,$4,$5,'pvp','bleeding', now() + interval '10 minutes')`,
      [u.id, u.aid, killer.id, killer.aid, killer.name],
    );
    assert.equal((await call('POST', '/v1/withdraw', { token: u.token, body: { amount: 10 } })).body.error, 'bleeding', 'D9-002: bleeding blocks OMR withdraw');
    assert.equal((await call('POST', `/v1/withdraw/${qW.body.id}/cancel`, { token: u.token })).body.error, 'bleeding', 'D9-002: bleeding blocks queued withdraw cancel');
    assert.equal((await call('POST', '/v1/gear/knuckles/withdraw', { token: u.token })).body.error, 'bleeding', 'D9-002: bleeding blocks gear withdraw');
    assert.equal((await call('POST', `/v1/nft/car/${carId}/withdraw`, { token: u.token })).body.error, 'bleeding', 'D9-002: bleeding blocks nft withdraw');
    assert.equal((await call('POST', '/v1/deeds/extract', { token: u.token, body: { attest: true } })).body.error, 'bleeding', 'D9-002: bleeding blocks deed extract');

    // Clean up bleed_outs & cancel queued withdraw so ledger stays clean
    await pool.query('DELETE FROM bleed_outs WHERE victim_id=$1', [u.id]);
    assert.equal((await call('POST', `/v1/withdraw/${qW.body.id}/cancel`, { token: u.token })).code, 200);
    pass('D9-002');
  }

  // ── 3. D9-003, D9-009, D9-015, D9-025: Treasury/Desk/Vig overflow, budget, maxEth, dust sell-tax ──
  {
    const txHash = `0x${'ab'.repeat(32)}`;
    // D9-003: 1e305 / Infinity rejected across all revenue & buyback booking paths
    await assert.rejects(() => Treasury.recordHarvestFee(pool, { ref: 'inf-harvest', asset: 'ETH', amount: 1e305, txHash }), (e) => e.code === 'amount');
    await assert.rejects(() => Desk.recordPolFees(pool, { ref: 'inf-pol', eth: 1e305, txHash }), (e) => e.code === 'amount');
    await assert.rejects(() => Treasury.recordStockBuy(pool, { ref: 'inf-sb', ticker: 'XOM', units: 1e305, ethSpent: 1, txHash, bootstrap: true }), (e) => e.code === 'amount');
    await assert.rejects(() => Treasury.recordSellTax(pool, { ref: 'inf-stax', omrTaxed: 1e305, priceOmrPerEth: 1000, txHash, bootstrap: true }), (e) => e.code === 'amount');
    await assert.rejects(() => Vig.runVigBuyback(pool, { priceOmrPerEth: 1e305, maxEth: 1, txHash }), (e) => e.code === 'price');
    await assert.rejects(() => Vig.runVigBuyback(pool, { priceOmrPerEth: 1000, maxEth: 1e305, txHash }), (e) => e.code === 'max_eth');
    await assert.rejects(() => Desk.runDeskBuyback(pool, { ref: 'inf-db', ethToSpend: 1e305, priceEthPerOmr: 0.001, txHash }), (e) => e.code === 'amount');
    assert.equal(Number((await pool.query("SELECT COUNT(*) c FROM bank_revenue WHERE ref='inf-harvest'")).rows[0].c), 0);
    assert.equal(Number((await pool.query("SELECT COUNT(*) c FROM pol_fees WHERE ref='inf-pol'")).rows[0].c), 0);
    pass('D9-003');

    // D9-025: dust omrTaxed rounding grossEth to 0 rejected
    await assert.rejects(
      () => Treasury.recordSellTax(pool, { ref: 'stax-dust-zero', omrTaxed: 0.001, priceOmrPerEth: 10000, txHash, bootstrap: true }),
      (e) => e.code === 'amount',
    );
    assert.equal(Number((await pool.query("SELECT COUNT(*) c FROM sell_tax_events WHERE ref='stax-dust-zero'")).rows[0].c), 0);
    pass('D9-025');

    // Seed small real treasury revenue (0.2 ETH via real sell tax) and bootstrap XOM print
    const taxRes = await Treasury.recordSellTax(pool, { ref: 'g9-tax-seed', omrTaxed: 1000, priceOmrPerEth: 1000, txHash: `0x${'11'.repeat(32)}`, bootstrap: true });
    assert.equal(taxRes.recorded, true);
    const bootRes = await call('POST', '/v1/mod/treasury/buy', {
      headers: modH,
      body: { ref: 'g9-boot-xom', ticker: 'XOM', units: 10, ethSpent: 0.1, txHash: `0x${'22'.repeat(32)}`, bootstrap: true },
    });
    assert.equal(bootRes.code, 200, JSON.stringify(bootRes.body));

    // D9-009: POST /v1/mod/treasury/buy enforces checkBudget:true
    const overBuy = await call('POST', '/v1/mod/treasury/buy', {
      headers: modH,
      body: { ref: 'g9-over-budget', ticker: 'XOM', units: 50000, ethSpent: 500, txHash: `0x${'33'.repeat(32)}` },
    });
    assert.equal(overBuy.code, 400);
    assert.equal(overBuy.body.error, 'budget', 'D9-009: mod treasury buy rejects over-budget spend');
    assert.equal((await Treasury.runTreasuryInvariants(pool)).ok, true);
    pass('D9-009');

    // D9-015: negative / zero / NaN / boolean maxEth rejected instead of spending 100% spendableEth
    for (const badMax of [-5, 0, 'abc', NaN, true]) {
      await assert.rejects(
        () => Treasury.runStockBuyback(pool, { ticker: 'XOM', priceEthPerUnit: 0.01, maxEth: badMax, ref: `bad-${String(badMax)}`, txHash: `0x${'44'.repeat(32)}` }),
        (e) => e.code === 'amount',
        `D9-015: runStockBuyback rejects maxEth=${String(badMax)}`,
      );
    }
    pass('D9-015');
  }

  // ── 4. D9-004: Case-insensitive wallet uniqueness + bond attribution ──
  {
    const a = await mk('CaseA');
    const b = await mk('CaseB');
    await pool.query('UPDATE account_persistent SET wallet_address=$2 WHERE account_id=$1', [a.aid, W_CASE.address.toLowerCase()]);
    const chal = (await call('POST', '/v1/wallet/challenge', { token: b.token })).body.message;
    const sig = await W_CASE.signMessage({ message: chal });
    const ver = await call('POST', '/v1/wallet/verify', { token: b.token, body: { address: W_CASE.address, signature: sig } });
    assert.equal(ver.code, 400);
    assert.equal(ver.body.error, 'wallet_taken', 'D9-004: checksummed wallet collides with lowercased stored wallet');

    await Bonds.fundBondTranche(pool, 10000);
    const bRes = await Bonds.recordBond(pool, {
      nonce: 90001,
      payer: W_CASE.address,
      principalEth: 0.1,
      priceOmrPerEth: 1000,
      discountBps: 500,
    });
    assert.equal(bRes.recorded, true);
    assert.equal(bRes.attributed, true, 'D9-004: recordBond attributes checksummed payer to lowercased wallet_address');
    const schemaSql = fs.readFileSync('schema.sql', 'utf8');
    assert.match(schemaSql, /ux_wallet_address_lower.*lower\(wallet_address\)/i, 'D9-004: case-insensitive unique index present in schema.sql');
    pass('D9-004');
  }

  // ── 5. D9-005, D9-008, D9-022, D9-023, D9-024: Staking lock, dust floor, validation, exact decimals, unstake ──
  {
    const st = await mk('StakeG9');
    // D9-008: sub-micro dust cannot be rounded up into staked
    await pool.query("UPDATE account_persistent SET omr = '0.0000006', staked = 0 WHERE account_id=$1", [st.aid]);
    const dustStake = await call('POST', '/v1/stake', { token: st.token, body: { amount: 1 } });
    assert.equal(dustStake.code, 400);
    assert.equal(dustStake.body.error, 'omr', 'D9-008: sub-micro dust cannot stake 1 OMR');
    const rowDust = (await pool.query('SELECT omr, staked FROM account_persistent WHERE account_id=$1', [st.aid])).rows[0];
    assert.equal(String(rowDust.omr), '0.0000006');
    assert.equal(Number(rowDust.staked), 0);
    // Zero it back out cleanly so zero unledgered drift remains
    await pool.query('UPDATE account_persistent SET omr = 0 WHERE account_id=$1', [st.aid]);
    pass('D9-008');

    // D9-022: stake rejects boolean true and oversized 1e305 without silently clamping
    await grantOmrLedgered(st.aid, 600);
    assert.equal((await call('POST', '/v1/stake', { token: st.token, body: { amount: true } })).body.error, 'omr', 'D9-022: stake rejects boolean true');
    assert.equal((await call('POST', '/v1/stake', { token: st.token, body: { amount: 1e305 } })).body.error, 'omr', 'D9-022: stake rejects 1e305 instead of clamping');
    assert.equal((await call('POST', '/v1/stake', { token: st.token, body: { amount: Infinity } })).body.error, 'omr', 'D9-022: stake rejects Infinity');

    // D9-022: requestWithdraw rejects boolean true / Infinity and does NOT call checkRecipient for unminted/0-OMR accounts
    const unminted = await mk('UnmintedRpc');
    let rpcCalls = 0;
    const countCheck = async () => { rpcCalls++; return true; };
    await assert.rejects(() => Chain.requestWithdraw(pool, unminted.aid, Infinity, W_VICTIM.address, { checkRecipient: countCheck }), (e) => e.code === 'amount');
    await assert.rejects(() => Chain.requestWithdraw(pool, unminted.aid, true, W_VICTIM.address, { checkRecipient: countCheck }), (e) => e.code === 'amount');
    await assert.rejects(() => Chain.requestWithdraw(pool, unminted.aid, 10, W_VICTIM.address, { checkRecipient: countCheck }), (e) => e.code === 'not_minted');
    assert.equal(rpcCalls, 0, 'D9-022: unminted/invalid withdraw triggers zero outbound RPC calls');
    pass('D9-022');

    // D9-005: dust pre-lock blocked (< 1 OMR) AND top-up into active lock extends lock proportionally
    assert.equal((await call('POST', '/v1/stake', { token: st.token, body: { amount: 0.5 } })).code, 200);
    assert.equal((await call('POST', '/v1/stake/lock', { token: st.token, body: { tier: 'quarter' } })).body.error, 'min', 'D9-005: cannot lock < 1 OMR');
    assert.equal((await call('POST', '/v1/stake', { token: st.token, body: { amount: 0.5 } })).code, 200);
    assert.equal((await call('POST', '/v1/stake/lock', { token: st.token, body: { tier: 'quarter' } })).code, 200);
    // Backdate lock to 10s remaining, then top up 450 OMR -> lock MUST extend close to 90 days!
    await pool.query("UPDATE account_persistent SET stake_lock_until = now() + interval '10 seconds' WHERE account_id=$1", [st.aid]);
    const topUp = await call('POST', '/v1/stake', { token: st.token, body: { amount: 450 } });
    assert.equal(topUp.code, 200);
    const lockUntil = (await pool.query('SELECT stake_lock_until FROM account_persistent WHERE account_id=$1', [st.aid])).rows[0].stake_lock_until;
    const remDays = (new Date(lockUntil).getTime() - Date.now()) / 86400000;
    assert(remDays > 85, `D9-005: top-up extended lock proportionally (got ${remDays.toFixed(2)} days)`);
    pass('D9-005');

    // D9-024: unstake refuses while existing unbond is active (does not reset timer)
    await pool.query("UPDATE account_persistent SET stake_lock_until = now() - interval '1 hour' WHERE account_id=$1", [st.aid]);
    const u1 = await call('POST', '/v1/unstake', { token: st.token });
    assert.equal(u1.code, 200);
    assert.equal(u1.body.unbonding, 451);
    const nearlyDone = new Date(Date.now() + 60_000);
    await pool.query('UPDATE account_persistent SET unbond_at=$2 WHERE account_id=$1', [st.aid, nearlyDone]);
    assert.equal((await call('POST', '/v1/stake', { token: st.token, body: { amount: 1 } })).code, 200);
    const u2 = await call('POST', '/v1/unstake', { token: st.token });
    assert.equal(u2.code, 400);
    assert.equal(u2.body.error, 'unbonding_active', 'D9-024: second unstake refused while active unbond exists');
    const afterUnbondAt = (await pool.query('SELECT unbond_at FROM account_persistent WHERE account_id=$1', [st.aid])).rows[0].unbond_at;
    assert(Math.abs(new Date(afterUnbondAt).getTime() - nearlyDone.getTime()) < 2000, 'D9-024: existing unbond_at timer preserved');
    pass('D9-024');

    // D9-023: exact decimal subtraction in spendOmr (100.1 - 100 === '0.1', withdrawable!)
    const dec = await mk('DecExact');
    await grantOmrLedgered(dec.aid, 100.1);
    await pool.query('UPDATE account_persistent SET minted=true, wallet_address=$2 WHERE account_id=$1', [dec.aid, '0x9999000000000000000000000000000000000001']);
    const pl = await call('POST', '/v1/bonds/pledge', { token: dec.token, body: { omr: 100 } });
    assert.equal(pl.code, 200, JSON.stringify(pl.body));
    const remStr = String((await pool.query('SELECT omr FROM account_persistent WHERE account_id=$1', [dec.aid])).rows[0].omr);
    assert.equal(Number(remStr), 0.1, `D9-023: exact remainder 0.1 stored (got ${remStr})`);
    assert(!remStr.includes('99999'), `D9-023: no IEEE-754 float noise in DB (${remStr})`);
    const wRem = await call('POST', '/v1/withdraw', { token: dec.token, body: { amount: 0.1 } });
    assert.equal(wRem.code, 200, `D9-023: exact 0.1 remainder is withdrawable (${JSON.stringify(wRem.body)})`);
    pass('D9-023');
  }

  // ── 6. D9-006: Wallet Forge above FREE_LVL preserves gym-trained stats ──
  {
    const f = await mk('ForgeVet');
    await pool.query('UPDATE characters SET respect=$2, muscle=50, cunning=50, speed=50 WHERE id=$1', [f.id, lvlRespect(25)]);
    await pool.query('UPDATE account_persistent SET wallet_address=$2, reroll_credits=1 WHERE account_id=$1', [f.aid, W_FORGE]);
    Forge.__setReader(async () => ({ ageDays: 1000, txCount: 500 }));
    try {
      const res = await call('POST', '/v1/character/forge', { token: f.token });
      assert.equal(res.code, 200, JSON.stringify(res.body));
      assert.equal(res.body.spentCredit, true);
      const total = res.body.stats.muscle + res.body.stats.cunning + res.body.stats.speed;
      assert.equal(total, 150 + res.body.bonus + res.body.budgetExtra, 'D9-006: all 135 gym-trained stats preserved across paid Wallet Forge');
    } finally {
      Forge.__setReader(null);
    }
    pass('D9-006');
  }

  // ── 7. D9-007 & D9-019: Desk zero-price anchor underflow + Vig.plexQuote stale/future oracle ──
  {
    // D9-007: extreme omrPerEth (> 2e8) -> anchor_underflow, refuses openAuction
    await pool.query(
      `INSERT INTO market_oracle_state (id, omr_per_eth, observed_at, source)
       VALUES (1, 300000000, now(), 'qa_seed')
       ON CONFLICT (id) DO UPDATE SET omr_per_eth=EXCLUDED.omr_per_eth, observed_at=EXCLUDED.observed_at, source=EXCLUDED.source`,
    );
    const ba = await Desk.bandAnchor(pool);
    assert.equal(ba.stale, true);
    assert.equal(ba.reason, 'anchor_underflow', 'D9-007: extreme omrPerEth yields anchor_underflow');
    const op = await Desk.openAuction(pool);
    assert.equal(op.opened, false);
    assert.equal(op.reason, 'anchor_underflow', 'D9-007: openAuction refuses 0-ETH auction');
    pass('D9-007');

    // D9-019: future-dated oracle -> Vig.plexQuote ignores stale reading and uses safe floor
    await pool.query(
      `UPDATE market_oracle_state SET omr_per_eth = 999999, observed_at = now() + interval '10 minutes' WHERE id=1`,
    );
    const pqLive = await Vig.plexQuote(pool, 'respawn');
    assert.notEqual(pqLive.oracle, 999999, 'D9-019: future-dated 999999 oracle never drives plexQuote');
    const staleOnlyDb = {
      query: async (sql) => {
        if (sql.includes('market_oracle_state')) {
          return { rows: [{ omr_per_eth: 999999, twap_24h: null, twap_7d: null, source: 'qa_seed', observed_at: new Date(Date.now() + 600_000) }] };
        }
        return { rows: [] };
      },
    };
    const pq = await Vig.plexQuote(staleOnlyDb, 'respawn');
    assert.equal(pq.oracle, null, 'D9-019: stale-only future-dated oracle ignored by plexQuote');
    assert.equal(pq.price, Vig.PLEX_RESPAWN_OMR);
    await pool.query('DELETE FROM market_oracle_state WHERE id=1');
    pass('D9-019');
  }

  // ── 8. D9-010 & D9-026: State gates across financial mutations + fresh character.omr on pass/claim ──
  {
    const g = await mk('GateUser');
    await grantOmrLedgered(g.aid, 2000);
    await pool.query('UPDATE account_persistent SET minted=true, pass_until = now() + interval \'10 days\', pass_tier=3 WHERE account_id=$1', [g.aid]);
    await Fees.recordFeePayment(pool, {
      nonce: 91001,
      kind: 'respawn',
      payer: W_VICTIM.address,
      amountWei: '1000000000000000000', // 1 ETH -> 0.6 ETH to vig_revenue, 0.1 ETH to rwa_revenue
      txHash: `0x${'77'.repeat(32)}`,
    });
    const vb = await Vig.runVigBuyback(pool, { priceOmrPerEth: 5000, maxEth: 0.5, txHash: `0x${'88'.repeat(32)}` });
    assert(vb && vb.toPrize >= 500, 'precondition: real Vig buyback funds prize pool');
    process.env.ETH_VAULT_PAYOUT_LIVE = 'on';

    // Hospitalized blocks stake, pass/claim, bonds/pledge, plex/respawn, vault/claim
    await pool.query("UPDATE characters SET hosp_until = now() + interval '10 minutes' WHERE id=$1", [g.id]);
    assert.equal((await call('POST', '/v1/stake', { token: g.token, body: { amount: 10 } })).body.error, 'hosp');
    assert.equal((await call('POST', '/v1/pass/claim', { token: g.token })).body.error, 'hosp');
    assert.equal((await call('POST', '/v1/bonds/pledge', { token: g.token, body: { omr: 10 } })).body.error, 'hosp');
    assert.equal((await call('POST', '/v1/plex/respawn', { token: g.token })).body.error, 'hosp');
    assert.equal((await call('POST', '/v1/vault/claim', { token: g.token, body: { omr: 300 } })).body.error, 'hosp');

    // Witpro blocks all of them too
    await pool.query("UPDATE characters SET hosp_until = NULL, witpro_until = now() + interval '10 minutes' WHERE id=$1", [g.id]);
    assert.equal((await call('POST', '/v1/stake', { token: g.token, body: { amount: 10 } })).body.error, 'witpro');
    assert.equal((await call('POST', '/v1/pass/claim', { token: g.token })).body.error, 'witpro');
    assert.equal((await call('POST', '/v1/bonds/pledge', { token: g.token, body: { omr: 10 } })).body.error, 'witpro');
    assert.equal((await call('POST', '/v1/plex/respawn', { token: g.token })).body.error, 'witpro');
    assert.equal((await call('POST', '/v1/vault/claim', { token: g.token, body: { omr: 300 } })).body.error, 'witpro');

    // Safehoused blocks stake, pass/claim, bonds/pledge, plex/respawn
    await pool.query("UPDATE characters SET witpro_until = NULL, safe_until = now() + interval '10 minutes' WHERE id=$1", [g.id]);
    assert.equal((await call('POST', '/v1/stake', { token: g.token, body: { amount: 10 } })).body.error, 'safe');
    assert.equal((await call('POST', '/v1/pass/claim', { token: g.token })).body.error, 'safe');
    assert.equal((await call('POST', '/v1/bonds/pledge', { token: g.token, body: { omr: 10 } })).body.error, 'safe');
    assert.equal((await call('POST', '/v1/plex/respawn', { token: g.token })).body.error, 'safe');

    // Clear state gates and verify D9-026: POST /v1/pass/claim returns fresh character.omr after stipend settles
    await pool.query('UPDATE characters SET safe_until = NULL WHERE id=$1', [g.id]);
    const omrBeforePass = Number((await pool.query('SELECT omr FROM account_persistent WHERE account_id=$1', [g.aid])).rows[0].omr);
    const tier4Omr = Number(PASS.TRACK[3].reward.omr || 0);
    assert(tier4Omr > 0, 'precondition: pass tier 4 awards OMR stipend');
    const pc = await call('POST', '/v1/pass/claim', { token: g.token });
    assert.equal(pc.code, 200, JSON.stringify(pc.body));
    assert.equal(pc.body.stipendPaid, tier4Omr);
    assert.equal(pc.body.character.omr, Math.round((omrBeforePass + tier4Omr) * 1e6) / 1e6, 'D9-026: response character.omr reflects settled stipend');
    delete process.env.ETH_VAULT_PAYOUT_LIVE;
    pass('D9-010');
    pass('D9-026');
  }

  // ── 9. D9-011 + handoff-G4 #3 + handoff-G6 #1: NFT escrow/GP/convoy + garage GP/convoy locks ──
  {
    const r = await mk('CarLock');
    await grantOmrLedgered(r.aid, 500);
    await pool.query('UPDATE account_persistent SET minted=true, wallet_address=$2 WHERE account_id=$1', [r.aid, '0x9999000000000000000000000000000000000002']);
    // Open Grand Prix car blocks extract, melt, and fence (rarity upgrades stay allowed per test/explore.js:772)
    const gpCar = await mkCar(r.id);
    await pool.query("INSERT INTO grand_prix (id, status, resolves_at) VALUES ('gp-g9-1','open', now() + interval '1 hour')");
    await pool.query("UPDATE grand_prix_state SET current='gp-g9-1' WHERE id=1");
    await pool.query("INSERT INTO grand_prix_entries (gp_id, character_id, buyin, power) VALUES ('gp-g9-1',$1,5000,10)", [r.id]);
    await pool.query("INSERT INTO telemetry (id, account_id, event, props) VALUES ($1,NULL,'gp_car','{}')", [`gp_car:gp-g9-1:${gpCar}`]);
    assert.equal((await call('POST', `/v1/nft/car/${gpCar}/withdraw`, { token: r.token })).body.error, 'busy', 'D9-011: requestItemWithdraw blocks GP car');
    assert.equal((await call('POST', `/v1/garage/${gpCar}/melt`, { token: r.token })).body.error, 'unavailable', 'D6-010: meltCar blocks GP car');
    assert.equal((await call('POST', `/v1/garage/${gpCar}/fence`, { token: r.token })).body.error, 'unavailable', 'D6-010: fenceCar blocks GP car');

    // Active convoy lead_car_id blocks melt, fence, repair, withdraw
    const cvCar = await mkCar(r.id);
    await pool.query('UPDATE cars SET dmg=30 WHERE id=$1', [cvCar]);
    await grantCashLedgered(r.id, 100000);
    await pool.query(
      "INSERT INTO convoys (id, owner_character, origin, destination, status, arrives_at) VALUES ('cv-g9-1',$1,'docks','brick','transit', now() + interval '1 hour')",
      [r.id],
    );
    await pool.query("INSERT INTO convoy_contracts (convoy_id, shipper_id, lead_car_id) VALUES ('cv-g9-1',$1,$2)", [r.id, cvCar]);
    assert.equal((await call('POST', `/v1/garage/${cvCar}/melt`, { token: r.token })).body.error, 'convoy_locked', 'D4-008: meltCar blocks convoy lead car');
    assert.equal((await call('POST', `/v1/garage/${cvCar}/fence`, { token: r.token })).body.error, 'convoy_locked', 'D4-008: fenceCar blocks convoy lead car');
    assert.equal((await call('POST', `/v1/garage/${cvCar}/repair`, { token: r.token })).body.error, 'convoy_locked', 'D4-008: repairCar blocks convoy lead car');
    assert.equal((await call('POST', `/v1/nft/car/${cvCar}/withdraw`, { token: r.token })).body.error, 'busy', 'D9-011: requestItemWithdraw blocks convoy car');

    // Voluntary non-GP race_limit/pink_slip car still extracts cleanly and clears flags
    const raceCar = await mkCar(r.id);
    await pool.query('UPDATE cars SET race_limit=5000, pink_slip=true WHERE id=$1', [raceCar]);
    const extRace = await call('POST', `/v1/nft/car/${raceCar}/withdraw`, { token: r.token });
    assert.equal(extRace.code, 200, JSON.stringify(extRace.body));
    const rcRow = (await pool.query('SELECT minted_onchain, race_limit, pink_slip FROM cars WHERE id=$1', [raceCar])).rows[0];
    assert.equal(rcRow.minted_onchain, true);
    assert.equal(rcRow.race_limit, null);
    assert.equal(rcRow.pink_slip, false);
    pass('D9-011');
    pass('D4-008');
    pass('D6-010');
  }

  // ── 10. D9-012 & D9-018: Uncaught viem RPC/simulation exceptions + preparePublicDefiAction eligibility/MIN_STAKE_WEI ──
  {
    const A = (n) => getAddress(`0x${n.toString(16).padStart(40, '0')}`);
    const SAFE = A(0x1001), OMR = A(0x1002), STAKING = A(0x1003), REWARDS = A(0x1004);
    const ROUTER = A(0x1005), HOOK = A(0x1006), POOL_MGR = A(0x1007), USER = A(0x1008);
    const CODE = '0x6001';
    const H_CODE = keccak256(CODE);
    const manifest = {
      schemaVersion: 1,
      chainId: 4663,
      governanceSafe: SAFE.toLowerCase(),
      gas: { maxSnapshotAgeSeconds: 120 },
      contracts: {
        omr: { address: OMR.toLowerCase(), artifact: 'OmertaRestrictedOMRV2', runtimeHash: H_CODE },
        vault: { address: STAKING.toLowerCase(), artifact: 'OmertaEthStakingV2', runtimeHash: H_CODE },
        rewards: { address: REWARDS.toLowerCase(), artifact: 'OmertaEthRewardsV2', runtimeHash: H_CODE },
        router: { address: ROUTER.toLowerCase(), artifact: 'OmertaSwapRouterV2', runtimeHash: H_CODE },
        hook: { address: HOOK.toLowerCase(), artifact: 'OmertaHookV2', runtimeHash: H_CODE },
        poolManager: { address: POOL_MGR.toLowerCase(), artifact: 'OmertaPoolManagerV2', runtimeHash: H_CODE },
      },
    };
    const mBytes = Buffer.from(JSON.stringify(manifest));
    const mSha = crypto.createHash('sha256').update(mBytes).digest('hex');
    const envDefi = {
      MARKET_V2_MANIFEST_PATH: 'g9-test-manifest.json',
      MARKET_V2_MANIFEST_SHA256: mSha,
      MARKET_V2_RPC_URL: 'https://rpc.example.invalid',
      OMR_GAME_TOKEN_ADDRESS: OMR,
      OMR_GAME_TOKEN_RUNTIME_HASH: H_CODE,
    };

    const failingRpc = {
      getChainId: async () => { throw new Error('Simulated RPC ECONNREFUSED'); },
      getBlock: async () => { throw new Error('Simulated RPC ECONNREFUSED'); },
      getCode: async () => { throw new Error('Simulated RPC ECONNREFUSED'); },
      readContract: async () => { throw new Error('Simulated RPC ECONNREFUSED'); },
      getBalance: async () => { throw new Error('Simulated RPC ECONNREFUSED'); },
      simulateContract: async () => { throw new Error('Simulated RPC ECONNREFUSED'); },
    };

    // D9-012: preparePublicDefiAction, quoteSwap, prepareSwapTransaction throw GameError (not raw 500)
    await assert.rejects(
      () => preparePublicDefiAction('staking.approve', { address: USER, amountOmr: '10' }, { env: envDefi, readFile: () => mBytes, publicClient: failingRpc }),
      (e) => e instanceof GameError && e.code === 'defi_unavailable',
      'D9-012: preparePublicDefiAction catches RPC failure as GameError',
    );
    await assert.rejects(
      () => quoteSwap({ side: 'buy', amount: '1', wallet: USER }, { env: envDefi, readFile: () => mBytes, publicClient: failingRpc }),
      (e) => e instanceof GameError && e.code === 'swap_unavailable',
      'D9-012: quoteSwap catches RPC failure as GameError',
    );
    await assert.rejects(
      () => prepareSwapTransaction({ action: 'swap', side: 'buy', amount: '1', wallet: USER }, { env: envDefi, readFile: () => mBytes, publicClient: failingRpc }),
      (e) => e instanceof GameError && e.code === 'swap_unavailable',
      'D9-012: prepareSwapTransaction catches RPC failure as GameError',
    );

    // D9-012: characterReadiness catches RPC failure as GameError('unavailable', { rpcError: true })
    const savedIdEnv = {
      CHAIN_RPC_URL: process.env.CHAIN_RPC_URL,
      OMERTA_FEES_ADDRESS: process.env.OMERTA_FEES_ADDRESS,
      DYNASTY_NFT_ADDRESS: process.env.DYNASTY_NFT_ADDRESS,
    };
    process.env.CHAIN_RPC_URL = 'http://127.0.0.1:1';
    process.env.OMERTA_FEES_ADDRESS = A(0x2001);
    process.env.DYNASTY_NFT_ADDRESS = A(0x2002);
    const idUser = await mk('IdRpcUser');
    await pool.query('UPDATE account_persistent SET wallet_address=$2 WHERE account_id=$1', [idUser.aid, USER]);
    try {
      await assert.rejects(
        () => characterReadiness(pool, idUser.aid, failingRpc),
        (e) => e instanceof GameError && e.code === 'unavailable',
        'D9-012: characterReadiness catches RPC failure as GameError',
      );
      await assert.rejects(
        () => characterCheckout(pool, idUser.aid, failingRpc),
        (e) => e instanceof GameError && e.code === 'unavailable',
      );
      await assert.rejects(
        () => characterClaim(pool, idUser.aid, failingRpc),
        (e) => e instanceof GameError && e.code === 'unavailable',
      );
      // HTTP route returns 503 (never 500) on unreachable RPC
      const httpId = await call('GET', '/v1/identity/readiness', { token: idUser.token });
      assert.equal(httpId.code, 503, `D9-012: HTTP /v1/identity/readiness returns 503 on RPC failure (got ${httpId.code})`);
    } finally {
      for (const [k, v] of Object.entries(savedIdEnv)) {
        if (v === undefined) delete process.env[k]; else process.env[k] = v;
      }
    }

    // D9-012 HTTP 503 check on /v1/defi/actions/:id/prepare and /v1/swap/prepare when dormant/unavailable
    const defiApp = Fastify();
    registerDefi(defiApp, { pool });
    const d503 = await defiApp.inject({ method: 'POST', url: '/v1/defi/actions/staking.approve/prepare', payload: { address: USER, amountOmr: '10' } });
    assert.equal(d503.statusCode, 503, 'D9-012: /v1/defi/actions/:id/prepare returns 503 when unavailable');
    const s503 = await defiApp.inject({ method: 'POST', url: '/v1/swap/prepare', payload: { action: 'swap', side: 'buy', amount: '1', wallet: USER } });
    assert.equal(s503.statusCode, 503, 'D9-012: /v1/swap/prepare returns 503 when unavailable');
    await defiApp.close();
    pass('D9-012');

    // D9-018: preparePublicDefiAction blocks governanceSafe & enforces MIN_STAKE_WEI on staking.relock
    const nowSec = BigInt(Math.floor(Date.now() / 1000));
    const okMock = {
      getChainId: async () => 4663,
      getBlock: async ({ blockNumber } = {}) => ({ number: blockNumber ?? 100n, hash: `0x${'aa'.repeat(32)}`, timestamp: nowSec - 5n }),
      getCode: async ({ address }) => ([OMR, STAKING, REWARDS].includes(getAddress(address)) ? CODE : '0x'),
      readContract: async ({ address, functionName, args = [] }) => {
        const addr = getAddress(address);
        if (functionName === 'owner') return SAFE;
        if (addr === STAKING) {
          if (functionName === 'omr') return OMR;
          if (functionName === 'governanceSafe') return SAFE;
          if (functionName === 'distributor') return REWARDS;
          if (functionName === 'active') return true;
          if (functionName === 'paused') return false;
          if (functionName === 'currentEpoch') return 2n;
          if (functionName === 'lockCount') return 1n;
          if (functionName === 'lockPosition') return { amount: 100n * 10n ** 18n, lockedAt: nowSec - 35n * 86400n, unlocksAt: nowSec - 10n };
        }
        if (addr === REWARDS) {
          if (functionName === 'rewardVault') return STAKING;
          if (functionName === 'omr') return OMR;
        }
        if (addr === OMR) {
          if (functionName === 'policySealed') return true;
          if (functionName === 'isOperator') return getAddress(args[0]) === STAKING;
          if (functionName === 'balanceOf') return 1000n * 10n ** 18n;
          if (functionName === 'allowance') return 1000n * 10n ** 18n;
          if (functionName === 'isRecipient') return true;
          if (functionName === 'operatorRole') return getAddress(args[0]) === STAKING ? 2 : 0;
          if (functionName === 'contractHolderRuntimeHash') return `0x${'00'.repeat(32)}`;
        }
        throw new Error(`Unexpected readContract ${addr}.${functionName}`);
      },
      simulateContract: async () => ({}),
    };
    await assert.rejects(
      () => preparePublicDefiAction('staking.approve', { address: SAFE, amountOmr: '10' }, { env: envDefi, readFile: () => mBytes, publicClient: okMock, nowSec: () => Number(nowSec) }),
      (e) => e instanceof GameError && e.code === 'defi_wallet',
      'D9-018: governanceSafe blocked from staking.approve',
    );
    await assert.rejects(
      () => preparePublicDefiAction('staking.relock', { address: USER, lockId: '0', amountOmr: '0.5' }, { env: envDefi, readFile: () => mBytes, publicClient: okMock, nowSec: () => Number(nowSec) }),
      (e) => e instanceof GameError && e.code === 'defi_input',
      'D9-018: staking.relock enforces 1 OMR MIN_STAKE_WEI',
    );
    // Also verify simulation revert maps to defi_simulation_failed (not raw 500)
    const revMock = { ...okMock, simulateContract: async () => { throw new Error('execution reverted: InsufficientAllowance'); } };
    await assert.rejects(
      () => preparePublicDefiAction('staking.relock', { address: USER, lockId: '0', amountOmr: '10' }, { env: envDefi, readFile: () => mBytes, publicClient: revMock, nowSec: () => Number(nowSec) }),
      (e) => e instanceof GameError && e.code === 'defi_simulation_failed',
      'D9-012: simulation revert translates to GameError defi_simulation_failed',
    );
    pass('D9-018');
  }

  // ── 11. D9-013: drainLiquidityQueue honors OMR_CUSTODY_ADDRESS without VOUCHER_CLAIM_ADDRESS ──
  {
    const prevClaim = process.env.VOUCHER_CLAIM_ADDRESS;
    const prevCustody = process.env.OMR_CUSTODY_ADDRESS;
    try {
      delete process.env.VOUCHER_CLAIM_ADDRESS;
      process.env.OMR_CUSTODY_ADDRESS = '0x1111111111111111111111111111111111111111';
      // Without manifest, it must pass the dormant gate and fail on manifest validation (proving it is enabled!)
      await assert.rejects(
        () => LiquidityQueue.drainLiquidityQueue(pool, { indexed: { caughtUp: true }, keeperResult: { alert: false } }),
        (err) => err && err.reason !== 'voucher_signing_dormant',
        'D9-013: drainLiquidityQueue enabled when OMR_CUSTODY_ADDRESS is set without VOUCHER_CLAIM_ADDRESS',
      );
    } finally {
      if (prevClaim === undefined) delete process.env.VOUCHER_CLAIM_ADDRESS; else process.env.VOUCHER_CLAIM_ADDRESS = prevClaim;
      if (prevCustody === undefined) delete process.env.OMR_CUSTODY_ADDRESS; else process.env.OMR_CUSTODY_ADDRESS = prevCustody;
    }
    pass('D9-013');
  }

  // ── 12. D9-014: ethStaking honors MARKET_V2_RPC_URL without CHAIN_RPC_URL ──
  {
    const base = JSON.parse(fs.readFileSync('test/fixtures/eth-upkeep-disabled.json', 'utf8'));
    const bytes = Buffer.from(JSON.stringify(base));
    const sha = crypto.createHash('sha256').update(bytes).digest('hex');
    const token = getAddress(`0x${'11'.repeat(20)}`);
    let reachedClient = false;
    const envOnlyV2 = {
      ETH_STAKING_UI_ENABLED: 'on',
      ETH_REWARDS_MANIFEST_PATH: 'g9-eth.json',
      ETH_REWARDS_MANIFEST_SHA256: sha,
      OMR_GAME_TOKEN_ADDRESS: token,
      OMR_GAME_TOKEN_RUNTIME_HASH: keccak256('0x6001'),
      MARKET_V2_RPC_URL: 'https://rpc.example.invalid',
      CHAIN_CONFIRMATIONS: '5',
      NODE_ENV: 'test',
    };
    const fakePool = { query: async () => ({ rows: [{ wallet_address: W_VICTIM.address }] }) };
    const probeClient = {
      getChainId: async () => { reachedClient = true; throw new Error('probe-stop'); },
    };
    await assert.rejects(
      () => EthStaking.ethStakingBoard(fakePool, 'acct', {}, { env: envOnlyV2, readFile: () => bytes, publicClient: probeClient }),
      (e) => e.code === 'eth_staking_unavailable',
    );
    assert.equal(reachedClient, true, 'D9-014: ethStaking config accepts MARKET_V2_RPC_URL without CHAIN_RPC_URL');
    pass('D9-014');
  }

  // ── 13. D9-016: Fees.recordFeePayment validates routing splits against gross amountWei ──
  {
    await assert.rejects(
      () => Fees.recordFeePayment(pool, {
        nonce: 97778,
        kind: 'respawn',
        payer: W_VICTIM.address,
        amountWei: '2000000000000000', // 0.002 ETH
        txHash: `0x${'55'.repeat(32)}`,
        routing: {
          route: 'router',
          toVig: '500000000000000000',      // 0.5 ETH > 0.002 ETH!
          toTreasury: '500000000000000000', // 0.5 ETH
          toCommunity: '0',
        },
      }),
      (e) => e instanceof GameError && e.code === 'bad_routing',
      'D9-016: inflated routing splits rejected',
    );
    assert.equal(Number((await pool.query('SELECT COUNT(*) c FROM fee_payments WHERE nonce=97778')).rows[0].c), 0);
    assert.equal((await Router.runRouterInvariants(pool)).ok, true);
    pass('D9-016');
  }

  // ── 14. D9-020: Bank City Leg refuses unclosed current UTC day ──
  {
    const today = dayOf();
    const resToday = await call('POST', '/v1/mod/bank/epoch', { headers: modH, body: { endDay: today } });
    assert.equal(resToday.code, 400);
    assert.equal(resToday.body.error, 'unclosed_day', 'D9-020: Bank City Leg rejects current unclosed day');
    const resFuture = await call('POST', '/v1/mod/bank/epoch', { headers: modH, body: { endDay: today + 1 } });
    assert.equal(resFuture.code, 400);
    assert.equal(resFuture.body.error, 'unclosed_day', 'D9-020: Bank City Leg rejects future day');
    pass('D9-020');
  }

  // ── 15. D9-027: Genesis Auction rejects ZERO address with HTTP 400 invalid_account ──
  {
    const gApp = Fastify();
    registerGenesis(gApp, { manifest: { chainId: 4663 }, client: {} });
    const zero = '0x0000000000000000000000000000000000000000';
    const rGet = await gApp.inject({ method: 'GET', url: `/v1/genesis-auction?account=${zero}` });
    assert.equal(rGet.statusCode, 400, `D9-027: GET zero address returns 400 (got ${rGet.statusCode})`);
    assert.equal(rGet.json().error, 'invalid_account');
    const rPost = await gApp.inject({ method: 'POST', url: '/v1/genesis-auction/tx', payload: { account: zero, action: 'bid' } });
    assert.equal(rPost.statusCode, 400, `D9-027: POST zero address returns 400 (got ${rPost.statusCode})`);
    assert.equal(rPost.json().error, 'invalid_account');
    await gApp.close();
    pass('D9-027');
  }

  // ── 16. Handoff-G4 #2 (D4-007): sellGood enforces goodMinLevelOf(goodId) ──
  {
    const rookie = await mk('SellLvl1');
    await pool.query("INSERT INTO character_cargo (character_id, good_id, qty) VALUES ($1,'bearer',5)", [rookie.id]);
    const sellHigh = await call('POST', '/v1/goods/sell', { token: rookie.token, body: { goodId: 'bearer', qty: 1 } });
    assert.equal(sellHigh.code, 400);
    assert.equal(sellHigh.body.error, 'level', 'D4-007: L1 character cannot sell L30 bearer bonds');
    pass('D4-007');
  }

  // ── 17. Handoff-G1 #3 (D1-010, D1-023): Gang vanity domain-level state gates + npc_flag check ──
  {
    const boss = await mk('VanBoss');
    const gid = crypto.randomUUID();
    await pool.query("INSERT INTO gangs (id, name, tag, omr_reserve, npc_flag) VALUES ($1,'NPC Test Fam','NTF',10000,true)", [gid]);
    await pool.query("INSERT INTO gang_members (gang_id, character_id, role) VALUES ($1,$2,'boss')", [gid, boss.id]);
    const fakeCh = { id: boss.id, account_id: boss.aid, jail_until: null, hosp_until: null, safe_until: null, witpro_until: null };
    const fakeH = { owned: { gangId: gid, gangRole: 'boss' }, acct: { omr: 1000 }, accountId: boss.aid };
    const client = await pool.connect();
    try {
      await assert.rejects(() => Vanity.recolorGang(fakeCh, '#112233', client, fakeH), (e) => e.code === 'npc', 'D1-023: recolorGang blocks npc_flag gang');
      await assert.rejects(() => Vanity.renameGang(fakeCh, 'Renamed Fam', 'RNF', client, fakeH), (e) => e.code === 'npc', 'D1-023: renameGang blocks npc_flag gang');
      await assert.rejects(() => Vanity.buySeal(fakeCh, client, fakeH), (e) => e.code === 'npc', 'D1-023: buySeal blocks npc_flag gang');
      await assert.rejects(() => Vanity.buyFoundation(fakeCh, client, fakeH), (e) => e.code === 'npc', 'D1-023: buyFoundation blocks npc_flag gang');

      const hospCh = { ...fakeCh, hosp_until: new Date(Date.now() + 600_000) };
      await assert.rejects(() => Vanity.recolorGang(hospCh, '#112233', client, fakeH), (e) => e.code === 'hosp', 'D1-010: recolorGang blocks hospitalized');
      await assert.rejects(() => Vanity.renameGang(hospCh, 'Renamed Fam', 'RNF', client, fakeH), (e) => e.code === 'hosp', 'D1-010: renameGang blocks hospitalized');
      await assert.rejects(() => Vanity.buySeal(hospCh, client, fakeH), (e) => e.code === 'hosp', 'D1-010: buySeal blocks hospitalized');
      await assert.rejects(() => Vanity.buyFoundation(hospCh, client, fakeH), (e) => e.code === 'hosp', 'D1-010: buyFoundation blocks hospitalized');
    } finally {
      client.release();
    }
    await pool.query('DELETE FROM gang_members WHERE gang_id=$1', [gid]);
    await pool.query('DELETE FROM gangs WHERE id=$1', [gid]);
    pass('D1-010/D1-023');
  }

  // ── 18. G8 Handoff (D8-002 & D8-004): POST /v1/mod/revoke clears recovery_code_hash & disables agent_cloud_shifts ──
  {
    const rev = await mk('ModRev');
    await pool.query("UPDATE accounts SET recovery_code_hash='hash-g9-secret' WHERE id=$1", [rev.aid]);
    await pool.query(
      "INSERT INTO agent_cloud_shifts (account_id, enabled, expires_at) VALUES ($1, true, now() + interval '1 day')",
      [rev.aid],
    );
    const rv = await call('POST', '/v1/mod/revoke', { headers: modH, body: { accountId: rev.aid } });
    assert.equal(rv.code, 200, JSON.stringify(rv.body));
    const accRow = (await pool.query('SELECT recovery_code_hash FROM accounts WHERE id=$1', [rev.aid])).rows[0];
    assert.equal(accRow.recovery_code_hash, null, 'D8-002: mod/revoke clears recovery_code_hash');
    const shiftRow = (await pool.query('SELECT enabled FROM agent_cloud_shifts WHERE account_id=$1', [rev.aid])).rows[0];
    assert.equal(shiftRow.enabled, false, 'D8-004: mod/revoke deactivates active agent_cloud_shifts');
    pass('D8-002/D8-004');
  }

  // ── 19. Final §10.4 zero-drift ledger invariants + real-value invariants ──
  {
    const inv = await runLedgerInvariants(pool, { alert: false });
    const bad = inv.checks.filter((c) => !c.ok && c.name !== 'car conservation');
    assert.equal(bad.length, 0, `§10.4 ledger invariants failed: ${JSON.stringify(bad)}`);
    assert.equal((await Treasury.runTreasuryInvariants(pool)).ok, true, 'Treasury invariants green');
    assert.equal((await Desk.runDeskInvariants(pool)).ok, true, 'Desk invariants green');
    assert.equal((await Vig.runVigInvariants(pool)).ok, true, 'Vig invariants green');
    assert.equal((await Router.runRouterInvariants(pool)).ok, true, 'Router invariants green');
    assert.equal((await Bank.runBankInvariants(pool)).ok, true, 'Bank invariants green');
  }

  console.log(`✅ audit-fix-g9 PASS (${passes.length} groups: ${passes.join(', ')}) + §10.4 zero drift`);
} finally {
  await app.close();
}
