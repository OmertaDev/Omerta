// Round 2 Audit Fixer F6A Regression Suite
// Covers all 23 F6A verified findings + Wave 1 handoffs (F3/F4/F5) + §10.4 zero-drift ledger invariants.
process.env.MOD_KEY = 'r2-f6a-mod-key';
process.env.RATE_LIMIT = 'off';
process.env.SEARCH_MS = '10';
process.env.SHOOT_CD_MS = '10';
process.env.CONVOY_MS = '600000';
process.env.VOUCHER_SIGNER_PK = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
process.env.VOUCHER_CLAIM_ADDRESS = '0x1111111111111111111111111111111111111111';
process.env.CHAIN_ID = '4663';

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { buildServer } from './server-fixture.js';
import { runLedgerInvariants, validateInvariantCheckpoint } from '../src/invariants.ts';
import { activeCashAuctionPerksOf, sweepCashAuctions } from '../src/auction.ts';
import { replenishGoodsLiquidity } from '../src/goodsmarket.ts';
import { garnishWelsherDebt } from '../src/loans.ts';
import { recordSyndicateTributeFromTax } from '../src/syndicate.ts';
import { retireElder, runEstate } from '../src/social/estate.ts';
import { withCharacter, loadOwned, ledger, notify } from '../src/game.ts';
import { grantMaterial } from '../src/items.ts';
import { PACING, CASH_AUCTION, cashAuctionCycleOf, cashAuctionLotOf } from '../src/rules.ts';

const app = await buildServer();
const pool = app.pool;

const lvlRespect = (lvl) => PACING.LEVEL_DIVISOR * lvl * lvl;

async function req(method, url, token = null, body = null, headers = {}) {
  const h = { ...headers };
  if (token) h.authorization = `Bearer ${token}`;
  if (body !== null) h['content-type'] = 'application/json';
  const res = await app.inject({
    method,
    url,
    headers: h,
    payload: body !== null ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try { json = res.json(); } catch { json = null; }
  return { status: res.statusCode, json };
}

async function grantCash(charId, amount) {
  await pool.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [charId, amount]);
  await pool.query(
    `INSERT INTO transactions (id, character_id, currency, amount, reason)
     VALUES ($1,$2,'cash',$3,'crime:test')`,
    [crypto.randomUUID(), charId, amount],
  );
}

async function grantOmr(accountId, amount, aged = true) {
  await pool.query('UPDATE account_persistent SET omr = omr + $2 WHERE account_id=$1', [accountId, amount]);
  const txId = crypto.randomUUID();
  await pool.query(
    `INSERT INTO transactions (id, account_id, character_id, currency, amount, reason, at)
     VALUES ($1,$2,NULL,'omr',$3,'mission:test',$4)`,
    [txId, accountId, amount, aged ? new Date(0) : new Date()],
  );
}

async function grantAmmo(charId, amount) {
  await pool.query('UPDATE characters SET ammo = ammo + $2 WHERE id=$1', [charId, amount]);
  await pool.query(
    `INSERT INTO transactions (id, character_id, currency, amount, reason)
     VALUES ($1,$2,'ammo',$3,'ammo:buy')`,
    [crypto.randomUUID(), charId, amount],
  );
}

async function grantCar(charId, modelId = 'conductor') {
  const id = crypto.randomUUID();
  await pool.query("INSERT INTO cars (id, character_id, model_id, trim_id, dmg) VALUES ($1,$2,$3,'stock',0)", [id, charId, modelId]);
  await pool.query("INSERT INTO rng_audit (id, character_id, action, roll, outcome) VALUES ($1,$2,'gta',0.1,'success')", [crypto.randomUUID(), charId]);
  return id;
}

async function mkPlayer(name, { lvl = 1, cash = 0, omr = 0, loc = 'docks', agent = false, minted = false } = {}) {
  let token;
  if (agent) {
    const secret = crypto.randomBytes(32).toString('base64url');
    const auth = await req('POST', '/v1/auth/agent', null, { bootstrapSecret: secret });
    assert.equal(auth.status, 200, JSON.stringify(auth.json));
    token = auth.json.token;
    await req('POST', '/v1/auth/guest/bootstrap/ack', token, {});
  } else {
    const auth = await req('POST', '/v1/auth/guest');
    assert.equal(auth.status, 200);
    token = auth.json.token;
  }
  const cr = await req('POST', '/v1/character', token, { name });
  assert.equal(cr.status, 200, JSON.stringify(cr.json));
  const me = (await req('GET', '/v1/me', token)).json.character;
  const accountId = (await pool.query('SELECT account_id FROM characters WHERE id=$1', [me.id])).rows[0].account_id;
  if (lvl > 1 || loc !== 'docks') {
    await pool.query('UPDATE characters SET respect=$2, loc=$3 WHERE id=$1', [me.id, lvlRespect(lvl), loc]);
  }
  if (cash > 0) await grantCash(me.id, cash);
  if (omr > 0) await grantOmr(accountId, omr, true);
  if (minted) {
    const wallet = '0x' + crypto.randomBytes(20).toString('hex');
    await pool.query('UPDATE account_persistent SET minted=true, wallet_address=$2 WHERE account_id=$1', [accountId, wallet]);
    await pool.query('UPDATE characters SET minted=true WHERE id=$1', [me.id]);
  }
  return { token, id: me.id, accountId, name };
}

async function assertInvariantsClean(label) {
  const inv = await runLedgerInvariants(pool, { alert: false });
  const failed = inv.checks.filter((c) => !c.ok);
  assert.deepEqual(failed, [], `${label}: §10.4 invariants failed:\n${JSON.stringify(failed, null, 2)}`);
  return inv;
}

try {
  // ── 1. R2-H1-001 & R2-H1-002: Cash Auction Elder Retirement Tax, Heir Self-Outbid Drift & Violent Death Shelter ──
  {
    const elder = await mkPlayer('CashAuc Elder', { lvl: 45, cash: 10_000_000 });
    const ally = await mkPlayer('CashAuc Ally', { lvl: 35, cash: 25_000_000 });

    const b0 = await req('GET', '/v1/auction/cash', elder.token);
    assert.equal(b0.status, 200);
    const minBid = Math.max(b0.json.lot.minNext, 10_000_000);
    // Spend all $10,000,500 pocket cash into cash_auctions bid (leave $500 starter cash)
    const bid1 = await req('POST', '/v1/auction/cash/bid', elder.token, { amount: minBid });
    assert.equal(bid1.status, 200, JSON.stringify(bid1.json));
    const pocketBeforeRetire = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [elder.id])).rows[0].cash);
    assert.equal(pocketBeforeRetire, 500, 'all $10M parked in cash_auctions');

    // Retire Elder: cash_auctions lead MUST be cleared & refunded BEFORE 33-35% Elder estate tax
    const ret = await req('POST', '/v1/dynasty/retire', elder.token, { heirName: 'CashAuc Heir' });
    assert.equal(ret.status, 200, JSON.stringify(ret.json));
    assert.ok(ret.json.estateTax >= 3_000_000, `Elder estate tax must tax refunded cash_auctions bid (got ${ret.json.estateTax})`);
    const lotAfterRetire = (await pool.query('SELECT current_bid, bidder_character FROM cash_auctions WHERE lot_id=$1', [b0.json.lot.lotId])).rows[0];
    assert.equal(Number(lotAfterRetire.current_bid), 0, 'cash_auctions bid cleared on Elder retirement');
    assert.equal(lotAfterRetire.bidder_character, null, 'dead Elder no longer leads live cash_auctions lot');

    // Gen-2 Heir bids on the same lot -> zero §10.4 character cash drift
    const heirBid = await req('POST', '/v1/auction/cash/bid', elder.token, { amount: b0.json.lot.minBid });
    assert.equal(heirBid.status, 200, JSON.stringify(heirBid.json));
    await assertInvariantsClean('after R2-H1-001/002 Elder retirement & heir bid');

    // Violent death sheltering test: Victim bids $15M -> killed -> killer loots share & remainder wiped (NOT redirected to heir!)
    const victim = await mkPlayer('CashAuc Victim', { lvl: 30, cash: 15_000_000 });
    const killer = await mkPlayer('CashAuc Killer', { lvl: 35, cash: 500_000 });
    const vBidAmt = Math.max(heirBid.json.minNext, 15_000_000);
    const vBid = await req('POST', '/v1/auction/cash/bid', victim.token, { amount: vBidAmt });
    assert.equal(vBid.status, 200, JSON.stringify(vBid.json));

    await pool.query("UPDATE characters SET loc='docks', energy=100, muscle=220, cunning=220, speed=220, gun='chorusline', shoot_cd_until=NULL WHERE id=$1", [killer.id]);
    await pool.query("INSERT INTO character_guns (character_id, gun_id) VALUES ($1,'chorusline') ON CONFLICT DO NOTHING", [killer.id]);
    await grantAmmo(killer.id, 5000);
    await pool.query("INSERT INTO searches (hunter, target, started_at) VALUES ($1,$2,now() - interval '5 hours')", [killer.id, victim.id]);
    const killerCashBefore = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [killer.id])).rows[0].cash);

    const fire = await req('POST', `/v1/streets/${victim.id}/fire`, killer.token, { rounds: 4000 });
    assert.equal(fire.status, 200, JSON.stringify(fire.json));
    assert.equal(fire.json.kill, true, 'victim killed');
    const killerCashAfter = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [killer.id])).rows[0].cash);
    assert.ok(killerCashAfter > killerCashBefore + 1_000_000, `killer must loot share of victim cash_auctions bid (delta=${killerCashAfter - killerCashBefore})`);

    const vHeir = (await req('GET', '/v1/me', victim.token)).json.character;
    const vHeirCashBeforeAlly = Number(vHeir.cash);
    assert.ok(vHeirCashBeforeAlly < 1_000_000, `violent death victim heir must not keep $15M sheltered cash (got ${vHeirCashBeforeAlly})`);

    // Ally bids on the lot -> heir must NOT receive any outbid refund!
    const allyBid = await req('POST', '/v1/auction/cash/bid', ally.token, { amount: b0.json.lot.minBid });
    assert.equal(allyBid.status, 200, JSON.stringify(allyBid.json));
    const vHeirCashAfterAlly = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [vHeir.id])).rows[0].cash);
    assert.equal(vHeirCashAfterAlly, vHeirCashBeforeAlly, 'ally outbid must deliver $0 to dead victim heir');

    // Defense-in-depth R2-H1-001: even if a legacy dead bidder_character sat on cash_auctions, same-account Gen-2 bidding causes 0 drift and never redirects cash!
    await pool.query('UPDATE characters SET cash = cash - 2000000 WHERE id=$1', [ally.id]);
    await pool.query("INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1,$2,'cash',-2000000,'cash_auction:bid')", [crypto.randomUUID(), ally.id]);
    // Settle current lot first so escrow is clean, then test dead bidder burn
    const curSpec = cashAuctionLotOf();
    const prevBid = Number((await pool.query('SELECT current_bid FROM cash_auctions WHERE lot_id=$1', [curSpec.lotId])).rows[0].current_bid);
    // Undo our mock tx above before setting up a balanced dead-bidder scenario
    await pool.query('UPDATE characters SET cash = cash + 2000000 WHERE id=$1', [ally.id]);
    await pool.query("INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1,$2,'cash',2000000,'cash_auction:refund')", [crypto.randomUUID(), ally.id]);
    // Mark ally dead directly via SQL (bypassing runEstate) to simulate a pre-fix legacy dead bidder row
    await pool.query('UPDATE characters SET alive=false WHERE id=$1', [ally.id]);
    const allyHeirId = crypto.randomUUID();
    await pool.query(
      "INSERT INTO characters (id, account_id, name, generation, season, cash, alive) VALUES ($1,$2,'Ally Legacy Heir',2,0,10000000,true)",
      [allyHeirId, ally.accountId],
    );
    await pool.query("INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1,$2,'cash',9999500,'crime:test')", [crypto.randomUUID(), allyHeirId]);
    const legacyOutbidAmt = Math.ceil(prevBid * (1 + CASH_AUCTION.MIN_RAISE_BPS / 10000));
    const heirSelfBid = await req('POST', '/v1/auction/cash/bid', ally.token, { amount: legacyOutbidAmt });
    assert.equal(heirSelfBid.status, 200, JSON.stringify(heirSelfBid.json));
    const allyHeirCash = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [allyHeirId])).rows[0].cash);
    assert.equal(allyHeirCash, 10_000_000 - legacyOutbidAmt, 'dead ancestor bid burned, NEVER redirected into Gen-2 heir');
    await assertInvariantsClean('after R2-H1-001 legacy dead-bidder defense-in-depth');
    console.log('✓ 1. R2-H1-001 & R2-H1-002: cash_auctions Elder tax, violent death loot/wipe, zero drift');
  }

  // ── 2. R2-H1-003, R2-H1-004 & R2-H4-002: Cash Auction Perks, Banned Exclusion, Deferred Relic & Lock Order ──
  {
    // Test activeCashAuctionPerksOf helper across all 3 gameplay perks
    const perkTester = await mkPlayer('Perk Tester', { lvl: 25, cash: 5_000_000 });
    const exp = new Date(Date.now() + 7 * 86400 * 1000);
    await pool.query(
      `INSERT INTO cash_auction_perks (account_id, perk_id, label, lot_id, expires_at)
       VALUES ($1,'district_tax_charter','Charter','lot1',$2),
              ($1,'armored_convoy_permit','Permit','lot2',$2),
              ($1,'city_hall_proclamation','Proc','lot3',$2)`,
      [perkTester.accountId, exp],
    );
    const perks = await activeCashAuctionPerksOf(pool, perkTester.accountId);
    assert.equal(perks.districtTaxCharter, true);
    assert.equal(perks.crimeTakeMult, 1.05);
    assert.equal(perks.crimeRespectMult, 1.05);
    assert.equal(perks.armoredConvoyPermit, true);
    assert.equal(perks.convoyTimeMult, 0.80);
    assert.equal(perks.cityHallProclamation, true);
    assert.equal(perks.prestigeMult, 1.10);
    assert.equal(perks.hotLootLuckMult, 1.15);

    // Verify armored_convoy_permit trims convoy clock by 20% and logs armored_permit on ambush
    const plainHauler = await mkPlayer('Plain Hauler', { lvl: 20, cash: 500_000, loc: 'docks' });
    await req('POST', '/v1/goods/buy', plainHauler.token, { goodId: 'gin', qty: 10 });
    await req('POST', '/v1/convoy', plainHauler.token, { to: 'neon', goodId: 'gin', qty: 10 });
    const depPlain = await req('POST', '/v1/convoy/depart', plainHauler.token, { guards: 'none', insure: false });
    assert.equal(depPlain.status, 200);

    await req('POST', '/v1/goods/buy', perkTester.token, { goodId: 'gin', qty: 10 });
    await req('POST', '/v1/convoy', perkTester.token, { to: 'neon', goodId: 'gin', qty: 10 });
    const depPermit = await req('POST', '/v1/convoy/depart', perkTester.token, { guards: 'none', insure: false });
    assert.equal(depPermit.status, 200);
    assert.ok(
      depPermit.json.arrivesSeconds < depPlain.json.arrivesSeconds * 0.85,
      `armored_convoy_permit must trim convoy clock by ~20% (plain=${depPlain.json.arrivesSeconds}s, permit=${depPermit.json.arrivesSeconds}s)`,
    );
    const raider = await mkPlayer('Permit Raider', { lvl: 20, cash: 100_000, loc: 'docks' });
    await pool.query('UPDATE characters SET energy=100, muscle=40, speed=40 WHERE id=$1', [raider.id]);
    await grantAmmo(raider.id, 50);
    await req('POST', `/v1/convoy/${depPermit.json.id}/ambush`, raider.token, {});
    const permitLog = (await pool.query("SELECT outcome FROM rng_audit WHERE action=$1", [`convoy:ambush:${depPermit.json.id}`])).rows[0];
    assert.ok(String(permitLog?.outcome || '').includes('armored_permit'), `armored_permit must apply on ambush (${permitLog?.outcome})`);

    // R2-H1-004 Part A: Banned winner gets 0 prestige, 0 perks, and excluded from recentWinners
    const bannedWin = await mkPlayer('Banned HighRoller', { lvl: 35, cash: 3_000_000 });
    const banCycle = cashAuctionCycleOf() + 50;
    const banLotId = `cash:${banCycle}:district_tax_charter`;
    await pool.query('UPDATE characters SET cash = cash - 2000000 WHERE id=$1', [bannedWin.id]);
    await pool.query("INSERT INTO transactions (id, character_id, currency, amount, reason, counterparty) VALUES ($1,$2,'cash',-2000000,'cash_auction:bid',$3)", [crypto.randomUUID(), bannedWin.id, banLotId]);
    await pool.query(
      `INSERT INTO cash_auctions (lot_id, cycle_id, perk_id, title, blurb, min_bid, current_bid, bidder_account, bidder_character, bidder_name, status, closes_at)
       VALUES ($1,$2,'district_tax_charter','7-Day Charter','Test',1500000,2000000,$3,$4,$5,'live',now() - interval '1 minute')`,
      [banLotId, banCycle, bannedWin.accountId, bannedWin.id, bannedWin.name],
    );
    await pool.query("UPDATE accounts SET status='banned' WHERE id=$1", [bannedWin.accountId]);
    const swBan = await sweepCashAuctions(pool, { forceCycleId: banCycle });
    assert.equal(swBan.settled, 1);
    const banPrestige = Number((await pool.query('SELECT prestige FROM account_persistent WHERE account_id=$1', [bannedWin.accountId])).rows[0].prestige);
    assert.equal(banPrestige, 0, 'banned account must not receive +50 prestige');
    const banPerks = (await pool.query('SELECT 1 FROM cash_auction_perks WHERE account_id=$1', [bannedWin.accountId])).rows;
    assert.equal(banPerks.length, 0, 'banned account must not receive cash_auction_perks');
    const boardCheck = await req('GET', '/v1/auction/cash', perkTester.token);
    assert.ok(!boardCheck.json.recentWinners.some((w) => w.lotId === banLotId), 'banned account omitted from recentWinners');

    // R2-H1-004 Part B: Dead winner on immortal_relic_crate defers relic claim instead of silently dropping it
    const deadRelicWin = await mkPlayer('Dead Relic Winner', { lvl: 35, cash: 3_000_000 });
    const relicCycle = cashAuctionCycleOf() + 51;
    const relicLotId = `cash:${relicCycle}:immortal_relic_crate`;
    await pool.query('UPDATE characters SET cash = cash - 2500000 WHERE id=$1', [deadRelicWin.id]);
    await pool.query("INSERT INTO transactions (id, character_id, currency, amount, reason, counterparty) VALUES ($1,$2,'cash',-2500000,'cash_auction:bid',$3)", [crypto.randomUUID(), deadRelicWin.id, relicLotId]);
    await pool.query(
      `INSERT INTO cash_auctions (lot_id, cycle_id, perk_id, title, blurb, min_bid, current_bid, bidder_account, bidder_character, bidder_name, status, closes_at)
       VALUES ($1,$2,'immortal_relic_crate','Black-Ledger Relic Drop','Test',2000000,2500000,$3,$4,$5,'live',now() - interval '1 minute')`,
      [relicLotId, relicCycle, deadRelicWin.accountId, deadRelicWin.id, deadRelicWin.name],
    );
    await pool.query('UPDATE characters SET alive=false WHERE id=$1', [deadRelicWin.id]);

    // R2-H4-002: Verify sweepCashAuctions acquires account_persistent FOR UPDATE BEFORE cash_auctions FOR UPDATE
    const lockTrace = [];
    const origConnect = pool.connect.bind(pool);
    pool.connect = async (...args) => {
      const c = await origConnect(...args);
      const origQ = c.query.bind(c);
      c.query = async (sql, params) => {
        if (typeof sql === 'string' && sql.includes('FOR UPDATE')) lockTrace.push(sql.replace(/\s+/g, ' ').trim());
        return origQ(sql, params);
      };
      return c;
    };
    let swRelic;
    try {
      swRelic = await sweepCashAuctions(pool, { forceCycleId: relicCycle });
    } finally {
      pool.connect = origConnect;
    }
    const idxAcctLock = lockTrace.findIndex((s) => s.includes('FROM account_persistent') && s.includes('FOR UPDATE'));
    const idxAucLock = lockTrace.findIndex((s) => s.includes('FROM cash_auctions') && s.includes('FOR UPDATE'));
    assert.ok(idxAcctLock >= 0 && idxAucLock > idxAcctLock, `R2-H4-002: account_persistent FOR UPDATE must precede cash_auctions FOR UPDATE (trace=${JSON.stringify(lockTrace)})`);
    assert.equal(swRelic.deferredRelics, 1, 'R2-H1-004: dead winner relic crate deferred cleanly');

    // Bring living character back and claim deferred relic crate via POST /v1/auction/cash/claim-relic
    await pool.query('UPDATE characters SET alive=true WHERE id=$1', [deadRelicWin.id]);
    const boardRelic = await req('GET', '/v1/auction/cash', deadRelicWin.token);
    assert.equal(boardRelic.json.pendingRelicCrates, 1);
    const claimed = await req('POST', '/v1/auction/cash/claim-relic', deadRelicWin.token, {});
    assert.equal(claimed.status, 200, JSON.stringify(claimed.json));
    assert.equal(claimed.json.claimed, 1, 'deferred immortal_relic_crate delivered on claim');
    const hlRows = (await pool.query("SELECT * FROM character_hot_loot WHERE character_id=$1 AND source='cash_auction'", [deadRelicWin.id])).rows;
    assert.equal(hlRows.length, 1, 'Epic+ Hot Loot relic present in character_hot_loot');
    await assertInvariantsClean('after R2-H1-003/004/R2-H4-002');
    console.log('✓ 2. R2-H1-003, R2-H1-004, R2-H4-002: perks wired, banned excluded, deferred relic claimed, canonical lock order');
  }

  // ── 3. R2-H1-021: replenishGoodsLiquidity Canonical ORDER BY good_id ASC FOR UPDATE ──
  {
    const sqlLog = [];
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const origQ = client.query.bind(client);
      client.query = async (sql, params) => {
        if (typeof sql === 'string') sqlLog.push(sql.replace(/\s+/g, ' ').trim());
        return origQ(sql, params);
      };
      await replenishGoodsLiquidity(client, 'docks', 5);
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
    const lockQ = sqlLog.find((s) => s.includes('FROM goods_market_liquidity') && s.includes('FOR UPDATE'));
    assert.ok(lockQ && lockQ.includes('ORDER BY good_id ASC') && !lockQ.includes('bought DESC'), `R2-H1-021: canonical ORDER BY good_id ASC required (got: ${lockQ})`);
    console.log('✓ 3. R2-H1-021: replenishGoodsLiquidity locks goods_market_liquidity in canonical good_id ASC order');
  }

  // ── 4. R2-H2-002 & R2-H2-003: Car Conservation Checkpoint Validation + IEEE-754 >$4.95B Precision ──
  {
    const whale = await mkPlayer('BigInt Whale', { lvl: 20 });
    const hugeAmt = 100_000_000_777; // >$100B (previously triggered -0.000015 false drift in evalTxWhere!)
    await grantCash(whale.id, hugeAmt);
    const invHuge = await assertInvariantsClean('R2-H2-003: >$100B exact integer ledger precision');
    const charCashCheck = invHuge.checks.find((c) => c.name === 'character cash');
    assert.equal(charCashCheck.drift, 0, 'exact 0 drift at >$100B');

    const badCp = await validateInvariantCheckpoint(pool, 'car conservation', 75, { force: false, reason: 'bad offset' });
    assert.equal(badCp.ok, false, 'R2-H2-002: mismatched baselineDrift rejected without force');
    const okCp = await validateInvariantCheckpoint(pool, 'car conservation', 0, { force: false, reason: 'verified zero' });
    assert.equal(okCp.ok, true, 'R2-H2-002: matching rawDrift accepted and audited');
    const auditRow = (await pool.query("SELECT 1 FROM telemetry WHERE event='invariant_checkpoint_audit'")).rows[0];
    assert.ok(auditRow, 'R2-H2-002: checkpoint validation logs audit telemetry');
    console.log('✓ 4. R2-H2-002 & R2-H2-003: >$100B exact BigInt ledger precision + checkpoint validation');
  }

  // ── 5. R2-H2-004, R2-H3-003, R2-H3-006, R2-H3-007: OMR Queued Withdraw, Staked Elder Tax (vs Violent Carve-Out), Consignment Expiry, Solo-Gang Retire ──
  {
    // R2-H2-004 Part A: Queued $OMR withdraw voucher refunded BEFORE violent death:duty
    await pool.query('UPDATE chain_reserve SET funded_omr=0 WHERE id=1');
    const qVictim = await mkPlayer('Queued OMR Victim', { lvl: 25, omr: 1000, minted: true });
    const wRes = await req('POST', '/v1/withdraw', qVictim.token, { amount: 1000 });
    assert.equal(wRes.status, 200, JSON.stringify(wRes.json));
    assert.equal(wRes.json.status, 'queued');
    const voucherId = wRes.json.id;
    assert.equal(Number((await pool.query('SELECT omr FROM account_persistent WHERE account_id=$1', [qVictim.accountId])).rows[0].omr), 0);
    const killQ = await req('POST', '/v1/mod/kill', null, { characterId: qVictim.id }, { 'x-mod-key': 'r2-f6a-mod-key' });
    assert.equal(killQ.status, 200);
    // 980 queued refunded before 25% death duty -> 245 burned -> 735 left
    const omrAfterKillQ = Number((await pool.query('SELECT omr FROM account_persistent WHERE account_id=$1', [qVictim.accountId])).rows[0].omr);
    assert.equal(omrAfterKillQ, 735, `R2-H2-004: queued 980 OMR must pay 25% death:duty (expected 735, got ${omrAfterKillQ})`);
    const cancelAfterKill = await req('POST', `/v1/withdraw/${voucherId}/cancel`, qVictim.token, {});
    assert.equal(cancelAfterKill.status, 400);
    assert.equal(cancelAfterKill.json.error, 'not_queued', 'cancelled voucher cannot be double-refunded');

    // R2-H2-004 Part B: retireElder blocks pending queued OMR voucher
    const qElder = await mkPlayer('Queued Elder', { lvl: 45, omr: 1000, minted: true });
    const wElder = await req('POST', '/v1/withdraw', qElder.token, { amount: 500 });
    assert.equal(wElder.status, 200);
    assert.equal(wElder.json.status, 'queued');
    const badRetQ = await req('POST', '/v1/dynasty/retire', qElder.token, {});
    assert.equal(badRetQ.status, 400);
    assert.equal(badRetQ.json.error, 'pending_withdraw', 'R2-H2-004: retireElder blocks pending queued OMR voucher');

    // R2-H3-003 Part A: Voluntary Elder retirement taxes acct.staked at 10%
    const stElder = await mkPlayer('Staked Elder', { lvl: 45, omr: 10_000 });
    const stRes = await req('POST', '/v1/stake', stElder.token, { amount: 10_000 });
    assert.equal(stRes.status, 200, JSON.stringify(stRes.json));
    const stRet = await req('POST', '/v1/dynasty/retire', stElder.token, { heirName: 'Staked Heir' });
    assert.equal(stRet.status, 200, JSON.stringify(stRet.json));
    assert.equal(stRet.json.retireOmrDuty, 1000, 'R2-H3-003: Elder retirement must levy 10% tribute on staked OMR');
    const stAfter = (await pool.query('SELECT omr, staked FROM account_persistent WHERE account_id=$1', [stElder.accountId])).rows[0];
    assert.equal(Number(stAfter.staked), 9000, 'R2-H3-003: staked persisted as 9000 after 10% retirement tribute');

    // R2-H3-003 Part B (CRITICAL CARVE-OUT): Violent/non-looted death does NOT tax acct.staked
    const stVictim = await mkPlayer('Staked Violent Victim', { lvl: 25, omr: 10_000 });
    assert.equal((await req('POST', '/v1/stake', stVictim.token, { amount: 10_000 })).status, 200);
    assert.equal((await req('POST', '/v1/mod/kill', null, { characterId: stVictim.id }, { 'x-mod-key': 'r2-f6a-mod-key' })).status, 200);
    const stVicAfter = Number((await pool.query('SELECT staked FROM account_persistent WHERE account_id=$1', [stVictim.accountId])).rows[0].staked);
    assert.equal(stVicAfter, 10_000, 'R2-H3-003 carve-out: violent/non-looted death preserves staked OMR exemption');

    // R2-H3-006: Expired-before-sweep below-reserve consignment refunded BEFORE Elder retirement tribute
    const consSeller = await mkPlayer('Consign Seller', { lvl: 20, omr: 100 });
    const consElder = await mkPlayer('Consign Elder', { lvl: 45, omr: 10_000 });
    const cid = crypto.randomUUID();
    const trophyLot = `r2-trophy-${cid.slice(0, 8)}`;
    await pool.query("INSERT INTO auction_wins (account_id, lot_id, archetype, name, serial, price, listed) VALUES ($1,$2,'art','Relic','#1',100,true)", [consSeller.accountId, trophyLot]);
    await pool.query(
      `INSERT INTO auction_consignments (id, seller_account, trophy_lot_id, archetype, name, serial, reserve, current_bid, bidder, status, closes_at)
       VALUES ($1,$2,$3,'art','Relic','#1',20000,10000,$4,'live',now() - interval '5 seconds')`,
      [cid, consSeller.accountId, trophyLot, consElder.accountId],
    );
    await pool.query('UPDATE account_persistent SET omr = omr - 10000 WHERE account_id=$1', [consElder.accountId]);
    await pool.query("INSERT INTO transactions (id, account_id, currency, amount, reason) VALUES ($1,$2,'omr',-10000,'auction:bid')", [crypto.randomUUID(), consElder.accountId]);
    const consRet = await req('POST', '/v1/dynasty/retire', consElder.token, { heirName: 'Consign Heir' });
    assert.equal(consRet.status, 200, JSON.stringify(consRet.json));
    assert.equal(consRet.json.retireOmrDuty, 1000, 'R2-H3-006: expired unswept below-reserve consignment bid taxed at 10%');
    const cancelCons = await req('POST', `/v1/auction/consign/${cid}/cancel`, consSeller.token, {});
    assert.equal(cancelCons.status, 200);
    assert.equal(cancelCons.json.refundedBid || 0, 0, 'cancelled expired consignment refunds 0 (already cleared at retire)');

    // R2-H3-007: Solo-gang voluntary Elder retirement burns 10% omr_reserve & burns ammo_bank
    const soloElder = await mkPlayer('SoloGang Elder', { lvl: 45, cash: 500_000, omr: 10_000 });
    await grantAmmo(soloElder.id, 5000);
    const fg = await req('POST', '/v1/gangs', soloElder.token, { name: 'Solo Retire Vault', tag: 'SRV' });
    assert.equal(fg.status, 200, JSON.stringify(fg.json));
    const gid = fg.json.gangId;
    assert.equal((await req('POST', '/v1/gangs/tribute/omr', soloElder.token, { amount: 10_000 })).status, 200);
    assert.equal((await req('POST', '/v1/syndicate/will', soloElder.token, { kind: 'trust' })).status, 200);
    // Deposit 5000 ammo into gang ammo_bank cleanly via ledger
    await pool.query('UPDATE characters SET ammo = ammo - 5000 WHERE id=$1', [soloElder.id]);
    await pool.query('UPDATE gangs SET ammo_bank = ammo_bank + 5000 WHERE id=$1', [gid]);
    await pool.query("INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1,$2,'ammo',-5000,'family:armory')", [crypto.randomUUID(), soloElder.id]);
    await pool.query("INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1,NULL,'ammo',5000,'family:armory')", [crypto.randomUUID()]);
    const soloRet = await req('POST', '/v1/dynasty/retire', soloElder.token, { heirName: 'SoloGang Heir' });
    assert.equal(soloRet.status, 200, JSON.stringify(soloRet.json));
    const gAfter = (await pool.query('SELECT omr_reserve, ammo_bank FROM gangs WHERE id=$1', [gid])).rows[0];
    assert.equal(Number(gAfter.omr_reserve), 9000, 'R2-H3-007: solo-gang retirement levies 10% omr_reserve tribute');
    assert.equal(Number(gAfter.ammo_bank), 0, 'R2-H3-007: solo-gang retirement burns ammo_bank');

    await assertInvariantsClean('after R2-H2-004, R2-H3-003, R2-H3-006, R2-H3-007');
    console.log('✓ 5. R2-H2-004, R2-H3-003, R2-H3-006, R2-H3-007: queued OMR, staked Elder tax/carve-out, expired consignment, solo-gang retire');
  }

  // ── 6. R2-H4-005 & F4/F5 Handoffs: prelockedCharIds Fail-Closed Contention + daily_caper_runs Abandon ──
  {
    const retPlayer = await mkPlayer('Prelock Elder', { lvl: 45, cash: 500_000 });
    const bidder = await mkPlayer('Prelock Bidder', { lvl: 20, cash: 500_000 });
    const carId = await grantCar(retPlayer.id);
    const listed = await req('POST', '/v1/market', retPlayer.token, { carId, minBid: 5000 });
    assert.equal(listed.status, 200);
    assert.equal((await req('POST', `/v1/market/${listed.json.id}/bid`, bidder.token, { amount: 5000 })).status, 200);

    // Seed active daily_caper_runs row for retPlayer (F5 handoff R2-H3-012)
    const caperId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO daily_caper_runs (id, day, seed_code, account_id, character_id, character_name, status)
       VALUES ($1,1,'TEST-SEED',$2,$3,$4,'active')`,
      [caperId, retPlayer.accountId, retPlayer.id, retPlayer.name],
    );

    // Direct retireElder with incomplete prelockedCharIds MUST throw retryable 'contention' (fail-closed!)
    await assert.rejects(
      withCharacter(pool, retPlayer.accountId, (ch, client, h) =>
        retireElder(ch, { heirName: 'Should Fail' }, client, h, new Set([String(ch.id)]))),
      (err) => err.code === 'contention',
      'R2-H4-005: retireElder fails closed with contention when external market bidder is not pre-locked',
    );

    // HTTP POST /v1/dynasty/retire pre-locks properly and succeeds + abandons active daily_caper_runs
    const okRet = await req('POST', '/v1/dynasty/retire', retPlayer.token, { heirName: 'Prelock Heir' });
    assert.equal(okRet.status, 200, JSON.stringify(okRet.json));
    const caperAfter = (await pool.query('SELECT status FROM daily_caper_runs WHERE id=$1', [caperId])).rows[0];
    assert.equal(caperAfter.status, 'busted', 'F5 handoff R2-H3-012: runEstate terminates active daily_caper_runs');
    await assertInvariantsClean('after R2-H4-005 & daily_caper_runs abandon');
    console.log('✓ 6. R2-H4-005 & F4/F5 handoffs: prelockedCharIds contention guard + daily_caper_runs abandon');
  }

  // ── 7. R2-H4-006: fillWgMaterialOrder Locks item_stacks in Canonical Sorted (owner_scope, owner_id, template_id) Order ──
  {
    const acctA = await mkPlayer('WG Mat A', { lvl: 15, cash: 200_000 });
    const acctB = await mkPlayer('WG Mat B', { lvl: 15, cash: 200_000 });
    {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        await grantMaterial(c, { scope: 'account', id: acctA.accountId }, 'mat:wire', 10);
        await grantMaterial(c, { scope: 'account', id: acctB.accountId }, 'mat:wire', 10);
        await c.query('COMMIT');
      } finally { c.release(); }
    }
    const ordA = await req('POST', '/v1/market/wg/order', acctA.token, { templateId: 'mat:wire', qty: 2, unitPrice: 100 });
    const ordB = await req('POST', '/v1/market/wg/order', acctB.token, { templateId: 'mat:wire', qty: 2, unitPrice: 100 });
    assert.equal(ordA.status, 200);
    assert.equal(ordB.status, 200);

    const traceStackLocks = async (token, orderId) => {
      const locks = [];
      const origConnect = pool.connect.bind(pool);
      pool.connect = async (...args) => {
        const c = await origConnect(...args);
        const origQ = c.query.bind(c);
        c.query = async (sql, params) => {
          if (typeof sql === 'string' && sql.includes('FROM item_stacks') && sql.includes('FOR UPDATE')) {
            locks.push(String(params?.[1] || ''));
          }
          return origQ(sql, params);
        };
        return c;
      };
      try {
        const r = await req('POST', `/v1/market/wg/orders/${orderId}/fill`, token, { qty: 1 });
        assert.equal(r.status, 200, JSON.stringify(r.json));
      } finally {
        pool.connect = origConnect;
      }
      return locks;
    };
    const locksBA = await traceStackLocks(acctB.token, ordA.json.id);
    const locksAB = await traceStackLocks(acctA.token, ordB.json.id);
    const expectedSorted = [acctA.accountId, acctB.accountId].sort();
    assert.deepEqual(locksBA.slice(0, 2), expectedSorted, `B->A fill locks item_stacks in sorted order (got ${JSON.stringify(locksBA)})`);
    assert.deepEqual(locksAB.slice(0, 2), expectedSorted, `A->B fill locks item_stacks in identical sorted order (got ${JSON.stringify(locksAB)})`);
    await assertInvariantsClean('after R2-H4-006');
    console.log('✓ 7. R2-H4-006: fillWgMaterialOrder uses canonical transferMaterial sorted item_stacks locks');
  }

  // ── 8. R2-H4-007: POST /v1/loans/:id/bounty Pre-Locks Expired Bounty Funders in Sorted Order ──
  {
    const lender = await mkPlayer('Bounty Loan Lender', { lvl: 25, cash: 500_000 });
    const borrower = await mkPlayer('Bounty Loan Borrower', { lvl: 25, cash: 100_000 });
    const funder = await mkPlayer('Expired Bounty Funder', { lvl: 25, cash: 200_000 });

    const offer = await req('POST', '/v1/loans', lender.token, { amount: 50_000, rate: 0.1, hours: 1 });
    assert.equal(offer.status, 200);
    assert.equal((await req('POST', `/v1/loans/${offer.json.id}/take`, borrower.token, {})).status, 200);
    await pool.query("UPDATE loans SET due_at = now() - interval '2 hours' WHERE id=$1", [offer.json.id]);
    await pool.query('UPDATE characters SET cash=0, bank=0 WHERE id=$1', [borrower.id]);
    await pool.query("INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1,$2,'cash',-150500,'crime:test')", [crypto.randomUUID(), borrower.id]);
    assert.equal((await req('POST', `/v1/loans/${offer.json.id}/collect`, lender.token, {})).status, 200);

    // Post a kill bounty by funder, then expire it
    const bPost = await req('POST', `/v1/streets/${borrower.id}/bounty`, funder.token, { amount: 25_000, kind: 'kill' });
    assert.equal(bPost.status, 200, JSON.stringify(bPost.json));
    await pool.query("UPDATE bounties SET expires_at = now() - interval '1 minute' WHERE target_character=$1 AND kind='kill'", [borrower.id]);

    const lockSeq = [];
    const origConnect = pool.connect.bind(pool);
    pool.connect = async (...args) => {
      const c = await origConnect(...args);
      const origQ = c.query.bind(c);
      c.query = async (sql, params) => {
        if (typeof sql === 'string' && sql.includes('FOR UPDATE')) {
          if (sql.includes('FROM characters')) lockSeq.push(`char:${params?.[0]}`);
          else if (sql.includes('FROM bounties')) lockSeq.push('bounties');
        }
        return origQ(sql, params);
      };
      return c;
    };
    let loanBounty;
    try {
      loanBounty = await req('POST', `/v1/loans/${offer.json.id}/bounty`, lender.token, { amount: 20_000, kind: 'kill' });
    } finally {
      pool.connect = origConnect;
    }
    assert.equal(loanBounty.status, 200, JSON.stringify(loanBounty.json));
    const sortedPair = [lender.id, funder.id].sort();
    const firstIdx0 = lockSeq.indexOf(`char:${sortedPair[0]}`);
    const firstIdx1 = lockSeq.indexOf(`char:${sortedPair[1]}`);
    const bountiesIdx = lockSeq.indexOf('bounties');
    assert.ok(firstIdx0 >= 0 && firstIdx1 > firstIdx0 && bountiesIdx > firstIdx1, `R2-H4-007: sorted pre-lock required before bounties (seq=${JSON.stringify(lockSeq)})`);
    await assertInvariantsClean('after R2-H4-007');
    console.log('✓ 8. R2-H4-007: POST /v1/loans/:id/bounty pre-locks expired bounty funders in canonical sorted order');
  }

  // ── 9. R2-H6-001, R2-H6-003, R2-H6-005, R2-H6-014: Loans Inherited Tax, Agent OMR Collateral, Paper/Exchange Caps, SKIP LOCKED ──
  {
    // R2-H6-001: Inherited loan collect -> collateral OMR 75% taxed, collateral car liquidated 75% taxed, welsher_debts 75% taxed on settle-debt!
    const inhLender = await mkPlayer('Inh Lender', { lvl: 30, cash: 2_000_000 });
    const inhBorrower = await mkPlayer('Inh Borrower', { lvl: 30, cash: 2_000_000, omr: 500 });
    const inhCar = await grantCar(inhBorrower.id, 'conductor');
    const inhOffer = await req('POST', '/v1/loans', inhLender.token, {
      amount: 1_000_000, rate: 0.05, hours: 1, collateral: 500, collateralOmr: 500,
    });
    assert.equal(inhOffer.status, 200, JSON.stringify(inhOffer.json));
    const takeInh = await req('POST', `/v1/loans/${inhOffer.json.id}/take`, inhBorrower.token, { carId: inhCar });
    assert.equal(takeInh.status, 200, JSON.stringify(takeInh.json));
    // Kill lender -> loan inherited=true owned by Heir
    assert.equal((await req('POST', '/v1/mod/kill', null, { characterId: inhLender.id }, { 'x-mod-key': 'r2-f6a-mod-key' })).status, 200);
    const heirId = (await req('GET', '/v1/me', inhLender.token)).json.character.id;

    // Borrower hides cash in cleared bank
    const bCash = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [inhBorrower.id])).rows[0].cash);
    await pool.query('UPDATE characters SET cash=0, bank=bank+$2, bank_intransit=0 WHERE id=$1', [inhBorrower.id, bCash]);
    await pool.query("UPDATE loans SET due_at = now() - interval '2 hours' WHERE id=$1", [inhOffer.json.id]);

    const heirOmrBefore = Number((await pool.query('SELECT omr FROM account_persistent WHERE account_id=$1', [inhLender.accountId])).rows[0].omr);
    const colRes = await req('POST', `/v1/loans/${inhOffer.json.id}/collect`, inhLender.token, {});
    assert.equal(colRes.status, 200, JSON.stringify(colRes.json));
    const heirOmrAfter = Number((await pool.query('SELECT omr FROM account_persistent WHERE account_id=$1', [inhLender.accountId])).rows[0].omr);
    assert.equal(heirOmrAfter - heirOmrBefore, 125, 'R2-H6-001: inherited 500 OMR collateral pays 75% estate tax (125 net)');
    assert.equal((await pool.query('SELECT 1 FROM cars WHERE id=$1', [inhCar])).rows.length, 0, 'R2-H6-001: inherited collateral car impounded/fenced, not transferred 0%-tax');

    // Borrower withdraws bank cash and calls POST /v1/loans/settle-debt -> Heir must pay 75% estate tax!
    await pool.query('UPDATE characters SET cash=cash+bank, bank=0 WHERE id=$1', [inhBorrower.id]);
    const heirCashBeforeSettle = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [heirId])).rows[0].cash);
    const settleRes = await req('POST', '/v1/loans/settle-debt', inhBorrower.token, {});
    assert.equal(settleRes.status, 200, JSON.stringify(settleRes.json));
    const heirCashAfterSettle = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [heirId])).rows[0].cash);
    // $1,050,000 shortfall -> 5% vig = $52,500 -> remainder $997,500 -> 75% estate tax = $748,125 -> Heir nets $249,375!
    assert.equal(heirCashAfterSettle - heirCashBeforeSettle, 249_375, `R2-H6-001: inherited welsher_debts settlement must apply 75% estate tax (got ${heirCashAfterSettle - heirCashBeforeSettle})`);

    // R2-H6-003: Agent -> Human $OMR collateral laundering blocked + 10x LTV cap
    const humanExt = await mkPlayer('Human Extractor', { lvl: 25, cash: 500_000 });
    const farmAgent = await mkPlayer('OMR Farm Agent', { lvl: 25, cash: 100_000, omr: 2000, agent: true });
    // 200x LTV ($5,000 principal + 2,000 OMR) rejected
    const badLtv = await req('POST', '/v1/loans', humanExt.token, { amount: 5000, rate: 0.1, hours: 1, collateralOmr: 2000 });
    assert.equal(badLtv.status, 400);
    assert.equal(badLtv.json.error, 'collateral_omr', 'R2-H6-003: 200x LTV OMR pledge rejected');
    // Directed human -> agent OMR loan rejected
    const crossDir = await req('POST', '/v1/loans', humanExt.token, { amount: 5000, rate: 0.1, hours: 1, collateralOmr: 50, to: farmAgent.id });
    assert.equal(crossDir.status, 400);
    assert.equal(crossDir.json.error, 'agent_collateral', 'R2-H6-003: directed human->agent OMR loan blocked');
    // Undirected human OMR loan cannot be taken by agent
    const openHumanOmr = await req('POST', '/v1/loans', humanExt.token, { amount: 5000, rate: 0.1, hours: 1, collateralOmr: 50 });
    assert.equal(openHumanOmr.status, 200);
    const agentTake = await req('POST', `/v1/loans/${openHumanOmr.json.id}/take`, farmAgent.token, {});
    assert.equal(agentTake.status, 400);
    assert.equal(agentTake.json.error, 'agent_collateral', 'R2-H6-003: agent cannot take human OMR-collateralized loan');
    // Agent collateral loan request cannot be funded by human
    const agentReq = await req('POST', '/v1/loans/request', farmAgent.token, { principal: 5000, rate: 0.1, hours: 1, collateralOmr: 50 });
    assert.equal(agentReq.status, 200);
    const humanFund = await req('POST', `/v1/loans/requests/${agentReq.json.id}/fund`, humanExt.token, {});
    assert.equal(humanFund.status, 400);
    assert.equal(humanFund.json.error, 'agent_collateral', 'R2-H6-003: human cannot fund agent OMR-collateralized request');
    await req('POST', `/v1/loans/requests/${agentReq.json.id}/cancel`, farmAgent.token, {});
    await req('POST', `/v1/loans/${openHumanOmr.json.id}/cancel`, humanExt.token, {});

    // R2-H6-005: Loan paper price capped at 1.25x owed + Exchange unit price caps
    const pLender = await mkPlayer('Paper Cap Lender', { lvl: 20, cash: 100_000 });
    const pBorrow = await mkPlayer('Paper Cap Borrower', { lvl: 20, cash: 100_000 });
    const pOff = await req('POST', '/v1/loans', pLender.token, { amount: 5000, rate: 0.1, hours: 24 });
    assert.equal((await req('POST', `/v1/loans/${pOff.json.id}/take`, pBorrow.token, {})).status, 200);
    const overPaper = await req('POST', `/v1/loans/${pOff.json.id}/sell`, pLender.token, { price: 5_000_000 });
    assert.equal(overPaper.status, 400);
    assert.equal(overPaper.json.error, 'price', 'R2-H6-005: $5M paper ask on $5.5k loan rejected');
    const fairPaper = await req('POST', `/v1/loans/${pOff.json.id}/sell`, pLender.token, { price: 6500 });
    assert.equal(fairPaper.status, 200, 'R2-H6-005: fair <=1.25x paper ask accepted');

    // Exchange caps
    const exAmmoOver = await req('POST', '/v1/exchange/list', pLender.token, { kind: 'ammo', qty: 1, unitPrice: 10_000_000 });
    assert.equal(exAmmoOver.status, 400);
    assert.equal(exAmmoOver.json.error, 'price', 'R2-H6-005: $10M 1-ammo listing rejected');
    const exAmmoOk = await req('POST', '/v1/exchange/list', pLender.token, { kind: 'ammo', qty: 1, unitPrice: 100 });
    assert.equal(exAmmoOk.status, 200, 'fair ammo listing accepted');
    await pool.query('UPDATE characters SET cb = cb + 2 WHERE id=$1', [pLender.id]);
    await pool.query("INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1,$2,'cb',2,'crime:test')", [crypto.randomUUID(), pLender.id]);
    const exCbOver = await req('POST', '/v1/exchange/list', pLender.token, { kind: 'cb', qty: 1, unitPrice: 500_000 });
    assert.equal(exCbOver.status, 400);
    assert.equal(exCbOver.json.error, 'price', 'R2-H6-005: $500k 1-crate listing rejected');

    // R2-H6-014: garnishWelsherDebt SKIP LOCKED does not destroy locked living lender's debt into street_tax
    const busyLender = await mkPlayer('Busy Living Lender', { lvl: 20, cash: 50_000 });
    const gDebtor = await mkPlayer('Garnish Debtor', { lvl: 20, cash: 50_000 });
    await pool.query('INSERT INTO welsher_debts (borrower_id, lender_id, amount) VALUES ($1,$2,100000)', [gDebtor.id, busyLender.id]);
    await pool.query('UPDATE characters SET welsher=true, welsher_debt=100000, welsher_lender=$2 WHERE id=$1', [gDebtor.id, busyLender.id]);
    const taxBeforeSkip = Number((await pool.query('SELECT pool FROM street_tax WHERE id=1')).rows[0].pool);
    const cSkip = await pool.connect();
    try {
      await cSkip.query('BEGIN');
      const dCh = (await cSkip.query('SELECT * FROM characters WHERE id=$1 FOR UPDATE', [gDebtor.id])).rows[0];
      // Wrap query to simulate PostgreSQL FOR UPDATE SKIP LOCKED omitting locked living busyLender
      const wrappedClient = {
        query: async (sql, params) => {
          if (typeof sql === 'string' && sql.includes('FOR UPDATE SKIP LOCKED')) {
            return { rows: [], rowCount: 0 };
          }
          return cSkip.query(sql, params);
        },
      };
      const paidAmt = await garnishWelsherDebt(wrappedClient, dCh, 400_000, ledger);
      assert.equal(paidAmt, 0, 'R2-H6-014: locked living lender defers garnishment (returns 0)');
      await cSkip.query('COMMIT');
    } finally {
      cSkip.release();
    }
    const wdStill = (await pool.query('SELECT amount FROM welsher_debts WHERE borrower_id=$1 AND lender_id=$2', [gDebtor.id, busyLender.id])).rows[0];
    assert.equal(Number(wdStill?.amount || 0), 100_000, 'R2-H6-014: welsher_debts preserved when living lender is momentarily locked');
    const taxAfterSkip = Number((await pool.query('SELECT pool FROM street_tax WHERE id=1')).rows[0].pool);
    assert.equal(taxAfterSkip, taxBeforeSkip, 'R2-H6-014: street_tax pool received $0 from skipped living lender');

    await assertInvariantsClean('after R2-H6-001/003/005/014');
    console.log('✓ 9. R2-H6-001, R2-H6-003, R2-H6-005, R2-H6-014: inherited welsher tax, agent OMR block, price caps, SKIP LOCKED deferral');
  }

  // ── 10. R2-H6-004: run_rounds Retainer Cannot Bypass Upkeep or Stack Scrutiny Relief ──
  {
    const tycoon = await mkPlayer('Rounds Tycoon', { lvl: 30, cash: 5_000_000, loc: 'docks' });
    const bot = await mkPlayer('Rounds Bot', { lvl: 20, cash: 50_000, loc: 'docks', agent: true });
    assert.equal((await req('POST', '/v1/business/laundromat/buy', tycoon.token, {})).status, 200);
    assert.equal((await req('POST', '/v1/business/restaurant/buy', tycoon.token, {})).status, 200);
    const oldUpkeep = new Date(Date.now() - 24 * 3600 * 1000);
    await pool.query('UPDATE businesses SET upkeep_at=$2, scrutiny=90, scrutiny_at=now() WHERE character_id=$1', [tycoon.id, oldUpkeep]);

    const postRet = await req('POST', '/v1/syndicate/retainers', tycoon.token, {
      duty: 'run_rounds', district: 'docks', reward: 5000, batches: 3, targetAgent: bot.accountId,
    });
    assert.equal(postRet.status, 200, JSON.stringify(postRet.json));
    for (const rid of postRet.json.ids) {
      await pool.query('UPDATE characters SET energy=100 WHERE id=$1', [bot.id]);
      const f = await req('POST', `/v1/syndicate/retainers/${rid}/fulfill`, bot.token, {});
      assert.equal(f.status, 200, JSON.stringify(f.json));
    }
    const bizAfter = (await pool.query('SELECT upkeep_at, scrutiny FROM businesses WHERE character_id=$1 ORDER BY id', [tycoon.id])).rows;
    for (const b of bizAfter) {
      assert.ok(Math.abs(new Date(b.upkeep_at).getTime() - oldUpkeep.getTime()) < 5000, 'R2-H6-004: run_rounds must NEVER advance upkeep_at');
    }
    const scrutinies = bizAfter.map((b) => Math.round(Number(b.scrutiny))).sort((a, b) => a - b);
    assert.deepEqual(scrutinies, [78, 90], `R2-H6-004: 1/day cap trims scrutiny by -12 on at most 1 warm front (got ${JSON.stringify(scrutinies)})`);
    await assertInvariantsClean('after R2-H6-004');
    console.log('✓ 10. R2-H6-004: run_rounds upkeep bypass closed + 1/day single-front scrutiny cap verified');
  }

  // ── 11. R2-H6-007 & R2-H6-008: Convoy Ping-Pong Defeated + L30 Goods Gate on Ambush / Market ──
  {
    const cAlpha = await mkPlayer('Convoy Alpha', { lvl: 35, cash: 500_000, loc: 'docks' });
    const cBravo = await mkPlayer('Convoy Bravo', { lvl: 35, cash: 500_000, loc: 'docks' });
    await pool.query('UPDATE characters SET energy=200, muscle=400, speed=400 WHERE id IN ($1,$2)', [cAlpha.id, cBravo.id]);
    await grantAmmo(cAlpha.id, 200);
    await grantAmmo(cBravo.id, 200);
    await pool.query("INSERT INTO character_cargo (character_id, good_id, qty) VALUES ($1,'bearer',20)", [cAlpha.id]);

    // Alpha sends $0 unprotected bearer convoy -> Bravo ambushes
    assert.equal((await req('POST', '/v1/convoy', cAlpha.token, { to: 'neon', goodId: 'bearer', qty: 20 })).status, 200);
    const depA = await req('POST', '/v1/convoy/depart', cAlpha.token, { guards: 'none', insure: false });
    assert.equal(depA.status, 200);
    await pool.query("INSERT INTO character_assets (character_id, asset_id) VALUES ($1,'tourista'),($2,'tourista') ON CONFLICT DO NOTHING", [cAlpha.id, cBravo.id]);
    const amb1 = await req('POST', `/v1/convoy/${depA.json.id}/ambush`, cBravo.token, {});
    assert.equal(amb1.status, 200, JSON.stringify(amb1.json));
    assert.equal(amb1.json.win, true);
    assert.equal(amb1.json.lostByShipper, 20);
    assert.equal(amb1.json.taken, 15, 'R2-H6-007: unprotected $0 convoy destroys 25% of hijacked cargo (15 kept of 20)');
    assert.equal(amb1.json.steelBonus || 0, 0, 'R2-H6-007: $0 unprotected convoy yields 0 Cut Swiss Steel');

    // Bravo sends stolen bearer right back -> Alpha ambushes within 24h -> pairCooldown suppresses ALL farming rewards!
    const alphaHjBefore = Number((await pool.query('SELECT freight_hijacked FROM account_persistent WHERE account_id=$1', [cAlpha.accountId])).rows[0].freight_hijacked);
    assert.equal((await req('POST', '/v1/convoy', cBravo.token, { to: 'neon', goodId: 'bearer', qty: 15 })).status, 200);
    const depB = await req('POST', '/v1/convoy/depart', cBravo.token, { guards: 'none', insure: false });
    assert.equal(depB.status, 200);
    const amb2 = await req('POST', `/v1/convoy/${depB.json.id}/ambush`, cAlpha.token, {});
    assert.equal(amb2.status, 200, JSON.stringify(amb2.json));
    assert.equal(amb2.json.pairCooldown, true, 'R2-H6-007: reverse ping-pong triggers symmetric 24h pairCooldown');
    assert.equal(amb2.json.steelBonus || 0, 0, 'R2-H6-007: pairCooldown blocks Cut Swiss Steel');
    assert.equal(amb2.json.hotLootDrop || null, null, 'R2-H6-007: pairCooldown blocks Hot Loot drop');
    const alphaHjAfter = Number((await pool.query('SELECT freight_hijacked FROM account_persistent WHERE account_id=$1', [cAlpha.accountId])).rows[0].freight_hijacked);
    assert.equal(alphaHjAfter, alphaHjBefore, 'R2-H6-007: pairCooldown blocks Highwayman leaderboard credit');

    // R2-H6-008: L1 cannot seize L30 bearer via ambushConvoy, list on Black Market, or fill L30 buy order
    const l30Shipper = await mkPlayer('L30 Bearer Shipper', { lvl: 35, cash: 500_000, loc: 'docks' });
    const l1Rookie = await mkPlayer('L1 Bearer Rookie', { lvl: 1, cash: 100_000, loc: 'docks' });
    await pool.query('UPDATE characters SET energy=200, muscle=400, speed=400 WHERE id=$1', [l1Rookie.id]);
    await grantAmmo(l1Rookie.id, 200);
    await pool.query("INSERT INTO character_cargo (character_id, good_id, qty) VALUES ($1,'bearer',10)", [l30Shipper.id]);
    assert.equal((await req('POST', '/v1/convoy', l30Shipper.token, { to: 'neon', goodId: 'bearer', qty: 10 })).status, 200);
    const depL30 = await req('POST', '/v1/convoy/depart', l30Shipper.token, { guards: 'none', insure: false });
    assert.equal(depL30.status, 200);
    const rookAmb = await req('POST', `/v1/convoy/${depL30.json.id}/ambush`, l1Rookie.token, {});
    assert.equal(rookAmb.status, 200, JSON.stringify(rookAmb.json));
    assert.equal(rookAmb.json.taken, 0, 'R2-H6-008: L1 takes 0 L30 bearer goods from ambush');
    assert.ok(rookAmb.json.skippedGated >= 10, 'R2-H6-008: gated goods skipped cleanly');

    // Even if L1 holds bearer in trunk, Black Market listItem & fillOrder reject with error='level'
    await pool.query("INSERT INTO character_cargo (character_id, good_id, qty) VALUES ($1,'bearer',5)", [l1Rookie.id]);
    const rookList = await req('POST', '/v1/market', l1Rookie.token, { kind: 'good', goodId: 'bearer', qty: 2, price: 2500 });
    assert.equal(rookList.status, 400);
    assert.equal(rookList.json.error, 'level', 'R2-H6-008: L1 cannot list L30 bearer on Black Market');
    const l30Ord = await req('POST', '/v1/market/order', l30Shipper.token, { goodId: 'bearer', qty: 3, price: 2500 });
    assert.equal(l30Ord.status, 200, JSON.stringify(l30Ord.json));
    const rookFill = await req('POST', `/v1/market/${l30Ord.json.id}/fill`, l1Rookie.token, { qty: 2 });
    assert.equal(rookFill.status, 400);
    assert.equal(rookFill.json.error, 'level', 'R2-H6-008: L1 cannot fill L30 bearer buy order');
    await assertInvariantsClean('after R2-H6-007 & R2-H6-008');
    console.log('✓ 11. R2-H6-007 & R2-H6-008: convoy ping-pong blocked + L30 goods gate on ambush/list/fill');
  }

  // ── 12. R2-H2-007: §10.4 Coverage for syndicate_tribute, street_tax.pool, gang_material_locker & item_instances ──
  {
    const capo = await mkPlayer('Tribute Capo', { lvl: 25, cash: 200_000 });
    const recruit = await mkPlayer('Tribute Recruit', { lvl: 20, cash: 100_000 });
    // Real tribute accrual writes syndicate:accrue and stays drift 0 before & after claim
    {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        await recordSyndicateTributeFromTax(c, { referred_by: capo.accountId, ref_paid: true, referral_same_ip_hold: false }, 10_000);
        await c.query('COMMIT');
      } finally { c.release(); }
    }
    await assertInvariantsClean('R2-H2-007: legitimate syndicate_tribute accrual');
    const claimRes = await req('POST', '/v1/syndicate/claim', capo.token, {});
    assert.equal(claimRes.status, 200, JSON.stringify(claimRes.json));
    await assertInvariantsClean('R2-H2-007: legitimate syndicate_tribute claim');

    // Inject unbacked pending_cash, negative street_tax.pool, and unbacked gang_material_locker -> ALL 3 MUST FAIL §10.4!
    await pool.query('UPDATE syndicate_tribute SET pending_cash = pending_cash + 500000000 WHERE recruiter_account=$1', [capo.accountId]);
    const oldPool = Number((await pool.query('SELECT pool FROM street_tax WHERE id=1')).rows[0].pool);
    await pool.query('UPDATE street_tax SET pool = -100 WHERE id=1');
    const fg2 = await req('POST', '/v1/gangs', capo.token, { name: 'Locker Check Fam', tag: 'LCF' });
    assert.equal(fg2.status, 200);
    await pool.query("INSERT INTO gang_material_locker (gang_id, template_id, qty) VALUES ($1,'mat:scrap_steel',9999)", [fg2.json.gangId]);

    const tampered = await runLedgerInvariants(pool, { alert: false });
    assert.equal(tampered.ok, false);
    const failedNames = tampered.checks.filter((c) => !c.ok).map((c) => c.name);
    assert.ok(failedNames.includes('syndicate tribute escrow'), `expected syndicate tribute escrow failure (got ${JSON.stringify(failedNames)})`);
    assert.ok(failedNames.includes('street_tax cash pool'), `expected street_tax cash pool failure (got ${JSON.stringify(failedNames)})`);
    assert.ok(failedNames.includes('world graph stack conservation'), `expected world graph stack conservation failure for gang_material_locker (got ${JSON.stringify(failedNames)})`);

    // Restore tampered test rows and verify final clean 51/51 drift-0 check
    await pool.query('UPDATE syndicate_tribute SET pending_cash = 0 WHERE recruiter_account=$1', [capo.accountId]);
    await pool.query('UPDATE street_tax SET pool = $1 WHERE id=1', [oldPool]);
    await pool.query('DELETE FROM gang_material_locker WHERE gang_id=$1', [fg2.json.gangId]);

    const finalInv = await assertInvariantsClean('final F6A suite');
    assert.equal(finalInv.checks.length, 51, `expected 51 §10.4 invariant checks (got ${finalInv.checks.length})`);
    console.log(`✓ 12. R2-H2-007 & final §10.4 check passed (${finalInv.checks.length} checks at 0 drift)`);
  }

  console.log('\n✅ test/audit-r2-f6a.js PASSED — all 23 F6A findings + Wave 1 handoffs + 51 §10.4 invariants verified at drift 0!');
} finally {
  await app.close();
}
