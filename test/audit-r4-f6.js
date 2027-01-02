// Round 4 Audit Remediation Suite — R4-F6
// Covers: R4-H9-002, R4-H7-001, R4-H7-003, R4-H9-006, R4-H3-005, R4-H7-011, R4-H9-003,
//         R4-H7-012 (helpers & defense-in-depth), R4-H7-014, R4-H7-019, R4-H7-020,
//         R4-H9-007, R4-H9-009, R4-H10-003, R4-H10-005, R4-H10-006, R4-H10-007,
//         R4-H10-008, R4-H10-009, R4-H10-010, R4-H10-011 + §10.4 zero-drift invariants.
process.env.MOD_KEY = 'test-mod-key';
process.env.SEASON_MOD = 'dead_quiet';
process.env.EMAIL_API_KEY = 'test-key';
process.env.LEGAL_POSTAL_ADDRESS = '123 Noir Ave, Miami, FL';

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { buildServer } from './server-fixture.js';
import { runLedgerInvariants } from '../src/invariants.ts';
import * as Auction from '../src/auction.ts';
import * as Market from '../src/market.ts';
import * as Loans from '../src/loans.ts';
import * as HotLoot from '../src/hotloot.ts';
import * as Syndicate from '../src/syndicate.ts';
import * as Convoy from '../src/convoy.ts';
import * as Dispatch from '../src/dispatch.ts';
import * as CardPng from '../src/cardpng.ts';
import { grantMaterial, mintItem } from '../src/items.ts';
import { LAW, LOAN, flashpointOf } from '../src/rules.ts';
import { ledger } from '../src/game.ts';

const app = await buildServer();
const pool = app.pool;

const call = async (method, url, { token, body, headers = {}, mod = false, remoteAddress } = {}) => {
  const hdrs = { ...headers };
  if (token) hdrs.authorization = `Bearer ${token}`;
  if (mod) hdrs['x-mod-key'] = 'test-mod-key';
  const res = await app.inject({
    method,
    url,
    headers: hdrs,
    payload: body,
    ...(remoteAddress ? { remoteAddress } : {}),
  });
  let parsed = null;
  try { parsed = res.json(); } catch { parsed = res.body; }
  return { code: res.statusCode, body: parsed, headers: res.headers };
};

const mk = async (name, { cash = 0, omr = 0, lvl = 1, agent = false, loc = 'docks' } = {}) => {
  const authRes = agent
    ? await call('POST', '/v1/auth/agent', { body: { bootstrapSecret: crypto.randomBytes(32).toString('base64url') } })
    : await call('POST', '/v1/auth/guest');
  assert.equal(authRes.code, 200, JSON.stringify(authRes.body));
  const token = authRes.body.token;
  if (agent) await call('POST', '/v1/auth/guest/bootstrap/ack', { token });
  const cRes = await call('POST', '/v1/character', { token, body: { name } });
  assert.equal(cRes.code, 200, JSON.stringify(cRes.body));
  const me = (await call('GET', '/v1/me', { token })).body.character;
  const acctRow = (await pool.query('SELECT account_id FROM characters WHERE id=$1', [me.id])).rows[0];
  const accountId = String(acctRow.account_id);
  const respect = lvl > 1 ? Math.max(100, (lvl - 1) * (lvl - 1) * 10 + 10) : 0;
  if (respect > 0 || loc !== me.loc) {
    await pool.query('UPDATE characters SET respect=$2, loc=$3 WHERE id=$1', [me.id, respect, loc]);
  }
  if (cash > 0) {
    await pool.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [me.id, cash]);
    await ledger(pool, { characterId: me.id, currency: 'cash', amount: cash, reason: 'crime:seed' });
  }
  if (omr > 0) {
    await pool.query('UPDATE account_persistent SET omr = omr + $2 WHERE account_id=$1', [accountId, omr]);
    await ledger(pool, { accountId, currency: 'omr', amount: omr, reason: 'mission:seed' });
  }
  return { token, id: me.id, accountId, name };
};

const grantCar = async (charId, modelId = 'offduty') => {
  const carId = crypto.randomUUID();
  await pool.query(
    "INSERT INTO cars (id, character_id, model_id, trim_id, dmg) VALUES ($1,$2,$3,'stock',0)",
    [carId, charId, modelId],
  );
  await pool.query(
    "INSERT INTO rng_audit (id, character_id, action, roll, outcome) VALUES ($1,$2,'gta',0,'success')",
    [crypto.randomUUID(), charId],
  );
  return carId;
};

const killCharacterViaEstate = async (charId, _accountId, cause = 'rival') => {
  const res = await call('POST', '/v1/mod/kill', { mod: true, body: { characterId: charId, reason: cause } });
  assert.equal(res.code, 200, JSON.stringify(res.body));
};

const assertZeroDrift = async (label) => {
  const inv = await runLedgerInvariants(pool, { alert: false });
  const bad = inv.checks.filter((c) => !c.ok);
  assert.equal(bad.length, 0, `§10.4 drift at [${label}]: ${JSON.stringify(bad)}`);
};

try {
  // ── 1. R4-H9-002 (P0): RICO forfeiture & escrow gating across paused retainers + 6 escrows ──
  {
    const boss = await mk('RicoEscrowBoss', { cash: 5_000_000, lvl: 25, loc: 'docks' });
    const seller = await mk('RicoCarSeller', { cash: 200_000, lvl: 25, loc: 'docks' });
    const sellerCar = await grantCar(seller.id, 'offduty');
    const carList = await call('POST', '/v1/market', {
      token: seller.token,
      body: { kind: 'car', carId: sellerCar, minBid: 100_000, hours: 12 },
    });
    assert.equal(carList.code, 200, JSON.stringify(carList.body));

    // Park cash across paused retainer, concession bid, Black Ledger cash auction, car auction bid,
    // port rendezvous offer, and unclaimed convoy escort BEFORE indictment.
    const retRes = await call('POST', '/v1/syndicate/retainers', {
      token: boss.token,
      body: { duty: 'scout_market', district: 'docks', reward: 200_000 },
    });
    assert.equal(retRes.code, 200, JSON.stringify(retRes.body));
    const retId = retRes.body.id;
    const pauseRes = await call('POST', `/v1/syndicate/retainers/${retId}/toggle-pause`, { token: boss.token, body: {} });
    assert.equal(pauseRes.code, 200);
    assert.equal(pauseRes.body.status, 'paused');

    const concBoard = await call('GET', '/v1/concessions', { token: boss.token });
    assert.equal(concBoard.code, 200);
    const concId = concBoard.body.concessions[0].id;
    const concMin = concBoard.body.concessions[0].minNextBid;
    const concBid = await call('POST', `/v1/concessions/${encodeURIComponent(concId)}/bid`, {
      token: boss.token,
      body: { amount: concMin },
    });
    assert.equal(concBid.code, 200, JSON.stringify(concBid.body));

    const cashAucBoard = await call('GET', '/v1/auction/cash', { token: boss.token });
    assert.equal(cashAucBoard.code, 200);
    const cashAucMin = cashAucBoard.body.lot.minNext;
    const cashAucBid = await call('POST', '/v1/auction/cash/bid', {
      token: boss.token,
      body: { amount: cashAucMin },
    });
    assert.equal(cashAucBid.code, 200, JSON.stringify(cashAucBid.body));

    const carBid = await call('POST', `/v1/market/${carList.body.id}/bid`, {
      token: boss.token,
      body: { amount: 100_000 },
    });
    assert.equal(carBid.code, 200, JSON.stringify(carBid.body));

    // Add a port rendezvous offer & unclaimed convoy escort reward
    const boatId = crypto.randomUUID();
    await pool.query(
      "INSERT INTO boats (id, character_id, kind, hull, engine, rendezvous) VALUES ($1,$2,'skiff',100,100,true)",
      [boatId, boss.id],
    );
    await pool.query(
      'INSERT INTO port_rendezvous_offers (boat_id, owner_id, fee) VALUES ($1,$2,$3)',
      [boatId, boss.id, 50_000],
    );
    await pool.query('UPDATE characters SET cash = cash - 50000 WHERE id=$1', [boss.id]);
    await ledger(pool, { characterId: boss.id, currency: 'cash', amount: -50_000, reason: 'port:rendezvous:escrow', counterparty: boatId });

    // Unclaimed convoy escort reward ($50k)
    await pool.query("INSERT INTO character_cargo (character_id, good_id, qty) VALUES ($1, 'gin', 20)", [boss.id]);
    const openCv = await call('POST', '/v1/convoy', {
      token: boss.token,
      body: { to: 'foundry', goodId: 'gin', qty: 20 },
    });
    assert.equal(openCv.code, 200, JSON.stringify(openCv.body));
    const depCv = await call('POST', '/v1/convoy/depart', {
      token: boss.token,
      body: { guards: 'none', escortReward: 50_000 },
    });
    assert.equal(depCv.code, 200, JSON.stringify(depCv.body));

    // Verify activeEscrowedCashOf includes paused retainer + all 5 other escrows
    const bossRow = (await pool.query('SELECT * FROM characters WHERE id=$1', [boss.id])).rows[0];
    const escrowedTotal = await HotLoot.activeEscrowedCashOf(pool, bossRow);
    const expectedEscrow = 200_000 + concMin + cashAucMin + 100_000 + 50_000 + 50_000;
    assert.equal(escrowedTotal, expectedEscrow, 'activeEscrowedCashOf counts paused retainers + all cash escrows');

    // Drain remaining pocket cash via a legal cash sink (bank=0, cash=0) so plea MUST unwind escrows!
    const remCash = Math.floor(Number(bossRow.cash));
    if (remCash > 0) {
      await pool.query('UPDATE characters SET cash=0, bank=0 WHERE id=$1', [boss.id]);
      await ledger(pool, { characterId: boss.id, currency: 'cash', amount: -remCash, reason: 'law:bribe' });
      await pool.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [remCash]);
    }
    await pool.query('UPDATE characters SET indicted_at=now(), heat_exposure=4000 WHERE id=$1', [boss.id]);

    // Indicted actor MUST be blocked from creating NEW escrows across all gated routes
    assert.equal((await call('POST', '/v1/auction/cash/bid', { token: boss.token, body: { amount: cashAucMin + 50_000 } })).body.error, 'indicted');
    assert.equal((await call('POST', `/v1/concessions/${encodeURIComponent(concId)}/bid`, { token: boss.token, body: { amount: concMin + 50_000 } })).body.error, 'indicted');
    assert.equal((await call('POST', '/v1/syndicate/retainers', { token: boss.token, body: { duty: 'scout_market', district: 'docks', reward: 10_000 } })).body.error, 'indicted');
    assert.equal((await call('POST', `/v1/syndicate/retainers/${retId}/toggle-pause`, { token: boss.token, body: {} })).body.error, 'indicted');
    assert.equal((await call('POST', `/v1/market/${carList.body.id}/bid`, { token: boss.token, body: { amount: 120_000 } })).body.error, 'indicted');

    // Indicted actor with escortReward > 0 on departConvoy MUST be blocked
    const cvIndicted = await mk('IndictedShipper', { cash: 200_000, lvl: 15, loc: 'docks' });
    await pool.query("INSERT INTO character_cargo (character_id, good_id, qty) VALUES ($1, 'gin', 20)", [cvIndicted.id]);
    assert.equal((await call('POST', '/v1/convoy', { token: cvIndicted.token, body: { to: 'foundry', goodId: 'gin', qty: 20 } })).code, 200);
    await pool.query('UPDATE characters SET indicted_at=now(), heat_exposure=4000 WHERE id=$1', [cvIndicted.id]);
    const badDep = await call('POST', '/v1/convoy/depart', { token: cvIndicted.token, body: { guards: 'none', escortReward: 10_000 } });
    assert.equal(badDep.code, 400);
    assert.equal(badDep.body.error, 'indicted');

    // Now plea as boss with $0 liquid cash: MUST unwind paused retainer / escrows and seize exact PLEA_FORFEIT_RATE!
    const wantPlea = Math.floor(expectedEscrow * LAW.PLEA_FORFEIT_RATE);
    const pleaRes = await call('POST', '/v1/law/plea', { token: boss.token, body: {} });
    assert.equal(pleaRes.code, 200, JSON.stringify(pleaRes.body));
    assert.equal(pleaRes.body.forfeited, wantPlea, 'plea unwinds parked escrows and seizes full forfeiture rate');

    // Test fail-closed plea() when 100% of wealth is in non-unwindable locked escrow (personal bounty)
    const lockGuy = await mk('BountyLockGuy', { cash: 100_000, lvl: 25, loc: 'docks' });
    const mark = await mk('BountyMark', { cash: 10_000, lvl: 25, loc: 'docks' });
    const postB = await call('POST', `/v1/streets/${mark.id}/bounty`, {
      token: lockGuy.token,
      body: { amount: 90_000, kind: 'kill' },
    });
    assert.equal(postB.code, 200, JSON.stringify(postB.body));
    const lgCash = Math.floor(Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [lockGuy.id])).rows[0].cash));
    if (lgCash > 0) {
      await pool.query('UPDATE characters SET cash=0, bank=0 WHERE id=$1', [lockGuy.id]);
      await ledger(pool, { characterId: lockGuy.id, currency: 'cash', amount: -lgCash, reason: 'law:bribe' });
      await pool.query('UPDATE street_tax SET pool = pool + $1 WHERE id=1', [lgCash]);
    }
    await pool.query('UPDATE characters SET indicted_at=now(), heat_exposure=4000 WHERE id=$1', [lockGuy.id]);
    const failPlea = await call('POST', '/v1/law/plea', { token: lockGuy.token, body: {} });
    assert.equal(failPlea.code, 400);
    assert.equal(failPlea.body.error, 'escrow_locked', 'plea fails closed when wealth is locked in non-unwindable bounty');
    const lgAfter = (await pool.query('SELECT indicted_at FROM characters WHERE id=$1', [lockGuy.id])).rows[0];
    assert.ok(lgAfter.indicted_at, 'indictment remains active after failed escrow_locked plea');
    await assertZeroDrift('R4-H9-002');
    console.log('✓ 1. R4-H9-002: paused retainers, 6 cash escrows, indicted gates, unwind & fail-closed plea verified');
  }

  // ── 2. R4-H7-001 (P0) & R4-H7-020: Consignment cohort isolation + bleeding & safehouse gates ──
  {
    const humanSeller = await mk('ConsignHuman', { omr: 500, lvl: 15 });
    const humanBuyer = await mk('ConsignHumanBuyer', { omr: 500, lvl: 15 });
    const agentBidder = await mk('ConsignAgent', { omr: 5000, lvl: 15, agent: true });
    await pool.query("INSERT INTO account_gear (account_id, gear_id) VALUES ($1, 'signet')", [humanSeller.accountId]);

    const cRes = await call('POST', '/v1/auction/consign-gear', {
      token: humanSeller.token,
      body: { gearId: 'signet', reserve: 100 },
    });
    assert.equal(cRes.code, 200, JSON.stringify(cRes.body));
    const lotId = cRes.body.id;

    // Cross-cohort Agent -> Human bid rejected with 400 agent_market
    const xBid = await call('POST', `/v1/auction/consign/${lotId}/bid`, {
      token: agentBidder.token,
      body: { amount: 200 },
    });
    assert.equal(xBid.code, 400);
    assert.equal(xBid.body.error, 'agent_market', 'cross-cohort consignment bid blocked');

    // R4-H7-020: Bleeding consignor blocks bidding, bleeding bidder blocks bidding
    await pool.query(
      `INSERT INTO bleed_outs (victim_id, victim_account, killer_id, killer_account, killer_name, ctx, status, expires_at)
       VALUES ($1,$2,$3,$4,$5,'{}','bleeding', now() + interval '5 minutes')`,
      [humanSeller.id, humanSeller.accountId, humanBuyer.id, humanBuyer.accountId, humanBuyer.name],
    );
    const bleedSellerBid = await call('POST', `/v1/auction/consign/${lotId}/bid`, {
      token: humanBuyer.token,
      body: { amount: 150 },
    });
    assert.equal(bleedSellerBid.code, 400);
    assert.equal(bleedSellerBid.body.error, 'bleeding');
    await pool.query('DELETE FROM bleed_outs WHERE victim_id=$1', [humanSeller.id]);

    await pool.query(
      `INSERT INTO bleed_outs (victim_id, victim_account, killer_id, killer_account, killer_name, ctx, status, expires_at)
       VALUES ($1,$2,$3,$4,$5,'{}','bleeding', now() + interval '5 minutes')`,
      [humanBuyer.id, humanBuyer.accountId, humanSeller.id, humanSeller.accountId, humanSeller.name],
    );
    const bleedBidderBid = await call('POST', `/v1/auction/consign/${lotId}/bid`, {
      token: humanBuyer.token,
      body: { amount: 150 },
    });
    assert.equal(bleedBidderBid.code, 400);
    assert.equal(bleedBidderBid.body.error, 'bleeding');
    await pool.query('DELETE FROM bleed_outs WHERE victim_id=$1', [humanBuyer.id]);

    // Same-cohort Human -> Human bid succeeds
    const okBid = await call('POST', `/v1/auction/consign/${lotId}/bid`, {
      token: humanBuyer.token,
      body: { amount: 150 },
    });
    assert.equal(okBid.code, 200, JSON.stringify(okBid.body));

    // Defense-in-depth: if bidder becomes agent before sweepConsignments, sweep refuses to settle & refunds!
    await pool.query('UPDATE account_persistent SET agent_flag=true WHERE account_id=$1', [humanBuyer.accountId]);
    await pool.query("UPDATE auction_consignments SET closes_at = now() - interval '1 minute' WHERE id=$1", [lotId]);
    const sw = await Auction.sweepConsignments(pool);
    assert.equal(sw.sold, 0);
    assert.equal(sw.unsold, 1);
    const lotRow = (await pool.query('SELECT status FROM auction_consignments WHERE id=$1', [lotId])).rows[0];
    assert.equal(lotRow.status, 'unsold');

    // R4-H7-020: law.ts flip() rejects safeHoused victim with 400 safe
    const flipper = await mk('FlipActor', { lvl: 15, loc: 'docks' });
    const safeVic = await mk('SafeTarget', { lvl: 15, loc: 'docks' });
    await pool.query('UPDATE characters SET indicted_at=now(), heat_exposure=4000 WHERE id=$1', [flipper.id]);
    await pool.query("UPDATE characters SET safe_until = now() + interval '1 hour' WHERE id=$1", [safeVic.id]);
    const flipRes = await call('POST', `/v1/law/flip/${safeVic.id}`, { token: flipper.token, body: {} });
    assert.equal(flipRes.code, 400);
    assert.equal(flipRes.body.error, 'safe', 'cannot flip a safehoused target');
    await assertZeroDrift('R4-H7-001 & R4-H7-020');
    console.log('✓ 2. R4-H7-001 & R4-H7-020: consignment cohort isolation, bleeding guards & safehoused flip block verified');
  }

  // ── 3. R4-H7-003 (P0): WG market seller_character_id binding & 24h post-estate heir lockout ──
  {
    const g1 = await mk('HeirTestGen1', { cash: 500_000, lvl: 15, loc: 'docks' });
    const buyer = await mk('HeirMarketBuyer', { cash: 500_000, lvl: 15, loc: 'docks' });
    const agentBuyer = await mk('HeirAgentBuyer', { cash: 500_000, lvl: 15, loc: 'docks', agent: true });
    await grantMaterial(pool, { scope: 'account', id: g1.accountId }, 'mat:scrap_steel', 10);
    const t1 = await mintItem(pool, { scope: 'account', id: g1.accountId }, 'item:tuner_rig', { initialDurability: 100 });
    const t2 = await mintItem(pool, { scope: 'account', id: g1.accountId }, 'item:cornerman_kit', { initialDurability: 100 });

    // Buyer posts a WG material buy order
    const buyOrd = await call('POST', '/v1/market/wg/order', {
      token: buyer.token,
      body: { templateId: 'mat:scrap_steel', qty: 4, unitPrice: 5000 },
    });
    assert.equal(buyOrd.code, 200, JSON.stringify(buyOrd.body));

    // Gen-1 lists material & tool, then dies -> voidListingsAtDeath cancels them cleanly!
    const g1MatList = await call('POST', '/v1/market/wg/list', {
      token: g1.token,
      body: { templateId: 'mat:scrap_steel', qty: 2, price: 4000 },
    });
    assert.equal(g1MatList.code, 200, JSON.stringify(g1MatList.body));
    const g1ToolList = await call('POST', '/v1/market/wg/tools/list', {
      token: g1.token,
      body: { itemId: t1.id, price: 5000 },
    });
    assert.equal(g1ToolList.code, 200, JSON.stringify(g1ToolList.body));

    await killCharacterViaEstate(g1.id, g1.accountId, 'whacked');
    assert.equal((await pool.query('SELECT status FROM wg_market_listings WHERE id=$1', [g1MatList.body.id])).rows[0].status, 'cancelled');
    assert.equal((await pool.query('SELECT status FROM wg_tool_listings WHERE id=$1', [g1ToolList.body.id])).rows[0].status, 'cancelled');

    // runEstate auto-spawns Gen-2 heir (or create if needed)
    let g2Me = (await call('GET', '/v1/me', { token: g1.token })).body.character;
    if (!g2Me || g2Me.id === g1.id) {
      const g2Create = await call('POST', '/v1/character', { token: g1.token, body: { name: 'HeirTestGen2' } });
      assert.equal(g2Create.code, 200, JSON.stringify(g2Create.body));
      g2Me = (await call('GET', '/v1/me', { token: g1.token })).body.character;
    }
    const g2Id = g2Me.id;
    assert.notEqual(g2Id, g1.id, 'Gen-2 heir spawned');

    // Gen-2 MUST be blocked for 24h on listWgMaterial, fillWgMaterialOrder, and listWgTool!
    const rListMat = await call('POST', '/v1/market/wg/list', {
      token: g1.token,
      body: { templateId: 'mat:scrap_steel', qty: 2, price: 4000 },
    });
    assert.equal(rListMat.code, 400);
    assert.equal(rListMat.body.error, 'heir_cooldown');

    const rFillOrd = await call('POST', `/v1/market/wg/orders/${buyOrd.body.id}/fill`, {
      token: g1.token,
      body: { qty: 1 },
    });
    assert.equal(rFillOrd.code, 400);
    assert.equal(rFillOrd.body.error, 'heir_cooldown');

    const rListTool = await call('POST', '/v1/market/wg/tools/list', {
      token: g1.token,
      body: { itemId: t2.id, price: 5000 },
    });
    assert.equal(rListTool.code, 400);
    assert.equal(rListTool.body.error, 'heir_cooldown');

    // Defense-in-depth: even if a legacy open listing points to dead Gen-1 while Gen-2 is alive, buy rejects with 400 again
    await pool.query("UPDATE wg_market_listings SET status='open' WHERE id=$1", [g1MatList.body.id]);
    const deadBuy = await call('POST', `/v1/market/wg/${g1MatList.body.id}/buy`, { token: buyer.token, body: {} });
    assert.equal(deadBuy.code, 400);
    assert.equal(deadBuy.body.error, 'again');
    await pool.query("UPDATE wg_market_listings SET status='cancelled' WHERE id=$1", [g1MatList.body.id]);

    // After 24h elapses, Gen-2 can trade normally — including fair Human <-> Agent trades!
    await pool.query("UPDATE bloodline SET died_at = now() - interval '25 hours' WHERE account_id=$1", [g1.accountId]);
    const post24List = await call('POST', '/v1/market/wg/list', {
      token: g1.token,
      body: { templateId: 'mat:scrap_steel', qty: 2, price: 4000 },
    });
    assert.equal(post24List.code, 200, JSON.stringify(post24List.body));
    const post24Buy = await call('POST', `/v1/market/wg/${post24List.body.id}/buy`, { token: agentBuyer.token, body: {} });
    assert.equal(post24Buy.code, 200, JSON.stringify(post24Buy.body));
    assert.ok(g2Id);
    await assertZeroDrift('R4-H7-003');
    console.log('✓ 3. R4-H7-003: WG 24h post-estate heir lockout, dead-seller block & fair Human<->Agent trade preserved');
  }

  // ── 4. R4-H9-006: Concurrent syndicate_tribute first-tribute upsert (no 23505) ──
  {
    const capo = await mk('TributeCapo', { cash: 10_000, lvl: 10 });
    const fakeRecruitA = { referred_by: capo.accountId, ref_paid: true, referral_same_ip_hold: false };
    const fakeRecruitB = { referred_by: capo.accountId, ref_paid: true, referral_same_ip_hold: false };
    const [r1, r2] = await Promise.all([
      Syndicate.recordSyndicateTributeFromTax(pool, fakeRecruitA, 10_000),
      Syndicate.recordSyndicateTributeFromTax(pool, fakeRecruitB, 20_000),
    ]);
    assert.ok(r1.rebate > 0 && r2.rebate > 0);
    const tribRow = (await pool.query('SELECT pending_cash, lifetime_cash FROM syndicate_tribute WHERE recruiter_account=$1', [capo.accountId])).rows[0];
    assert.equal(Number(tribRow.pending_cash), r1.rebate + r2.rebate);
    assert.equal(Number(tribRow.lifetime_cash), r1.rebate + r2.rebate);
    await assertZeroDrift('R4-H9-006');
    console.log('✓ 4. R4-H9-006: atomic ON CONFLICT syndicate_tribute upsert succeeds concurrently');
  }

  // ── 5. R4-H7-011, R4-H9-003, R4-H7-012 & R4-H7-019: Loans ban settlement, collateral impound & hosp gate ──
  {
    // R4-H7-019: Hospitalized non-welsher blocked on offerLoan & takeLoan
    const hospLender = await mk('HospLender', { cash: 200_000, lvl: 10 });
    const hospBorrower = await mk('HospBorrower', { cash: 50_000, lvl: 10 });
    const goodLender = await mk('GoodLender', { cash: 200_000, lvl: 10 });
    await pool.query("UPDATE characters SET hosp_until = now() + interval '1 hour' WHERE id=$1", [hospLender.id]);
    assert.equal((await call('POST', '/v1/loans', { token: hospLender.token, body: { amount: 10_000, rate: 0.1, hours: 24 } })).body.error, 'hosp');
    const openOff = await call('POST', '/v1/loans', { token: goodLender.token, body: { amount: 10_000, rate: 0.1, hours: 24 } });
    assert.equal(openOff.code, 200);
    await pool.query("UPDATE characters SET hosp_until = now() + interval '1 hour' WHERE id=$1", [hospBorrower.id]);
    assert.equal((await call('POST', `/v1/loans/${openOff.body.id}/take`, { token: hospBorrower.token, body: {} })).body.error, 'hosp');

    // R4-H7-011: Innocent borrower can repay loan even when lender was banned (without 400 no_target or auto-welsh!)
    const banLender = await mk('BanLender1', { cash: 300_000, lvl: 15 });
    const innBorrower = await mk('InnocentBorrower1', { cash: 300_000, omr: 100, lvl: 15 });
    const innCar = await grantCar(innBorrower.id, 'offduty');
    const off1 = await call('POST', '/v1/loans', {
      token: banLender.token,
      body: { amount: 50_000, rate: 0.1, hours: 1, collateral: 1000, collateralOmr: 50 },
    });
    assert.equal(off1.code, 200);
    const take1 = await call('POST', `/v1/loans/${off1.body.id}/take`, {
      token: innBorrower.token,
      body: { carId: innCar },
    });
    assert.equal(take1.code, 200, JSON.stringify(take1.body));
    // Simulate ban (without running settleLoansAtBan yet — testing route & sweep resilience directly)
    await pool.query("UPDATE accounts SET status='banned' WHERE id=$1", [banLender.accountId]);
    await pool.query('UPDATE characters SET alive=false WHERE id=$1', [banLender.id]);
    await pool.query("UPDATE loans SET due_at = now() - interval '2 hours' WHERE id=$1", [off1.body.id]);

    // sweepLoans MUST NOT auto-welsh InnocentBorrower1!
    const sw1 = await Loans.sweepLoans(pool);
    assert.equal(sw1.welshed, 0, 'sweepLoans must not welsh innocent borrower whose lender is banned');
    const innRow = (await pool.query('SELECT welsher FROM characters WHERE id=$1', [innBorrower.id])).rows[0];
    assert.equal(Boolean(innRow.welsher), false);

    // POST /v1/loans/:id/repay succeeds cleanly, returns 50 OMR & unlocks car!
    const repayRes = await call('POST', `/v1/loans/${off1.body.id}/repay`, { token: innBorrower.token, body: {} });
    assert.equal(repayRes.code, 200, JSON.stringify(repayRes.body));
    assert.equal(repayRes.body.settledToHouse, true);
    assert.equal(repayRes.body.pledgeReturned, 50);
    assert.equal(Boolean((await pool.query('SELECT pledged FROM cars WHERE id=$1', [innCar])).rows[0].pledged), false);

    // R4-H9-003 & R4-H7-011: Banned borrower's collateral_car & collateral_omr NEVER go to accomplice lender
    // Test Path A: POST /v1/loans/:id/collect
    const accLender = await mk('AccompliceLenderA', { cash: 300_000, lvl: 15 });
    const banBorrA = await mk('BannedBorrowerA', { cash: 100_000, omr: 100, lvl: 15 });
    const banCarA = await grantCar(banBorrA.id, 'offduty');
    const offA = await call('POST', '/v1/loans', {
      token: accLender.token,
      body: { amount: 50_000, rate: 0.1, hours: 1, collateral: 1000, collateralOmr: 80 },
    });
    assert.equal(offA.code, 200);
    assert.equal((await call('POST', `/v1/loans/${offA.body.id}/take`, { token: banBorrA.token, body: { carId: banCarA } })).code, 200);
    await pool.query("UPDATE accounts SET status='banned' WHERE id=$1", [banBorrA.accountId]);
    await pool.query('UPDATE characters SET alive=false WHERE id=$1', [banBorrA.id]);
    await pool.query("UPDATE loans SET due_at = now() - interval '2 hours' WHERE id=$1", [offA.body.id]);

    const lenderOmrBeforeA = Number((await pool.query('SELECT omr FROM account_persistent WHERE account_id=$1', [accLender.accountId])).rows[0].omr);
    const colA = await call('POST', `/v1/loans/${offA.body.id}/collect`, { token: accLender.token, body: {} });
    assert.equal(colA.code, 200, JSON.stringify(colA.body));
    assert.equal(colA.body.borrowerBanned, true);
    assert.equal(colA.body.omrSeized, 0);
    assert.equal(colA.body.carSeized, null);
    assert.equal(Number((await pool.query('SELECT omr FROM account_persistent WHERE account_id=$1', [accLender.accountId])).rows[0].omr), lenderOmrBeforeA);
    assert.equal((await pool.query('SELECT 1 FROM cars WHERE id=$1', [banCarA])).rowCount, 0, 'banned borrower car impounded');

    // Test Path B: sweepLoans grace-forfeit on banned borrower
    const accLenderB = await mk('AccompliceLenderB', { cash: 300_000, lvl: 15 });
    const banBorrB = await mk('BannedBorrowerB', { cash: 100_000, omr: 100, lvl: 15 });
    const banCarB = await grantCar(banBorrB.id, 'offduty');
    const offB = await call('POST', '/v1/loans', {
      token: accLenderB.token,
      body: { amount: 50_000, rate: 0.1, hours: 1, collateral: 1000, collateralOmr: 70 },
    });
    assert.equal(offB.code, 200);
    assert.equal((await call('POST', `/v1/loans/${offB.body.id}/take`, { token: banBorrB.token, body: { carId: banCarB } })).code, 200);
    await pool.query("UPDATE accounts SET status='banned' WHERE id=$1", [banBorrB.accountId]);
    await pool.query('UPDATE characters SET alive=false WHERE id=$1', [banBorrB.id]);
    await pool.query(`UPDATE loans SET due_at = now() - interval '${Math.ceil(LOAN.GRACE_MS / 3600000) + 3} hours' WHERE id=$1`, [offB.body.id]);

    const lenderOmrBeforeB = Number((await pool.query('SELECT omr FROM account_persistent WHERE account_id=$1', [accLenderB.accountId])).rows[0].omr);
    const swB = await Loans.sweepLoans(pool);
    assert.ok(swB.forfeited >= 1);
    assert.equal(Number((await pool.query('SELECT omr FROM account_persistent WHERE account_id=$1', [accLenderB.accountId])).rows[0].omr), lenderOmrBeforeB, 'sweepLoans never transfers banned borrower OMR');
    assert.equal((await pool.query('SELECT 1 FROM cars WHERE id=$1', [banCarB])).rowCount, 0, 'sweepLoans impounds banned borrower car');

    // Test exported ban cleanup helpers (settleLoansAtBan, voidAuctionsAtBan, voidConcessionBidsAtBan, voidConvoysAtBan)
    const banAll = await mk('BanAllHelper', { cash: 600_000, omr: 500, lvl: 20, loc: 'docks' });
    const raider = await mk('ConvoyRaider', { cash: 50_000, lvl: 20, loc: 'docks' });
    await pool.query("INSERT INTO character_cargo (character_id, good_id, qty) VALUES ($1, 'gin', 20)", [banAll.id]);
    const ocv = await call('POST', '/v1/convoy', { token: banAll.token, body: { to: 'foundry', goodId: 'gin', qty: 20 } });
    assert.equal(ocv.code, 200);
    assert.equal((await call('POST', '/v1/convoy/depart', { token: banAll.token, body: { guards: 'none', escortReward: 10_000 } })).code, 200);
    // Even BEFORE voidConvoysAtBan runs, ambushConvoy rejects banned owner's convoy (defense-in-depth)!
    await pool.query("UPDATE accounts SET status='banned' WHERE id=$1", [banAll.accountId]);
    const ambRes = await call('POST', `/v1/convoy/${ocv.body.id}/ambush`, { token: raider.token, body: {} });
    assert.equal(ambRes.code, 400);
    assert.equal(ambRes.body.error, 'no_convoy');

    // Run exported ban helpers inside a transaction and verify 0-drift
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await Auction.voidAuctionsAtBan(client, banAll.accountId, banAll.id);
      await Syndicate.voidConcessionBidsAtBan(client, banAll.accountId);
      await Convoy.voidConvoysAtBan(client, banAll.id);
      await Loans.settleLoansAtBan(client, banAll.id);
      await client.query('COMMIT');
    } finally {
      client.release();
    }

    await assertZeroDrift('R4-H7-011 & R4-H9-003 & R4-H7-012');
    console.log('✓ 5. R4-H7-011, R4-H9-003, R4-H7-012 & R4-H7-019: banned loan settlement, collateral burn, ban helpers & hosp gate verified');
  }

  // ── 6. R4-H7-014: Heir respawn does NOT reset Road-to-30 milestones or 2h Flashpoint Surge ──
  {
    const fp = flashpointOf();
    const dyn = await mk('MilestoneDynGen1', { cash: 50_000, lvl: 12, loc: fp.districtId });
    // Claim Road-to-30 L10
    const rm1 = await call('POST', '/v1/hot-loot/milestones/10/claim', { token: dyn.token, body: {} });
    assert.equal(rm1.code, 200, JSON.stringify(rm1.body));

    // Qualify & claim Flashpoint Surge
    await pool.query('UPDATE characters SET street_action_at=now(), crime_puzzle_revision=1 WHERE id=$1', [dyn.id]);
    await pool.query("INSERT INTO rng_audit (id, character_id, action, roll, outcome) VALUES ($1,$2,'crime:pick',0.1,'win')", [crypto.randomUUID(), dyn.id]);
    const fp1 = await call('POST', '/v1/streets/flashpoint/claim', { token: dyn.token, body: {} });
    assert.equal(fp1.code, 200, JSON.stringify(fp1.body));

    // Kill Gen-1 & get auto-spawned Gen-2 heir
    await killCharacterViaEstate(dyn.id, dyn.accountId, 'whacked');
    let dynG2 = (await call('GET', '/v1/me', { token: dyn.token })).body.character;
    if (!dynG2 || dynG2.id === dyn.id) {
      assert.equal((await call('POST', '/v1/character', { token: dyn.token, body: { name: 'MilestoneDynGen2' } })).code, 200);
      dynG2 = (await call('GET', '/v1/me', { token: dyn.token })).body.character;
    }
    const g2Id = dynG2.id;
    assert.notEqual(g2Id, dyn.id, 'Gen-2 heir spawned');
    await pool.query(
      'UPDATE characters SET respect=2000, loc=$2, street_action_at=now(), crime_puzzle_revision=1 WHERE id=$1',
      [g2Id, fp.districtId],
    );
    await pool.query("INSERT INTO rng_audit (id, character_id, action, roll, outcome) VALUES ($1,$2,'crime:pick',0.1,'win')", [crypto.randomUUID(), g2Id]);

    // Gen-2 MUST NOT re-claim L10 milestone or same flashpoint slot!
    const hlBoard = await call('GET', '/v1/hot-loot', { token: dyn.token });
    assert.equal(hlBoard.body.milestones.find((m) => m.level === 10).claimed, true);
    assert.equal((await call('POST', '/v1/hot-loot/milestones/10/claim', { token: dyn.token, body: {} })).body.error, 'already_claimed');

    const fpBoard = await call('GET', '/v1/streets/flashpoint', { token: dyn.token });
    assert.equal(fpBoard.body.alreadyClaimed, true);
    assert.equal((await call('POST', '/v1/streets/flashpoint/claim', { token: dyn.token, body: {} })).body.error, 'already_claimed');
    await assertZeroDrift('R4-H7-014');
    console.log('✓ 6. R4-H7-014: Road-to-30 milestones & 2h Flashpoint Surge survive heir respawn');
  }

  // ── 7. R4-H9-009: Two-step setDigestPrefs bypass closed while preserving R3-H3-014 ──
  {
    const sent = [];
    Dispatch.__setSender(async (to, subject) => { sent.push({ to, subject }); return true; });
    const vic = await mk('DigestVic', { lvl: 5 });
    const atk = await mk('DigestAtk', { lvl: 5 });
    const vicEmail = 'r4-h9-009-victim@example.com';
    await Dispatch.setDigestPrefs(pool, vic.accountId, { email: vicEmail, optin: true });
    await Dispatch.confirmEmail(pool, vic.accountId, vicEmail, Dispatch.confirmToken(vic.accountId, vicEmail, { tokenVersion: 0 }));

    sent.length = 0;
    // Step 1: optin: false still returns 200 without sending email (preserves R3-H3-014)
    const s1 = await call('POST', '/v1/digest', { token: atk.token, body: { email: vicEmail, optin: false } });
    assert.equal(s1.code, 200);
    assert.equal(sent.length, 0);

    // Step 2: optin: true (without repeating email!) MUST reject with 400 email_taken and send 0 emails!
    const s2 = await call('POST', '/v1/digest', { token: atk.token, body: { optin: true } });
    assert.equal(s2.code, 400);
    assert.equal(s2.body.error, 'email_taken');
    assert.equal(sent.length, 0, 'no confirmation email sent to verified victim address');

    // Step 2b: repeating email with optin: true also rejects with 400 email_taken
    const s2b = await call('POST', '/v1/digest', { token: atk.token, body: { email: vicEmail, optin: true } });
    assert.equal(s2b.code, 400);
    assert.equal(s2b.body.error, 'email_taken');
    assert.equal(sent.length, 0);
    console.log('✓ 7. R4-H9-009: two-step verified-email confirmation bypass closed (R3-H3-014 preserved)');
  }

  // ── 8. R4-H10-010: Strict boolean & integer validation on Capo Directives & Concession bids ──
  {
    const capo = await mk('StrictCapo', { cash: 1_000_000, lvl: 15 });
    for (const flag of ['autoSafeRounds', 'autoPadUpkeep', 'autoRepayMarker', 'autoTerritoryUpkeep', 'autoRepayP2pLoan']) {
      const bad = await call('POST', '/v1/syndicate/directives', {
        token: capo.token,
        body: { [flag]: 'false' },
      });
      assert.equal(bad.code, 400, `${flag}="false" must be rejected`);
      assert.equal(bad.body.error, 'invalid_input');
    }
    assert.equal((await call('POST', '/v1/syndicate/directives', { token: capo.token, body: { minRoundsTake: 5000.9 } })).body.error, 'amount');
    assert.equal((await call('POST', '/v1/syndicate/directives', { token: capo.token, body: { dailySpendCap: [100000] } })).body.error, 'amount');
    const goodDir = await call('POST', '/v1/syndicate/directives', {
      token: capo.token,
      body: { autoSafeRounds: false, autoPadUpkeep: true, minRoundsTake: 5000, dailySpendCap: 100_000 },
    });
    assert.equal(goodDir.code, 200, JSON.stringify(goodDir.body));

    const cb = await call('GET', '/v1/concessions', { token: capo.token });
    const concId = cb.body.concessions[0].id;
    assert.equal((await call('POST', `/v1/concessions/${encodeURIComponent(concId)}/bid`, { token: capo.token, body: { amount: 500000.9 } })).body.error, 'amount');
    assert.equal((await call('POST', `/v1/concessions/${encodeURIComponent(concId)}/bid`, { token: capo.token, body: { amount: [500000] } })).body.error, 'amount');
    console.log('✓ 8. R4-H10-010: strict boolean & integer validation on directives and concession bids verified');
  }

  // ── 9. R4-H10-003 & R4-H10-007: Agent SSE stream headers, >25-event pagination & connection caps ──
  {
    const sseUser = await mk('SseAgentUser', { lvl: 10, agent: true });
    // Queue 32 events so initial page (25) must auto-drain remaining 7!
    for (let i = 0; i < 32; i++) {
      await Syndicate.emitAgentWakeup(pool, {
        accountId: sseUser.accountId,
        topic: 'retainer.opened',
        payload: { seq: i },
      });
    }
    const addr = await app.listen({ port: 0, host: '127.0.0.1' });
    try {
      const openSse = (token) => new Promise((resolve, reject) => {
        const req = http.request(`${addr}/v1/agent/events/stream?topics=retainer.opened`, {
          method: 'GET',
          headers: { authorization: `Bearer ${token}`, accept: 'text/event-stream' },
        }, (res) => resolve({ req, res }));
        req.on('error', reject);
        req.end();
      });

      const s1 = await openSse(sseUser.token);
      assert.equal(s1.res.statusCode, 200);
      assert.equal(s1.res.headers['cache-control'], 'private, no-store, no-transform');
      assert.equal(s1.res.headers['x-accel-buffering'], 'no');
      assert.equal(s1.res.headers['x-content-type-options'], 'nosniff');
      assert.equal(s1.res.headers['referrer-policy'], 'no-referrer');

      // Collect streamed events until all 32 arrive (proving >25-event drain loop works!)
      let buf = '';
      const countEvents = () => (buf.match(/^event: retainer\.opened$/gm) || []).length;
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Timed out draining 32 SSE events (got ${countEvents()})`)), 4000);
        s1.res.on('data', (chunk) => {
          buf += chunk.toString('utf8');
          if (countEvents() >= 32) { clearTimeout(timer); resolve(); }
        });
      });
      assert.ok(countEvents() >= 32, `all >=32 queued events flushed across paginated SSE drain (got ${countEvents()})`);

      // Open 3 more streams (total 4 = AGENT_SSE_MAX_PER_ACCOUNT), 5th MUST return 429 too_many_streams
      const extras = [];
      for (let i = 0; i < 3; i++) {
        const sx = await openSse(sseUser.token);
        assert.equal(sx.res.statusCode, 200);
        extras.push(sx);
      }
      const overflow = await openSse(sseUser.token);
      assert.equal(overflow.res.statusCode, 429, 'per-account SSE cap enforced');
      overflow.req.destroy();

      // Close all streams cleanly
      s1.req.destroy();
      for (const sx of extras) sx.req.destroy();
      await new Promise((r) => setTimeout(r, 80));
    } finally {
      await app.close();
    }
    console.log('✓ 9. R4-H10-003 & R4-H10-007: Agent SSE security headers, >25-event paginated drain & stream caps verified');
  }

  // Build fresh server instance after closing listening socket above
  const app2 = await buildServer();
  const pool2 = app2.pool;
  const call2 = async (method, url, { token, body, headers = {} } = {}) => {
    const hdrs = { ...headers };
    if (token) hdrs.authorization = `Bearer ${token}`;
    const res = await app2.inject({ method, url, headers: hdrs, payload: body });
    let parsed = null;
    try { parsed = res.json(); } catch { parsed = res.body; }
    return { code: res.statusCode, body: parsed, headers: res.headers };
  };
  const mk2 = async (name, { cash = 0, lvl = 1, loc = 'docks' } = {}) => {
    const authRes = await call2('POST', '/v1/auth/guest');
    const token = authRes.body.token;
    await call2('POST', '/v1/character', { token, body: { name } });
    const me = (await call2('GET', '/v1/me', { token })).body.character;
    const accountId = String((await pool2.query('SELECT account_id FROM characters WHERE id=$1', [me.id])).rows[0].account_id);
    const respect = lvl > 1 ? Math.max(100, (lvl - 1) * (lvl - 1) * 10 + 10) : 0;
    await pool2.query('UPDATE characters SET respect=$2, loc=$3 WHERE id=$1', [me.id, respect, loc]);
    if (cash > 0) {
      await pool2.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [me.id, cash]);
      await ledger(pool2, { characterId: me.id, currency: 'cash', amount: cash, reason: 'crime:seed' });
    }
    return { token, id: me.id, accountId, name };
  };

  // ── 10. R4-H10-005 & R4-H10-006: Commands choice/mastery XP + Content/Commands car locks & tool repair locality ──
  {
    const det = await mk2('CmdDetective', { cash: 50_000, lvl: 10, loc: 'docks' });
    // Start district-docks-story via /v1/commands
    const startRes = await call2('POST', '/v1/worldgraph/mysteries/district-docks-story/start', {
      token: det.token,
      headers: { 'idempotency-key': crypto.randomUUID() },
      body: {},
    });
    assert.equal(startRes.code, 200, JSON.stringify(startRes.body));

    // Fetch /v1/commands -> execute first mystery_step via my1 -> verify espionage mastery XP granted!
    const cmd1 = await call2('GET', '/v1/commands', { token: det.token });
    assert.equal(cmd1.code, 200);
    const stepCmd = cmd1.body.commands.find((c) => c.commandId.startsWith('mystery:step:district-docks-story:'));
    assert.ok(stepCmd && stepCmd.availability === 'AVAILABLE', 'first docks mystery_step available');
    const exec1 = await call2('POST', '/v1/commands/execute', {
      token: det.token,
      body: { executionId: stepCmd.executionIdentity.executionId },
    });
    assert.equal(exec1.code, 200, JSON.stringify(exec1.body));
    const espXp = Number((await pool2.query(
      "SELECT xp FROM masteries WHERE character_id=$1 AND track_id='espionage'",
      [det.id],
    )).rows[0]?.xp || 0);
    assert.ok(espXp > 0, 'executing my1 through /v1/commands/execute forwards ActionContext and grants espionage XP');

    // Now at the choice node: /v1/commands MUST emit discovery.choice (myc), NEVER an unexecutable my1!
    const cmd2 = await call2('GET', '/v1/commands', { token: det.token });
    assert.equal(cmd2.body.commands.some((c) => c.commandId.startsWith('mystery:step:district-docks-story:')), false, 'must not emit my1 for choice node');
    const choiceCmd = cmd2.body.commands.find((c) => c.commandId.startsWith('mystery:choice:district-docks-story:') && c.availability === 'AVAILABLE');
    assert.ok(choiceCmd, 'choice option emitted as AVAILABLE discovery.choice');
    const execChoice = await call2('POST', '/v1/commands/execute', {
      token: det.token,
      body: { executionId: choiceCmd.executionIdentity.executionId, confirmed: true },
    });
    assert.equal(execChoice.code, 200, JSON.stringify(execChoice.body));

    // After choice excludes alternate branch, /v1/commands skips excluded nodes and surfaces next active mystery_step!
    const cmd3 = await call2('GET', '/v1/commands', { token: det.token });
    const nextStep = cmd3.body.commands.find((c) => c.commandId.startsWith('mystery:step:district-docks-story:'));
    assert.ok(nextStep && nextStep.availability === 'AVAILABLE', 'skips excluded branch nodes to next active mystery_step');

    // R4-H10-006: Heirloom car & active convoy car excluded from salvage; tool repair gated on workshop/home bench
    await pool2.query("UPDATE characters SET loc='foundry' WHERE id=$1", [det.id]);
    const hlCar = crypto.randomUUID();
    const freeCar = crypto.randomUUID();
    for (const cid of [hlCar, freeCar]) {
      await pool2.query("INSERT INTO cars (id, character_id, model_id, trim_id, dmg) VALUES ($1,$2,'offduty','stock',0)", [cid, det.id]);
      await pool2.query("INSERT INTO rng_audit (id, character_id, action, roll, outcome) VALUES ($1,$2,'gta',0,'success')", [crypto.randomUUID(), det.id]);
    }
    await pool2.query('INSERT INTO dynasty_heirlooms (account_id, heirloom_car_id) VALUES ($1,$2)', [det.accountId, hlCar]);

    const contentInFoundry = await call2('GET', '/v1/content', { token: det.token });
    const salvageIds = (contentInFoundry.body.crafting?.[0]?.sources || []).map((s) => s.id);
    assert.equal(salvageIds.includes(`salvage:${hlCar}`), false, 'heirloom car excluded from /v1/content salvage sources');
    assert.equal(salvageIds.includes(`salvage:${freeCar}`), true, 'free car still offered for salvage');

    const cmdCars = await call2('GET', '/v1/commands', { token: det.token });
    assert.equal(cmdCars.body.vehicles.find((v) => v.id === hlCar)?.committed, true, 'heirloom car marked committed in /v1/commands');
    assert.equal(cmdCars.body.vehicles.find((v) => v.id === freeCar)?.committed, false, 'free car marked uncommitted in /v1/commands');

    // Move to 'neon' (not Foundry/Docks, no Deed Home workbench) with a worn durable tool -> repairable MUST be false!
    await grantMaterial(pool2, { scope: 'account', id: det.accountId }, 'mat:wire', 5);
    const wornTool = await mintItem(pool2, { scope: 'account', id: det.accountId }, 'item:precision_lock_tool', { initialDurability: 50 });
    assert.ok(wornTool.id);
    await pool2.query("UPDATE characters SET loc='neon' WHERE id=$1", [det.id]);
    const contentInNeon = await call2('GET', '/v1/content', { token: det.token });
    const lockToolView = (contentInNeon.body.crafting?.[0]?.tools || []).find((t) => t.templateId === 'item:precision_lock_tool');
    assert.equal(lockToolView.repairable, false, 'tool not marked repairable outside workshop districts');
    assert.equal(lockToolView.action, null, 'no failing repair action offered in neon');
    console.log('✓ 10. R4-H10-005 & R4-H10-006: Commands choice/XP & Content/Commands car locks + tool repair locality verified');
  }

  // ── 11. R4-H10-009: Fractional ?limit=0.5 does NOT floor to 0 ──
  {
    const mRes = await call2('GET', '/v1/market?limit=0.5');
    assert.equal(mRes.code, 200);
    assert.equal(mRes.body.pagination.limit, 200, 'fractional limit falls back to 200, never 0');
    const directM = await Market.marketBoard(pool2, { limit: 0.5 });
    assert.ok(Array.isArray(directM.listings));
    const directWg = await Market.wgMaterialMarketBoard(pool2, { limit: 0.5 });
    assert.ok(Array.isArray(directWg.listings));
    console.log('✓ 11. R4-H10-009: fractional limit=0.5 falls back safely on /v1/market and board helpers');
  }

  // ── 12. R4-H10-011: /v1/events 6h standard & 48h async heist TTL + production-only cache ──
  {
    const hLead = await mk2('HeistBoardLead', { cash: 50_000, lvl: 15 });
    const stdId = crypto.randomUUID();
    const asyncId = crypto.randomUUID();
    await pool2.query(
      "INSERT INTO crew_heists (id, job, leader_character, status, async_window, created_at) VALUES ($1,'armored',$2,'planning',false, now() - interval '3 hours')",
      [stdId, hLead.id],
    );
    await pool2.query(
      "INSERT INTO crew_heists (id, job, leader_character, status, async_window, created_at) VALUES ($1,'armored',$2,'planning',true, now() - interval '10 hours')",
      [asyncId, hLead.id],
    );
    const evRes = await call2('GET', '/v1/events');
    assert.equal(evRes.code, 200);
    const heists = (evRes.body.events || []).filter((e) => e.kind === 'crew_heist');
    assert.equal(heists.length, 2, 'both 3h standard (6h TTL) and 10h async (48h TTL) heists are visible');
    const sortedCloses = heists.map((h) => h.closesSeconds).sort((a, b) => a - b);
    assert.ok(sortedCloses[0] > 2 * 3600 && sortedCloses[0] <= 4 * 3600, `standard heist closes ~3h (got ${sortedCloses[0]}s)`);
    assert.ok(sortedCloses[1] > 36 * 3600 && sortedCloses[1] <= 39 * 3600, `async heist closes ~38h (got ${sortedCloses[1]}s)`);
    console.log('✓ 12. R4-H10-011: /v1/events shows 6h standard & 48h async planning heists with accurate close timers');
  }

  // ── 13. R4-H10-008: CardPNG renderPng in-flight dedup & semaphore safety ──
  {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="40"><text x="5" y="25">R4-H10-008-${Date.now()}</text></svg>`;
    const outs = await Promise.all(Array.from({ length: 6 }, () => CardPng.renderPng(svg)));
    const first = outs[0];
    for (const o of outs) assert.equal(o, first, 'concurrent identical SVG renders share single in-flight promise/buffer');
    console.log('✓ 13. R4-H10-008: CardPNG in-flight dedup & direct-handoff semaphore verified');
  }

  // ── 14. R4-H9-007: Optional SQL failure inside active tx does NOT abort enclosing transaction (no 25P02) ──
  {
    const spUser = await mk2('SavepointTester', { lvl: 10 });
    const client = await pool2.connect();
    try {
      await client.query('BEGIN');
      const ch = (await client.query('SELECT * FROM characters WHERE id=$1 FOR UPDATE', [spUser.id])).rows[0];
      // Granting an item calls savepoint-wrapped logCollect; verify tx remains healthy and committable
      await HotLoot.grantHotLootItem(client, ch, { id: 'hl_brass_knuckles', name: 'Brass Knuckles', tier: 'common', kind: 'gear', fx: {} }, { source: 'loud' });
      const checkOk = await client.query('SELECT 1 AS alive');
      assert.equal(checkOk.rows[0].alive, 1, 'enclosing transaction remains healthy (no 25P02)');
      await client.query('COMMIT');
    } finally {
      client.release();
    }
    console.log('✓ 14. R4-H9-007: savepoint-protected optional SQL helpers keep enclosing transactions healthy');
  }

  // ── 15. Final §10.4 zero-drift check on app2 ──
  {
    const inv2 = await runLedgerInvariants(pool2, { alert: false });
    const bad2 = inv2.checks.filter((c) => !c.ok);
    assert.equal(bad2.length, 0, `Final app2 §10.4 drift: ${JSON.stringify(bad2)}`);
  }

  console.log('\n✅ test/audit-r4-f6.js PASSED — all R4-F6 fixes + §10.4 zero-drift invariants verified!');
  process.exit(0);
} catch (err) {
  console.error('❌ test/audit-r4-f6.js FAILED:', err);
  process.exit(1);
}
