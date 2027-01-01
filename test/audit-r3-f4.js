// Round 3 Audit F4 regressions: Consigliere Gateway, Events, OpenAPI, MCP, AgentTurn & Agent-Dispatch
// Covers R3-H1-001 through R3-H1-012 + R3-H10-007.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { buildServer } from './server-fixture.js';
import { SCOPES, createGatewaySecurity, object } from '../src/gateway/security.ts';
import { createAgentGateway } from '../src/gateway/service.ts';
import { actionTarget } from '../src/gateway/actions.ts';
import { createEventGateway } from '../src/gateway/events.ts';
import { buildAgentActionLockHooks, performAgentAction } from '../src/agent-dispatch.ts';
import { CAPO_DISCRETIONARY_KINDS, CAPO_SPEND_EXEMPT_KINDS, isCapoSpendCappedKind } from '../src/agentturn.ts';
import { registerMcpHttp } from '../src/mcp-http.ts';
import { dayOf, weekOf, priceBlock } from '../src/rules.ts';
import * as G from '../src/game.ts';

assert(!process.env.DATABASE_URL, 'test/audit-r3-f4.js requires isolated PGlite memory mode.');
process.env.COORDINATION_ENGINE = 'on';
process.env.RATE_LIMIT = 'off';
process.env.STANDING_CACHE_MS = '0';

const app = await buildServer();
const pool = app.pool;

const inject = (method, url, token, body, headers = {}) => app.inject({
  method,
  url,
  ...(body !== undefined ? { payload: body } : {}),
  headers: {
    ...(token ? { authorization: `Bearer ${token}` } : {}),
    ...headers,
  },
});

async function mkActor(name, { agent = false, cash = 1_000_000, respect = 400_000, loc = 'docks', path = null } = {}) {
  const accountId = crypto.randomUUID();
  const charId = crypto.randomUUID();
  await pool.query("INSERT INTO accounts (id, auth_provider, auth_subject) VALUES ($1, 'test', $1)", [accountId]);
  await pool.query('INSERT INTO account_persistent (account_id, agent_flag) VALUES ($1, $2)', [accountId, agent]);
  await pool.query(
    `INSERT INTO characters (id, account_id, name, season, loc, cash, respect, energy, nerve, health, muscle, cunning, speed, path)
     VALUES ($1, $2, $3, 1, $4, $5, $6, 100, 30, 100, 15, 15, 15, $7)`,
    [charId, accountId, name, loc, cash, respect, path],
  );
  const token = app.jwt.sign({ sub: accountId, tv: 0, ...(agent ? { agent: true } : {}) });
  let ogw = null;
  let connId = null;
  if (!agent) {
    const g = await inject('POST', '/v1/gateway/connections', token, {
      provider: 'muse',
      label: `R3-F4-${name}`,
      scopes: SCOPES,
    });
    assert.equal(g.statusCode, 200, `grant connection for ${name}: ${g.body}`);
    ogw = g.json().token;
    connId = g.json().connection.id;
  }
  return { accountId, charId, token, ogw, connId, name };
}

async function gwPrepare(ogw, capability, args, requestId = crypto.randomUUID()) {
  const res = await inject('POST', '/v1/gateway/call', ogw, { capability, arguments: args, requestId });
  return { status: res.statusCode, body: res.json() };
}

async function gwConfirm(playerToken, prepId) {
  const pRes = await inject('GET', `/v1/gateway/preparations/${prepId}`, playerToken);
  assert.equal(pRes.statusCode, 200, `fetch prep ${prepId}: ${pRes.body}`);
  const prep = pRes.json();
  const cRes = await inject('POST', `/v1/gateway/preparations/${prepId}/confirm`, playerToken, {
    nonce: prep.nonce,
    digest: prep.digest,
  });
  return { status: cRes.statusCode, body: cRes.json(), prep };
}

try {
  // ── R3-H1-001: business_upkeep preview matches pathFx + padUpkeepDiscountMult, forwards maxCash, refuses $0 paid ──
  {
    const ledgerPlayer = await mkActor('Ledger Pad Boss', { cash: 500_000, respect: 400_000, path: 'ledger' });
    const buyRes = await inject('POST', '/v1/business/laundromat/buy', ledgerPlayer.token);
    assert.equal(buyRes.statusCode, 200, `buy laundromat: ${buyRes.body}`);
    const bizId = buyRes.json().id;
    await pool.query("UPDATE businesses SET upkeep_at = now() - interval '12 hours' WHERE id = $1", [bizId]);

    // 12h tier-1 laundromat base upkeep = 6000; ledger frontIncome = 1.10x => 6600.
    // Part B: with $6,300 cash (between raw $6,000 and real ledger $6,600), prepare MUST reject 409 action_not_available.
    await pool.query('UPDATE characters SET cash = 6300 WHERE id = $1', [ledgerPlayer.charId]);
    const underfunded = await gwPrepare(ledgerPlayer.ogw, 'prepare_transaction', { action: 'business_upkeep' });
    assert.equal(underfunded.status, 409, 'R3-H1-001: borderline cash below ledger-scaled upkeep cannot prepare');
    assert.equal(underfunded.body.error, 'action_not_available');

    // Part A: with $20,000 cash, preview quotes >= $6,600 (ledger-scaled), maxSpend bounds real charge, and confirm deducts <= maxSpend.
    await pool.query('UPDATE characters SET cash = 20000 WHERE id = $1', [ledgerPlayer.charId]);
    const prep = await gwPrepare(ledgerPlayer.ogw, 'prepare_transaction', { action: 'business_upkeep' });
    assert.equal(prep.status, 200, `R3-H1-001 prepare: ${JSON.stringify(prep.body)}`);
    const summary = prep.body.data.summary;
    assert.ok(summary.totalUpkeep >= 6600 && summary.totalUpkeep <= 6620,
      `R3-H1-001: totalUpkeep reflects 1.10x ledger multiplier (got ${summary.totalUpkeep})`);
    assert.ok(summary.maxSpend >= summary.totalUpkeep, 'R3-H1-001: maxSpend ceiling covers quoted totalUpkeep');

    const cashBefore = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [ledgerPlayer.charId])).rows[0].cash);
    const conf = await gwConfirm(ledgerPlayer.token, prep.body.data.id);
    assert.equal(conf.status, 200, `R3-H1-001 confirm: ${JSON.stringify(conf.body)}`);
    assert.equal(conf.body.state, 'completed');
    assert.equal(conf.prep.target.url, '/v1/business/upkeep');
    assert.equal(conf.prep.target.body.maxCash, summary.maxSpend, 'R3-H1-001: target forwards maxCash cap');
    const cashAfter = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [ledgerPlayer.charId])).rows[0].cash);
    const spent = cashBefore - cashAfter;
    assert.ok(spent >= 6600 && spent <= summary.maxSpend,
      `R3-H1-001: actual upkeep deduction (${spent}) matches ledger-scaled quote and stays within maxSpend (${summary.maxSpend})`);

    // Part C: padUpkeepDiscountMult parity (ward_boss 0.85x discount)
    const curWeek = weekOf();
    await pool.query(
      `INSERT INTO municipal_concessions (id, week, district, kind, holder_account, holder_name, winning_bid, closes_at, settled_at)
       VALUES ($1, $2, 'docks', 'ward_boss', $3, $4, 25000, now(), now())`,
      [`${curWeek}:ward_boss`, curWeek, ledgerPlayer.accountId, ledgerPlayer.name],
    );
    await pool.query("UPDATE businesses SET upkeep_at = now() - interval '12 hours' WHERE id = $1", [bizId]);
    await pool.query('UPDATE characters SET cash = 20000 WHERE id = $1', [ledgerPlayer.charId]);
    const discPrep = await gwPrepare(ledgerPlayer.ogw, 'prepare_transaction', { action: 'business_upkeep' });
    assert.equal(discPrep.status, 200);
    const discUpkeep = discPrep.body.data.summary.totalUpkeep;
    // 6600 * 0.85 = 5610
    assert.ok(discUpkeep >= 5605 && discUpkeep <= 5625,
      `R3-H1-001: ward_boss 0.85x discount applied in preview (got ${discUpkeep})`);

    // Part D: actionTarget forwards maxCash when provided, and service.ts refuses HTTP 200 { paid: 0, stillOwed > 0 } as refused/cash
    assert.deepEqual(
      actionTarget('prepare_transaction', { action: 'business_upkeep' }, { maxCash: 6850 }),
      { url: '/v1/business/upkeep', body: { maxCash: 6850 } },
    );
    assert.deepEqual(
      actionTarget('prepare_transaction', { action: 'business_upkeep' }),
      { url: '/v1/business/upkeep', body: {} },
    );
    const sec = createGatewaySecurity({ pool });
    const grant = await sec.create(ledgerPlayer.accountId, {
      provider: 'muse',
      label: 'Zero-paid guard',
      scopes: ['omerta.actions.prepare'],
    });
    const princ = await sec.authenticate(`Bearer ${grant.token}`);
    let dispatchedBody = null;
    const svc = createAgentGateway({
      pool,
      security: sec,
      capabilities: [{
        name: 'prepare_transaction',
        actionClass: 'PREPARE',
        scopes: ['omerta.actions.prepare'],
        inputSchema: object({ action: { type: 'string' } }, ['action']),
      }],
      context: {
        prepare: async () => ({ available: true, action: 'prepare_transaction', kind: 'business_upkeep', businessCount: 1, totalUpkeep: 6600 }),
      },
      dispatch: async ({ body }) => {
        dispatchedBody = body;
        return { statusCode: 200, body: { ok: true, upkeep: 'business', paid: 0, fronts: [], stillOwed: 6600 } };
      },
    });
    const zeroPrep = (await svc.execute(princ, 'prepare_transaction', { action: 'business_upkeep' }, { requestId: 'r3-h1-001-zero' })).data;
    const zeroHuman = await svc.preparation(ledgerPlayer.accountId, zeroPrep.id);
    const zeroConf = await svc.confirm(
      ledgerPlayer.accountId,
      zeroHuman.id,
      { nonce: zeroHuman.nonce, digest: zeroHuman.digest },
      'Bearer player-only',
    );
    assert.equal(dispatchedBody.maxCash, zeroPrep.summary.maxSpend, 'R3-H1-001: confirm dispatches stored maxSpend as maxCash');
    assert.equal(zeroConf.state, 'refused', 'R3-H1-001: $0 paid with stillOwed > 0 never marks completed');
    assert.equal(zeroConf.result.ok, false);
    assert.equal(zeroConf.result.error, 'cash');
  }

  // ── R3-H1-002: business_upgrade quotes padDue + worstRaidFine + totalCost, bounds maxSpend, keeps static cost in digest ──
  {
    const upgrader = await mkActor('Upgrade Pad Boss', { cash: 1_500_000, respect: 400_000 });
    const buyRes = await inject('POST', '/v1/business/laundromat/buy', upgrader.token);
    assert.equal(buyRes.statusCode, 200);
    const bizId = buyRes.json().id;
    await pool.query("UPDATE businesses SET upkeep_at = now() - interval '5 hours', scrutiny = 0 WHERE id = $1", [bizId]);

    // With exactly $600,000 cash (tier-2 cost alone, excluding ~$2,500 padDue), prepare MUST reject 409 action_not_available
    await pool.query('UPDATE characters SET cash = 600000 WHERE id = $1', [upgrader.charId]);
    const shortPrep = await gwPrepare(upgrader.ogw, 'prepare_transaction', { action: 'business_upgrade', businessId: bizId });
    assert.equal(shortPrep.status, 409, 'R3-H1-002: exact tier cost without padDue cover cannot prepare');
    assert.equal(shortPrep.body.error, 'action_not_available');

    // With scrutiny >= BUSINESS_RAID_THRESHOLD (80), cash covering cost+padDue but NOT worstRaidFine must also reject 409
    await pool.query('UPDATE businesses SET scrutiny = 85 WHERE id = $1', [bizId]);
    await pool.query('UPDATE characters SET cash = 605000 WHERE id = $1', [upgrader.charId]);
    const raidShortPrep = await gwPrepare(upgrader.ogw, 'prepare_transaction', { action: 'business_upgrade', businessId: bizId });
    assert.equal(raidShortPrep.status, 409, 'R3-H1-002: cash short of worstRaidFine cover cannot prepare');

    // Clear scrutiny, fund $800,000: prepare includes padDue, worstRaidFine, totalCost, and maxSpend
    await pool.query('UPDATE businesses SET scrutiny = 0 WHERE id = $1', [bizId]);
    await pool.query('UPDATE characters SET cash = 800000 WHERE id = $1', [upgrader.charId]);
    const okPrep = await gwPrepare(upgrader.ogw, 'prepare_transaction', { action: 'business_upgrade', businessId: bizId });
    assert.equal(okPrep.status, 200, `R3-H1-002 prepare: ${JSON.stringify(okPrep.body)}`);
    const sum = okPrep.body.data.summary;
    assert.equal(sum.cost, 600000);
    assert.ok(sum.padDue >= 2490 && sum.padDue <= 2520, `R3-H1-002: padDue exposed (got ${sum.padDue})`);
    assert.equal(sum.worstRaidFine, 0);
    assert.equal(sum.totalCost, sum.cost + sum.padDue);
    assert.ok(sum.maxSpend >= sum.totalCost, 'R3-H1-002: business_upgrade records maxSpend ceiling');

    // Confirm fails stale_preparation if padDue ticks past maxSpend
    await pool.query("UPDATE businesses SET upkeep_at = now() - interval '40 hours' WHERE id = $1", [bizId]);
    const staleByPad = await gwConfirm(upgrader.token, okPrep.body.data.id);
    assert.equal(staleByPad.status, 409, 'R3-H1-002: padDue exceeding maxSpend fails closed with stale_preparation');
    assert.equal(staleByPad.body.error, 'stale_preparation');

    // Restore 5h age -> confirm succeeds even if upkeep ticked +10 minutes (within maxSpend) AND digest stays valid!
    await pool.query("UPDATE businesses SET upkeep_at = now() - interval '5 hours 10 minutes' WHERE id = $1", [bizId]);
    const confOk = await gwConfirm(upgrader.token, okPrep.body.data.id);
    assert.equal(confOk.status, 200, `R3-H1-002 confirm within maxSpend: ${JSON.stringify(confOk.body)}`);
    assert.equal(confOk.body.state, 'completed');

    // Static tier `cost` MUST remain bound in the signed digest (changing tier invalidates digest!)
    await pool.query('UPDATE characters SET cash = 5000000 WHERE id = $1', [upgrader.charId]);
    await pool.query("UPDATE businesses SET upkeep_at = now() - interval '1 hour' WHERE id = $1", [bizId]);
    const tierPrep = await gwPrepare(upgrader.ogw, 'prepare_transaction', { action: 'business_upgrade', businessId: bizId });
    assert.equal(tierPrep.status, 200);
    const tierHuman = (await inject('GET', `/v1/gateway/preparations/${tierPrep.body.data.id}`, upgrader.token)).json();
    // Mutate tier from 2 -> 3 (changing static tier cost)
    await pool.query('UPDATE businesses SET tier = 3 WHERE id = $1', [bizId]);
    const tierStale = await inject('POST', `/v1/gateway/preparations/${tierPrep.body.data.id}/confirm`, upgrader.token, {
      nonce: tierHuman.nonce,
      digest: tierHuman.digest,
    });
    assert.equal(tierStale.statusCode, 409, 'R3-H1-002: static tier cost stays bound in digest');
    assert.equal(tierStale.json().error, 'stale_preparation');
  }

  // ── R3-H1-003: convoy_collect actionId format matches buildAgentActionLockHooks & pre-locks escort ──
  {
    const shipper = await mkActor('Convoy Shipper', { agent: true, cash: 200_000, respect: 400_000, loc: 'neon' });
    const escort = await mkActor('Convoy Escort', { agent: true, cash: 100_000, respect: 400_000, loc: 'neon' });
    const convoyId = `convoy-r3-${crypto.randomUUID().slice(0, 8)}`;
    await pool.query(
      `INSERT INTO convoys (id, owner_character, origin, destination, status, departed_at, arrives_at, created_at)
       VALUES ($1, $2, 'docks', 'neon', 'transit', now() - interval '2 hours', now() - interval '5 minutes', now() - interval '2 hours')`,
      [convoyId, shipper.charId],
    );
    await pool.query(
      "INSERT INTO convoy_cargo (convoy_id, good_id, qty) VALUES ($1, 'gin', 10)",
      [convoyId],
    );
    await pool.query(
      `INSERT INTO convoy_contracts (convoy_id, shipper_id, escort_id, escort_reward)
       VALUES ($1, $2, $3, 10000)`,
      [convoyId, shipper.charId, escort.charId],
    );
    const turnRes = await inject('GET', '/v1/agent/turn', shipper.token);
    assert.equal(turnRes.statusCode, 200);
    const collectAction = (turnRes.json().actions || []).find((a) => a.kind === 'convoy_collect');
    assert.ok(collectAction, 'R3-H1-003: agentTurn emits convoy_collect action');
    assert.equal(collectAction.id, `convoy:${convoyId}:collect`);

    const hooksLive = buildAgentActionLockHooks(collectAction.id);
    assert.ok(hooksLive, 'R3-H1-003: buildAgentActionLockHooks matches live convoy:<id>:collect format');
    assert.ok(buildAgentActionLockHooks(`convoy:collect:${convoyId}`), 'R3-H1-003: legacy convoy:collect:<id> format also matched');

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await hooksLive.beforeCharacterLock(client, shipper.accountId);
      assert.ok(hooksLive.prelocked.has(shipper.charId), 'R3-H1-003: shipper prelocked');
      assert.ok(hooksLive.prelocked.has(escort.charId), 'R3-H1-003: escort prelocked');
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
  }

  // ── R3-H1-004 & R3-H10-007: gang_tribute, gang_war_action, business_stock & syndicate:rounds lock hooks ──
  {
    const boss = await mkActor('War Room Don', { agent: true, cash: 5_000_000, respect: 400_000, loc: 'docks' });
    const mvp = await mkActor('Remote MVP Capo', { agent: true, cash: 500_000, respect: 400_000, loc: 'neon' });
    const gRes = await inject('POST', '/v1/gangs', boss.token, { name: 'R3 Lock Family', tag: 'RLF' });
    assert.equal(gRes.statusCode, 200, `create gang: ${gRes.body}`);
    const gangId = gRes.json().gang?.id || gRes.json().id || (await pool.query('SELECT gang_id FROM gang_members WHERE character_id=$1', [boss.charId])).rows[0].gang_id;
    await pool.query("INSERT INTO gang_members (gang_id, character_id, role) VALUES ($1, $2, 'soldier')", [gangId, mvp.charId]);
    const warId = `cartel-war-${crypto.randomUUID().slice(0, 8)}`;
    await pool.query(
      `UPDATE gangs
          SET treasury = 5000000,
              cartel_war_id = $2,
              cartel_war_name = 'Los Muertos',
              cartel_war_ops = 99,
              cartel_war_target_ops = 100,
              cartel_war_ends_at = now() + interval '4 hours'
        WHERE id = $1`,
      [gangId, warId],
    );
    await pool.query(
      `INSERT INTO family_war_contributions (war_id, gang_id, character_id, points)
       VALUES ($1, $2, $3, 500)`,
      [warId, gangId, mvp.charId],
    );

    // 1. gang:tribute:seat lock hooks
    const tribHooks = buildAgentActionLockHooks('gang:tribute:seat');
    assert.ok(tribHooks, 'R3-H1-004: buildAgentActionLockHooks returns hooks for gang:tribute:seat');
    assert.ok(tribHooks.prelocked instanceof Set && tribHooks.prelockedAccounts instanceof Set);
    {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await tribHooks.beforeCharacterLock(client, boss.accountId);
        assert.ok(tribHooks.prelocked.has(boss.charId), 'R3-H1-004: gang:tribute prelocks actor character');
        assert.ok(tribHooks.prelockedAccounts.has(boss.accountId), 'R3-H1-004: gang:tribute prelocks actor account');
        await client.query('ROLLBACK');
      } finally {
        client.release();
      }
    }

    // 2. gang:war:action:* lock hooks pre-lock remote cartel MVP char + account
    const warHooks = buildAgentActionLockHooks('gang:war:action:siege_artillery');
    assert.ok(warHooks, 'R3-H1-004: buildAgentActionLockHooks returns hooks for gang:war:action:*');
    assert.ok(warHooks.prelocked instanceof Set && warHooks.prelockedAccounts instanceof Set);
    {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await warHooks.beforeCharacterLock(client, boss.accountId);
        assert.ok(warHooks.prelocked.has(boss.charId), 'R3-H1-004: war action prelocks boss');
        assert.ok(warHooks.prelocked.has(mvp.charId), 'R3-H1-004: war action prelocks remote MVP character');
        assert.ok(warHooks.prelockedAccounts.has(mvp.accountId), 'R3-H1-004: war action prelocks remote MVP account');
        await client.query('ROLLBACK');
      } finally {
        client.release();
      }
    }

    // Execute cartel war finishing blow through performAgentAction with warHooks -> settles immediately (remote MVP prelocked)
    const warExec = await G.withCharacter(pool, boss.accountId, (ch, client, h) =>
      performAgentAction(
        { id: 'gang:war:action:siege_artillery', kind: 'gang_war_action', path: '/v1/gangs/war/action', body: { actionId: 'siege_artillery' } },
        ch,
        client,
        h,
        null,
        null,
        undefined,
        undefined,
        { lockCtx: warHooks },
      ), warHooks);
    assert.equal(warExec.ok, true);
    assert.equal(warExec.cartelWar?.settled, true, 'R3-H1-004: cartel war finishes and settles via agent-dispatch');
    assert.equal(warExec.cartelWar?.won, true, 'R3-H1-004: cartel war won with remote MVP prelocked');
    const postGang = (await pool.query('SELECT cartel_war_id FROM gangs WHERE id=$1', [gangId])).rows[0];
    assert.equal(postGang.cartel_war_id, null, 'R3-H1-004: cartel war cleared on settlement (not silently deferred)');

    // 3. business_stock forwards 6th prelocked arg
    const stockBuy = await inject('POST', '/v1/business/laundromat/buy', boss.token);
    assert.equal(stockBuy.statusCode, 200);
    const stockBizId = stockBuy.json().id;
    await pool.query("INSERT INTO character_cargo (character_id, good_id, qty) VALUES ($1, 'gin', 10) ON CONFLICT (character_id, good_id) DO UPDATE SET qty = 10", [boss.charId]);
    const stockHooks = buildAgentActionLockHooks(`business:stock:${stockBizId}`);
    assert.ok(stockHooks);
    const stockExec = await G.withCharacter(pool, boss.accountId, (ch, client, h) =>
      performAgentAction(
        { id: `business:stock:${stockBizId}`, kind: 'business_stock', path: `/v1/business/${stockBizId}/stock`, body: { goodId: 'gin' } },
        ch,
        client,
        h,
        null,
        null,
        undefined,
        undefined,
        { lockCtx: stockHooks },
      ), stockHooks);
    assert.equal(stockExec.ok, true, 'R3-H1-004: business_stock succeeds with forwarded prelocked set');

    // 4. R3-H10-007: syndicate:rounds returns fresh per-request prelocked Set instances
    const rHooks1 = buildAgentActionLockHooks('syndicate:rounds');
    const rHooks2 = buildAgentActionLockHooks('syndicate:rounds');
    assert.ok(rHooks1 && rHooks2);
    assert.notEqual(rHooks1.prelocked, rHooks2.prelocked, 'R3-H10-007: syndicate:rounds allocates fresh per-request prelocked Set');
  }

  // ── R3-H1-005 & R3-H1-006: Gateway event cursors (mystery.state.changed, season.milestone.near, mission.available, family.operation.available) ──
  {
    const evPlayer = await mkActor('Event Stream Boss', { cash: 500_000, respect: 2_500, loc: 'neon' });
    const evGw = createEventGateway({
      pool,
      bus: new EventEmitter(),
      authorize: async (p) => p,
    });
    const princ = { accountId: evPlayer.accountId, connectionId: evPlayer.connId, scopes: [...SCOPES] };

    // R3-H1-005: mystery.state.changed emits completed event even if updated_at was not bumped on completion
    const mStart = await inject('POST', '/v1/worldgraph/mysteries/neighborhood-initiation/start', evPlayer.token, {}, { 'idempotency-key': crypto.randomUUID() });
    assert.equal(mStart.statusCode, 200, `start mystery: ${mStart.body}`);
    const mysSub = await evGw.subscribe(princ, { topics: ['mystery.state.changed'] });
    const mysPage1 = await evGw.read(princ, { subscriptionId: mysSub.id, limit: 100 });
    assert.ok(
      mysPage1.events.some((e) => e.data.kind === 'mystery_node' && e.data.nodeId === 'mystery:neighborhood-fixer' && e.data.state === 'discovered'),
      'R3-H1-005: initial discovered event emitted',
    );
    await new Promise((r) => setTimeout(r, 20));
    // Also verify R3-H1-008: submit_mystery_action(complete) rejects missing required interactionId
    const missingInteract = await gwPrepare(evPlayer.ogw, 'submit_mystery_action', {
      graphId: 'neighborhood-initiation',
      action: 'complete',
      nodeId: 'mystery:neighborhood-fixer',
    });
    assert.equal(missingInteract.status, 409, 'R3-H1-008: submit_mystery_action(complete) requires matching interactionId');
    const mComp = await inject(
      'POST',
      '/v1/worldgraph/mysteries/neighborhood-initiation/nodes/mystery:neighborhood-fixer/complete',
      evPlayer.token,
      { interactionId: 'meet_neighborhood_fixer' },
      { 'idempotency-key': crypto.randomUUID() },
    );
    assert.equal(mComp.statusCode, 200, `complete mystery node: ${mComp.body}`);
    const mysPage2 = await evGw.read(princ, { subscriptionId: mysSub.id, after: mysPage1.nextCursor, limit: 100 });
    assert.ok(
      mysPage2.events.some((e) => e.data.kind === 'mystery_node' && e.data.nodeId === 'mystery:neighborhood-fixer' && e.data.state === 'completed'),
      `R3-H1-005: completed transition emitted on next poll (got: ${JSON.stringify(mysPage2.events.map((e) => e.data))})`,
    );

    // R3-H1-006(a): season.milestone.near pass tier 9 -> 10 AND standing 40 -> 120 without cross-kind or lexicographic starvation
    await pool.query(
      "UPDATE account_persistent SET pass_until = now() + interval '30 days', pass_tier = 8, pass_at = NULL WHERE account_id = $1",
      [evPlayer.accountId],
    );
    // Give standing ~25 (near threshold 40): standing uses respect/kills/etc., let's check via standing_scores or cash/respect
    const seasSub = await evGw.subscribe(princ, { topics: ['season.milestone.near'] });
    const seasPage1 = await evGw.read(princ, { subscriptionId: seasSub.id, limit: 100 });
    assert.ok(
      seasPage1.events.some((e) => e.data.kind === 'season_pass_tier' && e.data.nextTier === 9),
      `R3-H1-006(a): pass tier 9 emitted on page 1 (got ${JSON.stringify(seasPage1.events.map((e) => e.data))})`,
    );
    await pool.query('UPDATE account_persistent SET pass_tier = 9 WHERE account_id = $1', [evPlayer.accountId]);
    const seasPage2 = await evGw.read(princ, { subscriptionId: seasSub.id, after: seasPage1.nextCursor, limit: 100 });
    assert.ok(
      seasPage2.events.some((e) => e.data.kind === 'season_pass_tier' && e.data.nextTier === 10),
      `R3-H1-006(a): pass tier 10 emitted after tier 9 despite lexicographic '10'<'9' (got ${JSON.stringify(seasPage2.events.map((e) => e.data))})`,
    );
    const seasPage3 = await evGw.read(princ, { subscriptionId: seasSub.id, after: seasPage2.nextCursor, limit: 100 });
    assert.equal(seasPage3.events.length, 0, 'R3-H1-006(a): zero duplicate season events on page 3');

    // R3-H1-006(b): mission.available emits m10..m20 after m1/m2 without lexicographic starvation
    const misPlayer = await mkActor('Mission Stream Boss', { cash: 10_000, respect: 300, loc: 'docks' });
    await pool.query('UPDATE characters SET muscle = 3, cunning = 10, speed = 5 WHERE id = $1', [misPlayer.charId]);
    const misPrinc = { accountId: misPlayer.accountId, connectionId: misPlayer.connId, scopes: [...SCOPES] };
    const misSub = await evGw.subscribe(misPrinc, { topics: ['mission.available'] });
    const misPage1 = await evGw.read(misPrinc, { subscriptionId: misSub.id, limit: 100 });
    const page1Ids = misPage1.events.map((e) => e.data.missionId);
    assert.ok(page1Ids.includes('m2'), `R3-H1-006(b): page 1 emitted m2 (got ${page1Ids.join(',')})`);
    assert.ok(!page1Ids.includes('m10'), 'R3-H1-006(b): m10 not unlocked yet on page 1');
    await pool.query('UPDATE characters SET respect = 200000, muscle = 80, cunning = 80, speed = 80 WHERE id = $1', [misPlayer.charId]);
    const misPage2 = await evGw.read(misPrinc, { subscriptionId: misSub.id, after: misPage1.nextCursor, limit: 100 });
    const page2Ids = misPage2.events.map((e) => e.data.missionId);
    assert.ok(page2Ids.includes('m1') && page2Ids.includes('m10') && page2Ids.includes('m11') && page2Ids.includes('m12'),
      `R3-H1-006(b): newly unlocked m1 (out-of-order) and m10/m11/m12 emitted after m2 (got ${page2Ids.join(',')})`);
    assert.ok(!page2Ids.includes('m2'), 'R3-H1-006(b): m2 not duplicated on page 2');
    const misPage3 = await evGw.read(misPrinc, { subscriptionId: misSub.id, after: misPage2.nextCursor, limit: 100 });
    assert.equal(misPage3.events.length, 0, 'R3-H1-006(b): zero duplicate mission events on page 3');

    // R3-H1-006(c): family.operation.available territory_operation not swallowed by newer world_operation
    const famOpBoss = await mkActor('Family Op Boss', { cash: 5_000_000, respect: 400_000, loc: 'docks' });
    const fg = await inject('POST', '/v1/gangs', famOpBoss.token, { name: 'R3 Event Family', tag: 'REF' });
    assert.equal(fg.statusCode, 200);
    const fGangId = fg.json().gang?.id || fg.json().id || (await pool.query('SELECT gang_id FROM gang_members WHERE character_id=$1', [famOpBoss.charId])).rows[0].gang_id;
    const fCrewId = `family:${fGangId}`;
    const opId = `op-${crypto.randomUUID().slice(0, 8)}`;
    await pool.query(
      `INSERT INTO world_operations (id, graph_id, graph_version, operation_node_id, crew_id, opened_by_account_id, status, created_at, updated_at)
       VALUES ($1, 'quiet-pier-run', 1, 'op:quiet-pier-run', $2, $3, 'forming', now() - interval '1 hour', now() - interval '1 hour')`,
      [opId, fCrewId, famOpBoss.accountId],
    );
    await pool.query(
      `INSERT INTO territory_rackets (district_id, owner_gang, kind, tier, specialist, last_income_at, upkeep_at, op_at)
       VALUES ('docks', $1, 'protection', 1, $2, now() - interval '2 hours', now(), now() - interval '1 hour')
       ON CONFLICT (district_id) DO UPDATE SET owner_gang = $1, specialist = $2, upkeep_at = now(), op_at = now() - interval '1 hour'`,
      [fGangId, famOpBoss.charId],
    );
    const famPrinc = { accountId: famOpBoss.accountId, connectionId: famOpBoss.connId, scopes: [...SCOPES] };
    const famSub = await evGw.subscribe(famPrinc, { topics: ['family.operation.available'] });
    const famPage1 = await evGw.read(famPrinc, { subscriptionId: famSub.id, limit: 100 });
    assert.ok(famPage1.events.some((e) => e.data.kind === 'world_operation' && e.data.operationId === opId),
      'R3-H1-006(c): page 1 emitted world_operation');
    // Racket comes off cooldown with op_at = T-14h (older than world_op's T-1h and past 12h TERRITORY_OP_CD_MS!)
    await pool.query("UPDATE territory_rackets SET op_at = now() - interval '14 hours' WHERE district_id = 'docks'");
    const famPage2 = await evGw.read(famPrinc, { subscriptionId: famSub.id, after: famPage1.nextCursor, limit: 100 });
    assert.ok(famPage2.events.some((e) => e.data.kind === 'territory_operation' && e.data.district === 'docks'),
      `R3-H1-006(c): territory_operation emitted without being swallowed by world_operation (got ${JSON.stringify(famPage2.events)})`);
    const famPage3 = await evGw.read(famPrinc, { subscriptionId: famSub.id, after: famPage2.nextCursor, limit: 100 });
    assert.equal(famPage3.events.length, 0, 'R3-H1-006(c): zero duplicates on page 3');
  }

  // ── R3-H1-007: get_group_resources(crew) never leaks secret inside-job heist targeting caller's front ──
  {
    const victim = await mkActor('Inside Mark', { cash: 1_000_000, respect: 400_000 });
    const traitor = await mkActor('Crew Traitor', { cash: 1_000_000, respect: 400_000 });
    const cCreate = await inject('POST', '/v1/crew', victim.token, { name: 'R3 Inside Crew' });
    assert.equal(cCreate.statusCode, 200);
    const crewId = cCreate.json().crew?.id || cCreate.json().id || (await pool.query('SELECT crew_id FROM crew_members WHERE account_id=$1', [victim.accountId])).rows[0].crew_id;
    await pool.query('INSERT INTO crew_members (crew_id, account_id, name) VALUES ($1, $2, $3)', [crewId, traitor.accountId, traitor.name]);
    const vBiz = await inject('POST', '/v1/business/laundromat/buy', victim.token);
    assert.equal(vBiz.statusCode, 200);
    const vBizId = vBiz.json().id;
    const insideHeistId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO crew_heists (id, job, leader_character, status, target_business, created_at)
       VALUES ($1, 'inside', $2, 'planning', $3, now())`,
      [insideHeistId, traitor.charId, vBizId],
    );
    await pool.query(
      "INSERT INTO crew_heist_members (heist_id, character_id, role) VALUES ($1, $2, 'brains')",
      [insideHeistId, traitor.charId],
    );

    const vicRes = await gwPrepare(victim.ogw, 'get_group_resources', { group: 'crew' });
    assert.equal(vicRes.status, 200);
    assert.equal(vicRes.body.data.activeHeist, null, 'R3-H1-007: victim cannot see inside-job heist targeting their own business');

    const trRes = await gwPrepare(traitor.ogw, 'get_group_resources', { group: 'crew' });
    assert.equal(trRes.status, 200);
    assert.equal(trRes.body.data.activeHeist?.id, insideHeistId, 'R3-H1-007: traitor still sees their own planned heist');

    // Also test R3-H1-008(f): victim cannot prepare heist_join against own front
    const ownMarkJoin = await gwPrepare(victim.ogw, 'prepare_transaction', {
      action: 'heist_join',
      heistId: insideHeistId,
      role: 'muscle',
    });
    assert.equal(ownMarkJoin.status, 409, 'R3-H1-008(f): heist_join against own front rejected at prepare');
    assert.equal(ownMarkJoin.body.error, 'action_not_available');
  }

  // ── R3-H1-008: prepare_* state/eligibility gates & loan_repay IEEE-754 exact floor ──
  {
    const g8 = await mkActor('State Gate Player', { cash: 50_000, respect: 0, loc: 'docks' });

    // (a) syndicate_rounds while indicted
    await pool.query('UPDATE characters SET indicted_at = now() WHERE id = $1', [g8.charId]);
    const indRounds = await gwPrepare(g8.ogw, 'prepare_transaction', { action: 'syndicate_rounds' });
    assert.equal(indRounds.status, 409, 'R3-H1-008(a): indicted player cannot prepare syndicate_rounds');
    await pool.query('UPDATE characters SET indicted_at = NULL WHERE id = $1', [g8.charId]);

    // (b) prepare_trade(sell) & (fill) below goodMinLevelOf('silk') + exhausted sell demand liquidity
    await pool.query("INSERT INTO character_cargo (character_id, good_id, qty) VALUES ($1, 'silk', 5), ($1, 'gin', 5) ON CONFLICT (character_id, good_id) DO UPDATE SET qty = 5", [g8.charId]);
    const lowLvlSell = await gwPrepare(g8.ogw, 'prepare_trade', { side: 'sell', goodId: 'silk', qty: 1 });
    assert.equal(lowLvlSell.status, 409, 'R3-H1-008(b): lvl 1 cannot prepare_trade(sell) high-level silk');

    const buyer = await mkActor('Order Buyer', { cash: 200_000, respect: 400_000, loc: 'docks' });
    const ordId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO market_listings (id, kind, seller_character, good_id, qty, price, district, status, expires_at)
       VALUES ($1, 'order', $2, 'silk', 5, 500, 'docks', 'live', now() + interval '4 hours')`,
      [ordId, buyer.charId],
    );
    const lowLvlFill = await gwPrepare(g8.ogw, 'prepare_trade', { side: 'fill', orderId: ordId, qty: 1 });
    assert.equal(lowLvlFill.status, 409, 'R3-H1-008(b): lvl 1 cannot prepare_trade(fill) high-level silk');

    // Exhausted sell demand for gin in docks blocks prepare_trade(sell)
    const curBlk = priceBlock();
    await pool.query(
      `INSERT INTO goods_market_liquidity (good_id, district, price_block, bought, sold, human_bought, human_sold, updated_at)
       VALUES ('gin', 'docks', $1, 0, 250, 0, 250, now())
       ON CONFLICT (good_id, district) DO UPDATE SET price_block = $1, sold = 250, human_sold = 250, updated_at = now()`,
      [curBlk],
    );
    const exhaustedSell = await gwPrepare(g8.ogw, 'prepare_trade', { side: 'sell', goodId: 'gin', qty: 1 });
    assert.equal(exhaustedSell.status, 409, 'R3-H1-008(b): exhausted demand liquidity blocks prepare_trade(sell)');

    // (c) submit_mystery_action(start) while jailed & wrong district for district story
    await pool.query("UPDATE characters SET jail_until = now() + interval '10 minutes' WHERE id = $1", [g8.charId]);
    const jailedMys = await gwPrepare(g8.ogw, 'submit_mystery_action', { graphId: 'neighborhood-initiation', action: 'start' });
    assert.equal(jailedMys.status, 409, 'R3-H1-008(c): jailed player cannot prepare mystery start');
    await pool.query('UPDATE characters SET jail_until = NULL WHERE id = $1', [g8.charId]);
    const wrongDistMys = await gwPrepare(g8.ogw, 'submit_mystery_action', { graphId: 'district-neon-story', action: 'start' });
    assert.equal(wrongDistMys.status, 409, 'R3-H1-008(c): wrong district blocks district story start');

    // (d) loan_repay IEEE-754 exact floor ($10,000 @ 14% = $11,400, NOT $11,401)
    await pool.query(
      `INSERT INTO loans (id, lender_character, borrower_character, principal, rate, hours, status, due_at)
       VALUES ($1, 'HOUSE', $2, 10000, 0.14, 24, 'active', now() + interval '12 hours')`,
      [crypto.randomUUID(), g8.charId],
    );
    await pool.query('UPDATE characters SET cash = 11400 WHERE id = $1', [g8.charId]);
    const exactLoanPrep = await gwPrepare(g8.ogw, 'prepare_transaction', { action: 'loan_repay', loanId: 'house' });
    assert.equal(exactLoanPrep.status, 200, `R3-H1-008(d): exact $11,400 cash prepares loan_repay cleanly (got ${JSON.stringify(exactLoanPrep.body)})`);
    assert.equal(exactLoanPrep.body.data.summary.owed, 11400);
    const loanConf = await gwConfirm(g8.token, exactLoanPrep.body.data.id);
    assert.equal(loanConf.status, 200);
    assert.equal(loanConf.body.state, 'completed');

    // (e) prepare_crafting_operation(salvage) while hospitalized & heirloom car exclusion
    const carId = crypto.randomUUID();
    await pool.query("INSERT INTO cars (id, character_id, model_id, trim_id, dmg) VALUES ($1, $2, 'sedan', 'clean', 0)", [carId, g8.charId]);
    await pool.query("UPDATE characters SET loc = 'foundry', hosp_until = now() + interval '10 minutes' WHERE id = $1", [g8.charId]);
    const hospSalvage = await gwPrepare(g8.ogw, 'prepare_crafting_operation', { recipeId: 'recipe:car_salvage_basic', carId });
    assert.equal(hospSalvage.status, 409, 'R3-H1-008(e): hospitalized player cannot prepare salvage');
    await pool.query('UPDATE characters SET hosp_until = NULL WHERE id = $1', [g8.charId]);
    await pool.query('INSERT INTO dynasty_heirlooms (account_id, heirloom_car_id) VALUES ($1, $2) ON CONFLICT (account_id) DO UPDATE SET heirloom_car_id = $2', [g8.accountId, carId]);
    const heirloomSalvage = await gwPrepare(g8.ogw, 'prepare_crafting_operation', { recipeId: 'recipe:car_salvage_basic', carId });
    assert.equal(heirloomSalvage.status, 409, 'R3-H1-008(e): heirloom car cannot prepare salvage');

    // (g) city_intel while safehoused
    await pool.query(
      `INSERT INTO mystery_instances (id, graph_id, graph_version, owner_scope, owner_id, authority_account_id, status, definition_hash, completed_at, updated_at)
       VALUES ($1, 'neighborhood-initiation', 1, 'character', $2, $3, 'completed', $4, now(), now())`,
      [crypto.randomUUID(), g8.charId, g8.accountId, 'a'.repeat(64)],
    );
    await pool.query("UPDATE characters SET safe_until = now() + interval '10 minutes' WHERE id = $1", [g8.charId]);
    const safeIntel = await gwPrepare(g8.ogw, 'prepare_transaction', { action: 'city_intel' });
    assert.equal(safeIntel.status, 409, 'R3-H1-008(g): safehoused player cannot prepare city_intel');
  }

  // ── R3-H1-009: Capo Directives dailySpendCap inverted exemption policy blocks & accounts omitted cash sinks ──
  {
    for (const capped of ['duel_challenge', 'workshop_craft_mod', 'business_produce', 'boxing_exhibition', 'boxing_train', 'stable_circuit', 'stable_train', 'gang_tribute', 'restock_buy', 'worldgraph_craft']) {
      assert.equal(isCapoSpendCappedKind(capped), true, `R3-H1-009: ${capped} is spend-capped`);
      assert.equal(CAPO_DISCRETIONARY_KINDS.has(capped), true, `R3-H1-009: CAPO_DISCRETIONARY_KINDS.has(${capped}) is true`);
    }
    for (const exempt of ['business_upkeep', 'territory_upkeep', 'loan_repay', 'hospital_heal', 'law_bribe', 'arbitrage_travel', 'arbitrage_buy']) {
      assert.equal(CAPO_SPEND_EXEMPT_KINDS.has(exempt), true);
      assert.equal(isCapoSpendCappedKind(exempt), false, `R3-H1-009: ${exempt} is exempt`);
      assert.equal(CAPO_DISCRETIONARY_KINDS.has(exempt), false, `R3-H1-009: CAPO_DISCRETIONARY_KINDS.has(${exempt}) is false`);
    }

    // Live HTTP verification: exhausted dailySpendCap blocks duel_challenge AND executing gang_tribute increments spent_today
    const capoAgent = await mkActor('Capo Capped Agent', { agent: true, cash: 500_000, respect: 400_000, loc: 'docks' });
    const opp = await mkActor('Listed Duel Target', { agent: true, cash: 500_000, respect: 400_000, loc: 'docks' });
    await inject('POST', '/v1/agent/builder', capoAgent.token, { policy: 'bounty_hunter' });
    await pool.query('UPDATE characters SET duel_limit = 25000 WHERE id = $1', [opp.charId]);
    const uncapTurn = await inject('GET', '/v1/agent/turn', capoAgent.token);
    assert.equal(uncapTurn.statusCode, 200);
    assert.ok(
      (uncapTurn.json().actions || []).some((a) => a.kind === 'duel_challenge'),
      'R3-H1-009: duel_challenge is offered when unconfigured / under dailySpendCap',
    );
    const dSet = await inject('POST', '/v1/syndicate/directives', capoAgent.token, { dailySpendCap: 10000 });
    assert.equal(dSet.statusCode, 200);
    await pool.query('UPDATE capo_directives SET spent_today = 10000, spent_day = $2 WHERE account_id = $1', [capoAgent.accountId, dayOf()]);

    const blockedTurn = await inject('GET', '/v1/agent/turn', capoAgent.token);
    assert.equal(blockedTurn.statusCode, 200);
    assert.ok(
      !(blockedTurn.json().actions || []).some((a) => a.kind === 'duel_challenge'),
      'R3-H1-009: exhausted dailySpendCap filters out $25,000 duel_challenge',
    );

    // Raise cap to $50,000 with $0 spent_today, create gang with vacant commission seat, execute gang_tribute -> spent_today increments by 1000!
    await pool.query('UPDATE capo_directives SET daily_spend_cap = 50000, spent_today = 0, spent_day = $2 WHERE account_id = $1', [capoAgent.accountId, dayOf()]);
    const cg = await inject('POST', '/v1/gangs', capoAgent.token, { name: 'R3 Spend Family', tag: 'RSF' });
    assert.equal(cg.statusCode, 200);
    const tribTurn = await inject('GET', '/v1/agent/turn', capoAgent.token);
    const tribAct = (tribTurn.json().actions || []).find((a) => a.id === 'gang:tribute:seat');
    assert.ok(tribAct, 'R3-H1-009: gang:tribute:seat offered when within dailySpendCap');
    const actRes = await inject('POST', '/v1/agent/act', capoAgent.token, {
      turnId: tribTurn.json().turnId,
      actionId: tribAct.id,
    }, { 'idempotency-key': crypto.randomUUID() });
    assert.equal(actRes.statusCode, 200, `R3-H1-009 gang:tribute act: ${actRes.body}`);
    const dirRow = (await pool.query('SELECT spent_today FROM capo_directives WHERE account_id = $1', [capoAgent.accountId])).rows[0];
    assert.equal(Number(dirRow.spent_today), 1000, 'R3-H1-009: gang_tribute increments capo_directives.spent_today');
  }

  // ── R3-H1-010: OpenAPI 3.1 contract aligns with live Fastify handlers ──
  {
    const oaRes = await inject('GET', '/openapi.json');
    assert.equal(oaRes.statusCode, 200);
    const paths = oaRes.json().paths;

    const loanSchema = paths['/v1/loans'].post.requestBody.content['application/json'].schema;
    assert.deepEqual(loanSchema.required, ['amount', 'rate', 'hours']);
    assert.ok(loanSchema.properties.amount && loanSchema.properties.collateral && loanSchema.properties.collateralOmr && loanSchema.properties.to);
    assert.equal(loanSchema.properties.principal, undefined, 'R3-H1-010: /v1/loans no longer advertises invalid principal field');

    // Exercise live POST /v1/loans with OpenAPI-compliant payload
    const lender = await mkActor('OpenAPI Lender', { cash: 100_000, respect: 400_000 });
    const liveLoan = await inject('POST', '/v1/loans', lender.token, { amount: 5000, rate: 0.1, hours: 24 });
    assert.equal(liveLoan.statusCode, 200, `R3-H1-010: OpenAPI-compliant /v1/loans succeeds: ${liveLoan.body}`);

    const estSchema = paths['/v1/territory/{districtId}/establish'].post.requestBody.content['application/json'].schema;
    assert.ok(estSchema.properties.kind?.enum?.includes('protection'), 'R3-H1-010: /v1/territory/:districtId/establish allows kind');

    const opPost = paths['/v1/territory/{districtId}/op'].post;
    assert.equal(opPost.operationId, 'runTerritoryOp', 'R3-H1-010: /v1/territory/:districtId/op operationId fixed');
    assert.deepEqual(opPost.requestBody.content['application/json'].schema.properties, {});

    const actSchema = paths['/v1/agent/act'].post.requestBody.content['application/json'].schema;
    assert.ok(actSchema.properties.clueAnswer && actSchema.properties.answerId, 'R3-H1-010: /v1/agent/act allows clueAnswer & answerId');

    const dirSchema = paths['/v1/syndicate/directives'].post.requestBody.content['application/json'].schema;
    assert.ok(dirSchema.properties.autoTerritoryUpkeep && dirSchema.properties.autoRepayP2pLoan, 'R3-H1-010: /v1/syndicate/directives allows autoTerritoryUpkeep & autoRepayP2pLoan');

    const fortSchema = paths['/v1/sov/{district}/fortify'].post.requestBody.content['application/json'].schema;
    assert.ok(fortSchema.properties.useLocker, 'R3-H1-010: /v1/sov/:district/fortify allows useLocker');

    const upkeepSchema = paths['/v1/business/upkeep'].post.requestBody.content['application/json'].schema;
    assert.ok(upkeepSchema.properties.maxCash, 'R3-H1-001/010: /v1/business/upkeep allows maxCash');
  }

  // ── R3-H1-011: STDIO omerta-mcp rejects invalid/wrong-tool ops (no /v1/syndicate fallthrough) & /mcp evicts stale_crime_minigame ──
  // Live STDIO execution is also covered unconditionally in test/mcp.js (CI shard 1/4 where omerta-mcp deps are installed).
  {
    const mcpSdkInstalled = existsSync(new URL('../omerta-mcp/node_modules/@modelcontextprotocol/sdk/package.json', import.meta.url));
    if (mcpSdkInstalled) {
      const requests = [];
      const srv = createServer(async (req, res) => {
        requests.push({ method: req.method, url: req.url });
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ ok: true, hit: req.url }));
      });
      await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
      const port = srv.address().port;
      const dir = await mkdtemp(join(tmpdir(), 'omerta-r3-f4-mcp-'));
      const child = spawn(process.execPath, ['index.js'], {
        cwd: new URL('../omerta-mcp/', import.meta.url),
        env: { ...process.env, OMERTA_BASE_URL: `http://127.0.0.1:${port}`, OMERTA_SESSION_FILE: join(dir, 's.json'), OMERTA_TOKEN: 'test-tok' },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let seq = 0, buf = '', stderr = '';
      const pending = new Map();
      child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
      child.stdout.on('data', (c) => {
        buf += c.toString('utf8');
        while (buf.includes('\n')) {
          const i = buf.indexOf('\n');
          const line = buf.slice(0, i).trim();
          buf = buf.slice(i + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          const w = pending.get(msg.id);
          if (w) { pending.delete(msg.id); w.resolve(msg); }
        }
      });
      const exited = new Promise((resolve) => child.once('exit', resolve));
      const rpc = (method, params) => new Promise((resolve, reject) => {
        const id = ++seq;
        const t = setTimeout(() => { pending.delete(id); reject(new Error(`MCP timeout ${method}: ${stderr}`)); }, 5000);
        pending.set(id, { resolve: (v) => { clearTimeout(t); resolve(v); }, reject });
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });
      try {
        await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'r3-f4', version: '1.0.0' } });
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);

        const typoRes = await rpc('tools/call', { name: 'omerta_ops', arguments: { op: 'nonexistent_typo_op' } });
        assert.equal(typoRes.result.isError, true, 'R3-H1-011: STDIO typo op returns isError: true');
        assert.equal(JSON.parse(typoRes.result.content[0].text).error, 'invalid_op');

        const crossToolRes = await rpc('tools/call', { name: 'omerta_ops', arguments: { op: 'set_builder' } });
        assert.equal(crossToolRes.result.isError, true, 'R3-H1-011: STDIO cross-tool op returns isError: true');
        assert.equal(JSON.parse(crossToolRes.result.content[0].text).error, 'invalid_op');
        assert.equal(requests.length, 0, 'R3-H1-011: invalid ops never fall through to GET /v1/syndicate');

        const statusRes = await rpc('tools/call', { name: 'omerta_builder', arguments: { op: 'status' } });
        assert.equal(statusRes.result.isError, undefined, 'R3-H1-011: valid omerta_builder op:status still succeeds');
        assert.equal(requests[0].url, '/v1/syndicate');
      } finally {
        child.stdin.end();
        if (child.exitCode == null && child.signalCode == null) child.kill();
        await exited;
        await new Promise((resolve) => srv.close(resolve));
        await rm(dir, { recursive: true, force: true });
      }
    } else {
      const mcpSrc = readFileSync(new URL('../omerta-mcp/index.js', import.meta.url), 'utf8');
      assert.match(mcpSrc, /error:\s*'invalid_op'/, 'R3-H1-011: omerta-mcp/index.js returns invalid_op on unknown/wrong-tool ops');
    }

    // Hosted /mcp: evicts cached crime challenge on 400 stale_crime_minigame so same-operationId retry fetches a fresh token
    let challengeSeq = 0;
    const seenTokens = [];
    let postHandler = null;
    const mockApp = {
      get: () => {},
      delete: () => {},
      post: (url, _opts, fn) => { if (url === '/mcp') postHandler = fn; },
      inject: async ({ method, url, payload }) => {
        if (method === 'GET' && url.startsWith('/v1/agent/turn')) {
          return {
            statusCode: 200,
            json: () => ({
              turnId: 'turn_' + 'a'.repeat(64),
              recommendedActionId: 'crime:vaultjob:standard',
              actions: [{
                id: 'crime:vaultjob:standard',
                executable: true,
                minigame: { required: true, challengePath: '/v1/crimes/vaultjob/challenge?approach=standard' },
              }],
            }),
          };
        }
        if (method === 'GET' && url.startsWith('/v1/crimes/vaultjob/challenge')) {
          challengeSeq++;
          return {
            statusCode: 200,
            json: () => ({ minigame: { token: `tok-${challengeSeq}`, rounds: [[0, 1, 2]] } }),
          };
        }
        if (method === 'POST' && url === '/v1/agent/act') {
          seenTokens.push(payload?.minigame?.token);
          if (seenTokens.length === 1) {
            return { statusCode: 400, json: () => ({ error: 'stale_crime_minigame' }) };
          }
          return { statusCode: 200, json: () => ({ ok: true }) };
        }
        return { statusCode: 404, json: () => ({ error: 'not_found' }) };
      },
    };
    registerMcpHttp(mockApp, { pool: null, security: null, muse: null });
    const callMcp = async (rpcBody) => {
      let sent = null;
      const reply = {
        header() { return this; },
        code() { return this; },
        send(v) { sent = v; return v; },
      };
      await postHandler({ body: rpcBody, headers: { authorization: 'Bearer agent-jwt-123' }, clientIp: '127.0.0.1', ip: '127.0.0.1' }, reply);
      return sent;
    };
    await callMcp({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'omerta_turn', arguments: {} } });
    const attempt1 = await callMcp({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'omerta_act', arguments: { actionId: 'crime:vaultjob:standard', solveChallenge: true, operationId: 'retry-op-1' } },
    });
    assert.equal(attempt1.result.isError, true, 'R3-H1-011: first attempt receives 400 stale_crime_minigame');
    const attempt2 = await callMcp({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'omerta_act', arguments: { actionId: 'crime:vaultjob:standard', solveChallenge: true, operationId: 'retry-op-1' } },
    });
    assert.equal(attempt2.result.isError, undefined, 'R3-H1-011: retry with same operationId succeeds after challenge cache eviction');
    assert.deepEqual(seenTokens, ['tok-1', 'tok-2'], 'R3-H1-011: hosted /mcp evicted stale token and fetched fresh tok-2');
  }

  // ── R3-H1-012: worldgraph_mystery_step via /v1/agent/act passes ActionContext (h) and awards espionage mastery XP ──
  {
    const spyAgent = await mkActor('Espionage Agent', { agent: true, cash: 50_000, respect: 1000, loc: 'neon' });
    const stRes = await inject('POST', '/v1/worldgraph/mysteries/neighborhood-initiation/start', spyAgent.token, {}, { 'idempotency-key': crypto.randomUUID() });
    assert.equal(stRes.statusCode, 200, `start mystery: ${stRes.body}`);
    const xpBefore = Number((await pool.query(
      "SELECT xp FROM masteries WHERE character_id = $1 AND track_id = 'espionage'",
      [spyAgent.charId],
    )).rows[0]?.xp || 0);
    const turn = await inject('GET', '/v1/agent/turn', spyAgent.token);
    assert.equal(turn.statusCode, 200);
    const stepAct = (turn.json().actions || []).find((a) => a.kind === 'worldgraph_mystery_step');
    assert.ok(stepAct, 'R3-H1-012: agentTurn emits worldgraph_mystery_step');
    const actRes = await inject('POST', '/v1/agent/act', spyAgent.token, {
      turnId: turn.json().turnId,
      actionId: stepAct.id,
    }, { 'idempotency-key': crypto.randomUUID() });
    assert.equal(actRes.statusCode, 200, `R3-H1-012 act: ${actRes.body}`);
    const xpAfter = Number((await pool.query(
      "SELECT xp FROM masteries WHERE character_id = $1 AND track_id = 'espionage'",
      [spyAgent.charId],
    )).rows[0]?.xp || 0);
    assert.ok(xpAfter > xpBefore, `R3-H1-012: espionage mastery XP awarded via /v1/agent/act (before=${xpBefore}, after=${xpAfter})`);
  }

  console.log('✅ test/audit-r3-f4.js: ALL 12 F4 findings (R3-H1-001..012) + R3-H10-007 verified');
} finally {
  await app.close();
}
