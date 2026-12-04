// The autonomous turn contract: one throttled read must give an agent current state, extraction
// readiness, the human coach context, live market signals, and at least one executable JSON action.
process.env.RATE_LIMIT = 'off';
process.env.JWT_SECRET = 'test-jwt-secret-for-agent-turn';
if (process.argv.includes('--postgres')) {
  const database = new URL(process.env.COURIER_TEST_DATABASE_URL || 'http://missing');
  if (database.protocol !== 'postgresql:' || database.hostname !== '127.0.0.1'
      || !database.pathname.startsWith('/game_courier_')) throw new Error('Set COURIER_TEST_DATABASE_URL to an isolated local game_courier_ database.');
  process.env.DATABASE_URL = database.href;
  process.env.MARKET_SEED = 'courier-test-only-market-seed';
  process.env.MOD_KEY = 'courier-test-only-mod-key';
  process.env.SOCIAL_VERIFY_MODE = 'off';
}

import assert from 'node:assert/strict';
import { goodPriceOf, energyCapOf, nerveCapOf, levelOf, businessTierOf, PACING } from '../src/rules.js';
import { buildServer } from './server-fixture.js';
import { agentActionLockHooks, CREW_FIRST_CHARACTER_LOCKS } from '../src/crew.js';
import { withCharacter } from '../src/game.js';
import { payBusinessUpkeep } from '../src/business.js';

const app = await buildServer();
const call = async (method, url, { token, body, idempotencyKey } = {}) => {
  const res = await app.inject({ method, url,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}),
    }, payload: body });
  return { code: res.statusCode, body: res.json() };
};

try {
  const guest = (await call('POST', '/v1/auth/guest')).body.token;
  const token = (await call('POST', '/v1/auth/agent-key', { token: guest })).body.token;
  await call('POST', '/v1/character', { token, body: { name: 'Turn Machine' } });

  const turn = await call('GET', '/v1/agent/turn', { token });
  assert.equal(turn.code, 200, 'the agent turn endpoint is mounted and authenticated');
  assert.match(turn.body.turnId, /^turn_[0-9a-f]{64}$/,
    'every executable snapshot carries an opaque server-issued turn id');
  assert.deepEqual(turn.body.state.identity, {
    id: turn.body.state.identity.id, name: 'Turn Machine', level: 1, generation: 1, district: 'docks',
  }, 'the compact turn state identifies the living street without returning the whole sheet');
  assert.equal('character' in turn.body, false, 'the compact turn omits the read wrapper\'s full character sheet');
  assert.equal('events' in turn.body, false, 'the compact turn omits the empty mutation-event envelope');
  assert.deepEqual(turn.body.extraction, {
    stage: 'wallet_required', wallet: null, minted: false, canExtract: false,
  }, 'the turn makes the wallet and character-mint extraction gates explicit');
  await app.pool.query(
    "UPDATE account_persistent SET wallet_address='0x1111111111111111111111111111111111111111' WHERE account_id=(SELECT account_id FROM characters WHERE id=$1)",
    [turn.body.state.identity.id]);
  const linked = (await call('GET', '/v1/agent/turn', { token })).body;
  assert.equal(linked.extraction.stage, 'character_mint_required',
    'linking a wallet advances the agent to the mandatory character-mint gate');
  await app.pool.query(
    'UPDATE account_persistent SET minted=true WHERE account_id=(SELECT account_id FROM characters WHERE id=$1)',
    [turn.body.state.identity.id]);
  process.env.CHAIN_ID = '1';
  process.env.VOUCHER_CLAIM_ADDRESS = 'not-an-address';
  process.env.VOUCHER_SIGNER_PK = 'not-a-private-key';
  const minted = (await call('GET', '/v1/agent/turn', { token })).body;
  assert.deepEqual(minted.extraction, {
    stage: 'rail_dormant', wallet: '0x1111111111111111111111111111111111111111', minted: true, canExtract: false,
  }, 'minting completes the account prerequisites but malformed chain configuration still fails closed');
  delete process.env.CHAIN_ID;
  delete process.env.VOUCHER_CLAIM_ADDRESS;
  delete process.env.VOUCHER_SIGNER_PK;
  assert.ok(turn.body.coach?.label && Array.isArray(turn.body.coachPlan), 'the turn carries the personalized coach queue');
  assert.ok(turn.body.opportunities?.summary && turn.body.opportunities?.niches,
    'the turn includes the live economic signals that previously required a second throttled read');
  assert.ok(turn.body.exploration, 'Agent Turn v3 requires the read-only exploration sibling');
  assert.deepEqual(turn.body.exploration.catalog, { scope: 'engagement_systems', version: 1, count: 40 },
    'Agent Turn v3 requires the canonical coverage catalog as a read-only sibling');
  assert.equal(turn.body.exploration.next?.systemId, 'streets-crime',
    'a fresh agent sees exactly one eligible unvisited exploration system');
  for (const key of ['id', 'kind', 'method', 'path', 'body', 'executable', 'score', 'rank', 'ev', 'cost', 'reward', 'risk']) {
    assert.equal(key in turn.body.exploration.next, false,
      `exploration never leaks the executable/EV field ${key}`);
  }
  assert.equal(turn.body.actions.some((action) => action.id === turn.body.exploration.next.systemId), false,
    'the exploration recommendation is never inserted into the executable action queue');

  // Account visit evidence is deliberately outside turn authority. Mutating telemetry changes the
  // read-only recommendation while preserving every action descriptor, rank, score, turn id, and EV recommendation.
  const coverageBaseline = (await call('GET', '/v1/agent/turn', { token })).body;
  const turnAccountId = (await app.pool.query('SELECT account_id FROM characters WHERE id=$1',
    [turn.body.state.identity.id])).rows[0].account_id;
  await app.pool.query(
    "INSERT INTO telemetry (id,account_id,event,props) VALUES ('agent-turn-explore-visit',$1,'crime_attempt','{}')",
    [turnAccountId]);
  const exploredTurn = (await call('GET', '/v1/agent/turn', { token })).body;
  assert.equal(exploredTurn.exploration.progress.visited, coverageBaseline.exploration.progress.visited + 1,
    'classified telemetry advances exploration coverage');
  assert.notDeepEqual(exploredTurn.exploration, coverageBaseline.exploration,
    'visit evidence changes the exploration sibling');
  assert.deepEqual(exploredTurn.actions, coverageBaseline.actions,
    'visit evidence cannot change action descriptors, ranks, scores, or EV');
  assert.equal(exploredTurn.recommendedActionId, coverageBaseline.recommendedActionId,
    'visit evidence cannot change the EV recommendation');
  assert.equal(exploredTurn.turnId, coverageBaseline.turnId,
    'exploration is omitted from the authority fingerprint');
  const explorationRejected = await call('POST', '/v1/agent/act', {
    token, idempotencyKey: 'agent-turn-exploration-rejected',
    body: { turnId: exploredTurn.turnId, actionId: coverageBaseline.exploration.next.systemId },
  });
  assert.equal(explorationRejected.code, 400,
    'the canonical executor refuses an exploration system id');
  assert.equal(explorationRejected.body.error, 'unknown_action',
    'an exploration id receives the ordinary stable unknown-action refusal');

  const crime = turn.body.actions.find((a) => a.kind === 'crime');
  assert.deepEqual({ method: crime?.method, path: crime?.path, body: crime?.body, executable: crime?.executable }, {
    method: 'POST', path: '/v1/crimes/stereo', body: { approach: 'standard' }, executable: true,
  }, 'the turn exposes a currently executable action as structured method/path/body JSON');
  assert.deepEqual(crime.cost, { nerve: 3 }, 'the action declares its exact immediate cost');
  assert.deepEqual(crime.reward.cash, { min: 90, max: 260 }, 'the action declares the published reward range');
  assert.equal(crime.risk.baseSuccessPct, 78, 'the action labels the published base rate as an estimate');
  assert.equal('successPct' in crime.risk, false, 'the action never presents the base rate as a personalized exact chance');
  assert.ok(turn.body.actions.every((action) => Number.isFinite(action.score) && action.ev?.basis),
    'every executable action carries a transparent expected-value score and basis');
  assert.deepEqual(turn.body.actions.map((action) => action.rank),
    turn.body.actions.map((_, index) => index + 1), 'the executable actions expose their one-based EV rank');
  assert.ok(turn.body.actions.every((action, index, actions) => index === 0 || actions[index - 1].score >= action.score),
    'the executable action queue is sorted from highest to lowest expected value');
  assert.equal(turn.body.recommendedActionId, turn.body.actions[0].id,
    'the turn names the highest-ranked executable action without making the agent infer it');
  assert.deepEqual(turn.body.ranking, {
    method: 'cash_equivalent', cashUnit: 'dollars', respectCashValue: 25,
    liabilityProtectionWeight: 1.25, refreshAfterEveryAction: true,
  }, 'the turn publishes the scoring policy and requires a fresh observation after every mutation');
  assert.equal(turn.body.policy.cashReserve, 1000,
    'the planner publishes the cash floor it will preserve when sizing investments');

  // Guaranteed server-side reward claims belong in the same EV queue. They must be derived from
  // the mounted boards and executed through /v1/agent/act, never reconstructed or paid by the MCP.
  await app.pool.query('UPDATE characters SET lc_crime=1 WHERE id=$1', [turn.body.state.identity.id]);
  const onboardTurn = (await call('GET', '/v1/agent/turn', { token })).body;
  const onboardClaim = onboardTurn.actions.find((action) => action.id === 'reward:onboard:ob_crime');
  assert.deepEqual({ kind: onboardClaim?.kind, method: onboardClaim?.method,
    path: onboardClaim?.path, body: onboardClaim?.body, risk: onboardClaim?.risk }, {
    kind: 'onboard_claim', method: 'POST', path: '/v1/onboard/ob_crime/claim',
    body: {}, risk: { level: 'none' },
  }, 'a ready First Week payout becomes its exact mounted, risk-free claim descriptor');
  assert.equal(onboardClaim?.ev?.confidence, 1,
    'a ready deterministic reward is ranked at full confidence');
  assert.match(onboardTurn.recommendedActionId, /^reward:onboard:/,
    'a guaranteed onboarding payout outranks the starter crime');
  assert.equal(onboardTurn.actions.some((action) => action.id === 'reward:onboard:ob_boost'), false,
    'an unfinished onboarding task is not executable');
  assert.equal(onboardTurn.actions.some((action) => action.kind === 'social_claim'), false,
    'human-only and proof-deferred social rewards are never synthesized');
  const onboardPaid = await call('POST', '/v1/agent/act', {
    token, idempotencyKey: 'agent-turn-onboard-claim',
    body: { turnId: onboardTurn.turnId, actionId: onboardClaim.id },
  });
  assert.equal(onboardPaid.code, 200,
    'the authoritative turn executor closes a ready onboarding reward loop');
  assert.equal(onboardPaid.body.result.cash, 500,
    'the executor delegates to the canonical onboarding payout');
  assert.equal(onboardPaid.body.turn.actions.some((action) => action.id === onboardClaim.id), false,
    'a paid onboarding action disappears from the returned replacement turn');

  const accountId = (await app.pool.query('SELECT account_id FROM characters WHERE id=$1',
    [turn.body.state.identity.id])).rows[0].account_id;
  const identity = (await app.pool.query('SELECT auth_provider,auth_subject FROM accounts WHERE id=$1',
    [accountId])).rows[0];
  const socialEnv = Object.fromEntries(['SOCIAL_VERIFY_MODE', 'X_BEARER_TOKEN', 'X_TARGET_USER_ID']
    .map((key) => [key, process.env[key]]));
  try {
    process.env.SOCIAL_VERIFY_MODE = 'live';
    process.env.X_BEARER_TOKEN = 'agent-turn-test-bearer';
    process.env.X_TARGET_USER_ID = 'agent-turn-target';
    await app.pool.query("UPDATE accounts SET auth_provider='x',auth_subject='agent-turn-player' WHERE id=$1",
      [accountId]);
    const proofDeferred = (await call('GET', '/v1/agent/turn', { token })).body;
    assert.equal(proofDeferred.actions.some((action) => action.id === 'reward:onboard:ob_x'), false,
      'a social card whose proof is deferred to an external verifier is never executable');
  } finally {
    await app.pool.query('UPDATE accounts SET auth_provider=$1,auth_subject=$2 WHERE id=$3',
      [identity.auth_provider, identity.auth_subject, accountId]);
    for (const [key, value] of Object.entries(socialEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }

  const dailyBoard = (await call('GET', '/v1/daily', { token })).body;
  const readyDaily = dailyBoard.jobs.find((job) => !job.blocked);
  assert(readyDaily, 'the daily board exposes at least one structurally executable contract');
  await app.pool.query(
    'INSERT INTO daily_progress (character_id,day,counters,claimed) VALUES ($1,$2,$3,$4)',
    [turn.body.state.identity.id, dailyBoard.day,
      JSON.stringify({ [readyDaily.kind]: readyDaily.goal }), '[]']);
  const dailyTurn = (await call('GET', '/v1/agent/turn', { token })).body;
  const dailyClaim = dailyTurn.actions.find((action) => action.id === `reward:daily:${readyDaily.id}`);
  assert.deepEqual({ kind: dailyClaim?.kind, method: dailyClaim?.method,
    path: dailyClaim?.path, body: dailyClaim?.body, confidence: dailyClaim?.ev?.confidence }, {
    kind: 'daily_claim', method: 'POST', path: `/v1/daily/${readyDaily.id}/claim`,
    body: {}, confidence: 1,
  }, 'a completed unblocked daily becomes its exact mounted claim descriptor');
  const dailyPaid = await call('POST', '/v1/agent/act', {
    token, idempotencyKey: 'agent-turn-daily-claim',
    body: { turnId: dailyTurn.turnId, actionId: dailyClaim.id },
  });
  assert.equal(dailyPaid.code, 200,
    'the authoritative turn executor closes a ready daily reward loop');
  assert.equal(dailyPaid.body.result.payout, dailyClaim.ev.cash,
    'the daily descriptor and canonical payout agree exactly');
  assert.equal(dailyPaid.body.turn.actions.some((action) => action.id === dailyClaim.id), false,
    'a paid daily action disappears from the returned replacement turn');

  await app.pool.query("UPDATE characters SET path='gun' WHERE id=$1", [turn.body.state.identity.id]);
  const careerTurn = (await call('GET', '/v1/agent/turn', { token })).body;
  const careerClaim = careerTurn.actions.find((action) => action.id === 'reward:career:ca_path');
  assert.deepEqual({ kind: careerClaim?.kind, method: careerClaim?.method,
    path: careerClaim?.path, body: careerClaim?.body, cash: careerClaim?.ev?.cash }, {
    kind: 'career_claim', method: 'POST', path: '/v1/career/ca_path', body: {}, cash: 1000,
  }, 'a ready open career rung becomes its exact mounted claim descriptor');
  assert.equal(careerTurn.actions.some((action) => action.id === 'reward:career:ca_strap'), false,
    'an incomplete career rung stays outside the executable queue');
  const careerPaid = await call('POST', '/v1/agent/act', {
    token, idempotencyKey: 'agent-turn-career-claim',
    body: { turnId: careerTurn.turnId, actionId: careerClaim.id },
  });
  assert.equal(careerPaid.code, 200,
    'the authoritative turn executor closes a ready career reward loop');
  assert.equal(careerPaid.body.result.pay, 1000,
    'the executor delegates to the canonical career payout');
  assert.equal(careerPaid.body.turn.actions.some((action) => action.id === careerClaim.id), false,
    'a paid career action disappears from the returned replacement turn');
  await app.pool.query(
    'UPDATE account_persistent SET onboard=$2 WHERE account_id=(SELECT account_id FROM characters WHERE id=$1)',
    [turn.body.state.identity.id, JSON.stringify({ ob_crime: true, ob_boost: true, ob_bank: true,
      ob_path: true, ob_family: true, ob_wallet: true })]);

  await app.pool.query('UPDATE characters SET cash=5000, respect=4000 WHERE id=$1', [turn.body.state.identity.id]);
  const fundedTurn = (await call('GET', '/v1/agent/turn', { token })).body;
  assert.ok(fundedTurn.plans.every((plan, index, plans) => index === 0 || plans[index - 1].score >= plan.score),
    'multi-step plans are EV-ranked independently of the immediate action queue');
  const arbitragePlan = fundedTurn.plans.find((plan) => plan.kind === 'arbitrage');
  assert(arbitragePlan?.ev?.cash > 0 && arbitragePlan.quantity > 0,
    `the deterministic market signal becomes a profitable sized arbitrage plan (${JSON.stringify(arbitragePlan)})`);
  assert.equal(arbitragePlan.refreshAfterStep, true,
    'multi-step market plans require a fresh turn after every state-changing leg');
  const arbitrageNext = fundedTurn.actions.find((action) => action.id === arbitragePlan.nextActionId);
  assert.equal(arbitrageNext?.planId, arbitragePlan.id,
    'only the plan\'s currently valid next step is promoted into the executable queue');
  const expectedArbitragePath = fundedTurn.state.identity.district === arbitragePlan.buyIn
    ? '/v1/goods/buy' : `/v1/travel/${arbitragePlan.buyIn}`;
  assert.equal(arbitrageNext.path, expectedArbitragePath,
    'the arbitrage plan starts with travel or purchase according to live location');
  await app.pool.query('UPDATE characters SET cash=500 WHERE id=$1', [turn.body.state.identity.id]);

  await app.pool.query('UPDATE characters SET loc=$2 WHERE id=$1',
    [turn.body.state.identity.id, arbitragePlan.buyIn]);
  await app.pool.query('INSERT INTO character_cargo (character_id,good_id,qty) VALUES ($1,$2,2)',
    [turn.body.state.identity.id, arbitragePlan.route[1].good]);
  const loadedTurn = (await call('GET', '/v1/agent/turn', { token })).body;
  const loadedPlan = loadedTurn.plans.find((plan) => plan.id === arbitragePlan.id);
  const sellward = loadedTurn.actions.find((action) => action.id === loadedPlan?.nextActionId);
  assert.deepEqual({ status: loadedPlan?.status, quantity: loadedPlan?.quantity, path: sellward?.path }, {
    status: 'travel_to_sell', quantity: 2, path: `/v1/travel/${arbitragePlan.sellIn}`,
  }, 'after acquisition, a fresh turn advances the same plan toward its sale district');
  await app.pool.query('DELETE FROM character_cargo WHERE character_id=$1', [turn.body.state.identity.id]);
  await app.pool.query("UPDATE characters SET loc='docks', respect=0 WHERE id=$1", [turn.body.state.identity.id]);

  await app.pool.query(
    "INSERT INTO businesses (id,character_id,kind,tier,last_collect_at,upkeep_at) VALUES ('agent-front',$1,'laundromat',1,now()-interval '1 hour',now())",
    [turn.body.state.identity.id]);
  const frontTurn = (await call('GET', '/v1/agent/turn', { token })).body;
  const collectFronts = frontTurn.actions.find((action) => action.kind === 'business_collect');
  assert.deepEqual({ method: collectFronts?.method, path: collectFronts?.path, body: collectFronts?.body }, {
    method: 'POST', path: '/v1/business/collect', body: {},
  }, 'banked front income becomes a directly executable passive-collection action');
  assert(collectFronts.ev.cash >= Math.floor(businessTierOf('laundromat', 1).incomePerHr * 0.99),
    `the front collection score uses the live server-computed pending take (${collectFronts?.ev?.cash})`);
  assert.equal(frontTurn.recommendedActionId, collectFronts.id,
    'a large deterministic passive take outranks the starter crime');
  await app.pool.query("DELETE FROM businesses WHERE id='agent-front'");
  const beforeExpansion = (await app.pool.query('SELECT cash,respect,energy,nerve FROM characters WHERE id=$1', [turn.body.state.identity.id])).rows[0];
  await app.pool.query('UPDATE characters SET cash=50000000,respect=10000000 WHERE id=$1', [turn.body.state.identity.id]);
  const expansion = (await call('GET', '/v1/agent/turn', { token })).body;
  const openFront = expansion.actions.find(action => action.kind === 'business_buy' && action.path === '/v1/business/laundromat/buy');
  assert(openFront, 'An eligible funded agent can discover existing front ownership');
  assert.equal(openFront.ev.cash, -250000, 'Investment does not claim immediate profit');
  assert.deepEqual(openFront.body, {});
  assert(openFront.reward.projectedNetPerHr > 0);
  const boughtFront = await call('POST', '/v1/agent/act', { token, idempotencyKey: 'agent-front-buy', body: { turnId: expansion.turnId, actionId: openFront.id } });
  assert.equal(boughtFront.code, 200);
  const boughtRows = (await app.pool.query('SELECT id,tier FROM businesses WHERE character_id=$1', [turn.body.state.identity.id])).rows;
  assert.equal(boughtRows.length, 1); assert.equal(boughtRows[0].tier, 1);
  assert.equal(Number((await app.pool.query('SELECT cash FROM characters WHERE id=$1', [turn.body.state.identity.id])).rows[0].cash), 49750000);
  await app.pool.query("UPDATE businesses SET upkeep_at=now()-interval '1 minute',last_collect_at=now()-interval '1 hour' WHERE character_id=$1", [turn.body.state.identity.id]);
  const buyReplay = await call('POST', '/v1/agent/act', { token, idempotencyKey: 'agent-front-buy', body: { turnId: expansion.turnId, actionId: openFront.id } });
  assert([200, 409].includes(buyReplay.code));
  assert.equal((await app.pool.query('SELECT id FROM businesses WHERE character_id=$1', [turn.body.state.identity.id])).rows.length, 1);
  assert.equal(Number((await app.pool.query('SELECT cash FROM characters WHERE id=$1', [turn.body.state.identity.id])).rows[0].cash), 49750000);
  const upgradeTurn = (await call('GET', '/v1/agent/turn', { token })).body;
  assert(!upgradeTurn.actions.some(action => action.kind === 'business_buy' && action.path === openFront.path), 'Already owned kind is not offered again');
  const upgrade = upgradeTurn.actions.find(action => action.kind === 'business_upgrade');
  assert(!upgradeTurn.actions.some(action => action.kind === 'business_upkeep'), 'Minor upkeep does not cause a repeated micro-payment loop');
  assert(upgrade && upgrade.path.startsWith('/v1/business/')); assert.equal(upgrade.ev.cash, -600000);
  assert.equal((await call('POST', '/v1/agent/act', { token, idempotencyKey: 'agent-front-upgrade', body: { turnId: upgradeTurn.turnId, actionId: upgrade.id } })).code, 200);
  assert.equal((await app.pool.query('SELECT tier FROM businesses WHERE id=$1', [boughtRows[0].id])).rows[0].tier, 2);
  const expansionLevel = levelOf(10000000);
  await app.pool.query('UPDATE characters SET energy=$2,nerve=$3 WHERE id=$1', [turn.body.state.identity.id, energyCapOf(expansionLevel), nerveCapOf(expansionLevel)]);
  await app.pool.query("UPDATE businesses SET upkeep_at=now()-interval '2 hours 5 seconds',last_collect_at=now()-interval '1 hour' WHERE character_id=$1", [turn.body.state.identity.id]);
  const maintenance = (await call('GET', '/v1/agent/turn', { token })).body;
  const payPad = maintenance.actions.find(action => action.kind === 'business_upkeep');
  assert(payPad && payPad.cost.cash > 0); assert.equal(payPad.path, '/v1/business/upkeep');
  assert(!maintenance.actions.some(action => action.kind === 'business_upgrade'), 'Pay accrued upkeep before expanding');
  const upkeepAccount = (await app.pool.query('SELECT account_id FROM characters WHERE id=$1', [turn.body.state.identity.id])).rows[0].account_id;
  const beforeGuardCash = Number((await app.pool.query('SELECT cash FROM characters WHERE id=$1', [turn.body.state.identity.id])).rows[0].cash);
  const beforeGuardClock = (await app.pool.query('SELECT upkeep_at FROM businesses WHERE id=$1', [boughtRows[0].id])).rows[0].upkeep_at;
  await assert.rejects(withCharacter(app.pool, upkeepAccount, (ch, client, h) => payBusinessUpkeep(ch, client, h, { maxCash: 1, minimumReserve: 1000 })), error => error.code === 'business_budget');
  assert.equal(Number((await app.pool.query('SELECT cash FROM characters WHERE id=$1', [turn.body.state.identity.id])).rows[0].cash), beforeGuardCash);
  assert.deepEqual((await app.pool.query('SELECT upkeep_at FROM businesses WHERE id=$1', [boughtRows[0].id])).rows[0].upkeep_at, beforeGuardClock);
  const boundedMaintenance = (await call('GET', '/v1/agent/turn', { token })).body;
  await app.pool.query("UPDATE businesses SET upkeep_at=now()-interval '4 hours 5 seconds' WHERE character_id=$1", [turn.body.state.identity.id]);
  assert.equal((await call('POST', '/v1/agent/act', { token, body: { turnId: boundedMaintenance.turnId, actionId: payPad.id } })).code, 409, 'Crossing the issued upkeep allowance invalidates the turn');
  assert.equal(Number((await app.pool.query('SELECT cash FROM characters WHERE id=$1', [turn.body.state.identity.id])).rows[0].cash), beforeGuardCash);
  await app.pool.query("UPDATE businesses SET upkeep_at=now()-interval '2 hours 5 seconds' WHERE character_id=$1", [turn.body.state.identity.id]);
  const confirmedMaintenance = (await call('GET', '/v1/agent/turn', { token })).body;
  await new Promise(resolve => setTimeout(resolve, 3100));
  const paidUpkeep = await call('POST', '/v1/agent/act', { token, idempotencyKey: 'agent-front-upkeep', body: { turnId: confirmedMaintenance.turnId, actionId: payPad.id } });
  assert.equal(paidUpkeep.code, 200);
  assert(paidUpkeep.body.result.paid <= payPad.cost.cash, 'Native upkeep debit stays within the issued rounded allowance');
  assert((await app.pool.query('SELECT upkeep_at FROM businesses WHERE id=$1', [boughtRows[0].id])).rows[0].upkeep_at > new Date(Date.now() - 60000));
  const staleExpansion = (await call('GET', '/v1/agent/turn', { token })).body;
  const staleBuy = staleExpansion.actions.find(action => action.kind === 'business_buy');
  assert(staleBuy);
  await app.pool.query('UPDATE characters SET cash=1000 WHERE id=$1', [turn.body.state.identity.id]);
  const stalePurchase = await call('POST', '/v1/agent/act', { token, body: { turnId: staleExpansion.turnId, actionId: staleBuy.id } });
  assert.equal(stalePurchase.code, 409);
  assert.equal(Number((await app.pool.query('SELECT cash FROM characters WHERE id=$1', [turn.body.state.identity.id])).rows[0].cash), 1000);
  const constrained = (await call('GET', '/v1/agent/turn', { token })).body;
  assert(!constrained.actions.some(action => ['business_buy','business_upkeep','business_upgrade'].includes(action.kind)), 'Reserve blocks unaffordable investment');
  assert.equal((await call('POST', '/v1/agent/act', { token, body: { turnId: constrained.turnId, actionId: 'business:upgrade:someone-elses-front' } })).code, 400);
  await app.pool.query('DELETE FROM businesses WHERE character_id=$1', [turn.body.state.identity.id]);
  await app.pool.query('UPDATE characters SET cash=$2,respect=$3,energy=$4,nerve=$5 WHERE id=$1', [turn.body.state.identity.id, beforeExpansion.cash, beforeExpansion.respect, beforeExpansion.energy, beforeExpansion.nerve]);

  // Accepted obligations use incremental continuation economics, rather than a fresh entry margin.
  const courierOwner = (await call('POST', '/v1/auth/guest')).body.token;
  const courierToken = (await call('POST', '/v1/auth/agent-key', { token: courierOwner })).body.token;
  await call('POST', '/v1/character', { token: courierToken, body: { name: 'Committed Courier' } });
  const courierId = (await call('GET', '/v1/agent/turn', { token: courierToken })).body.state.identity.id;
  await app.pool.query("UPDATE characters SET cash=1250,loc='docks' WHERE id=$1", [courierId]);
  await app.pool.query("INSERT INTO character_cargo (character_id,good_id,qty) VALUES ($1,'gin',3)", [courierId]);
  await app.pool.query("INSERT INTO market_listings (id,seller_character,depot_id,kind,good_id,qty,filled_qty,district,price,expires_at) VALUES ('courier-order',$1,'courier-depot','order','gin',3,1,'neon',123,now()+interval '2 hours')", [turn.body.state.identity.id]);
  await app.pool.query("INSERT INTO delivery_commitments (id,order_id,depot_id,buyer_character,supplier_character,good_id,district,unit_price,take_bps,quantity,remaining,spend_limit,spent,deadline) VALUES ('courier-commitment','courier-order','courier-depot',$1,$2,'gin','neon',123,200,4,3,1000,750,now()+interval '1 hour')", [turn.body.state.identity.id, courierId]);
  const courierTurn = async () => (await call('GET', '/v1/agent/turn', { token: courierToken })).body;
  const courierAction = (snapshot) => snapshot.actions.find((action) => action.body?.commitmentId === 'courier-commitment');
  for (const [sql, restore] of [
    ["UPDATE delivery_commitments SET spent=751 WHERE id='courier-commitment'", "UPDATE delivery_commitments SET spent=750 WHERE id='courier-commitment'"],
    [`UPDATE characters SET cash=1249 WHERE id='${courierId}'`, `UPDATE characters SET cash=1250 WHERE id='${courierId}'`],
    ["UPDATE delivery_commitments SET deadline=now()-interval '1 second' WHERE id='courier-commitment'", "UPDATE delivery_commitments SET deadline=now()+interval '1 hour' WHERE id='courier-commitment'"],
  ]) {
    const issued = await courierTurn();
    assert(courierAction(issued));
    await app.pool.query(sql);
    assert.equal(courierAction(await courierTurn()), undefined, 'Continuation respects current cap, reserve and deadline');
    assert.equal((await call('POST', '/v1/agent/act', { token: courierToken, body: { turnId: issued.turnId, actionId: courierAction(issued).id } })).code, 409, 'Stale continuation cannot execute after terms change');
    await app.pool.query(restore);
  }
  const travelTurn = await courierTurn();
  const committedTravel = courierAction(travelTurn);
  assert.equal(committedTravel.kind, 'delivery_travel');
  assert.equal(committedTravel.ev.cash, 112);
  assert(committedTravel.ev.inventory < 0, 'Held inventory value remains separately disclosed');
  assert(committedTravel.score < 25, 'Accepted continuation survives a margin below the new-entry threshold');
  let traveled, travelKey = 'courier-travel';
  if (process.argv.includes('--postgres')) {
    const keys = ['courier-travel-a', 'courier-travel-b'];
    const raced = await Promise.all(keys.map((key) => call('POST', '/v1/agent/act', { token: courierToken, idempotencyKey: key,
      body: { turnId: travelTurn.turnId, actionId: committedTravel.id } })));
    assert.equal(raced.filter((response) => response.code === 200).length, 1, 'Character and order locks authorize only one concurrent continuation');
    assert.equal(raced.filter((response) => response.code === 409).length, 1);
    const winner = raced.findIndex((response) => response.code === 200);
    traveled = raced[winner]; travelKey = keys[winner];
  } else traveled = await call('POST', '/v1/agent/act', { token: courierToken, idempotencyKey: travelKey,
    body: { turnId: travelTurn.turnId, actionId: committedTravel.id } });
  assert.equal(traveled.code, 200);
  assert.equal(Number((await app.pool.query("SELECT spent FROM delivery_commitments WHERE id='courier-commitment'")).rows[0].spent), 1000);
  assert.equal(Number((await app.pool.query('SELECT cash FROM characters WHERE id=$1', [courierId])).rows[0].cash), 1000);
  assert.deepEqual(await call('POST', '/v1/agent/act', { token: courierToken, idempotencyKey: travelKey, body: { turnId: travelTurn.turnId, actionId: committedTravel.id } }), traveled, 'Travel replay does not charge twice');
  const deliveredTurn = await courierTurn();
  const committedDelivery = courierAction(deliveredTurn);
  assert.equal(committedDelivery.kind, 'delivery_deliver');
  assert.equal(committedDelivery.body.qty, 3);
  assert.equal((await call('POST', '/v1/agent/act', { token: courierToken, idempotencyKey: 'courier-deliver', body: { turnId: deliveredTurn.turnId, actionId: committedDelivery.id } })).code, 200);
  assert.equal(Number((await app.pool.query('SELECT cash FROM characters WHERE id=$1', [courierId])).rows[0].cash), 1362, 'Exact cumulative fee paid once on actual delivery');
  assert.equal((await app.pool.query("SELECT status FROM delivery_commitments WHERE id='courier-commitment'")).rows[0].status, 'delivered');
  assert.equal((await app.pool.query("SELECT qty FROM character_cargo WHERE character_id=$1 AND good_id='gin'", [courierId])).rows.length, 0);
  await app.pool.query("DELETE FROM delivery_commitments WHERE id='courier-commitment'");
  await app.pool.query("DELETE FROM market_listings WHERE id='courier-order'");

  await app.pool.query("INSERT INTO gangs (id,name,tag) VALUES ('agent-family','Turn Family','TURN')");
  await app.pool.query("INSERT INTO gang_members (gang_id,character_id,role) VALUES ('agent-family',$1,'soldier')",
    [turn.body.state.identity.id]);
  await app.pool.query(
    "INSERT INTO territory_rackets (district_id,owner_gang,tier,kind,last_income_at,upkeep_at) VALUES ('docks','agent-family',1,'numbers',now()-interval '1 hour',now())");
  const territoryTurn = (await call('GET', '/v1/agent/turn', { token })).body;
  const collectTerritory = territoryTurn.actions.find((action) => action.kind === 'territory_collect');
  assert.deepEqual({ method: collectTerritory?.method, path: collectTerritory?.path, body: collectTerritory?.body }, {
    method: 'POST', path: '/v1/territory/collect', body: {},
  }, 'family territory income becomes a safe collection action for any member');
  assert(collectTerritory.ev.treasury > 0,
    'territory collection is ranked from the family board pending take without calling it personal cash');
  await app.pool.query("DELETE FROM territory_rackets WHERE owner_gang='agent-family'");
  await app.pool.query("DELETE FROM gang_members WHERE gang_id='agent-family'");
  await app.pool.query("DELETE FROM gangs WHERE id='agent-family'");

  await app.pool.query("UPDATE characters SET lab='bathtub' WHERE id=$1", [turn.body.state.identity.id]);
  await app.pool.query(
    "INSERT INTO batches (id,character_id,drug_id,qty,done_at) VALUES ('agent-batch',$1,'vim',10,now()-interval '1 minute')",
    [turn.body.state.identity.id]);
  const cookedTurn = (await call('GET', '/v1/agent/turn', { token })).body;
  const collectBatch = cookedTurn.actions.find((action) => action.kind === 'kitchen_collect');
  const kitchenPlan = cookedTurn.plans.find((plan) => plan.kind === 'kitchen');
  assert.deepEqual({ method: collectBatch?.method, path: collectBatch?.path, body: collectBatch?.body }, {
    method: 'POST', path: '/v1/kitchen/collect', body: {},
  }, 'a finished batch becomes an executable kitchen-collection action');
  assert.equal(kitchenPlan?.nextActionId, collectBatch.id,
    'the kitchen loop points at the currently valid batch step');
  assert(collectBatch.ev.inventory > 0 && collectBatch.risk.firePct === 8,
    'the batch action values expected inventory and publishes the lab fire risk');
  await app.pool.query("DELETE FROM batches WHERE id='agent-batch'");

  await app.pool.query(
    "INSERT INTO batches (id,character_id,drug_id,qty,done_at) VALUES ('agent-batch-wait',$1,'vim',10,now()+interval '5 seconds')",
    [turn.body.state.identity.id]);
  await app.pool.query('UPDATE characters SET nerve=0,last_accrued_at=now() WHERE id=$1',
    [turn.body.state.identity.id]);
  const cookingTurn = (await call('GET', '/v1/agent/turn', { token })).body;
  const blockedBatch = cookingTurn.blockedActions.find((action) => action.kind === 'kitchen_collect');
  assert.equal(blockedBatch?.blockedBy?.[0]?.code, 'cooking',
    'an active burner is represented as a timed blocked action, not an invalid executable call');
  const kitchenWaitMs = new Date(cookingTurn.nextWakeAt).getTime() - Date.now();
  assert(kitchenWaitMs >= 1_000 && kitchenWaitMs <= 6_000,
    `the batch clock beats nerve regeneration in the unified wake schedule (${kitchenWaitMs}ms)`);
  await app.pool.query("DELETE FROM batches WHERE id='agent-batch-wait'");
  await app.pool.query('UPDATE characters SET nerve=10,last_accrued_at=now() WHERE id=$1',
    [turn.body.state.identity.id]);
  await app.pool.query('UPDATE characters SET lab=NULL WHERE id=$1', [turn.body.state.identity.id]);

  await app.pool.query(
    "INSERT INTO convoys (id,owner_character,origin,destination,status,departed_at,arrives_at) VALUES ('agent-convoy',$1,'neon','docks','transit',now()-interval '1 hour',now()-interval '1 minute')",
    [turn.body.state.identity.id]);
  await app.pool.query("INSERT INTO convoy_cargo (convoy_id,good_id,qty) VALUES ('agent-convoy','gin',6)");
  const arrivedTurn = (await call('GET', '/v1/agent/turn', { token })).body;
  const collectConvoy = arrivedTurn.actions.find((action) => action.kind === 'convoy_collect');
  const convoyPlan = arrivedTurn.plans.find((plan) => plan.kind === 'convoy');
  assert.deepEqual({ method: collectConvoy?.method, path: collectConvoy?.path, body: collectConvoy?.body }, {
    method: 'POST', path: '/v1/convoy/agent-convoy/collect', body: {},
  }, 'arrived freight at the current district becomes an executable collection action');
  assert.equal(convoyPlan?.nextActionId, collectConvoy.id,
    'the convoy loop identifies collection as its live next step');
  assert(collectConvoy.ev.inventory > 0,
    'the convoy is ranked by the destination value of recoverable freight');
  await app.pool.query("UPDATE characters SET loc='neon' WHERE id=$1", [turn.body.state.identity.id]);
  const convoyTravelTurn = (await call('GET', '/v1/agent/turn', { token })).body;
  const travelForConvoy = convoyTravelTurn.actions.find((action) => action.kind === 'convoy_travel');
  assert.deepEqual({ path: travelForConvoy?.path, cashEv: travelForConvoy?.ev?.cash,
    displayedCost: travelForConvoy?.cost?.cash }, {
    path: '/v1/travel/docks', cashEv: -250, displayedCost: 250,
  }, 'an arrived convoy in another district subtracts its required travel from ranked EV');
  await app.pool.query("UPDATE characters SET loc='docks' WHERE id=$1", [turn.body.state.identity.id]);
  await app.pool.query("DELETE FROM convoy_cargo WHERE convoy_id='agent-convoy'");
  await app.pool.query("DELETE FROM convoys WHERE id='agent-convoy'");

  await app.pool.query(
    "INSERT INTO convoys (id,owner_character,origin,destination,status,departed_at,arrives_at) VALUES ('agent-convoy-wait',$1,'neon','docks','transit',now(),now()+interval '5 seconds')",
    [turn.body.state.identity.id]);
  await app.pool.query("INSERT INTO convoy_cargo (convoy_id,good_id,qty) VALUES ('agent-convoy-wait','gin',6)");
  await app.pool.query('UPDATE characters SET nerve=0,last_accrued_at=now() WHERE id=$1',
    [turn.body.state.identity.id]);
  const rollingTurn = (await call('GET', '/v1/agent/turn', { token })).body;
  const blockedConvoy = rollingTurn.blockedActions.find((action) => action.kind === 'convoy_collect');
  assert.equal(blockedConvoy?.blockedBy?.[0]?.code, 'en_route',
    'in-transit freight is a timed blocked action until its authoritative arrival clock');
  const convoyWaitMs = new Date(rollingTurn.nextWakeAt).getTime() - Date.now();
  assert(convoyWaitMs >= 1_000 && convoyWaitMs <= 6_000,
    `convoy arrival participates in the unified wake schedule (${convoyWaitMs}ms)`);
  await app.pool.query("DELETE FROM convoy_cargo WHERE convoy_id='agent-convoy-wait'");
  await app.pool.query("DELETE FROM convoys WHERE id='agent-convoy-wait'");
  await app.pool.query('UPDATE characters SET nerve=10,last_accrued_at=now() WHERE id=$1',
    [turn.body.state.identity.id]);

  const otherToken = (await call('POST', '/v1/auth/guest')).body.token;
  await call('POST', '/v1/character', { token: otherToken, body: { name: 'Order Buyer' } });
  const other = (await app.pool.query("SELECT id FROM characters WHERE name='Order Buyer'")).rows[0];

  await app.pool.query(
    "INSERT INTO loans (id,lender_character,borrower_character,principal,rate,hours,status,due_at) VALUES ('agent-debt',$1,$2,100,0.1,24,'active',now()+interval '1 hour')",
    [other.id, turn.body.state.identity.id]);
  await app.pool.query('UPDATE characters SET cash=2000 WHERE id=$1', [turn.body.state.identity.id]);
  const debtTurn = (await call('GET', '/v1/agent/turn', { token })).body;
  const repayDebt = debtTurn.actions.find((action) => action.kind === 'loan_repay');
  const debtPlan = debtTurn.plans.find((plan) => plan.kind === 'loan');
  assert.deepEqual({ method: repayDebt?.method, path: repayDebt?.path, body: repayDebt?.body }, {
    method: 'POST', path: '/v1/loans/agent-debt/repay', body: {},
  }, 'an affordable near-due debt becomes a conservative repayment action');
  assert.deepEqual({ cash: repayDebt?.ev?.cash, liability: repayDebt?.ev?.liability },
    { cash: -110, liability: 110 }, 'repayment distinguishes cash outflow from liability removed');
  assert.equal(debtPlan?.nextActionId, repayDebt.id,
    'the loan plan names repayment as its current safe next step');
  await app.pool.query("DELETE FROM loans WHERE id='agent-debt'");
  await app.pool.query('UPDATE characters SET cash=500 WHERE id=$1', [turn.body.state.identity.id]);

  const agentAccount = (await app.pool.query('SELECT account_id FROM characters WHERE id=$1',
    [turn.body.state.identity.id])).rows[0].account_id;
  await app.pool.query("INSERT INTO crews (id,name,leader_account,recruiting) VALUES ('agent-crew','Turn Crew',$1,false)",
    [agentAccount]);
  await app.pool.query("INSERT INTO crew_members (crew_id,account_id,name) VALUES ('agent-crew',$1,'Turn Machine')",
    [agentAccount]);
  const crewTurn = (await call('GET', '/v1/agent/turn', { token })).body;
  const openRecruiting = crewTurn.actions.find((action) => action.kind === 'crew_recruiting');
  const organizationPlan = crewTurn.plans.find((plan) => plan.kind === 'organization');
  assert.deepEqual({ method: openRecruiting?.method, path: openRecruiting?.path, body: openRecruiting?.body }, {
    method: 'POST', path: '/v1/crew/recruiting', body: { on: true },
  }, 'a crew-leading agent safely advertises an open seat under its standing recruiting order');
  assert.equal(organizationPlan?.nextActionId, openRecruiting.id,
    'organization growth is represented in the same plan contract as economic loops');
  assert.equal(openRecruiting.ev.cash, 0,
    'organization maintenance is not disguised as monetary expected value');
  assert.equal(agentActionLockHooks(openRecruiting.id), CREW_FIRST_CHARACTER_LOCKS,
    'the issued Crew recruiting action selects the Crew-first transaction boundary');
  assert.equal(agentActionLockHooks(`${openRecruiting.id}:forged`), null,
    'only the complete server-authored action-id shape selects the stronger lock posture');
  const activationBefore = Number((await app.pool.query(
    "SELECT COUNT(*) n FROM telemetry WHERE account_id=$1 AND event='agent_turn_action'", [agentAccount])).rows[0].n);
  const activationIdsBefore = new Set((await app.pool.query(
    "SELECT id FROM telemetry WHERE account_id=$1 AND event='agent_turn_action'", [agentAccount])).rows.map((row) => row.id));
  const acted = await call('POST', '/v1/agent/act', {
    token, idempotencyKey: 'agent-turn-crew-open',
    body: { turnId: crewTurn.turnId, actionId: openRecruiting.id },
  });
  assert.equal(acted.code, 200, 'the server executes an action authorized by the matching turn');
  assert.equal(acted.body.actionId, openRecruiting.id,
    'the execution receipt identifies the exact authorized action');
  assert.equal(acted.body.result.crew, 'recruiting',
    'agent execution reaches the same authoritative crew domain action as the direct route');
  assert.notEqual(acted.body.turn.turnId, crewTurn.turnId,
    'a successful mutation returns a fresh, invalidated post-action turn in the same response');
  assert.equal(acted.body.turn.actions.some((action) => action.id === openRecruiting.id), false,
    'the returned post-action turn cannot replay a completed organization step');
  const activationRows = (await app.pool.query(
    "SELECT id,props FROM telemetry WHERE account_id=$1 AND event='agent_turn_action'", [agentAccount])).rows;
  assert.equal(activationRows.length, activationBefore + 1,
    'one successful canonical action writes exactly one activation event inside its transaction');
  const newActivationRows = activationRows.filter((row) => !activationIdsBefore.has(row.id));
  assert.equal(newActivationRows.length, 1, 'Identify the new event without relying on unordered SQL results');
  const activation = typeof newActivationRows[0].props === 'string'
    ? JSON.parse(newActivationRows[0].props) : newActivationRows[0].props;
  assert.deepEqual(Object.keys(activation).sort(),
    ['actionKind', 'blockerCodes', 'explorationSystemId', 'recommended', 'remaining', 'visited'].sort(),
    'activation telemetry contains only the six allowed non-identifying properties');
  assert.deepEqual(activation, {
    actionKind: 'crew_recruiting',
    recommended: crewTurn.recommendedActionId === openRecruiting.id,
    explorationSystemId: crewTurn.exploration.next?.systemId || null,
    visited: crewTurn.exploration.progress.visited,
    remaining: crewTurn.exploration.progress.remaining,
    blockerCodes: [...new Set(crewTurn.blockedActions.flatMap((action) =>
      (action.blockedBy || []).map((blocker) => blocker.code)).filter(Boolean))].sort(),
  }, 'activation evidence is derived from the authorized pre-action turn without IDs or authored data');
  const stale = await call('POST', '/v1/agent/act', {
    token, idempotencyKey: 'agent-turn-stale-replay',
    body: { turnId: crewTurn.turnId, actionId: openRecruiting.id },
  });
  assert.equal(stale.code, 409, 'an invalidated turn cannot authorize a second mutation');
  assert.equal(stale.body.error, 'stale_turn', 'stale turns fail with a stable machine error code');
  assert.equal(stale.body.turn.turnId, acted.body.turn.turnId,
    'a stale-turn error carries the replacement snapshot needed to recover immediately');
  const unknown = await call('POST', '/v1/agent/act', {
    token, idempotencyKey: 'agent-turn-unknown-action',
    body: { turnId: acted.body.turn.turnId, actionId: 'not-issued-by-this-turn' },
  });
  assert.equal(unknown.code, 400, 'a matching turn cannot authorize an action id it never issued');
  assert.equal(unknown.body.error, 'unknown_action', 'unknown action ids use a stable machine error code');
  assert.equal(Number((await app.pool.query(
    "SELECT COUNT(*) n FROM telemetry WHERE account_id=$1 AND event='agent_turn_action'", [agentAccount])).rows[0].n),
  activationBefore + 1, 'stale and unknown execution attempts write no activation telemetry');
  await app.pool.query("DELETE FROM crew_members WHERE crew_id='agent-crew'");
  await app.pool.query("DELETE FROM crews WHERE id='agent-crew'");

  await app.pool.query(
    "INSERT INTO market_listings (id,seller_character,kind,good_id,qty,district,price,expires_at) VALUES ('agent-order',$1,'order','gin',4,'docks',500,now()+interval '1 day')",
    [other.id]);
  const withoutCargo = (await call('GET', '/v1/agent/turn', { token })).body;
  assert.equal(withoutCargo.actions.some((a) => a.kind === 'market_fill'), false,
    'an order is not executable when this agent owns none of the requested cargo');

  await app.pool.query("INSERT INTO character_cargo (character_id,good_id,qty) VALUES ($1,'gin',2)",
    [turn.body.state.identity.id]);
  const withCargo = (await call('GET', '/v1/agent/turn', { token })).body;
  const fill = withCargo.actions.find((a) => a.kind === 'market_fill');
  assert.deepEqual({ method: fill?.method, path: fill?.path, body: fill?.body, cost: fill?.cost, reward: fill?.reward }, {
    method: 'POST', path: '/v1/market/agent-order/fill', body: { qty: 2 },
    cost: { goods: { gin: 2 } }, reward: { cash: { gross: 1000, net: 980 } },
  }, 'a fillable local order becomes a structured action sized to the agent\'s actual cargo');
  assert.equal(fill.ev.inventory, -2 * goodPriceOf('gin', 'docks'),
    'order fills deduct delivered inventory from their economic score');
  assert.equal(fill.score, fill.ev.cash + fill.ev.inventory,
    'cash receipts are not ranked as profit without accounting for the goods surrendered');

  await app.pool.query('DELETE FROM character_cargo WHERE character_id=$1', [turn.body.state.identity.id]);
  await app.pool.query('UPDATE characters SET nerve=0,last_accrued_at=now() WHERE id=$1', [turn.body.state.identity.id]);
  const exhausted = (await call('GET', '/v1/agent/turn', { token })).body;
  assert.equal(exhausted.actions.some((a) => a.kind === 'crime'), false,
    'a nerve-gated crime is not presented as executable');
  assert.ok(Array.isArray(exhausted.blockedActions), 'the turn separates blocked actions from executable actions');
  const blockedCrime = exhausted.blockedActions.find((a) => a.kind === 'crime');
  assert.equal(blockedCrime.blockedBy[0].code, 'nerve', 'the turn names the resource blocking the action');
  const waitMs = new Date(exhausted.nextWakeAt).getTime() - Date.now();
  const expectedCrimeWaitMs = Math.ceil(2 / PACING.NERVE_REGEN_PER_MIN * 60_000);
  assert(waitMs >= expectedCrimeWaitMs - 5_000 && waitMs <= expectedCrimeWaitMs + 2_000,
    `the turn schedules the earliest crime refill instead of inviting blind polling (${waitMs}ms)`);

  const openapi = (await call('GET', '/openapi.json')).body;
  const turnOperation = openapi.paths['/v1/agent/turn'].get;
  assert.equal(turnOperation.operationId, 'getAgentTurn', 'the turn has a stable OpenAPI operation id');
  assert.equal(turnOperation.responses[200].content['application/json'].schema.$ref,
    '#/components/schemas/AgentTurn', 'the turn response is typed rather than an undocumented object');
  assert.deepEqual(openapi.components.schemas.AgentAction.required,
    ['id', 'kind', 'method', 'path', 'body', 'executable', 'score', 'ev'],
    'the reusable action descriptor includes the v2 valuation contract');
  assert.deepEqual(openapi.components.schemas.AgentPlan.required,
    ['id', 'kind', 'label', 'score', 'ev', 'status', 'nextActionId', 'refreshAfterStep', 'route'],
    'multi-step plans have a strict reusable OpenAPI contract');
  assert.deepEqual(openapi.components.schemas.AgentTurn.required,
    ['turnId', 'observedAt', 'state', 'extraction', 'policy', 'ranking', 'recommendedActionId',
      'actions', 'blockedActions', 'plans', 'nextWakeAt', 'opportunities', 'exploration'],
    'the v3 response requires policy, ranking, recommendation, plans, and read-only exploration');
  assert.equal(openapi.components.schemas.AgentTurn.properties.exploration.$ref,
    '#/components/schemas/AgentExploration', 'Agent Turn references the strict exploration schema');
  assert.deepEqual(openapi.components.schemas.AgentExploration.required,
    ['catalog', 'progress', 'next', 'blocked'], 'the exploration payload has a strict reusable contract');
  const explorationNext = openapi.components.schemas.AgentExplorationNext;
  for (const key of ['method', 'path', 'body', 'executable', 'score', 'rank', 'ev']) {
    assert.equal(Object.hasOwn(explorationNext.properties, key), false,
      `OpenAPI exploration does not advertise the executable/EV field ${key}`);
  }
  const actOperation = openapi.paths['/v1/agent/act'].post;
  assert.equal(actOperation.operationId, 'executeAgentTurnAction',
    'server-enforced turn execution has a stable OpenAPI operation id');
  assert.deepEqual(actOperation.requestBody.content['application/json'].schema.required,
    ['turnId', 'actionId'], 'turn execution requires both the snapshot authority and issued action id');
  assert.equal(actOperation.responses[409].description.includes('stale_turn'), true,
    'the OpenAPI contract publishes stale-turn recovery as a stable 409');
  assert.deepEqual(openapi.paths['/v1/crimes/{id}'].post.requestBody.content['application/json'].schema.properties.approach.enum,
    ['quiet', 'standard', 'loud'], 'the emitted crime action body is typed in OpenAPI');
  assert.equal(openapi.paths['/v1/market/{id}/fill'].post.requestBody.content['application/json'].schema.properties.qty.minimum,
    1, 'the emitted market-fill quantity is typed and bounded');
  assert.deepEqual(openapi.paths['/v1/goods/buy'].post.requestBody.content['application/json'].schema.required,
    ['goodId', 'qty'], 'the emitted arbitrage purchase body is strictly typed');
  assert.equal(openapi.paths['/v1/crew/recruiting'].post.requestBody.content['application/json'].schema.properties.on.type,
    'boolean', 'the emitted organization action body is typed');
} finally {
  await app.close();
  if (process.argv.includes('--postgres')) await app.pool.end();
}

console.log('✅ agent turn contract passed');
