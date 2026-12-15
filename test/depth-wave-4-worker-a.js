import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import Fastify from 'fastify';
import { buildServer } from './server-fixture.js';
import { AGENT_WAKEUP_TOPICS, sweepCapoDirectives } from '../src/syndicate.ts';
import { registerMcpHttp } from '../src/mcp-http.ts';
import { cluePuzzleOf } from '../src/clue-puzzles.ts';
import { cityHourOf, dayOf, hustleOf } from '../src/rules.ts';
import { runLedgerInvariants } from '../src/invariants.ts';
import { grantMaterial } from '../src/items.ts';

assert(!process.env.DATABASE_URL, 'Wave 4 Worker A suite must run against disposable PGlite.');
process.env.RATE_LIMIT = 'off';

const app = await buildServer();

async function call(method, url, token = null, payload = undefined, srv = app) {
  const res = await srv.inject({
    method,
    url,
    ...(payload !== undefined ? { payload } : {}),
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(method !== 'GET' ? { 'idempotency-key': crypto.randomUUID(), 'content-type': 'application/json' } : {}),
    },
  });
  return { status: res.statusCode, body: res.body ? res.json() : null };
}

async function rpc(body, token = null, srv = app) {
  const res = await srv.inject({
    method: 'POST',
    url: '/mcp',
    payload: body,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
  });
  return { status: res.statusCode, body: res.body ? res.json() : null };
}

async function makeAgent(name) {
  const secret = crypto.randomBytes(32).toString('base64url');
  const reg = await call('POST', '/v1/auth/agent', null, { bootstrapSecret: secret });
  assert.equal(reg.status, 200, JSON.stringify(reg.body));
  const token = reg.body.token;
  await call('POST', '/v1/auth/guest/bootstrap/ack', token, {});
  const created = await call('POST', '/v1/character', token, { name });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const me = await call('GET', '/v1/me', token);
  const accountId = app.jwt.verify(token).sub;
  return { token, accountId, charId: me.body.character.id, name };
}

async function seedLedgerCash(charId, amount) {
  await app.pool.query('UPDATE characters SET cash = cash + $2 WHERE id = $1', [charId, amount]);
  await app.pool.query(
    "INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1, $2, 'cash', $3, 'crime:test')",
    [crypto.randomUUID(), charId, amount],
  );
}

async function seedLedgerOmr(accountId, amount) {
  await app.pool.query('UPDATE account_persistent SET omr = omr + $2 WHERE account_id = $1', [accountId, amount]);
  await app.pool.query(
    "INSERT INTO transactions (id, account_id, currency, amount, reason) VALUES ($1, $2, 'omr', $3, 'prize:omr')",
    [crypto.randomUUID(), accountId, amount],
  );
}

async function actOn(token, matchFn, extraBody = {}) {
  let turnRes = await call('GET', '/v1/agent/turn', token);
  assert.equal(turnRes.status, 200, JSON.stringify(turnRes.body));
  for (let attempt = 0; attempt < 2; attempt++) {
    const turnBody = turnRes.body;
    const action = (turnBody.actions || []).find(matchFn);
    assert.ok(action, `Expected matching action in turn actions: ${(turnBody.actions || []).map((a) => `${a.id}(${a.kind})`).join(', ')}`);
    const actRes = await call('POST', '/v1/agent/act', token, {
      turnId: turnBody.turnId,
      actionId: action.id,
      ...extraBody,
    });
    if (actRes.status === 409 && actRes.body?.error === 'stale_turn' && actRes.body?.turn && attempt === 0) {
      turnRes = { status: 200, body: actRes.body.turn };
      continue;
    }
    return { turn: turnBody, action, actRes };
  }
  throw new Error('unreachable');
}

try {
  // ── 1. Zero-energy / broke wake-state & conservative policy invariants ──
  const agentA = await makeAgent('Wave4 Alpha');
  const agentB = await makeAgent('Wave4 Bravo');
  const banker = await makeAgent('Wave4 Banker');

  const stop0 = hustleOf(agentA.charId, dayOf()).stops[0];
  const awayLoc = stop0 === 'docks' ? 'neon' : 'docks';
  await app.pool.query(
    'UPDATE characters SET cash=0, energy=0, nerve=0, loc=$2, last_accrued_at=now() WHERE id=$1',
    [agentA.charId, awayLoc],
  );
  const zeroTurn = await call('GET', '/v1/agent/turn', agentA.token);
  assert.equal(zeroTurn.status, 200);
  assert.equal(zeroTurn.body.exploration.catalog.count, 40, 'exploration catalog stays at 40 systems');
  assert.deepEqual(zeroTurn.body.policy, {
    cashReserve: 1000, minArbitrageProfit: 25, allowPvP: false, allowBorrowing: false,
  }, 'default conservative policy remains 100% intact');
  assert.equal(zeroTurn.body.actions.length, 0,
    `broke/0-energy/0-nerve actor emits zero actions, got: ${zeroTurn.body.actions.map((a) => a.id).join(', ')}`);
  assert.ok(zeroTurn.body.nextWakeAt, 'broke/0-energy/0-nerve actor still receives a valid nextWakeAt');

  // Restore Agent A & B into docks with original $500 opening cash + rich stats & ledgered cash
  await app.pool.query(
    "UPDATE characters SET cash=500, loc='docks', respect=25000, energy=100, nerve=40, health=100, cunning=30, muscle=30, speed=30 WHERE id=$1",
    [agentA.charId],
  );
  await seedLedgerCash(agentA.charId, 3_500_000);
  await app.pool.query(
    "UPDATE characters SET loc='docks', respect=25000, energy=100, nerve=40, health=100, cunning=30, muscle=30, speed=30 WHERE id=$1",
    [agentB.charId],
  );
  await seedLedgerCash(agentB.charId, 1_500_000);

  // ── 2a. Favors (favor:run:*) ──
  const postFav = await call('POST', '/v1/favors', agentB.token, {
    goodId: 'gin', qty: 2, pay: 5000, district: 'docks', public: true,
  });
  assert.equal(postFav.status, 200, JSON.stringify(postFav.body));
  await app.pool.query(
    "INSERT INTO character_cargo (character_id, good_id, qty) VALUES ($1, 'gin', 2) ON CONFLICT (character_id, good_id) DO UPDATE SET qty = character_cargo.qty + 2",
    [agentA.charId],
  );
  const favRun = await actOn(agentA.token, (a) => a.id === `favor:run:${postFav.body.id}`);
  assert.equal(favRun.actRes.status, 200, JSON.stringify(favRun.actRes.body));
  assert.equal(favRun.actRes.body.result.favor, 'ran');

  // ── 2b. Corner Task (corner:claim:*) ──
  const cBoard = await call('GET', '/v1/corner', agentA.token);
  assert.equal(cBoard.status, 200);
  const firstSlot = cBoard.body.tasks[0];
  const acceptCorner = await call('POST', `/v1/corner/${firstSlot.slot}/accept`, agentA.token, {});
  assert.equal(acceptCorner.status, 200, JSON.stringify(acceptCorner.body));
  await app.pool.query(
    `INSERT INTO daily_progress (character_id, day, counters) VALUES ($1, $2, $3)
     ON CONFLICT (character_id, day) DO UPDATE SET counters = $3`,
    [agentA.charId, dayOf(), JSON.stringify({ [firstSlot.kind]: 5 })],
  );
  const cornerRun = await actOn(agentA.token, (a) => a.id === `corner:claim:${firstSlot.slot}`);
  assert.equal(cornerRun.actRes.status, 200, JSON.stringify(cornerRun.actRes.body));
  assert.equal(cornerRun.actRes.body.result.ok, true);

  // ── 2c. Boxing (boxing:train & boxing:exhibition) ──
  const recFighter = await call('POST', '/v1/boxing/recruit', agentA.token, { name: 'Iron Vito' });
  assert.equal(recFighter.status, 200, JSON.stringify(recFighter.body));
  const fighterId = recFighter.body.id;
  await app.pool.query('UPDATE fighters SET power = 18, chin = 18, speed = 18 WHERE id = $1', [fighterId]);
  const boxTrain = await actOn(agentA.token, (a) => a.kind === 'boxing_train' && a.body?.fighter === fighterId);
  assert.equal(boxTrain.actRes.status, 200, JSON.stringify(boxTrain.actRes.body));
  assert.equal(boxTrain.actRes.body.result.ok, true);
  const boxExhib = await actOn(agentA.token, (a) => a.id === `boxing:exhibition:${fighterId}`);
  assert.equal(boxExhib.actRes.status, 200, JSON.stringify(boxExhib.actRes.body));
  assert.equal(boxExhib.actRes.body.result.ok, true);
  // Cooldown now suppresses boxing:exhibition
  const afterBoxTurn = await call('GET', '/v1/agent/turn', agentA.token);
  assert.equal(afterBoxTurn.body.actions.some((a) => a.id === `boxing:exhibition:${fighterId}`), false,
    'boxing exhibition suppressed while fighter is on cooldown');

  // ── 2d. Stable (stable:train & stable:circuit) ──
  const buyDog = await call('POST', '/v1/stable/buy', agentA.token, { kind: 'dog', name: 'Docks Bullet' });
  assert.equal(buyDog.status, 200, JSON.stringify(buyDog.body));
  const racerId = buyDog.body.id;
  await app.pool.query('UPDATE racers SET speed = 18, stamina = 18, heart = 18 WHERE id = $1', [racerId]);
  const stableTrain = await actOn(agentA.token, (a) => a.kind === 'stable_train' && a.path === `/v1/stable/train/${racerId}`);
  assert.equal(stableTrain.actRes.status, 200, JSON.stringify(stableTrain.actRes.body));
  assert.equal(stableTrain.actRes.body.result.ok, true);
  const stableCircuit = await actOn(agentA.token, (a) => a.id === `stable:circuit:${racerId}`);
  assert.equal(stableCircuit.actRes.status, 200, JSON.stringify(stableCircuit.actRes.body));
  assert.equal(stableCircuit.actRes.body.result.ok, true);

  // ── 2e. Speakeasy (speakeasy:collect & speakeasy:stock) ──
  await app.pool.query("UPDATE account_persistent SET made_until = now() + interval '7 days' WHERE account_id = $1", [agentA.accountId]);
  const openClub = await call('POST', '/v1/speakeasy/docks/open', agentA.token, {});
  assert.equal(openClub.status, 200, JSON.stringify(openClub.body));
  await app.pool.query("UPDATE speakeasies SET income_at = now() - interval '3 hours' WHERE district_id = 'docks'");
  await app.pool.query(
    "INSERT INTO character_cargo (character_id, good_id, qty) VALUES ($1, 'gin', 6) ON CONFLICT (character_id, good_id) DO UPDATE SET qty = character_cargo.qty + 6",
    [agentA.charId],
  );
  const clubCollect = await actOn(agentA.token, (a) => a.id === 'speakeasy:collect');
  assert.equal(clubCollect.actRes.status, 200, JSON.stringify(clubCollect.actRes.body));
  assert.ok(clubCollect.actRes.body.result.collected > 0, 'speakeasy collect banks pending income');
  const clubStock = await actOn(agentA.token, (a) => a.kind === 'speakeasy_stock');
  assert.equal(clubStock.actRes.status, 200, JSON.stringify(clubStock.actRes.body));
  assert.equal(clubStock.actRes.body.result.cellarUnits, 10);

  // ── 2f. Clue Scrolls (v1 dig + v2 answer without leaking answerId) ──
  // Find a v1 salt whose step 1 has no hour restriction (or matches current UTC hour)
  const curHr = cityHourOf().hour;
  let v1Salt = '';
  let v1Puzzle = null;
  for (let i = 0; i < 200; i++) {
    const candidate = `v1-seed-${i}`;
    const p = cluePuzzleOf(candidate, 1);
    if (!p.window || (curHr >= p.window.lo && curHr <= p.window.hi)) {
      v1Salt = candidate;
      v1Puzzle = p;
      break;
    }
  }
  assert.ok(v1Salt && v1Puzzle, 'found open-window v1 clue salt');
  await app.pool.query('UPDATE characters SET loc=$2, energy=80 WHERE id=$1', [agentA.charId, v1Puzzle.district]);
  await app.pool.query(
    "INSERT INTO clue_scrolls (character_id, salt, step, steps, tier) VALUES ($1, $2, 1, 2, 'easy')",
    [agentA.charId, v1Salt],
  );
  const clueV1 = await actOn(agentA.token, (a) => a.id === 'clue:solve' && a.path === '/v1/clues/dig');
  assert.equal(clueV1.actRes.status, 200, JSON.stringify(clueV1.actRes.body));
  assert.equal(clueV1.actRes.body.result.ok, true);
  await app.pool.query('DELETE FROM clue_scrolls WHERE character_id=$1', [agentA.charId]);

  let v2Salt = '';
  let v2Puzzle = null;
  for (let i = 0; i < 200; i++) {
    const candidate = `trail-v2:seed-${i}`;
    const p = cluePuzzleOf(candidate, 1);
    if (!p.window || (curHr >= p.window.lo && curHr <= p.window.hi)) {
      v2Salt = candidate;
      v2Puzzle = p;
      break;
    }
  }
  assert.ok(v2Salt && v2Puzzle && v2Puzzle.version === 2, 'found open-window v2 clue salt');
  await app.pool.query('UPDATE characters SET loc=$2, energy=80 WHERE id=$1', [agentA.charId, v2Puzzle.district]);
  await app.pool.query(
    "INSERT INTO clue_scrolls (character_id, salt, step, steps, tier) VALUES ($1, $2, 1, 2, 'medium')",
    [agentA.charId, v2Salt],
  );
  const clueV2 = await actOn(
    agentA.token,
    (a) => a.id === 'clue:solve' && a.path === '/v1/clues/answer',
    { clueAnswer: v2Puzzle.answerId },
  );
  assert.equal('answerId' in (clueV2.action.puzzle || {}), false, 'v2 clue action never leaks answerId in puzzle metadata');
  assert.equal('answerId' in (clueV2.action.body || {}), false, 'v2 clue action never leaks answerId in action body');
  assert.equal(clueV2.actRes.status, 200, JSON.stringify(clueV2.actRes.body));
  assert.equal(clueV2.actRes.body.result.ok, true);
  await app.pool.query('DELETE FROM clue_scrolls WHERE character_id=$1', [agentA.charId]);
  await app.pool.query("UPDATE characters SET loc='docks', energy=100 WHERE id=$1", [agentA.charId]);

  // ── 2g. The Pen (pen:work & pen:cards alongside cellblock:work) ──
  await app.pool.query(
    "UPDATE characters SET jail_until = now() + interval '30 minutes', hole_until = NULL, cellblock_until = NULL, energy = 60 WHERE id = $1",
    [agentA.charId],
  );
  const jailedTurn = await call('GET', '/v1/agent/turn', agentA.token);
  assert.ok(jailedTurn.body.actions.some((a) => a.id === 'cellblock:work'), 'jailed turn emits cellblock:work');
  assert.ok(jailedTurn.body.actions.some((a) => a.id === 'pen:work'), 'jailed turn emits pen:work');
  assert.ok(jailedTurn.body.actions.some((a) => a.id === 'pen:cards'), 'jailed turn emits pen:cards');
  const penWork = await actOn(agentA.token, (a) => a.id === 'pen:work');
  assert.equal(penWork.actRes.status, 200, JSON.stringify(penWork.actRes.body));
  assert.ok(penWork.actRes.body.result.pay > 0);
  const penCards = await actOn(agentA.token, (a) => a.id === 'pen:cards');
  assert.equal(penCards.actRes.status, 200, JSON.stringify(penCards.actRes.body));
  assert.equal(penCards.actRes.body.result.risk, 'safe');
  await app.pool.query('UPDATE characters SET jail_until = NULL, energy = 100 WHERE id = $1', [agentA.charId]);

  // ── 2h. Underworld Errand (underworld:errand:*) ──
  await app.pool.query(
    "INSERT INTO npc_standing (character_id, npc_id, standing) VALUES ($1, 'doc', 30) ON CONFLICT (character_id, npc_id) DO UPDATE SET standing = 30",
    [agentA.charId],
  );
  const uwErrand = await actOn(agentA.token, (a) => a.id === 'underworld:errand:doc');
  assert.equal(uwErrand.actRes.status, 200, JSON.stringify(uwErrand.actRes.body));
  assert.equal(uwErrand.actRes.body.result.ok, true);

  // ── 2i. City 1.5 PvE Drill + WorldGraph Linear Mystery Step ──
  const drillStart = await actOn(agentA.token, (a) => a.kind === 'city_encounter_start');
  assert.equal(drillStart.actRes.status, 200, JSON.stringify(drillStart.actRes.body));
  assert.equal(drillStart.actRes.body.result.ok, true);
  const drillAct = await actOn(agentA.token, (a) => a.kind === 'city_encounter_act');
  assert.equal(drillAct.actRes.status, 200, JSON.stringify(drillAct.actRes.body));
  assert.equal(drillAct.actRes.body.result.ok, true);
  // Zero energy suppresses city encounter actions cleanly
  await app.pool.query('UPDATE characters SET energy = 0 WHERE id = $1', [agentA.charId]);
  const noEnergyEnc = await call('GET', '/v1/agent/turn', agentA.token);
  assert.equal(noEnergyEnc.body.actions.some((a) => a.kind === 'city_encounter_act' || a.kind === 'city_encounter_start'), false,
    'zero energy suppresses City 1.5 encounter actions');
  await app.pool.query('UPDATE characters SET energy = 100 WHERE id = $1', [agentA.charId]);

  const startedMyst = await call('POST', '/v1/worldgraph/mysteries/belladonna-demo/start', agentA.token, {});
  assert.equal(startedMyst.status, 200, JSON.stringify(startedMyst.body));
  const mystProj = await call('GET', '/v1/worldgraph/mysteries/belladonna-demo', agentA.token);
  const firstLinear = (mystProj.body?.nodes || []).find((n) => n.type === 'mystery_step');
  assert.ok(firstLinear, `mystery has linear mystery_step node: ${JSON.stringify(mystProj.body)}`);
  if (firstLinear.district) {
    await app.pool.query('UPDATE characters SET loc = $2 WHERE id = $1', [agentA.charId, firstLinear.district]);
  }
  const mystAct = await actOn(agentA.token, (a) => a.kind === 'worldgraph_mystery_step');
  assert.equal(mystAct.actRes.status, 200, JSON.stringify(mystAct.actRes.body));
  assert.ok(mystAct.actRes.body.result.instanceId || mystAct.actRes.body.result.ok, JSON.stringify(mystAct.actRes.body.result));
  await app.pool.query("UPDATE characters SET loc = 'docks' WHERE id = $1", [agentA.charId]);

  // ── 2j. Business Stock & T2 Produce, Territory Op, Citadel Collect ──
  const buyBiz = await call('POST', '/v1/business/laundromat/buy', agentA.token, {});
  assert.equal(buyBiz.status, 200, JSON.stringify(buyBiz.body));
  const bizId = buyBiz.body.id;
  const upgBiz = await call('POST', `/v1/business/${bizId}/upgrade`, agentA.token, {});
  assert.equal(upgBiz.status, 200, JSON.stringify(upgBiz.body));
  await app.pool.query(
    "INSERT INTO character_cargo (character_id, good_id, qty) VALUES ($1, 'coffee', 10) ON CONFLICT (character_id, good_id) DO UPDATE SET qty = character_cargo.qty + 10",
    [agentA.charId],
  );
  const bizStock = await actOn(agentA.token, (a) => a.id === `business:stock:${bizId}`);
  assert.equal(bizStock.actRes.status, 200, JSON.stringify(bizStock.actRes.body));
  assert.equal(bizStock.actRes.body.result.ok, true);
  const bizProd = await actOn(agentA.token, (a) => a.id === `business:produce:${bizId}`);
  assert.equal(bizProd.actRes.status, 200, JSON.stringify(bizProd.actRes.body));
  assert.equal(bizProd.actRes.body.result.op, 'business_produce');
  assert.equal(bizProd.actRes.body.result.cratesGained, 1);

  const mkGang = await call('POST', '/v1/gangs', agentA.token, { name: 'Wave Four Family', tag: 'W4F' });
  assert.equal(mkGang.status, 200, JSON.stringify(mkGang.body));
  const gangId = (await app.pool.query('SELECT gang_id FROM gang_members WHERE character_id = $1', [agentA.charId])).rows[0]?.gang_id;
  assert.ok(gangId, 'gang created and character joined as boss');
  await app.pool.query('UPDATE gangs SET treasury = treasury + 500000 WHERE id = $1', [gangId]);
  await app.pool.query(
    "INSERT INTO transactions (id, currency, amount, reason, counterparty) VALUES ($1, 'cash', 500000, 'territory:income', $2)",
    [crypto.randomUUID(), gangId],
  );
  await app.pool.query("UPDATE districts SET holder_gang = $1 WHERE id = 'docks'", [gangId]);
  const estRack = await call('POST', '/v1/territory/docks/establish', agentA.token, { kind: 'protection' });
  assert.equal(estRack.status, 200, JSON.stringify(estRack.body));
  await app.pool.query("UPDATE territory_rackets SET specialist = $1, spec_power = 40 WHERE district_id = 'docks'", [agentA.charId]);
  const terrOp = await actOn(agentA.token, (a) => a.id === 'territory:op:docks');
  assert.equal(terrOp.actRes.status, 200, JSON.stringify(terrOp.actRes.body));
  assert.equal(terrOp.actRes.body.result.ok, true);

  await app.pool.query(
    `INSERT INTO sov_structures (district_id, gang_id, tier, window_hour, upkeep_at, income_at)
     VALUES ('docks', $1, 1, $2, now(), now() - interval '12 hours')`,
    [gangId, curHr],
  );
  const sovCol = await actOn(agentA.token, (a) => a.id === 'sov:collect');
  assert.equal(sovCol.actRes.status, 200, JSON.stringify(sovCol.actRes.body));
  assert.ok(sovCol.actRes.body.result.income > 0, `sov:collect banks pending citadel tribute: ${JSON.stringify(sovCol.actRes.body.result)}`);

  // ── 2k. Loan Sharking Parity (syndicate_banker ONLY) ──
  await app.pool.query("UPDATE characters SET loc='docks', respect=25000, energy=100 WHERE id=$1", [banker.charId]);
  await seedLedgerCash(banker.charId, 500_000);
  await seedLedgerOmr(agentB.accountId, 100);
  const reqLoan = await call('POST', '/v1/loans/request', agentB.token, {
    principal: 10000, rate: 0.2, hours: 24, collateralOmr: 25,
  });
  assert.equal(reqLoan.status, 200, JSON.stringify(reqLoan.body));
  const reqLoanId = reqLoan.body.id;

  // Conservative earner must NEVER see loan:fund_request / loan:buy_paper / loan:collect
  const consTurn = await call('GET', '/v1/agent/turn', banker.token);
  assert.equal(consTurn.body.actions.some((a) => a.kind === 'loan_fund_request' || a.kind === 'loan_buy_paper' || a.kind === 'loan_collect'), false,
    'default conservative policy never emits banker loan actions');

  // Switch banker to syndicate_banker policy
  const setBanker = await call('POST', '/v1/agent/builder', banker.token, { policy: 'syndicate_banker' });
  assert.equal(setBanker.status, 200, JSON.stringify(setBanker.body));

  // Fund collateralized request via /v1/agent/act
  const fundAct = await actOn(banker.token, (a) => a.id === `loan:fund_request:${reqLoanId}`);
  assert.equal(fundAct.actRes.status, 200, JSON.stringify(fundAct.actRes.body));
  assert.equal(fundAct.actRes.body.result.loanRequest, 'funded');
  const fundedLoanId = fundAct.actRes.body.result.loanId;

  // Backdate due_at to overdue -> collect defaulted debt via /v1/agent/act
  await app.pool.query("UPDATE loans SET due_at = now() - interval '1 hour' WHERE id = $1", [fundedLoanId]);
  const colAct = await actOn(banker.token, (a) => a.id === `loan:collect:${fundedLoanId}`);
  assert.equal(colAct.actRes.status, 200, JSON.stringify(colAct.actRes.body));
  assert.equal(colAct.actRes.body.result.ok, true);

  // Secondary paper discount buy via /v1/agent/act
  const borrower2 = await makeAgent('Wave4 Debtor');
  await app.pool.query("UPDATE characters SET loc='docks', respect=5000, energy=100 WHERE id=$1", [borrower2.charId]);
  await seedLedgerCash(borrower2.charId, 50_000);
  const paperOffer = await call('POST', '/v1/loans', agentA.token, { amount: 20000, rate: 0.25, hours: 24, collateral: 0 });
  assert.equal(paperOffer.status, 200, JSON.stringify(paperOffer.body));
  const paperTaken = await call('POST', `/v1/loans/${paperOffer.body.id}/take`, borrower2.token, {});
  assert.equal(paperTaken.status, 200, JSON.stringify(paperTaken.body));
  // Owed = 25000 -> list at 18000 (28% discount)
  const paperListed = await call('POST', `/v1/loans/${paperOffer.body.id}/sell`, agentA.token, { price: 18000 });
  assert.equal(paperListed.status, 200, JSON.stringify(paperListed.body));
  const buyPaperAct = await actOn(banker.token, (a) => a.id === `loan:buy_paper:${paperOffer.body.id}`);
  assert.equal(buyPaperAct.actRes.status, 200, JSON.stringify(buyPaperAct.actRes.body));
  assert.equal(buyPaperAct.actRes.body.result.paper, 'bought');

  // ── 2l. Guaranteed Progression Claims (Book Chapters & Season Pass) ──
  const bookPre = await call('GET', '/v1/book', agentA.token);
  const ch1 = (bookPre.body?.chapters || []).find((c) => c.id === 'ch1_street_thug');
  assert.ok(ch1, 'Book chapter 1 exists');
  await app.pool.query(
    `UPDATE account_persistent
        SET onboard = '{"ob_crime":true,"ob_boost":true,"ob_bank":true,"ob_path":true,"ob_family":true,"ob_wallet":true}',
            pass_until = now() + interval '30 days',
            pass_tier = 0,
            pass_at = NULL
      WHERE account_id = $1`,
    [agentA.accountId],
  );
  for (const mId of ['m1', 'm10', 'm2', 'm11', 'm3']) {
    await app.pool.query(
      'INSERT INTO missions_done (character_id, mission_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
      [agentA.charId, mId],
    );
  }
  await app.pool.query("INSERT INTO character_guns (character_id, gun_id) VALUES ($1, 'saturday') ON CONFLICT DO NOTHING", [agentA.charId]);
  await app.pool.query("INSERT INTO cars (id, character_id, model_id, trim_id, dmg) VALUES ($1, $2, 'junker', 'stock', 0)", [crypto.randomUUID(), agentA.charId]);
  await app.pool.query("INSERT INTO rng_audit (id, character_id, action, roll, outcome) VALUES ($1, $2, 'gta', 0.1, 'success')", [crypto.randomUUID(), agentA.charId]);
  await app.pool.query("INSERT INTO character_disciplines (character_id, discipline, xp) VALUES ($1, 'stamina', 10) ON CONFLICT DO NOTHING", [agentA.charId]);
  await app.pool.query("INSERT INTO character_skills (character_id, skill_id) VALUES ($1, 'pack_mule') ON CONFLICT DO NOTHING", [agentA.charId]);
  await app.pool.query("INSERT INTO hustles (character_id, day, step) VALUES ($1, $2, 3) ON CONFLICT (character_id, day) DO UPDATE SET step = 3", [agentA.charId, dayOf()]);
  await call('POST', '/v1/bank/deposit', agentA.token, { amount: 30000 });
  const bookAct = await actOn(agentA.token, (a) => a.id === 'reward:book:ch1_street_thug');
  assert.equal(bookAct.actRes.status, 200, JSON.stringify(bookAct.actRes.body));
  assert.equal(bookAct.actRes.body.result.ok, true);

  const passAct = await actOn(agentA.token, (a) => a.id === 'reward:pass:1');
  assert.equal(passAct.actRes.status, 200, JSON.stringify(passAct.actRes.body));
  assert.equal(passAct.actRes.body.result.tier, 1);

  // ── 3. Opportunity Board Expansion (12 new categories + PII redaction) ──
  const boutId = crypto.randomUUID();
  await app.pool.query(
    `INSERT INTO boxing_bouts (id, a_char, a_fighter, a_name, b_char, b_fighter, b_name, a_form, b_form, status, resolves_at)
     VALUES ($1, $2, $3, 'Iron Vito', $4, $5, 'Glass Joe', 40, 38, 'booked', now() + interval '20 minutes')`,
    [boutId, agentA.charId, fighterId, agentB.charId, crypto.randomUUID()],
  );
  const gpId = crypto.randomUUID();
  await app.pool.query(
    "INSERT INTO grand_prix (id, status, pool, resolves_at) VALUES ($1, 'open', 0, now() + interval '20 minutes')",
    [gpId],
  );
  const stakesId = crypto.randomUUID();
  await app.pool.query(
    "INSERT INTO stakes_races (id, status, pool, resolves_at) VALUES ($1, 'open', 0, now() + interval '20 minutes')",
    [stakesId],
  );
  await app.pool.query("UPDATE speakeasies SET sale_price = 900000 WHERE district_id = 'docks'");
  const megaId = 'monument:wave4';
  await app.pool.query(
    "INSERT INTO megaprojects (id, monument, seq, target, progress, status) VALUES ($1, 'pier_arch', 0, 1000000, 250000, 'building') ON CONFLICT (id) DO NOTHING",
    [megaId],
  );
  const raidId = crypto.randomUUID();
  await app.pool.query(
    "INSERT INTO world_raids (id, npc_id, leader_character, status) VALUES ($1, 'cartel', $2, 'planning')",
    [raidId, agentA.charId],
  );
  const npcGangId = `npc_fam_${crypto.randomUUID().slice(0, 8)}`;
  await app.pool.query(
    "INSERT INTO gangs (id, name, tag) VALUES ($1, 'Red Syndicate', 'RED') ON CONFLICT (id) DO NOTHING",
    [npcGangId],
  );
  await app.pool.query(
    "INSERT INTO npc_wars (attacker_gang, npc_gang, score, ends_at, declared_by, resolved) VALUES ($1, $2, 120, now() + interval '2 hours', $3, false)",
    [gangId, npcGangId, agentA.charId],
  );
  await app.pool.query(
    "INSERT INTO estates (account_id, name, tier, gala_until) VALUES ($1, 'Villa Alpha', 2, now() + interval '2 hours') ON CONFLICT (account_id) DO UPDATE SET gala_until = now() + interval '2 hours'",
    [agentA.accountId],
  );
  const pokerTId = crypto.randomUUID();
  await app.pool.query(
    "INSERT INTO poker_tournaments (id, status, pool, resolves_at) VALUES ($1, 'open', 0, now() + interval '20 minutes')",
    [pokerTId],
  );
  const ringTblId = `ring_${crypto.randomUUID().slice(0, 8)}`;
  await app.pool.query(
    'INSERT INTO poker_tables (id, bb) VALUES ($1, 200)',
    [ringTblId],
  );
  const hlItemId = crypto.randomUUID();
  await app.pool.query(
    "INSERT INTO character_hot_loot (id, character_id, account_id, item_id, tier, kind) VALUES ($1, $2, $3, 'lucky_dice', 'rare', 'gear')",
    [hlItemId, agentB.charId, agentB.accountId],
  );
  const hlListId = crypto.randomUUID();
  await app.pool.query(
    "INSERT INTO hot_loot_listings (id, loot_id, seller_character_id, seller_account_id, seller_name, item_id, tier, kind, price_cash, status) VALUES ($1, $2, $3, $4, 'Wave4 Bravo', 'lucky_dice', 'rare', 'gear', 45000, 'open')",
    [hlListId, hlItemId, agentB.charId, agentB.accountId],
  );
  await grantMaterial(app.pool, { scope: 'account', id: agentB.accountId }, 'mat:wire', 5);
  const matListId = crypto.randomUUID();
  await app.pool.query(
    "INSERT INTO wg_market_listings (id, seller_account_id, seller_character_id, seller_name, template_id, qty, price, status) VALUES ($1, $2, $3, 'Wave4 Bravo', 'mat:wire', 5, 2000, 'open')",
    [matListId, agentB.accountId, agentB.charId],
  );

  // Inspect as banker (outside agentA's gang/club/estate and not seller of agentB's listings) so all 15 types surface
  const oppAuth = await call('GET', '/v1/opportunities', banker.token);
  assert.equal(oppAuth.status, 200, JSON.stringify(oppAuth.body));
  const oppTypes = new Set((oppAuth.body.opportunities || []).map((o) => o.type));
  for (const expectedType of [
    'boxing_main_event', 'grand_prix', 'stable_stakes', 'speakeasy_listing', 'speakeasy_open',
    'auction_lot', 'megaproject', 'citadel_siege', 'cartel_raid', 'blood_war', 'estate_gala',
    'ring_poker', 'poker_tournament', 'hot_loot_listing', 'wg_material_listing',
  ]) {
    assert.ok(oppTypes.has(expectedType), `GET /v1/opportunities surfaces ${expectedType} (got: ${[...oppTypes].join(', ')})`);
  }
  assert.ok(oppAuth.body.niches && oppAuth.body.summary && oppAuth.body.counts, 'legacy opportunity board fields intact');

  // Public unauthenticated view must redact player handles
  const oppPublic = await call('GET', '/v1/opportunities');
  assert.equal(oppPublic.status, 200);
  const pubGala = oppPublic.body.opportunities.find((o) => o.type === 'estate_gala');
  assert.equal(pubGala?.host, 'estate host', 'public opportunity board redacts gala host name');
  assert.equal(pubGala?.hostId, null, 'public opportunity board redacts gala host id');
  const pubMat = oppPublic.body.opportunities.find((o) => o.type === 'wg_material_listing');
  assert.equal(pubMat?.listingId, null, 'public opportunity board redacts material listing id');

  // ── 4. Syndicate Wakeups (12 topics) & Capo Directives (autoTerritoryUpkeep & autoRepayP2pLoan) ──
  assert.equal(AGENT_WAKEUP_TOPICS.length, 12, 'AGENT_WAKEUP_TOPICS expanded to 12 topics');
  for (const t of ['market.filled', 'loan.settled', 'b2b.opened', 'concession.outbid', 'convoy.arrived', 'war.declared', 'commission.ballot']) {
    assert.ok(AGENT_WAKEUP_TOPICS.includes(t), `AGENT_WAKEUP_TOPICS includes ${t}`);
  }
  const whReg = await call('POST', '/v1/agent/webhooks', agentA.token, {
    url: 'https://example.com/omerta-wave4-hook',
    topics: ['market.filled', 'loan.settled', 'commission.ballot'],
  });
  assert.equal(whReg.status, 200, JSON.stringify(whReg.body));

  // Capo directives: autoTerritoryUpkeep
  await app.pool.query("UPDATE territory_rackets SET upkeep_at = now() - interval '12 hours' WHERE district_id = 'docks'");
  const setDirA = await call('POST', '/v1/syndicate/directives', agentA.token, {
    autoTerritoryUpkeep: true,
    dailySpendCap: 250000,
  });
  assert.equal(setDirA.status, 200, JSON.stringify(setDirA.body));
  assert.equal(setDirA.body.directives.autoTerritoryUpkeep, true);
  assert.equal(setDirA.body.directives.autoRepayP2pLoan, false);

  // Capo directives: autoRepayP2pLoan (near-due <= 6h within conservative reserve)
  const setDirD = await call('POST', '/v1/syndicate/directives', borrower2.token, {
    autoRepayP2pLoan: true,
    dailySpendCap: 100000,
  });
  assert.equal(setDirD.status, 200, JSON.stringify(setDirD.body));
  assert.equal(setDirD.body.directives.autoRepayP2pLoan, true);
  // Move borrower2's active loan (now owned by banker) into the 2-hour near-due window
  await app.pool.query("UPDATE loans SET due_at = now() + interval '2 hours' WHERE id = $1", [paperOffer.body.id]);

  const sweepOut = await sweepCapoDirectives(app.pool);
  assert.ok(sweepOut.territoryUpkeepSettled >= 1, `autoTerritoryUpkeep settled gang turf upkeep: ${JSON.stringify(sweepOut)}`);
  assert.ok(sweepOut.p2pLoansRepaid >= 1, `autoRepayP2pLoan settled near-due P2P loan: ${JSON.stringify(sweepOut)}`);
  const loanAfterSweep = (await app.pool.query('SELECT status FROM loans WHERE id = $1', [paperOffer.body.id])).rows[0];
  assert.equal(loanAfterSweep?.status, 'repaid', 'near-due P2P loan is repaid by sweepCapoDirectives');

  // Verify conservative $1,000 cash reserve is enforced on autoRepayP2pLoan
  const reserveLoan = await call('POST', '/v1/loans', banker.token, { amount: 10000, rate: 0.1, hours: 24, collateral: 0 });
  assert.equal(reserveLoan.status, 200);
  await call('POST', `/v1/loans/${reserveLoan.body.id}/take`, borrower2.token, {});
  await app.pool.query("UPDATE loans SET due_at = now() + interval '1 hour' WHERE id = $1", [reserveLoan.body.id]);
  // Owed = 11000; set borrower2 cash to 11500 (< 11000 + 1000 reserve) via ledger-clean transfer? Just test by lowering spendCap / checking reserve without unledgered cash edits:
  const curCashB2 = Number((await app.pool.query('SELECT cash FROM characters WHERE id=$1', [borrower2.charId])).rows[0].cash);
  const bankAmt = Math.max(0, curCashB2 - 11500);
  if (bankAmt > 0) {
    await call('POST', '/v1/bank/deposit', borrower2.token, { amount: bankAmt });
  }
  await sweepCapoDirectives(app.pool);
  const reserveLoanAfter = (await app.pool.query('SELECT status FROM loans WHERE id = $1', [reserveLoan.body.id])).rows[0];
  assert.equal(reserveLoanAfter?.status, 'active', 'autoRepayP2pLoan respects $1,000 conservative cash reserve');

  // ── 5. MCP HTTP Turn/Challenge Cache Hardening (Restart, LRU, TTL, solveChallenge) ──
  const turnMcp = await rpc({
    jsonrpc: '2.0', id: 100, method: 'tools/call',
    params: { name: 'omerta_turn', arguments: { compact: true } },
  }, agentA.token);
  assert.equal(turnMcp.status, 200);

  // Simulated server restart: fresh buildServer sharing the same DB has an empty cache
  const appRestarted = await buildServer(app.pool);
  try {
    const staleAfterRestart = await rpc({
      jsonrpc: '2.0', id: 101, method: 'tools/call',
      params: { name: 'omerta_act', arguments: {} },
    }, agentA.token, appRestarted);
    assert.equal(staleAfterRestart.status, 200, 'never HTTP 500 on evicted/restarted turn cache');
    assert.equal(staleAfterRestart.body.result.isError, true);
    const parsedStale = JSON.parse(staleAfterRestart.body.result.content[0].text);
    assert.equal(parsedStale.error, 'stale_turn', `expected stale_turn after restart, got ${JSON.stringify(parsedStale)}`);
    assert.equal(parsedStale.recovery?.tool, 'omerta_turn', 'returns structured omerta_turn recovery hint');
  } finally {
    await appRestarted.close();
  }

  // Direct TTL pruning + LRU cap eviction unit verification via registerMcpHttp cacheOpts
  let fakeClock = 1_000_000;
  const miniApp = Fastify({ logger: false });
  miniApp.get('/v1/agent/turn', async (req) => {
    const authHdr = String(req.headers.authorization || '');
    const idHash = crypto.createHash('sha256').update(authHdr).digest('hex');
    return {
      turnId: `turn_${idHash}`,
      turnToken: 'tok',
      recommendedActionId: 'act:1',
      actions: [{ id: 'act:1', executable: true }],
    };
  });
  miniApp.post('/v1/agent/act', async (req) => ({
    ok: true,
    echoedTurnId: req.body?.turnId,
    echoedActionId: req.body?.actionId,
  }));
  registerMcpHttp(miniApp, {
    security: {},
    muse: {},
    cacheOpts: { turnTtlMs: 1000, turnMaxEntries: 2, challengeTtlMs: 1000, challengeMaxEntries: 2, now: () => fakeClock },
  });
  await miniApp.ready();
  try {
    // Load A, then B -> touch A (so B becomes LRU) -> load C -> B evicted, A retained!
    await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'omerta_turn', arguments: {} } }, 'tokA', miniApp);
    await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'omerta_turn', arguments: {} } }, 'tokB', miniApp);
    const actA = await rpc({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'omerta_act', arguments: {} } }, 'tokA', miniApp);
    assert.equal(actA.body.result.isError, undefined, 'tokA hits cache and refreshes LRU recency');
    await rpc({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'omerta_turn', arguments: {} } }, 'tokC', miniApp);

    const actBEvicted = await rpc({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'omerta_act', arguments: {} } }, 'tokB', miniApp);
    assert.equal(actBEvicted.body.result.isError, true, 'LRU entry tokB was evicted by maxEntries cap');
    assert.equal(JSON.parse(actBEvicted.body.result.content[0].text).error, 'stale_turn');

    const actAStill = await rpc({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'omerta_act', arguments: {} } }, 'tokA', miniApp);
    assert.equal(actAStill.body.result.isError, undefined, 'recently used tokA survived LRU eviction');

    // Advance fake clock beyond turnTtlMs -> TTL prunes tokA cleanly
    fakeClock += 1500;
    const actAExpired = await rpc({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'omerta_act', arguments: {} } }, 'tokA', miniApp);
    assert.equal(actAExpired.body.result.isError, true, 'expired entry tokA pruned by TTL');
    const expPayload = JSON.parse(actAExpired.body.result.content[0].text);
    assert.equal(expPayload.error, 'stale_turn');
    assert.equal(expPayload.recovery?.tool, 'omerta_turn');
  } finally {
    await miniApp.close();
  }

  // Verify solveChallenge: true still executes L35+ crime cleanly over /mcp
  await app.pool.query('UPDATE characters SET respect = 12500, nerve = 40, street_action_at = NULL WHERE id = $1', [agentA.charId]);
  const hiTurnMcp = await rpc({
    jsonrpc: '2.0', id: 102, method: 'tools/call',
    params: { name: 'omerta_turn', arguments: { compact: true } },
  }, agentA.token);
  const hiTurnPayload = JSON.parse(hiTurnMcp.body.result.content[0].text);
  const hiCrime = (hiTurnPayload.body.actions || []).find((a) => a.kind === 'crime' && a.minigame?.required);
  assert.ok(hiCrime, 'L35+ character has a minigame-gated crime action');
  const solveRes = await rpc({
    jsonrpc: '2.0', id: 103, method: 'tools/call',
    params: { name: 'omerta_act', arguments: { actionId: hiCrime.id, solveChallenge: true } },
  }, agentA.token);
  const solvePayload = JSON.parse(solveRes.body.result.content[0].text);
  assert.equal(solvePayload.status, 200, `solveChallenge: true succeeded: ${JSON.stringify(solvePayload)}`);

  // ── 6. §10.4 Ledger Invariants ──
  const inv = await runLedgerInvariants(app.pool);
  assert.equal(inv.ok, true, `Ledger invariants failed: ${JSON.stringify(inv.failures || inv)}`);

  console.log('✅ Wave 4 Worker A suite passed (gameplay parity, opportunity board, 12 wakeup topics + Capo directives, MCP TTL/LRU cache hardening, §10.4 zero drift)');
} finally {
  await app.close();
}
