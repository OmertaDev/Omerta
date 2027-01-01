// Regression suite for Fixer G4 (G4_LOANS_MARKETS_CONVOYS) audit fixes:
// D3-012, D4-002, D4-003, D4-004, D4-005, D4-006, D4-007, D4-008, D4-009, D4-010,
// D4-011, D4-012, D4-013, D4-014, D4-015, D4-016, D4-019, D4-020, D4-021, D4-022,
// D4-023, D4-024 + §10.4 zero-drift ledger invariants.
process.env.DATABASE_URL = '';
process.env.RATE_LIMIT = 'off';
process.env.CONVOY_MS = '600000';
process.env.MOD_KEY = 'test-mod-key';

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { buildServer } from './server-fixture.js';
import { runLedgerInvariants } from '../src/invariants.ts';
import { sweepLoans } from '../src/loans.ts';
import { AUCTION, CONVOY, EXCHANGE, LOAN, PACING, goodPriceOf, loanOwed, loanVig } from '../src/rules.ts';
import { runExchangeInvariants } from '../src/exchange.ts';
import { grantMaterial } from '../src/items.ts';

const app = await buildServer();
const pool = app.pool;

async function call(method, url, { token = null, body = undefined } = {}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (method !== 'GET' && method !== 'HEAD') {
    headers['idempotency-key'] = crypto.randomUUID();
    if (body !== undefined) headers['content-type'] = 'application/json';
  }
  const res = await app.inject({ method, url, headers, payload: body });
  return { code: res.statusCode, body: res.json() };
}

async function mk(name, opts = {}) {
  const ep = opts.agent ? '/v1/auth/agent' : '/v1/auth/guest';
  const g = await call('POST', ep, { body: { bootstrapSecret: crypto.randomBytes(32).toString('base64url') } });
  assert.equal(g.code, 200, JSON.stringify(g.body));
  const token = g.body.token;
  const c = await call('POST', '/v1/character', { token, body: { name } });
  assert.equal(c.code, 200, JSON.stringify(c.body));
  const me = (await call('GET', '/v1/me', { token })).body.character;
  const acct = (await pool.query('SELECT account_id FROM characters WHERE id=$1', [me.id])).rows[0].account_id;
  return { token, id: me.id, accountId: acct };
}

async function grantCash(charId, amount) {
  await pool.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [charId, amount]);
  await pool.query(
    "INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1,$2,'cash',$3,'crime:pick')",
    [crypto.randomUUID(), charId, amount],
  );
}

async function grantAmmo(charId, rounds) {
  await pool.query('UPDATE characters SET ammo = ammo + $2 WHERE id=$1', [charId, rounds]);
  await pool.query(
    "INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1,$2,'ammo',$3,'ammo:buy')",
    [crypto.randomUUID(), charId, rounds],
  );
}

async function grantOmr(accountId, charId, amount) {
  await pool.query('UPDATE account_persistent SET omr = omr + $2 WHERE account_id=$1', [accountId, amount]);
  await pool.query(
    "INSERT INTO transactions (id, account_id, character_id, currency, amount, reason) VALUES ($1,$2,$3,'omr',$4,'mission:m1')",
    [crypto.randomUUID(), accountId, charId, amount],
  );
}

async function grantCar(charId, modelId = 'vesper') {
  const id = crypto.randomUUID();
  await pool.query("INSERT INTO cars (id, character_id, model_id, trim_id, dmg) VALUES ($1,$2,$3,'stock',0)", [id, charId, modelId]);
  await pool.query("INSERT INTO rng_audit (id, character_id, action, roll, outcome) VALUES ($1,$2,'gta',0.1,'success')", [crypto.randomUUID(), charId]);
  return id;
}

async function setLevel(charId, lvl) {
  await pool.query('UPDATE characters SET respect=$2 WHERE id=$1', [charId, PACING.LEVEL_DIVISOR * lvl * lvl]);
}

async function checkInvariants(label) {
  const inv = await runLedgerInvariants(pool, { alert: false });
  const failed = (inv.checks || []).filter((c) => !c.ok);
  assert.deepEqual(failed, [], `${label}: §10.4 drift: ${JSON.stringify(failed)}`);
  const exInv = await runExchangeInvariants(pool);
  assert.equal(exInv.ok, true, `${label}: exchange invariants failed: ${JSON.stringify(exInv.checks)}`);
}

try {
  // ── D3-012 & D4-021: Auction House state gates + under-reserve consignment cancel ──
  {
    const seller = await mk('Auction Seller');
    const bidder = await mk('Auction Bidder');
    await grantOmr(seller.accountId, seller.id, 1000);
    await grantOmr(bidder.accountId, bidder.id, 1000);
    await pool.query("INSERT INTO account_gear (account_id, gear_id, listed) VALUES ($1, 'knuckles', false)", [seller.accountId]);
    await pool.query(
      "INSERT INTO auction_wins (account_id, lot_id, archetype, name, serial, price, listed) VALUES ($1, 'test:lot1', 'plate', 'Gold Plate', '#1', 100, false)",
      [seller.accountId],
    );

    const board = (await call('GET', '/v1/auction', { token: bidder.token })).body;
    const lotId = board.lots[0].id;
    const openBid = Math.max(board.lots[0].minBid, 100);

    // D3-012: hospitalized, safehoused, witpro all blocked on bidAuction / consign / consign-gear
    for (const [col, errCode] of [
      ['hosp_until', 'hosp_self'],
      ['safe_until', 'safe'],
      ['witpro_until', 'witpro'],
      ['jail_until', 'jailed'],
    ]) {
      await pool.query(`UPDATE characters SET ${col} = now() + interval '1 hour' WHERE id=$1`, [seller.id]);
      assert.equal((await call('POST', `/v1/auction/${lotId}/bid`, { token: seller.token, body: { amount: openBid } })).body.error, errCode, `bidAuction blocks ${col}`);
      assert.equal((await call('POST', '/v1/auction/consign', { token: seller.token, body: { lotId: 'test:lot1', reserve: 500 } })).body.error, errCode, `consignTrophy blocks ${col}`);
      assert.equal((await call('POST', '/v1/auction/consign-gear', { token: seller.token, body: { gearId: 'knuckles', reserve: 500 } })).body.error, errCode, `consignGear blocks ${col}`);
      await pool.query(`UPDATE characters SET ${col} = NULL WHERE id=$1`, [seller.id]);
    }

    // D4-021: under-reserve grief bid does NOT lock seller out of cancel; over-reserve STILL returns 'has_bid'
    const cGear = await call('POST', '/v1/auction/consign-gear', { token: seller.token, body: { gearId: 'knuckles', reserve: 500 } });
    assert.equal(cGear.code, 200, JSON.stringify(cGear.body));
    const cgId = cGear.body.id;

    // D3-012 on bidConsignment & reclaimConsignment
    await pool.query("UPDATE characters SET safe_until = now() + interval '1 hour' WHERE id=$1", [bidder.id]);
    assert.equal((await call('POST', `/v1/auction/consign/${cgId}/bid`, { token: bidder.token, body: { amount: AUCTION.CONSIGN.MIN_RESERVE } })).body.error, 'safe');
    await pool.query('UPDATE characters SET safe_until = NULL WHERE id=$1', [bidder.id]);

    const bidderOmrBefore = Number((await pool.query('SELECT omr FROM account_persistent WHERE account_id=$1', [bidder.accountId])).rows[0].omr);
    const lowBid = await call('POST', `/v1/auction/consign/${cgId}/bid`, { token: bidder.token, body: { amount: AUCTION.CONSIGN.MIN_RESERVE } });
    assert.equal(lowBid.code, 200, JSON.stringify(lowBid.body));

    // Seller safehoused cannot cancel
    await pool.query("UPDATE characters SET safe_until = now() + interval '1 hour' WHERE id=$1", [seller.id]);
    assert.equal((await call('POST', `/v1/auction/consign/${cgId}/cancel`, { token: seller.token })).body.error, 'safe');
    await pool.query('UPDATE characters SET safe_until = NULL WHERE id=$1', [seller.id]);

    // Seller cancels under-reserve consignment -> succeeds and refunds bidder
    const cancelUnder = await call('POST', `/v1/auction/consign/${cgId}/cancel`, { token: seller.token });
    assert.equal(cancelUnder.code, 200, `under-reserve cancel must succeed: ${JSON.stringify(cancelUnder.body)}`);
    assert.equal(cancelUnder.body.refundedBid, AUCTION.CONSIGN.MIN_RESERVE);
    const bidderOmrAfter = Number((await pool.query('SELECT omr FROM account_persistent WHERE account_id=$1', [bidder.accountId])).rows[0].omr);
    assert.equal(bidderOmrAfter, bidderOmrBefore, 'under-reserve bidder refunded in full');

    // Re-consign and place OVER-reserve bid -> cancel MUST STILL return 'has_bid'
    const cGear2 = await call('POST', '/v1/auction/consign-gear', { token: seller.token, body: { gearId: 'knuckles', reserve: 100 } });
    assert.equal(cGear2.code, 200);
    const overBid = await call('POST', `/v1/auction/consign/${cGear2.body.id}/bid`, { token: bidder.token, body: { amount: 150 } });
    assert.equal(overBid.code, 200);
    const cancelOver = await call('POST', `/v1/auction/consign/${cGear2.body.id}/cancel`, { token: seller.token });
    assert.equal(cancelOver.code, 400);
    assert.equal(cancelOver.body.error, 'has_bid', 'over-reserve bid still blocks cancel with has_bid');
    await checkInvariants('after D3-012 & D4-021');
  }

  // ── D4-002, D4-022, D4-023: Loan LTV floor above LOAN.MAX, expired requests, min vig bps ──
  {
    const shark = await mk('LTV Shark');
    const borrower = await mk('LTV Borrower');
    await grantCash(shark.id, 30_000_000);
    await grantCash(borrower.id, 200_000);
    await grantOmr(borrower.accountId, borrower.id, 2000);

    // D4-023: ultra-small float rates producing 0% interest refused
    assert.equal((await call('POST', '/v1/loans', { token: shark.token, body: { amount: 1_000_000, rate: 1e-9, hours: 72 } })).body.error, 'rate');
    assert.equal((await call('POST', '/v1/loans', { token: shark.token, body: { amount: 5000, rate: 0.0001, hours: 24 } })).body.error, 'rate');

    // D4-002: $25M secured loan cap blocked when collateral < 50% LTV
    assert.equal((await call('POST', '/v1/loans/request', { token: borrower.token, body: { principal: 25_000_000, rate: 0.1, hours: 1, collateralOmr: 1 } })).body.error, 'collateral');
    assert.equal((await call('POST', '/v1/loans', { token: shark.token, body: { amount: 25_000_000, rate: 0.1, hours: 1, collateralOmr: 1 } })).body.error, 'collateral');
    assert.equal((await call('POST', '/v1/loans', { token: shark.token, body: { amount: 25_000_000, rate: 0.1, hours: 1, collateral: 1 } })).body.error, 'collateral');

    // Loans above LOAN.MAX with >= 50% LTV succeed (e.g. $1.5M with 1500 OMR = $750k = 50% LTV)
    const bigOk = await call('POST', '/v1/loans', { token: shark.token, body: { amount: 1_500_000, rate: 0.1, hours: 24, collateralOmr: 1500 } });
    assert.equal(bigOk.code, 200, JSON.stringify(bigOk.body));
    await call('POST', `/v1/loans/${bigOk.body.id}/cancel`, { token: shark.token });

    // Small loans <= LOAN.MAX remain backwards-compatible with small collateral
    const smallOk = await call('POST', '/v1/loans', { token: shark.token, body: { amount: 50_000, rate: 0.1, hours: 24, collateralOmr: 100 } });
    assert.equal(smallOk.code, 200, JSON.stringify(smallOk.body));
    await call('POST', `/v1/loans/${smallOk.body.id}/cancel`, { token: shark.token });

    // D4-022: expired collateral loan request stays visible to owner and lazily clears on new request
    const reqCar = await grantCar(borrower.id, 'vesper');
    const req1 = await call('POST', '/v1/loans/request', { token: borrower.token, body: { principal: 10_000, rate: 0.15, hours: 24, carId: reqCar, collateralOmr: 25 } });
    assert.equal(req1.code, 200, JSON.stringify(req1.body));
    await pool.query("UPDATE collateral_loan_requests SET expires_at = now() - interval '1 hour' WHERE id=$1", [req1.body.id]);

    const ownerBoard = (await call('GET', '/v1/loans', { token: borrower.token })).body;
    assert(ownerBoard.requests.some((r) => r.id === req1.body.id && r.mine), 'borrower still sees own expired request');
    const otherBoard = (await call('GET', '/v1/loans', { token: shark.token })).body;
    assert(!otherBoard.requests.some((r) => r.id === req1.body.id), 'expired request stays hidden from other lenders');

    const omrMid = Number((await pool.query('SELECT omr FROM account_persistent WHERE account_id=$1', [borrower.accountId])).rows[0].omr);
    const req2 = await call('POST', '/v1/loans/request', { token: borrower.token, body: { principal: 10_000, rate: 0.15, hours: 24, carId: reqCar, collateralOmr: 10 } });
    assert.equal(req2.code, 200, `expired own request lazily settles instead of max_open: ${JSON.stringify(req2.body)}`);
    const omrAfter = Number((await pool.query('SELECT omr FROM account_persistent WHERE account_id=$1', [borrower.accountId])).rows[0].omr);
    assert.equal(omrAfter, omrMid + 25 - 10, 'old pledge returned and new pledge escrowed cleanly');
    assert.equal((await call('POST', `/v1/loans/requests/${req2.body.id}/cancel`, { token: borrower.token })).code, 200);
    await checkInvariants('after D4-002, D4-022, D4-023');
  }

  // ── D4-003, D4-005, D4-013, D4-020: sweepLoans welsher_debt, vig floor, bounty input validation, loan status gates ──
  {
    const houseBorrower = await mk('House Dodger');
    await setLevel(houseBorrower.id, 30);
    await grantCash(houseBorrower.id, 50_000);
    await pool.query('UPDATE street_tax SET pool = pool + 100000 WHERE id=1');
    const fundRes = await app.inject({
      method: 'POST', url: '/v1/mod/loanhouse/fund',
      headers: { 'x-mod-key': 'test-mod-key' },
      payload: { amount: 50_000 },
    });
    assert.equal(fundRes.statusCode, 200);

    const hl = await call('POST', '/v1/loans/house', { token: houseBorrower.token, body: { amount: 20_000 } });
    assert.equal(hl.code, 200, JSON.stringify(hl.body));
    // Move all cash to cleared bank so house seizure gets $0
    const curCash = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [houseBorrower.id])).rows[0].cash);
    await pool.query('UPDATE characters SET cash=0, bank=bank+$2, bank_intransit=0 WHERE id=$1', [houseBorrower.id, curCash]);
    await pool.query("UPDATE loans SET due_at = now() - interval '2 hours' WHERE id=$1", [hl.body.id]);

    const swHouse = await sweepLoans(pool);
    assert(swHouse.houseCollected >= 1);
    const expectedHouseShortfall = loanOwed(20_000, LOAN.HOUSE_RATE);
    const hbRow = (await pool.query('SELECT welsher, welsher_debt, welsher_lender FROM characters WHERE id=$1', [houseBorrower.id])).rows[0];
    assert.equal(Number(hbRow.welsher_debt), expectedHouseShortfall, 'D4-003 Part A: house default records full shortfall in welsher_debt');
    assert.equal(hbRow.welsher_lender, 'HOUSE');
    const wdHouse = (await pool.query("SELECT amount FROM welsher_debts WHERE borrower_id=$1 AND lender_id='HOUSE'", [houseBorrower.id])).rows[0];
    assert.equal(Number(wdHouse?.amount || 0), expectedHouseShortfall, 'D4-003 Part A: welsher_debts row written for HOUSE');

    // D4-003 Part B: Collateral auto-forfeiture past GRACE_MS records deficiency into welsher_debt
    const lender = await mk('Forfeit Shark');
    const defaulter = await mk('Forfeit Gary');
    await grantCash(lender.id, 1_500_000);
    await grantCash(defaulter.id, 100_000);
    await grantOmr(defaulter.accountId, defaulter.id, 50);

    const offer = await call('POST', '/v1/loans', { token: lender.token, body: { amount: 100_000, rate: 0.1, hours: 1, collateralOmr: 1 } });
    assert.equal(offer.code, 200);
    assert.equal((await call('POST', `/v1/loans/${offer.body.id}/take`, { token: defaulter.token })).code, 200);
    await pool.query(`UPDATE loans SET due_at = now() - interval '${Math.ceil(LOAN.GRACE_MS / 3600000) + 2} hours' WHERE id=$1`, [offer.body.id]);

    const swForfeit = await sweepLoans(pool);
    assert(swForfeit.forfeited >= 1);
    const expectedDeficiency = loanOwed(100_000, 0.1) - EXCHANGE.RATE;
    const defRow = (await pool.query('SELECT welsher_debt FROM characters WHERE id=$1', [defaulter.id])).rows[0];
    assert.equal(Number(defRow.welsher_debt), expectedDeficiency, 'D4-003 Part B: collateral forfeit records deficiency in welsher_debt');
    const wdForfeit = (await pool.query('SELECT amount FROM welsher_debts WHERE borrower_id=$1 AND lender_id=$2', [defaulter.id, lender.id])).rows[0];
    assert.equal(Number(wdForfeit?.amount || 0), expectedDeficiency);

    // D4-005: settle-debt rejects $19 chunk vig-evasion and uses ceil vig
    assert.equal((await call('POST', '/v1/loans/settle-debt', { token: defaulter.token, body: { amount: 19 } })).body.error, 'amount', 'D4-005: sub-$100 partial payment rejected');
    const settle100 = await call('POST', '/v1/loans/settle-debt', { token: defaulter.token, body: { amount: 100 } });
    assert.equal(settle100.code, 200, JSON.stringify(settle100.body));
    assert.equal(settle100.body.vig, loanVig(100), 'D4-005: 5% vig charged via loanVig');
    assert.equal(settle100.body.toLender, 100 - loanVig(100));

    // Also prove final tiny debt (< $100, e.g. $19) still pays ceil vig >= $1 (never $0)
    const tinyDebtor = await mk('Tiny Debtor');
    await grantCash(tinyDebtor.id, 10_000);
    await pool.query('INSERT INTO welsher_debts (borrower_id, lender_id, amount) VALUES ($1,$2,19)', [tinyDebtor.id, lender.id]);
    await pool.query('UPDATE characters SET welsher_debt=19, welsher_lender=$2 WHERE id=$1', [tinyDebtor.id, lender.id]);
    const settleTiny = await call('POST', '/v1/loans/settle-debt', { token: tinyDebtor.token, body: { amount: 19 } });
    assert.equal(settleTiny.code, 200, JSON.stringify(settleTiny.body));
    assert.equal(settleTiny.body.vig, 1, 'D4-005: Math.ceil vig on $19 is $1 (never $0)');

    // D4-013: POST /v1/loans/:id/bounty rejects malformed non-numeric amount instead of falling back to 90% cash
    const lenderCashBefore = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [lender.id])).rows[0].cash);
    for (const badAmt of ['$5,000', 'abc', -100, 0, 5000.5, true]) {
      const badB = await call('POST', `/v1/loans/${offer.body.id}/bounty`, { token: lender.token, body: { amount: badAmt, kind: 'kill' } });
      assert.equal(badB.code, 400, `D4-013: reject malformed amount ${JSON.stringify(badAmt)}`);
      assert.equal(badB.body.error, 'amount');
    }
    const lenderCashAfter = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [lender.id])).rows[0].cash);
    assert.equal(lenderCashAfter, lenderCashBefore, 'D4-013: lender cash untouched by malformed bounty amount');

    // D4-020: cancelLoan, cancelLoanRequest, unsellPaper, squareWanted, settleWelsherDebt status gates
    const gateOffer = await call('POST', '/v1/loans', { token: lender.token, body: { amount: 20_000, rate: 0.1, hours: 24 } });
    assert.equal(gateOffer.code, 200);
    const gateReq = await call('POST', '/v1/loans/request', { token: defaulter.token, body: { principal: 10_000, rate: 0.1, hours: 24, collateralOmr: 10 } });
    // defaulter has welsher_debt so use a clean borrower for request cancel test
    assert.equal(gateReq.body.error, 'welsher');
    const cleanB = await mk('Clean Req');
    await grantOmr(cleanB.accountId, cleanB.id, 100);
    const cReq = await call('POST', '/v1/loans/request', { token: cleanB.token, body: { principal: 10_000, rate: 0.1, hours: 24, collateralOmr: 10 } });
    assert.equal(cReq.code, 200);

    // Paper listing for unsellPaper gate test
    const activeLoan = await call('POST', '/v1/loans', { token: lender.token, body: { amount: 20_000, rate: 0.1, hours: 24 } });
    assert.equal(activeLoan.code, 200);
    assert.equal((await call('POST', `/v1/loans/${activeLoan.body.id}/take`, { token: cleanB.token })).code, 200);
    assert.equal((await call('POST', `/v1/loans/${activeLoan.body.id}/sell`, { token: lender.token, body: { price: 18_000 } })).code, 200);

    for (const [col, errCode] of [['jail_until', 'jailed'], ['safe_until', 'safe'], ['witpro_until', 'witpro']]) {
      await pool.query(`UPDATE characters SET ${col} = now() + interval '1 hour' WHERE id IN ($1,$2,$3)`, [lender.id, cleanB.id, defaulter.id]);
      assert.equal((await call('POST', `/v1/loans/${gateOffer.body.id}/cancel`, { token: lender.token })).body.error, errCode, `cancelLoan blocks ${col}`);
      assert.equal((await call('POST', `/v1/loans/requests/${cReq.body.id}/cancel`, { token: cleanB.token })).body.error, errCode, `cancelLoanRequest blocks ${col}`);
      assert.equal((await call('POST', `/v1/loans/${activeLoan.body.id}/unsell`, { token: lender.token })).body.error, errCode, `unsellPaper blocks ${col}`);
      assert.equal((await call('POST', '/v1/loans/square', { token: defaulter.token })).body.error, errCode, `squareWanted blocks ${col}`);
      assert.equal((await call('POST', '/v1/loans/settle-debt', { token: defaulter.token, body: { amount: 100 } })).body.error, errCode, `settleWelsherDebt blocks ${col}`);
      await pool.query(`UPDATE characters SET ${col} = NULL WHERE id IN ($1,$2,$3)`, [lender.id, cleanB.id, defaulter.id]);
    }
    await checkInvariants('after D4-003, D4-005, D4-013, D4-020');
  }

  // ── D4-004, D4-006, D4-008, D4-014, D4-015, D4-019: Convoys & Goods Liquidity ──
  {
    const shipper = await mk('Convoy Shipper');
    const escort = await mk('Convoy Escort');
    const bandit = await mk('Convoy Bandit');
    const boss = await mk('Neon Boss');
    await setLevel(shipper.id, 30);
    await setLevel(boss.id, 20);
    await grantCash(shipper.id, 500_000);
    await grantCash(boss.id, 200_000);
    await grantAmmo(bandit.id, 200);
    await pool.query("UPDATE characters SET loc='docks', energy=200, muscle=100, speed=600 WHERE id=$1", [escort.id]);
    await pool.query("UPDATE characters SET loc='cathedral', energy=200, muscle=400, speed=400 WHERE id=$1", [bandit.id]);

    // D4-019: hospitalized blocked on openConvoy, loadConvoy, departConvoy, cancelConvoy
    assert.equal((await call('POST', '/v1/goods/buy', { token: shipper.token, body: { goodId: 'gin', qty: 10 } })).code, 200);
    await pool.query("UPDATE characters SET hosp_until = now() + interval '30 minutes' WHERE id=$1", [shipper.id]);
    assert.equal((await call('POST', '/v1/convoy', { token: shipper.token, body: { to: 'neon', goodId: 'gin', qty: 6 } })).body.error, 'hosp');
    await pool.query('UPDATE characters SET hosp_until = NULL WHERE id=$1', [shipper.id]);

    const openC = await call('POST', '/v1/convoy', { token: shipper.token, body: { to: 'neon', goodId: 'gin', qty: 6 } });
    assert.equal(openC.code, 200);
    await pool.query("UPDATE characters SET hosp_until = now() + interval '30 minutes' WHERE id=$1", [shipper.id]);
    assert.equal((await call('POST', '/v1/convoy/load', { token: shipper.token, body: { goodId: 'gin', qty: 2 } })).body.error, 'hosp');
    assert.equal((await call('POST', '/v1/convoy/depart', { token: shipper.token, body: { guards: 'heavy' } })).body.error, 'hosp');
    assert.equal((await call('POST', '/v1/convoy/cancel', { token: shipper.token })).body.error, 'hosp');
    await pool.query('UPDATE characters SET hosp_until = NULL WHERE id=$1', [shipper.id]);

    // D4-008: leadCarId is locked across market, loans, and convoys while active
    const leadCarId = await grantCar(shipper.id, 'vesper');
    const depC = await call('POST', '/v1/convoy/depart', { token: shipper.token, body: { guards: 'heavy', escortReward: 10_000, leadCarId } });
    assert.equal(depC.code, 200, JSON.stringify(depC.body));
    const cid = depC.body.id;

    assert.equal((await call('POST', '/v1/market', { token: shipper.token, body: { carId: leadCarId, minBid: 5000 } })).body.error, 'convoy_locked', 'D4-008: active leadCar blocked from Black Market');
    assert.equal((await call('POST', '/v1/loans/request', { token: shipper.token, body: { principal: 5000, rate: 0.1, hours: 24, carId: leadCarId } })).body.error, 'convoy_locked', 'D4-008: active leadCar blocked from loan request');

    // D4-004: claimConvoyEscort does NOT mutate convoys.guards (paid guards preserved, no phantom stacking)
    const guardsBeforeEscort = Number((await pool.query('SELECT guards FROM convoys WHERE id=$1', [cid])).rows[0].guards);
    const escRes = await call('POST', `/v1/convoy/${cid}/escort`, { token: escort.token });
    assert.equal(escRes.code, 200, JSON.stringify(escRes.body));
    assert(escRes.body.defBoost > 0, 'D4-004: defBoost reported on escort claim');
    const guardsAfterEscort = Number((await pool.query('SELECT guards FROM convoys WHERE id=$1', [cid])).rows[0].guards);
    assert.equal(guardsAfterEscort, guardsBeforeEscort, 'D4-004: convoys.guards immutable on escort claim');

    // D4-015: remote ambush from cathedral blocked with 'district'; ambush from origin/destination succeeds
    assert.equal((await call('POST', `/v1/convoy/${cid}/ambush`, { token: bandit.token })).body.error, 'district', 'D4-015: remote ambush from unrelated district blocked');

    // D4-006: destination gang customs toll cannot be evaded by zero-cash parking
    const gNeon = await call('POST', '/v1/gangs', { token: boss.token, body: { name: 'Neon Customs', tag: 'NCS' } });
    assert.equal(gNeon.code, 200);
    await pool.query("UPDATE districts SET holder_gang=$1 WHERE id='neon'", [gNeon.body.gangId]);
    await pool.query("UPDATE convoys SET arrives_at = now() - interval '1 minute' WHERE id=$1", [cid]);
    await pool.query("UPDATE characters SET loc='neon' WHERE id=$1", [shipper.id]);

    // Temporarily move shipper cash to cleared bank=0, cash=0 (simulating escrow parking into a 0%-fee offer)
    const shipperSavedCash = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [shipper.id])).rows[0].cash);
    await pool.query('UPDATE characters SET cash=0, bank=0 WHERE id=$1', [shipper.id]);
    const evadedCollect = await call('POST', `/v1/convoy/${cid}/collect`, { token: shipper.token });
    assert.equal(evadedCollect.code, 400, 'D4-006: collect refuses when unable to pay customs toll');
    assert.equal(evadedCollect.body.error, 'cash');
    assert(evadedCollect.body.requiredToll > 0);
    // Restore exact cash and collect cleanly
    await pool.query('UPDATE characters SET cash=$2 WHERE id=$1', [shipper.id, shipperSavedCash]);
    const paidCollect = await call('POST', `/v1/convoy/${cid}/collect`, { token: shipper.token });
    assert.equal(paidCollect.code, 200, JSON.stringify(paidCollect.body));
    const expectedToll = Math.floor(6 * goodPriceOf('gin', 'neon') * CONVOY.TOLL_BPS / 10000);
    assert.equal(paidCollect.body.toll, expectedToll, 'D4-006: full customs toll collected');

    // D4-008: after convoy collect completes, leadCarId unlocks and can be listed
    const listAfterCollect = await call('POST', '/v1/market', { token: shipper.token, body: { carId: leadCarId, minBid: 5000 } });
    assert.equal(listAfterCollect.code, 200, `D4-008: leadCar unlocks after collect: ${JSON.stringify(listAfterCollect.body)}`);
    assert.equal((await call('POST', `/v1/market/${listAfterCollect.body.id}/cancel`, { token: shipper.token })).code, 200);

    // D4-014: collectConvoy liquidity restock preserves human_bought <= bought so human slippage <= agent slippage
    const humanBuyer = await mk('Human Buyer');
    const agentBuyer = await mk('Agent Buyer', { agent: true });
    await grantCash(humanBuyer.id, 500_000);
    await grantCash(agentBuyer.id, 500_000);
    for (const asset of ['beater', 'muscle71', 'hearse', 'tourista', 'super', 'tanker']) {
      await pool.query('INSERT INTO character_assets (character_id, asset_id) VALUES ($1,$2)', [humanBuyer.id, asset]);
    }
    await pool.query("UPDATE characters SET loc='foundry' WHERE id IN ($1,$2)", [humanBuyer.id, agentBuyer.id]);
    assert.equal((await call('POST', '/v1/goods/buy', { token: humanBuyer.token, body: { goodId: 'gin', qty: 100 } })).code, 200);

    // Shipper sends 10 gin to foundry and collects -> liqCredit = 5
    await pool.query("UPDATE characters SET loc='docks' WHERE id=$1", [shipper.id]);
    await pool.query('DELETE FROM character_cargo WHERE character_id=$1', [shipper.id]);
    assert.equal((await call('POST', '/v1/goods/buy', { token: shipper.token, body: { goodId: 'gin', qty: 10 } })).code, 200);
    const openFoundry = await call('POST', '/v1/convoy', { token: shipper.token, body: { to: 'foundry', goodId: 'gin', qty: 10 } });
    assert.equal(openFoundry.code, 200);
    const depFoundry = await call('POST', '/v1/convoy/depart', { token: shipper.token, body: { guards: 'none' } });
    assert.equal(depFoundry.code, 200);
    await pool.query("UPDATE convoys SET arrives_at = now() - interval '1 minute' WHERE id=$1", [depFoundry.body.id]);
    await pool.query("UPDATE characters SET loc='foundry' WHERE id=$1", [shipper.id]);
    assert.equal((await call('POST', `/v1/convoy/${depFoundry.body.id}/collect`, { token: shipper.token })).code, 200);

    const liqRow = (await pool.query("SELECT bought, human_bought FROM goods_market_liquidity WHERE district='foundry' AND good_id='gin'")).rows[0];
    assert(Number(liqRow.human_bought) <= Number(liqRow.bought), `D4-014: human_bought (${liqRow.human_bought}) <= bought (${liqRow.bought})`);
    const agBuy = await call('POST', '/v1/goods/buy', { token: agentBuyer.token, body: { goodId: 'gin', qty: 2 } });
    const huBuy = await call('POST', '/v1/goods/buy', { token: humanBuyer.token, body: { goodId: 'gin', qty: 2 } });
    assert.equal(agBuy.code, 200);
    assert.equal(huBuy.code, 200);
    assert(huBuy.body.depthImpactBps <= agBuy.body.depthImpactBps, `D4-014: human depthImpactBps (${huBuy.body.depthImpactBps}) <= agent (${agBuy.body.depthImpactBps})`);
    await checkInvariants('after D4-004, D4-006, D4-008, D4-014, D4-015, D4-019');
  }

  // ── D4-007, D4-009, D4-010, D4-012, D4-016: Black Market, WG Market, GP/Race Car Locks, Pagination ──
  {
    const rookie = await mk('Market Rookie');
    const vet = await mk('Market Vet');
    await setLevel(vet.id, 35);
    await grantCash(rookie.id, 500_000);
    await grantCash(vet.id, 500_000);

    // D4-007: Level 1 cannot post WTB order for Level-30 bearer bonds or claim pre-seeded bearer order
    assert.equal((await call('POST', '/v1/market/order', { token: rookie.token, body: { goodId: 'bearer', qty: 1, price: 5000 } })).body.error, 'level', 'D4-007: postOrder enforces goodMinLevelOf');
    const seededOrderId = crypto.randomUUID();
    await pool.query(
      "INSERT INTO market_listings (id, seller_character, kind, good_id, qty, filled_qty, district, price, status, expires_at) VALUES ($1,$2,'order','bearer',0,1,'docks',5000,'live',now() + interval '1 hour')",
      [seededOrderId, rookie.id],
    );
    assert.equal((await call('POST', `/v1/market/${seededOrderId}/claim`, { token: rookie.token })).body.error, 'level', 'D4-007: claimOrder enforces goodMinLevelOf');
    await pool.query('DELETE FROM market_listings WHERE id=$1', [seededOrderId]);

    // D4-009: listing a race-flagged car atomically clears race_limit/pink_slip (preserving test/races.js:198),
    // and open Grand Prix cars cannot be listed or pledged
    const raceCar = await grantCar(vet.id, 'vesper');
    await pool.query('UPDATE cars SET race_limit=50000, pink_slip=true WHERE id=$1', [raceCar]);
    const listFlagged = await call('POST', '/v1/market', { token: vet.token, body: { carId: raceCar, minBid: 5000 } });
    assert.equal(listFlagged.code, 200, JSON.stringify(listFlagged.body));
    const clearedFlags = (await pool.query('SELECT race_limit, pink_slip FROM cars WHERE id=$1', [raceCar])).rows[0];
    assert.equal(clearedFlags.race_limit, null, 'D4-009: listing clears race_limit atomically');
    assert.equal(clearedFlags.pink_slip, false, 'D4-009: listing clears pink_slip atomically');
    assert.equal((await call('POST', `/v1/market/${listFlagged.body.id}/cancel`, { token: vet.token })).code, 200);

    const gpRes = await call('POST', '/v1/races/gp', { token: vet.token, body: { car: raceCar } });
    assert.equal(gpRes.code, 200, JSON.stringify(gpRes.body));
    assert.equal((await call('POST', '/v1/market', { token: vet.token, body: { carId: raceCar, minBid: 5000 } })).body.error, 'gp_locked', 'D4-009: open GP car blocked from Black Market');
    assert.equal((await call('POST', '/v1/loans/request', { token: vet.token, body: { principal: 5000, rate: 0.1, hours: 24, carId: raceCar } })).body.error, 'gp_locked', 'D4-009: open GP car blocked from loan request');
    const carLoanOffer = await call('POST', '/v1/loans', { token: rookie.token, body: { amount: 5000, rate: 0.1, hours: 24, collateral: 1000 } });
    assert.equal(carLoanOffer.code, 200);
    assert.equal((await call('POST', `/v1/loans/${carLoanOffer.body.id}/take`, { token: vet.token, body: { carId: raceCar } })).body.error, 'gp_locked', 'D4-009: open GP car blocked from takeLoan');
    await call('POST', `/v1/loans/${carLoanOffer.body.id}/cancel`, { token: rookie.token });

    // D4-010 & D4-016: Black Market & WG Market state gates (safe, witpro, hosp_self)
    await call('POST', '/v1/goods/buy', { token: vet.token, body: { goodId: 'gin', qty: 4 } });
    const liveListing = await call('POST', '/v1/market', { token: vet.token, body: { goodId: 'gin', qty: 2, price: 500 } });
    assert.equal(liveListing.code, 200);
    const liveOrder = await call('POST', '/v1/market/order', { token: vet.token, body: { goodId: 'gin', qty: 2, price: 500 } });
    assert.equal(liveOrder.code, 200);
    // WG material stock + listing + order
    await grantMaterial(pool, { scope: 'account', id: vet.accountId }, 'mat:wire', 20);
    const wgList = await call('POST', '/v1/market/wg/list', { token: vet.token, body: { templateId: 'mat:wire', qty: 5, price: 1000 } });
    assert.equal(wgList.code, 200, JSON.stringify(wgList.body));
    const wgOrder = await call('POST', '/v1/market/wg/order', { token: vet.token, body: { templateId: 'mat:wire', qty: 5, unitPrice: 100 } });
    assert.equal(wgOrder.code, 200, JSON.stringify(wgOrder.body));

    for (const [col, errCode] of [['safe_until', 'safe'], ['witpro_until', 'witpro'], ['hosp_until', 'hosp_self']]) {
      await pool.query(`UPDATE characters SET ${col} = now() + interval '1 hour' WHERE id IN ($1,$2)`, [vet.id, rookie.id]);
      // D4-016: Black Market
      assert.equal((await call('POST', '/v1/market', { token: vet.token, body: { goodId: 'gin', qty: 1, price: 500 } })).body.error, errCode, `listItem blocks ${col}`);
      assert.equal((await call('POST', `/v1/market/${liveListing.body.id}/buy`, { token: rookie.token, body: { qty: 1 } })).body.error, errCode, `buyListing blocks ${col}`);
      assert.equal((await call('POST', `/v1/market/${liveOrder.body.id}/fill`, { token: rookie.token, body: { qty: 1 } })).body.error, errCode, `fillOrder blocks ${col}`);
      assert.equal((await call('POST', `/v1/market/${liveOrder.body.id}/claim`, { token: vet.token })).body.error, errCode, `claimOrder blocks ${col}`);
      assert.equal((await call('POST', `/v1/market/${liveListing.body.id}/cancel`, { token: vet.token })).body.error, errCode, `cancelListing blocks ${col}`);
      // D4-010: WorldGraph Material Market
      assert.equal((await call('POST', '/v1/market/wg/list', { token: vet.token, body: { templateId: 'mat:wire', qty: 1, price: 500 } })).body.error, errCode, `listWgMaterial blocks ${col}`);
      assert.equal((await call('POST', `/v1/market/wg/${wgList.body.id}/buy`, { token: rookie.token, body: {} })).body.error, errCode, `buyWgMaterial blocks ${col}`);
      assert.equal((await call('POST', `/v1/market/wg/${wgList.body.id}/cancel`, { token: vet.token, body: {} })).body.error, errCode, `cancelWgMaterial blocks ${col}`);
      assert.equal((await call('POST', '/v1/market/wg/order', { token: vet.token, body: { templateId: 'mat:wire', qty: 1, unitPrice: 100 } })).body.error, errCode, `postWgMaterialOrder blocks ${col}`);
      assert.equal((await call('POST', `/v1/market/wg/orders/${wgOrder.body.id}/fill`, { token: rookie.token, body: { qty: 1 } })).body.error, errCode, `fillWgMaterialOrder blocks ${col}`);
      assert.equal((await call('POST', `/v1/market/wg/orders/${wgOrder.body.id}/cancel`, { token: vet.token, body: {} })).body.error, errCode, `cancelWgMaterialOrder blocks ${col}`);
      await pool.query(`UPDATE characters SET ${col} = NULL WHERE id IN ($1,$2)`, [vet.id, rookie.id]);
    }

    // D4-012: Extreme offset / limit values never crash with PG 22P02 500
    const mktHuge1 = await call('GET', '/v1/market?offset=1e30');
    assert.equal(mktHuge1.code, 200, JSON.stringify(mktHuge1.body));
    assert.equal(mktHuge1.body.pagination.offset, 1_000_000);
    const mktHuge2 = await call('GET', '/v1/market?limit=1e30&offset=999999999999999999999');
    assert.equal(mktHuge2.code, 200, JSON.stringify(mktHuge2.body));
    assert.equal(mktHuge2.body.pagination.limit, 500);
    assert.equal(mktHuge2.body.pagination.offset, 1_000_000);
    const wgHuge = await call('GET', '/v1/market/wg?offset=1e30', { token: vet.token });
    assert.equal(wgHuge.code, 200, JSON.stringify(wgHuge.body));
    await checkInvariants('after D4-007, D4-009, D4-010, D4-012, D4-016');
  }

  // ── D4-011: Escrowed Exchange (/v1/exchange/*) status gates + listing cap ──
  {
    const seller = await mk('Exchange Seller');
    const buyer = await mk('Exchange Buyer');
    await grantCash(buyer.id, 100_000);
    await grantAmmo(seller.id, 50);

    const first = await call('POST', '/v1/exchange/list', { token: seller.token, body: { kind: 'ammo', qty: 1, unitPrice: 50 } });
    assert.equal(first.code, 200, JSON.stringify(first.body));

    for (const [col, errCode] of [['jail_until', 'jailed'], ['safe_until', 'safe'], ['witpro_until', 'witpro'], ['hosp_until', 'hosp_self']]) {
      await pool.query(`UPDATE characters SET ${col} = now() + interval '1 hour' WHERE id IN ($1,$2)`, [seller.id, buyer.id]);
      assert.equal((await call('POST', '/v1/exchange/list', { token: seller.token, body: { kind: 'ammo', qty: 1, unitPrice: 50 } })).body.error, errCode, `exchange listItem blocks ${col}`);
      assert.equal((await call('POST', `/v1/exchange/${first.body.listingId}/buy`, { token: buyer.token })).body.error, errCode, `exchange buyListing blocks ${col}`);
      assert.equal((await call('DELETE', `/v1/exchange/${first.body.listingId}`, { token: seller.token })).body.error, errCode, `exchange cancelListing blocks ${col}`);
      await pool.query(`UPDATE characters SET ${col} = NULL WHERE id IN ($1,$2)`, [seller.id, buyer.id]);
    }

    // Active listing cap (10 max per character)
    for (let i = 1; i < 10; i++) {
      const r = await call('POST', '/v1/exchange/list', { token: seller.token, body: { kind: 'ammo', qty: 1, unitPrice: 50 } });
      assert.equal(r.code, 200, `listing #${i + 1} allowed: ${JSON.stringify(r.body)}`);
    }
    const overCap = await call('POST', '/v1/exchange/list', { token: seller.token, body: { kind: 'ammo', qty: 1, unitPrice: 50 } });
    assert.equal(overCap.code, 400);
    assert.equal(overCap.body.error, 'max_listings', 'D4-011: 11th concurrent exchange listing blocked');
    await checkInvariants('after D4-011');
  }

  // ── D4-024: Window redeem status gates + 6-decimal daily cap persistence ──
  {
    const redeemer = await mk('Window Redeemer');
    await grantOmr(redeemer.accountId, redeemer.id, 100);
    await pool.query('UPDATE exchange_pool SET balance = balance + 100000, lifetime_funded = lifetime_funded + 100000 WHERE id=1');

    for (const [col, errCode] of [['jail_until', 'jailed'], ['safe_until', 'safe'], ['witpro_until', 'witpro'], ['hosp_until', 'hosp_self']]) {
      await pool.query(`UPDATE characters SET ${col} = now() + interval '1 hour' WHERE id=$1`, [redeemer.id]);
      assert.equal((await call('POST', '/v1/window/redeem', { token: redeemer.token, body: { amount: '6.004' } })).body.error, errCode, `D4-024: window redeem blocks ${col}`);
      await pool.query(`UPDATE characters SET ${col} = NULL WHERE id=$1`, [redeemer.id]);
    }

    const r = await call('POST', '/v1/window/redeem', { token: redeemer.token, body: { amount: '6.004' } });
    assert.equal(r.code, 200, JSON.stringify(r.body));
    const used = Number((await pool.query('SELECT exchange_used FROM account_persistent WHERE account_id=$1', [redeemer.accountId])).rows[0].exchange_used);
    assert.equal(used, 6.004, `D4-024: exchange_used retains full sub-cent 6dp precision (got ${used})`);
    await checkInvariants('after D4-024');
  }

  console.log('✅ test/audit-fix-g4.js — all 22 in-ownership G4 audit fixes verified + §10.4 zero-drift ledger invariants clean');
} finally {
  await app.close();
}
