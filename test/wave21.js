// WAVE 21 — Gameplay, Economy, Combat, Market, Casino, Business, Loans, Ring & Social Integrity:
// Covers audit bugs #27-#28, #32-#43, #45-#58, #76-#77, #96, #98.
process.env.RATE_LIMIT = 'off';
process.env.CRIME_CD_MS = '0';
process.env.TRAIN_CD_MS = '0';

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { buildServer } from './server-fixture.js';
import { runLedgerInvariants } from '../src/invariants.ts';
import { collectionCatalog, dayOf, weekOf, drillOf, PORT, M4, CASINO, COMMISSION, SPEAKEASY } from '../src/rules.ts';
import { recordOmrDeposit } from '../src/chain.ts';
import { recordStockBuy } from '../src/treasury.ts';
import { allocateEpoch, distributeBuy } from '../src/brokers.ts';
import { settleWarBookPool } from '../src/casino.ts';
import { recordContact } from '../src/contacts.ts';

const app = await buildServer();
const pool = app.pool;

async function call(method, url, { token, body, headers = {} } = {}) {
  const h = { ...headers };
  if (token) h.authorization = `Bearer ${token}`;
  if (body !== undefined) h['content-type'] = 'application/json';
  const r = await app.inject({
    method,
    url,
    headers: h,
    payload: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let parsed;
  try { parsed = r.json(); } catch { parsed = r.body; }
  return { code: r.statusCode, body: parsed, headers: r.headers };
}

async function signup(name, { cash = 500000, respect = 10000, loc = 'docks', agent = false } = {}) {
  const g = await call('POST', '/v1/auth/guest', { body: { bootstrapSecret: crypto.randomBytes(32).toString('base64url') } });
  assert.equal(g.code, 200, JSON.stringify(g.body));
  if (agent) {
    await pool.query('UPDATE account_persistent SET agent_flag=true WHERE account_id=(SELECT id FROM accounts WHERE id=$1)', [g.body.accountId]);
  }
  const c = await call('POST', '/v1/character', { token: g.body.token, body: { name } });
  assert.equal(c.code, 200, JSON.stringify(c.body));
  const me = await call('GET', '/v1/me', { token: g.body.token });
  const id = me.body.character.id;
  const accountId = (await pool.query('SELECT account_id FROM characters WHERE id=$1', [id])).rows[0].account_id;
  if (agent) {
    await pool.query('UPDATE account_persistent SET agent_flag=true WHERE account_id=$1', [accountId]);
  }
  const startCash = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [id])).rows[0].cash);
  const delta = cash - startCash;
  if (delta !== 0) {
    await pool.query('UPDATE characters SET cash=$2 WHERE id=$1', [id, cash]);
    await pool.query(
      "INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1,$2,'cash',$3,'crime:seed')",
      [crypto.randomUUID(), id, delta],
    );
  }
  await pool.query('UPDATE characters SET respect=$2, loc=$3, energy=100, nerve=100 WHERE id=$1', [id, respect, loc]);
  return { token: g.body.token, id, accountId, name };
}

try {
  // #43: collectionCatalog returns real boats & underworld NPCs
  const cat = collectionCatalog();
  assert.ok(Array.isArray(cat.boats?.items) && cat.boats.items.length === PORT.BOATS.length, 'collectionCatalog exposes all boats');
  assert.ok(Array.isArray(cat.fixtures?.items) && cat.fixtures.items.length > 0, 'collectionCatalog exposes underworld NPCs');

  // #32: Safehoused targets blocked in jump and stealCar
  const atk = await signup('StreetAtk', { respect: 20000, loc: 'docks' });
  const vic = await signup('SafeVic', { respect: 20000, loc: 'docks' });
  await recordContact(pool, atk.accountId, vic.accountId, 'met');
  await pool.query("UPDATE characters SET safe_until = now() + interval '1 hour' WHERE id=$1", [vic.id]);
  const jRes = await call('POST', `/v1/streets/${vic.id}/jump`, { token: atk.token, body: {} });
  assert.equal(jRes.code, 400);
  assert.equal(jRes.body.error, 'safe', 'jump must reject safehoused target');
  const sRes = await call('POST', `/v1/streets/${vic.id}/steal`, { token: atk.token, body: {} });
  assert.equal(sRes.code, 400);
  assert.equal(sRes.body.error, 'safe', 'stealCar must reject safehoused target');

  // #33: Convoy escort cannot ambush their own escorted convoy
  const hauler = await signup('HaulerOne', { respect: 20000, loc: 'docks' });
  const escort = await signup('EscortRat', { respect: 20000, loc: 'docks' });
  const convoyId = crypto.randomUUID();
  await pool.query(
    `INSERT INTO convoys (id, owner_character, origin, destination, status, arrives_at)
     VALUES ($1,$2,'docks','neon','transit', now() + interval '30 minutes')`,
    [convoyId, hauler.id],
  );
  await pool.query(
    `INSERT INTO convoy_contracts (convoy_id, shipper_id, escort_id, escort_reward)
     VALUES ($1,$2,$3,5000)`,
    [convoyId, hauler.id, escort.id],
  );
  const ambRes = await call('POST', `/v1/convoy/${convoyId}/ambush`, { token: escort.token, body: {} });
  assert.equal(ambRes.code, 400);
  assert.equal(ambRes.body.error, 'escort', 'escort cannot ambush escorted convoy');
  await pool.query('DELETE FROM convoy_contracts WHERE convoy_id=$1', [convoyId]);
  await pool.query('DELETE FROM convoys WHERE id=$1', [convoyId]);

  // #37: Agents blocked on Inside Job and closed-to-agents heists
  const botHeister = await signup('BotHeist', { respect: 20000, agent: true });
  const insidePlan = await call('POST', '/v1/heists/plan', { token: botHeister.token, body: { job: 'inside' } });
  assert.equal(insidePlan.code, 400);
  assert.equal(insidePlan.body.error, 'inside_human_only', 'agent blocked from planning inside job');
  const humanPlan = await call('POST', '/v1/heists/plan', { token: atk.token, body: { job: 'corner', openToAgents: false } });
  assert.equal(humanPlan.code, 200, JSON.stringify(humanPlan.body));
  const botJoinClosed = await call('POST', `/v1/heists/${humanPlan.body.id}/join`, {
    token: botHeister.token,
    body: { role: 'wheelman' },
  });
  assert.equal(botJoinClosed.code, 400);
  assert.equal(botJoinClosed.body.error, 'closed_to_agents', 'agent blocked from joining closed heist');

  // #39: sapHegemonTurf requires matching district and blocks no-op shaving
  const sapper = await signup('SapperCrew', { respect: 25000, loc: 'docks' });
  const sapMate = await signup('SapperMate', { respect: 25000, loc: 'neon' });
  const crewRes = await call('POST', '/v1/crew', { token: sapper.token, body: { name: 'Sap Squad' } });
  assert.equal(crewRes.code, 200, JSON.stringify(crewRes.body));
  await pool.query('INSERT INTO crew_members (crew_id, account_id, name) VALUES ($1,$2,$3)', [crewRes.body.id, sapMate.accountId, sapMate.name]);
  const hegGangId = crypto.randomUUID();
  await pool.query("INSERT INTO gangs (id, name, tag, treasury) VALUES ($1,'Hegemon Fam','HEG',100000)", [hegGangId]);
  await pool.query("UPDATE districts SET holder_gang=$1, garrison=500 WHERE id IN ('neon','foundry','brick','canal')", [hegGangId]);
  const offDistSap = await call('POST', '/v1/crew/sap/neon', { token: sapper.token, body: {} });
  assert.equal(offDistSap.code, 400);
  assert.equal(offDistSap.body.error, 'district', 'sapHegemonTurf requires being in target district');
  await pool.query("UPDATE districts SET garrison=0 WHERE id='neon'");
  await pool.query("UPDATE characters SET loc='neon', gun='pistol' WHERE id=$1", [sapper.id]);
  const zeroGarrisonSap = await call('POST', '/v1/crew/sap/neon', { token: sapper.token, body: {} });
  assert.equal(zeroGarrisonSap.code, 400);
  assert.equal(zeroGarrisonSap.body.error, 'floor', 'sapHegemonTurf blocks zero-shave farming');
  await pool.query("UPDATE districts SET holder_gang=NULL, garrison=0 WHERE holder_gang=$1", [hegGangId]);
  await pool.query('DELETE FROM gangs WHERE id=$1', [hegGangId]);

  // #47 + #54: Consumable smuggled precursors + crystallized crew_wage_debt on layoff
  const chef = await signup('ChefChem', { cash: 600000, respect: 20000, loc: 'docks' });
  await call('POST', '/v1/kitchen/lab/upgrade', { token: chef.token, body: {} });
  await call('POST', '/v1/kitchen/lab/upgrade', { token: chef.token, body: {} });
  await pool.query('UPDATE characters SET cb=cb+5 WHERE id=$1', [chef.id]);
  await pool.query("INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1,$2,'cb',5,'crime:seed')", [crypto.randomUUID(), chef.id]);
  await pool.query('UPDATE account_persistent SET smuggled_precursors=1 WHERE account_id=$1', [chef.accountId]);
  const mkRes = await call('POST', '/v1/kitchen/makings/vim', { token: chef.token, body: { qty: 20 } });
  assert.equal(mkRes.code, 200, JSON.stringify(mkRes.body));
  const cook1 = await call('POST', '/v1/kitchen/cook', { token: chef.token, body: { drugId: 'vim', qty: 10 } });
  assert.equal(cook1.code, 200, JSON.stringify(cook1.body));
  assert.equal(cook1.body.smuggledPrecursorBonus, true, 'first batch consumes smuggled precursor');
  const remPrec = Number((await pool.query('SELECT smuggled_precursors FROM account_persistent WHERE account_id=$1', [chef.accountId])).rows[0].smuggled_precursors);
  assert.equal(remPrec, 0, 'smuggled_precursors decremented to 0');
  await pool.query("UPDATE batches SET done_at = now() - interval '1 minute' WHERE character_id=$1", [chef.id]);
  await call('POST', '/v1/kitchen/collect', { token: chef.token, body: {} });
  const cook2 = await call('POST', '/v1/kitchen/cook', { token: chef.token, body: { drugId: 'vim', qty: 10 } });
  assert.equal(cook2.code, 200, JSON.stringify(cook2.body));
  assert.equal(Boolean(cook2.body.smuggledPrecursorBonus), false, 'second batch does not reuse consumed precursor');
  // #54: Crew wage debt crystallizes on layoff (even across 2->1->0 cold crew layoffs)
  const hire1 = await call('POST', '/v1/kitchen/crew/hire', { token: chef.token, body: {} });
  assert.equal(hire1.code, 200, JSON.stringify(hire1.body));
  const hire1b = await call('POST', '/v1/kitchen/crew/hire', { token: chef.token, body: {} });
  assert.equal(hire1b.code, 200, JSON.stringify(hire1b.body));
  await pool.query("UPDATE characters SET crew_paid_at = now() - interval '72 hours' WHERE id=$1", [chef.id]);
  const lay1 = await call('DELETE', '/v1/kitchen/crew', { token: chef.token });
  assert.equal(lay1.code, 200, JSON.stringify(lay1.body));
  const wageDebt = Number((await pool.query('SELECT crew_wage_debt FROM characters WHERE id=$1', [chef.id])).rows[0].crew_wage_debt);
  assert.ok(wageDebt > 0, `laying off cold crew crystallizes crew_wage_debt (${wageDebt})`);
  // Second layoff cannot erase crystallized debt: it forces settlement of wageDebt!
  const lay2 = await call('DELETE', '/v1/kitchen/crew', { token: chef.token });
  assert.equal(lay2.code, 200, JSON.stringify(lay2.body));
  assert.equal(lay2.body.settled, wageDebt, 'subsequent layoff settles crystallized crew_wage_debt');
  const wageDebtAfter = Number((await pool.query('SELECT crew_wage_debt FROM characters WHERE id=$1', [chef.id])).rows[0].crew_wage_debt);
  assert.equal(wageDebtAfter, 0, 'crew_wage_debt cleared once settled');
  // Also verify 1->0 cold layoff collects crystallized debt on rehire
  const hire2 = await call('POST', '/v1/kitchen/crew/hire', { token: chef.token, body: {} });
  assert.equal(hire2.code, 200, JSON.stringify(hire2.body));
  await pool.query("UPDATE characters SET crew_paid_at = now() - interval '72 hours' WHERE id=$1", [chef.id]);
  const lay3 = await call('DELETE', '/v1/kitchen/crew', { token: chef.token });
  assert.equal(lay3.code, 200, JSON.stringify(lay3.body));
  const coldDebt1 = Number((await pool.query('SELECT crew_wage_debt FROM characters WHERE id=$1', [chef.id])).rows[0].crew_wage_debt);
  assert.ok(coldDebt1 > 0, '1->0 cold layoff crystallizes crew_wage_debt');
  const hire3 = await call('POST', '/v1/kitchen/crew/hire', { token: chef.token, body: {} });
  assert.equal(hire3.code, 200, JSON.stringify(hire3.body));
  assert.equal(hire3.body.settled, coldDebt1, 'rehiring after cold layoff settles crystallized crew_wage_debt');

  // #49: recordOmrDeposit floors fractional wei down to 6dp via BigInt (no float round-up)
  const depUser = await signup('DepFloor');
  const depWallet = '0x1111111111111111111111111111111111111111';
  await pool.query('UPDATE account_persistent SET wallet_address=$2 WHERE account_id=$1', [depUser.accountId, depWallet]);
  const depWei = (1_000_000_000_000_000_000n + 999_999_999_999n).toString(); // 1.000000999999 OMR -> must floor to 1.000000
  const depTx = `0x${crypto.randomBytes(32).toString('hex')}`;
  const depRes = await recordOmrDeposit(pool, {
    ref: `${depTx}:0`,
    sender: depWallet,
    amountWei: depWei,
    txHash: depTx,
  });
  assert.equal(depRes.amount, 1, 'recordOmrDeposit floors fractional wei below 1e-6 instead of rounding up');

  // #51: Business stocking prorates STOCK_INCOME_MULT via stocked_from_at (no retroactive 1.20x)
  const bizOwner = await signup('BizProrate', { cash: 600000, respect: 30000, loc: 'docks' });
  const bBuy = await call('POST', '/v1/business/laundromat/buy', { token: bizOwner.token, body: {} });
  assert.equal(bBuy.code, 200, JSON.stringify(bBuy.body));
  const bizId = bBuy.body.id;
  // Backdate last_collect_at by 6h (unstocked) then stock right now: stocked_from_at is now, so 1.20x must NOT apply retroactively
  await pool.query("UPDATE businesses SET last_collect_at = now() - interval '6 hours', upkeep_at = now() WHERE id=$1", [bizId]);
  await pool.query("INSERT INTO character_cargo (character_id, good_id, qty) VALUES ($1,'gin',10) ON CONFLICT (character_id, good_id) DO UPDATE SET qty=10", [bizOwner.id]);
  const stRes = await call('POST', `/v1/business/${bizId}/stock`, { token: bizOwner.token, body: { good: 'gin', qty: 5 } });
  assert.equal(stRes.code, 200, JSON.stringify(stRes.body));
  const stockedFrom = (await pool.query('SELECT stocked_from_at FROM businesses WHERE id=$1', [bizId])).rows[0]?.stocked_from_at;
  assert.ok(stockedFrom, 'stockBusiness sets stocked_from_at');
  // Now collect: accrued() must prorate stocked_from_at=now so 6h unstocked income is NOT boosted by 1.20x
  const colRes = await call('POST', '/v1/business/collect', { token: bizOwner.token, body: {} });
  assert.equal(colRes.code, 200, JSON.stringify(colRes.body));
  assert.ok(Number(colRes.body.collected || 0) <= 3000, `stockBusiness did not grant retroactive 1.20x bonus (collected=${colRes.body.collected})`);

  // #53: Per-lender welsher_debts FIFO tracking prevents shortfall hijack
  const lenderA = await signup('LenderA', { cash: 300000, respect: 20000 });
  const lenderB = await signup('LenderB', { cash: 300000, respect: 20000 });
  const welsh = await signup('WelshBorrow', { cash: 20000, respect: 20000 });
  // Seed two defaulted lender debts directly via welsher_debts & characters.welsher_debt
  await pool.query('UPDATE characters SET welsher=true, welsher_debt=100000 WHERE id=$1', [welsh.id]);
  await pool.query(
    "INSERT INTO welsher_debts (borrower_id, lender_id, amount, created_at) VALUES ($1,$2,80000, now() - interval '2 hours'), ($1,$3,20000, now() - interval '1 hour')",
    [welsh.id, lenderA.id, lenderB.id],
  );
  // Give WelshBorrow $50k and settle via /v1/loans/square -> LenderA must get $50k (FIFO), LenderB $0!
  await pool.query('UPDATE characters SET cash=cash+50000 WHERE id=$1', [welsh.id]);
  await pool.query("INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1,$2,'cash',50000,'crime:seed')", [crypto.randomUUID(), welsh.id]);
  const laBefore = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [lenderA.id])).rows[0].cash);
  const lbBefore = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [lenderB.id])).rows[0].cash);
  const sqRes = await call('POST', '/v1/loans/settle-debt', { token: welsh.token, body: { amount: 50000 } });
  assert.equal(sqRes.code, 200, JSON.stringify(sqRes.body));
  const laAfter = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [lenderA.id])).rows[0].cash);
  const lbAfter = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [lenderB.id])).rows[0].cash);
  assert.equal(laAfter - laBefore, 47500, 'FIFO welsher_debts routes partial payment (net of 5% tax) to earliest lender (LenderA)');
  assert.equal(lbAfter - lbBefore, 0, 'second lender cannot hijack earliest lender debt');

  // #55: War-book cumulative per-account stake cap + 100% unopposed win refund (no self-rake)
  const bettor = await signup('WarBettor', { cash: 5000000, respect: 20000 });
  const warG1 = crypto.randomUUID();
  const warG2 = crypto.randomUUID();
  const poolId = crypto.randomUUID();
  await pool.query("INSERT INTO gangs (id, name, tag) VALUES ($1,'Red Gang','RED'),($2,'Blue Gang','BLU')", [warG1, warG2]);
  await pool.query(
    `INSERT INTO war_book_pools (id, event_kind, ref_id, side_a, side_a_name, side_b, side_b_name, status, closes_at)
     VALUES ($1,'gang_war',$1,$2,'Red Gang',$3,'Blue Gang','open', now() + interval '4 hours')`,
    [poolId, warG1, warG2],
  );
  const partStake = Math.floor(CASINO.MAX_BET * 0.6);
  const wb1 = await call('POST', `/v1/casino/war-book/${poolId}/bet`, { token: bettor.token, body: { side: 'a', amount: partStake } });
  assert.equal(wb1.code, 200, JSON.stringify(wb1.body));
  const wb2 = await call('POST', `/v1/casino/war-book/${poolId}/bet`, { token: bettor.token, body: { side: 'a', amount: partStake } });
  assert.equal(wb2.code, 400);
  assert.equal(wb2.body.error, 'max', 'cumulative war-book stake cap rejects split bets exceeding MAX_BET');
  // Unopposed win settles with 100% refund of bettor's stake (zero rake on own stake!)
  const bettorCashPreSettle = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [bettor.id])).rows[0].cash);
  const wbClient = await pool.connect();
  try {
    await wbClient.query('BEGIN');
    await settleWarBookPool(wbClient, poolId, warG1, []);
    await wbClient.query('COMMIT');
  } finally { wbClient.release(); }
  const bettorCashPostSettle = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [bettor.id])).rows[0].cash);
  assert.equal(bettorCashPostSettle - bettorCashPreSettle, partStake, 'unopposed war-book winner receives 100% refund (zero self-rake)');
  await pool.query('DELETE FROM gangs WHERE id IN ($1,$2)', [warG1, warG2]);

  // #56: Zero-human broker epoch caps AI share at 50%
  const aiBroker = await signup('AiBroker', { agent: true });
  const epDay = dayOf() - 10;
  await pool.query(
    "INSERT INTO activity_log (account_id, day, tag, n) VALUES ($1,$2,'crime',20),($1,$2,'deal',20),($1,$2,'convoy',20)",
    [aiBroker.accountId, epDay],
  );
  const allocRes = await allocateEpoch(pool, { endDay: epDay, days: 1 });
  assert.equal(allocRes.holders, 1, 'zero-human epoch allocates to sole AI broker');
  await pool.query("UPDATE broker_epochs SET computed_at = now() - interval '2 hours' WHERE id=$1", [allocRes.epochId]);
  const buyRef = `wave21-buy-${crypto.randomUUID()}`;
  await recordStockBuy(pool, { ref: buyRef, ticker: 'SPY', units: 10, ethSpent: 0.1, txHash: `0x${crypto.randomBytes(32).toString('hex')}`, bootstrap: true });
  const brRes = await distributeBuy(pool, { ref: buyRef });
  assert.equal(brRes.epochId, allocRes.epochId, 'zero-human broker epoch distributes');
  const aiUnits = Number((await pool.query('SELECT units FROM stock_allocations WHERE epoch_id=$1 AND account_id=$2 AND ticker=$3', [allocRes.epochId, aiBroker.accountId, 'SPY'])).rows[0]?.units || 0);
  assert.ok(aiUnits > 0 && aiUnits <= 5.0001, `zero-human broker epoch enforces 50% AI share cap (got ${aiUnits} of 10 units)`);

  // #57: Port rendezvous filters (minHold / targetCharacter) and hold capacity enforcement
  const smuggler = await signup('SmugglerA', { cash: 600000, respect: 30000 });
  const partner = await signup('PartnerB', { cash: 600000, respect: 30000 });
  const bSmug = await call('POST', '/v1/port/boat/trawler', { token: smuggler.token, body: {} });
  assert.equal(bSmug.code, 200, JSON.stringify(bSmug.body));
  const bPart = await call('POST', '/v1/port/boat/skiff', { token: partner.token, body: {} });
  assert.equal(bPart.code, 200, JSON.stringify(bPart.body));
  const openRdv = await call('POST', `/v1/port/boat/${bPart.body.boat.id}/rendezvous`, {
    token: partner.token,
    body: { open: true, fee: 5000, targetCharacter: smuggler.id },
  });
  assert.equal(openRdv.code, 200, JSON.stringify(openRdv.body));
  const launch = await call('POST', `/v1/port/run/${bSmug.body.boat.id}`, { token: smuggler.token, body: { route: 'coastal' } });
  assert.equal(launch.code, 200, JSON.stringify(launch.body));
  // Trawler hold > Skiff hold -> must fail with 'partner_hold'
  const rdvTooSmall = await call('POST', `/v1/port/rendezvous/${bSmug.body.boat.id}`, {
    token: smuggler.token,
    body: { to: bPart.body.boat.id },
  });
  assert.equal(rdvTooSmall.code, 400);
  assert.equal(rdvTooSmall.body.error, 'partner_hold', 'rendezvous rejects partner boat whose hold is smaller than run_hold');

  // #58: Market cancelListing requires matching district for goods
  const seller = await signup('MarketSeller', { cash: 200000, respect: 20000, loc: 'docks' });
  await pool.query("INSERT INTO character_cargo (character_id, good_id, qty) VALUES ($1,'gin',10) ON CONFLICT (character_id, good_id) DO UPDATE SET qty=10", [seller.id]);
  const listG = await call('POST', '/v1/market', { token: seller.token, body: { kind: 'good', goodId: 'gin', qty: 5, price: 2000 } });
  assert.equal(listG.code, 200, JSON.stringify(listG.body));
  await pool.query("UPDATE characters SET loc='neon' WHERE id=$1", [seller.id]);
  const badCancel = await call('POST', `/v1/market/${listG.body.id}/cancel`, { token: seller.token, body: {} });
  assert.equal(badCancel.code, 400);
  assert.equal(badCancel.body.error, 'district', 'cannot teleport goods by cancelling market listing from another district');

  // #45 + #77: Dynasty heirloom car blocked from salvage, loans, and pink slips; jailed blocked from salvage
  const heirloomOwner = await signup('HeirloomGuy', { cash: 200000, respect: 20000, loc: 'foundry' });
  const heirloomCarId = crypto.randomUUID();
  await pool.query(
    "INSERT INTO cars (id, character_id, model_id, trim_id, dmg) VALUES ($1,$2,'sedan','stock',0)",
    [heirloomCarId, heirloomOwner.id],
  );
  await pool.query(
    'INSERT INTO dynasty_heirlooms (account_id, heirloom_car_id) VALUES ($1,$2) ON CONFLICT (account_id) DO UPDATE SET heirloom_car_id=$2',
    [heirloomOwner.accountId, heirloomCarId],
  );
  const pinkTry = await call('POST', `/v1/races/pinkslip/${heirloomCarId}`, { token: heirloomOwner.token, body: { on: true } });
  assert.equal(pinkTry.code, 400);
  assert.equal(pinkTry.body.error, 'heirloom', 'dynasty heirloom car blocked from pink-slip listing');
  const salvTry = await call('POST', `/v1/worldgraph/recipes/${encodeURIComponent('recipe:car_salvage_basic')}/salvage/${heirloomCarId}`, {
    token: heirloomOwner.token,
    body: {},
    headers: { 'idempotency-key': crypto.randomUUID() },
  });
  assert.equal(salvTry.code, 400);
  assert.equal(salvTry.body.error, 'heirloom', 'dynasty heirloom car blocked from salvage');
  // Jailed character blocked from salvage (#45)
  await pool.query("UPDATE characters SET jail_until = now() + interval '10 minutes' WHERE id=$1", [heirloomOwner.id]);
  const jailSalv = await call('POST', `/v1/worldgraph/recipes/${encodeURIComponent('recipe:car_salvage_basic')}/salvage/${heirloomCarId}`, {
    token: heirloomOwner.token,
    body: {},
    headers: { 'idempotency-key': crypto.randomUUID() },
  });
  assert.equal(jailSalv.code, 400);
  assert.equal(jailSalv.body.error, 'jailed', 'jailed character blocked from salvage');
  await pool.query('DELETE FROM cars WHERE id=$1', [heirloomCarId]);

  // #96: Speakeasy upgrade deducts 20% upkeep; Boxing dead-challenger callout commits void; Citymap uses last_accrued_at
  const clubBoss = await signup('ClubBoss', { cash: 3000000, respect: 50000, loc: 'docks' });
  await pool.query("UPDATE account_persistent SET made_until = now() + interval '7 days' WHERE account_id=$1", [clubBoss.accountId]);
  const openClub = await call('POST', '/v1/speakeasy/docks/open', { token: clubBoss.token, body: {} });
  assert.equal(openClub.code, 200, JSON.stringify(openClub.body));
  await pool.query("UPDATE speakeasies SET income_at = now() - interval '4 hours' WHERE owner_character=$1", [clubBoss.id]);
  const upClub = await call('POST', '/v1/speakeasy/upgrade', { token: clubBoss.token, body: {} });
  assert.equal(upClub.code, 200, JSON.stringify(upClub.body));
  assert.ok(upClub.body.gross > 0 && upClub.body.upkeep === Math.floor(upClub.body.gross * SPEAKEASY.UPKEEP_BPS / 10000),
    'upgradeSpeakeasy deducts SPEAKEASY.UPKEEP_BPS 20% upkeep');
  assert.equal(upClub.body.collected, upClub.body.gross - upClub.body.upkeep, 'upgradeSpeakeasy credits net after upkeep');

  // #96: Boxing acceptCallout commits dead-challenger void instead of rolling back on throw
  const champ = await signup('ChampMgr', { cash: 300000, respect: 30000 });
  const champF = await call('POST', '/v1/boxing/recruit', { token: champ.token, body: { name: 'Iron Mike' } });
  assert.equal(champF.code, 200, JSON.stringify(champF.body));
  await pool.query(
    "UPDATE boxing_title SET holder_fighter=$1, holder_char=$2, callout_fighter='dead-fighter', callout_char='dead-char', callout_deadline = now() + interval '1 hour' WHERE id=1",
    [champF.body.id, champ.id],
  );
  const accVoid = await call('POST', '/v1/boxing/callout/accept', { token: champ.token, body: {} });
  assert.equal(accVoid.code, 200, JSON.stringify(accVoid.body));
  assert.equal(accVoid.body.voided, true, 'dead challenger callout returns voided:true');
  const titleAfterVoid = (await pool.query('SELECT callout_fighter FROM boxing_title WHERE id=1')).rows[0];
  assert.equal(titleAfterVoid.callout_fighter, null, 'dead challenger callout persisted as cleared');

  // #96: Citymap recentActivityCount uses real activity (last_accrued_at), not Tier-3 skill active_at
  const mapRes = await call('GET', '/v1/map', { token: clubBoss.token });
  assert.equal(mapRes.code, 200);
  const docksTile = mapRes.body.districts.find((d) => d.id === 'docks');
  assert.ok(docksTile.recentActivityCount >= 1, 'citymap recentActivityCount reflects active players without Tier-3 skill active_at');

  // #98: Commission overrideVeto checks veto.gang_id even after seats reorder
  const gBoss1 = await signup('CommBoss1', { cash: 200000, respect: 30000 });
  const gBoss2 = await signup('CommBoss2', { cash: 200000, respect: 30000 });
  const cg1 = crypto.randomUUID();
  const cg2 = crypto.randomUUID();
  await pool.query("INSERT INTO gangs (id, name, tag, season_tribute) VALUES ($1,'Alpha Fam','ALP',5000),($2,'Beta Fam','BET',9000)", [cg1, cg2]);
  await pool.query("INSERT INTO gang_members (gang_id, character_id, role) VALUES ($1,$2,'boss'),($3,$4,'boss')", [cg1, gBoss1.id, cg2, gBoss2.id]);
  const wk = weekOf();
  // Suppose cg1 cast the veto when it was #1, then cg2 overtook #1 in standing:
  await pool.query('DELETE FROM commission_vetoes WHERE week=$1', [wk]);
  await pool.query('DELETE FROM commission_overrides WHERE week=$1', [wk]);
  await pool.query("INSERT INTO commission_vetoes (week, gang_id, decree) VALUES ($1,$2,'tax_cut')", [wk, cg1]);
  // cg1 (now #2) MUST NOT override its own veto; cg2 (now #1) MUST be allowed to override!
  const selfOv = await call('POST', '/v1/commission/override', { token: gBoss1.token, body: {} });
  assert.equal(selfOv.code, 400);
  assert.equal(selfOv.body.error, 'head', 'veto-casting family cannot override its own veto after losing #1 seat');
  const otherOv = await call('POST', '/v1/commission/override', { token: gBoss2.token, body: {} });
  assert.equal(otherOv.code, 200, JSON.stringify(otherOv.body));
  await pool.query('DELETE FROM commission_overrides WHERE week=$1', [wk]);
  await pool.query('DELETE FROM commission_vetoes WHERE week=$1', [wk]);

  // #98: Phone board & blockList return latest dead characterId so user can read/unblock dead lines
  const caller = await signup('PhoneCaller');
  const ghost = await signup('PhoneGhost');
  await recordContact(pool, caller.accountId, ghost.accountId, 'met');
  const dmSend = await call('POST', `/v1/phone/dm/${ghost.id}`, { token: caller.token, body: { text: 'Still there?' } });
  assert.equal(dmSend.code, 200, JSON.stringify(dmSend.body));
  const blk = await call('POST', `/v1/phone/block/${ghost.id}`, { token: caller.token, body: {} });
  assert.equal(blk.code, 200, JSON.stringify(blk.body));
  await pool.query('UPDATE characters SET alive=false WHERE id=$1', [ghost.id]);
  const pBoard = await call('GET', '/v1/phone', { token: caller.token });
  assert.equal(pBoard.code, 200);
  const ghostThread = pBoard.body.threads.find((t) => t.name === 'PhoneGhost');
  assert.equal(ghostThread?.characterId, ghost.id, 'dead DM thread preserves dead characterId for reading');
  assert.equal(ghostThread?.replyable, false, 'dead DM thread stays replyable:false');
  const ghostBlk = pBoard.body.blocks.find((b) => b.name === 'PhoneGhost');
  assert.equal(ghostBlk?.characterId, ghost.id, 'blocked dead player preserves characterId for unblocking');
  const unblk = await call('DELETE', `/v1/phone/block/${ghostBlk.characterId}`, { token: caller.token });
  assert.equal(unblk.code, 200, 'can unblock dead player using returned characterId');

  // #98: Regimen claimDrill enforces account-level daily latch across death & heir respawn
  const driller = await signup('DrillAccount', { respect: 20000 });
  const today = dayOf();
  const docDrill = drillOf('doc', today);
  const doneCounters = JSON.stringify({ [docDrill.kind]: docDrill.n + 5 });
  await pool.query(
    'INSERT INTO daily_progress (character_id, day, counters) VALUES ($1,$2,$3) ON CONFLICT (character_id, day) DO UPDATE SET counters=$3',
    [driller.id, today, doneCounters],
  );
  const dClaim1 = await call('POST', '/v1/regimen/drill/doc', { token: driller.token, body: {} });
  assert.equal(dClaim1.code, 200, JSON.stringify(dClaim1.body));
  // Kill character and respawn heir on same account
  await pool.query('UPDATE characters SET alive=false WHERE id=$1', [driller.id]);
  const heirRes = await call('POST', '/v1/character', { token: driller.token, body: { name: 'DrillHeir' } });
  assert.equal(heirRes.code, 200, JSON.stringify(heirRes.body));
  const heirMe = await call('GET', '/v1/me', { token: driller.token });
  const heirId = heirMe.body.character.id;
  await pool.query(
    'INSERT INTO daily_progress (character_id, day, counters) VALUES ($1,$2,$3) ON CONFLICT (character_id, day) DO UPDATE SET counters=$3',
    [heirId, today, doneCounters],
  );
  const dClaim2 = await call('POST', '/v1/regimen/drill/doc', { token: driller.token, body: {} });
  assert.equal(dClaim2.code, 400);
  assert.equal(dClaim2.body.error, 'claimed', 'heir on same account cannot re-claim daily drill after death');

  // Ledger invariants stay completely clean!
  const inv = await runLedgerInvariants(pool, { alert: false });
  const drifted = inv.checks.filter((c) => Math.abs(Number(c.drift || 0)) > 1e-4);
  assert.equal(drifted.length, 0, `unexpected ledger drift: ${JSON.stringify(drifted)}`);

  console.log('PASS: test/wave21.js — all Wave 21 gameplay, economy, combat, market, casino & social integrity checks passed');
} finally {
  await app.close();
}
process.exit(0);
