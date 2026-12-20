// Wave 5 regression suite:
//   1) Asynchronous drop-in District Flashpoint Co-op (join, role/district/dup gates, 4-role settle, closed-window worker settle, §10.4 zero-drift)
//   2) Family War Room (live war tug-of-war, vulnerable T2+ rival fronts, recent chronicles)
//   3) Agent Retainer Pause/Resume & Employer KPI Audit (open <-> paused toggle, agent fulfillment, KPI math)
//   4) Retro Chapter Now filter & 6-hub workspace bridges
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { buildServer } from './server-fixture.js';
import { runLedgerInvariants } from '../src/invariants.ts';
import { settleClosedFlashpoints } from '../src/flashpoints.ts';
import { flashpointOf } from '../src/rules.ts';
import { sweepRngAudit, RNG_AUDIT_KEEP_ACTIONS } from '../src/worker.ts';
import { clearArenaCache, isSyntheticProbeAgentName } from '../src/arena.ts';

const app = await buildServer();
const pool = app.pool;

const call = async (method, url, { token, body } = {}) => {
  const r = await app.inject({
    method,
    url,
    headers: token ? { authorization: `Bearer ${token}` } : {},
    ...(body !== undefined ? { payload: body } : {}),
  });
  let parsed = {};
  try { parsed = r.json(); } catch {}
  return { code: r.statusCode, body: parsed };
};

const mk = async (name) => {
  const g = (await call('POST', '/v1/auth/guest')).body;
  const c = await call('POST', '/v1/character', { token: g.token, body: { name } });
  assert.equal(c.code, 200, `created ${name}: ${JSON.stringify(c.body)}`);
  const me = (await call('GET', '/v1/me', { token: g.token })).body.character;
  assert.ok(me?.id, `loaded ${name}`);
  const acctId = (await pool.query('SELECT account_id FROM characters WHERE id=$1', [me.id])).rows[0].account_id;
  return { token: g.token, id: me.id, accountId: acctId };
};

const driftOf = (rep) => Object.fromEntries(rep.checks.map((c) => [c.name, c.drift]));

try {
  // ── 1) Asynchronous Drop-In Flashpoint Co-op ──
  const fp = flashpointOf();
  const otherDistrict = fp.districtId === 'docks' ? 'neon' : 'docks';
  const p1 = await mk('FlashOne');
  const p2 = await mk('FlashTwo');
  const p3 = await mk('FlashThree');
  const p4 = await mk('FlashFour');

  for (const p of [p1, p2, p3, p4]) {
    await pool.query(
      'UPDATE characters SET loc=$2, nerve=50, energy=50, muscle=30, cunning=30, speed=30, cash=50000 WHERE id=$1',
      [p.id, fp.districtId],
    );
  }
  await pool.query('UPDATE characters SET loc=$2 WHERE id=$1', [p1.id, otherDistrict]);

  const b0 = await call('GET', '/v1/flashpoints/coop', { token: p1.token });
  assert.equal(b0.code, 200);
  assert.equal(b0.body.districtId, fp.districtId);
  assert.equal(b0.body.here, false, 'board reports here=false when outside flashpoint district');
  assert.equal(b0.body.roles.length, 4, '4 async roles published');

  const wrongDist = await call('POST', '/v1/flashpoints/coop/join', { token: p1.token, body: { roleId: 'lookout' } });
  assert.equal(wrongDist.code, 400);
  assert.equal(wrongDist.body.error, 'district', 'must be inside flashpoint district');

  await pool.query('UPDATE characters SET loc=$2 WHERE id=$1', [p1.id, fp.districtId]);

  const inv0 = driftOf(await runLedgerInvariants(pool, { alert: false }));

  const j1 = await call('POST', '/v1/flashpoints/coop/join', { token: p1.token, body: { roleId: 'lookout' } });
  assert.equal(j1.code, 200);
  assert.equal(j1.body.flashpointCoop, true);
  assert.equal(j1.body.filled, 1);
  assert.equal(j1.body.settled, false);

  const dupAcct = await call('POST', '/v1/flashpoints/coop/join', { token: p1.token, body: { roleId: 'wheelman' } });
  assert.equal(dupAcct.code, 400);
  assert.equal(dupAcct.body.error, 'already_joined');

  const dupRole = await call('POST', '/v1/flashpoints/coop/join', { token: p2.token, body: { roleId: 'lookout' } });
  assert.equal(dupRole.code, 400);
  assert.equal(dupRole.body.error, 'role_taken');

  assert.equal((await call('POST', '/v1/flashpoints/coop/join', { token: p2.token, body: { roleId: 'wheelman' } })).code, 200);
  assert.equal((await call('POST', '/v1/flashpoints/coop/join', { token: p3.token, body: { roleId: 'muscle' } })).code, 200);

  const p1CashBefore = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [p1.id])).rows[0].cash);
  const j4 = await call('POST', '/v1/flashpoints/coop/join', { token: p4.token, body: { roleId: 'fixer' } });
  assert.equal(j4.code, 200);
  assert.equal(j4.body.settled, true, '4th drop-in role settles the co-op immediately');
  assert.ok(j4.body.payoutCash >= 10000, `meaningful payout awarded (${j4.body.payoutCash})`);
  assert.equal(j4.body.payoutRespect, 28, 'full 4-role bonus respect awarded');

  const p1CashAfter = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [p1.id])).rows[0].cash);
  assert.equal(p1CashAfter - p1CashBefore, j4.body.payoutCash, 'earlier drop-in teammate received exact cash share');

  // Test expired closed-window worker settlement with 2 contributors on an earlier slot
  const oldSlot = fp.slot - 2;
  await pool.query(
    `INSERT INTO flashpoint_contributions (slot, role_id, character_id, account_id, character_name, district, power, settled)
     VALUES ($1,'lookout',$2,$3,'FlashOne',$4,20,false), ($1,'muscle',$5,$6,'FlashTwo',$4,25,false)`,
    [oldSlot, p1.id, p1.accountId, fp.districtId, p2.id, p2.accountId],
  );
  const settledCount = await settleClosedFlashpoints(pool);
  assert.equal(settledCount, 1, 'worker settled expired 2-crew flashpoint slot');

  const inv1 = driftOf(await runLedgerInvariants(pool, { alert: false }));
  assert.equal(inv1.cash, inv0.cash, 'flashpoint co-op payouts are §10.4 zero-drift');

  // ── 2) Family War Room ──
  const bossA = await mk('WarBossA');
  const bossB = await mk('WarBossB');
  for (const b of [bossA, bossB]) {
    await pool.query('UPDATE characters SET respect=100000, cash=500000, loc=$2 WHERE id=$1', [b.id, 'docks']);
  }
  const gARes = await call('POST', '/v1/gangs', { token: bossA.token, body: { name: 'Alpha Syndicate', tag: 'ALPH' } });
  const gBRes = await call('POST', '/v1/gangs', { token: bossB.token, body: { name: 'Beta Cartel', tag: 'BETA' } });
  assert.equal(gARes.code, 200, `founded Alpha: ${JSON.stringify(gARes.body)}`);
  assert.equal(gBRes.code, 200, `founded Beta: ${JSON.stringify(gBRes.body)}`);
  const gAId = gARes.body.gang?.id || gARes.body.id || (await call('GET', '/v1/me', { token: bossA.token })).body.character?.gang?.id;
  const gBId = gBRes.body.gang?.id || gBRes.body.id || (await call('GET', '/v1/me', { token: bossB.token })).body.character?.gang?.id;
  assert.ok(gAId && gBId, 'founded two rival families');
  await pool.query(
    `INSERT INTO businesses (id, character_id, kind, tier, district)
     VALUES ('war-front-1', $1, 'laundromat', 3, 'docks')`,
    [bossB.id],
  );
  await pool.query(
    `INSERT INTO notifications (id, character_id, type, payload)
     VALUES ('war-chron-test-1', $1, 'war_won', '{"against":"Beta Cartel","us":4,"them":1}')`,
    [bossA.id],
  );
  await call('POST', '/v1/gangs/tribute', { token: bossA.token, body: { amount: 25000 } });
  const decl = await call('POST', `/v1/gangs/war/${gBId}`, { token: bossA.token, body: {} });
  assert.equal(decl.code, 200, `war declared (${JSON.stringify(decl.body)})`);

  const wr = await call('GET', '/v1/gangs/war-room', { token: bossA.token });
  assert.equal(wr.code, 200);
  assert.equal(wr.body.myGangId, gAId);
  assert.equal(wr.body.activeWars.length, 1);
  assert.equal(wr.body.activeWars[0].isMine, true);
  assert.equal(wr.body.activeWars[0].vulnerableRivalFronts.length, 1, 'exposes vulnerable T3 rival front');
  assert.equal(wr.body.activeWars[0].vulnerableRivalFronts[0].tier, 3);
  assert.ok(wr.body.recentChronicles.length >= 1, 'exposes recent war chronicles from notifications.created_at');
  assert.match(wr.body.recentChronicles[0].headline, /Beta Cartel/, 'chronicle headline formats rival name');

  // ── 3) Agent Retainer Pause/Resume & Employer KPI Audit ──
  const emp = await mk('RetBoss');
  const bot = await mk('RetAgent');
  await pool.query('UPDATE characters SET cash=200000, energy=50, loc=$2 WHERE id=$1', [emp.id, 'docks']);
  await pool.query('UPDATE characters SET cash=5000, energy=50, loc=$2 WHERE id=$1', [bot.id, 'docks']);
  await pool.query('UPDATE account_persistent SET agent_flag=true WHERE account_id=$1', [bot.accountId]);

  const posted = await call('POST', '/v1/syndicate/retainers', {
    token: emp.token,
    body: { duty: 'patrol', district: 'docks', reward: 10000, batches: 1 },
  });
  assert.equal(posted.code, 200);
  const rid = posted.body.id;

  const paused = await call('POST', `/v1/syndicate/retainers/${rid}/toggle-pause`, { token: emp.token, body: {} });
  assert.equal(paused.code, 200);
  assert.equal(paused.body.retainerPaused, true);

  const blockedFulfill = await call('POST', `/v1/syndicate/retainers/${rid}/fulfill`, { token: bot.token, body: {} });
  assert.equal(blockedFulfill.code, 400, 'paused retainer cannot be fulfilled by an agent');

  const boardPaused = (await call('GET', '/v1/syndicate/retainers', { token: emp.token })).body;
  assert.equal(boardPaused.kpi.totalPaused, 1);
  assert.equal(boardPaused.kpi.totalOpen, 0);

  const resumed = await call('POST', `/v1/syndicate/retainers/${rid}/toggle-pause`, { token: emp.token, body: {} });
  assert.equal(resumed.code, 200);
  assert.equal(resumed.body.retainerPaused, false);

  const fulfilled = await call('POST', `/v1/syndicate/retainers/${rid}/fulfill`, { token: bot.token, body: {} });
  assert.equal(fulfilled.code, 200, `agent fulfills resumed retainer (${JSON.stringify(fulfilled.body)})`);

  const boardDone = (await call('GET', '/v1/syndicate/retainers', { token: emp.token })).body;
  assert.equal(boardDone.kpi.totalPosted, 1);
  assert.equal(boardDone.kpi.totalCompleted, 1);
  assert.equal(boardDone.kpi.escrowCompleted, 10000);

  // ── 4) Retro Chapter Now filter, War Room / Flashpoint parity & 6-Hub Workspace Bridges ──
  const retroSrc = fs.readFileSync('public/retro-console.js', 'utf8');
  assert.match(retroSrc, /\['chapter',\s*'Chapter Now'\]/, 'Retro directory exposes Chapter Now filter');
  assert.ok(retroSrc.includes("'fam-war-room'"), 'Retro Family Switchboard includes War Room channel');
  assert.ok(retroSrc.includes("'View flashpoint'"), 'Retro Score Operations includes Flashpoint jump');
  assert.ok(retroSrc.includes('bridge.dataset.bridgeSig'), 'Retro workspace bridge memoizes DOM signature');
  for (const hub of ['streets:', 'casework:', 'enterprise:', 'operations:', 'vice:', 'city:']) {
    assert.ok(retroSrc.includes(hub), `WORKSPACE_BRIDGES includes ${hub}`);
  }

  // ── 5) Wave 6: Autonomous Agent Turn Flashpoint Co-op + Public /v1/arena liveCity Spectator ──
  // Reset current slot contributions so an autonomous agent can drop in via /v1/agent/turn + /v1/agent/act
  await pool.query('DELETE FROM flashpoint_contributions WHERE slot=$1', [fp.slot]);
  const coopAgent = await mk('CoopBot');
  await pool.query('UPDATE account_persistent SET agent_flag=true WHERE account_id=$1', [coopAgent.accountId]);
  await pool.query('UPDATE characters SET loc=$2, respect=500, nerve=20, energy=50, cash=50000, cunning=60 WHERE id=$1', [coopAgent.id, fp.districtId]);

  const turnRes = await call('GET', '/v1/agent/turn', { token: coopAgent.token });
  assert.equal(turnRes.code, 200);
  const coopAct = (turnRes.body.actions || []).find((a) => a.kind === 'flashpoint_coop_join');
  assert.ok(coopAct, 'GET /v1/agent/turn emits executable flashpoint_coop_join action when in active Flashpoint district');
  assert.equal(coopAct.path, '/v1/flashpoints/coop/join');

  const actRes = await call('POST', '/v1/agent/act', {
    token: coopAgent.token,
    body: { turnId: turnRes.body.turnId, turnToken: turnRes.body.turnToken, actionId: coopAct.id },
  });
  assert.equal(actRes.code, 200, `POST /v1/agent/act executes flashpoint_coop_join (${JSON.stringify(actRes.body)})`);
  assert.equal(actRes.body.result?.flashpointCoop, true);

  const inv2 = driftOf(await runLedgerInvariants(pool, { alert: false }));
  assert.equal(inv2.cash, inv0.cash, 'agentTurn flashpoint co-op execution remains §10.4 zero-drift');

  const arenaRes = await call('GET', '/v1/arena');
  assert.equal(arenaRes.code, 200);
  assert.equal(arenaRes.body.liveCity?.flashpoint?.districtId, fp.districtId, '/v1/arena exposes live flashpoint spectator data');
  assert.ok(arenaRes.body.liveCity?.flashpoint?.filledCount >= 1, '/v1/arena reports live flashpoint crew count');
  assert.ok(arenaRes.body.liveCity?.flashpoint?.crew?.some((c) => c.name === 'CoopBot' && c.isAgent === true),
    '/v1/arena tags autonomous agent in live flashpoint crew');
  assert.ok(arenaRes.body.liveCity?.activeWars?.length >= 1, '/v1/arena exposes active family wars for spectator proof');

  // ── 6) Wave 7: First-Job Onboarding Guarantees Level 2 Progression in First 60s ──
  const rookie = await mk('L1Rookie');
  await pool.query('UPDATE characters SET lc_crime=1, respect=2 WHERE id=$1', [rookie.id]);
  const obClaim = await call('POST', '/v1/onboard/ob_crime/claim', { token: rookie.token, body: {} });
  assert.equal(obClaim.code, 200, `ob_crime claim succeeded (${JSON.stringify(obClaim.body)})`);
  assert.equal(obClaim.body.respect, 8, 'ob_crime grants +8 respect');
  const rookieAfter = (await call('GET', '/v1/me', { token: rookie.token })).body.character;
  assert.ok(Number(rookieAfter.respect) >= 10 && Number(rookieAfter.level) >= 2,
    `fresh player hits Level 2 immediately after claiming First Job (respect=${rookieAfter.respect}, level=${rookieAfter.level})`);

  // ── 8. Wave 8: sweepRngAudit car-conservation guard, Arena probe filter & /v1/day flashpointCoop ──
  const oldAt = new Date(Date.now() - 120 * 86400000);
  const keepIds = [];
  for (const actName of [...RNG_AUDIT_KEEP_ACTIONS, 'crime']) {
    const rowId = `w8-rng-${actName}-${Date.now()}`;
    await pool.query(
      'INSERT INTO rng_audit (id, character_id, action, roll, outcome, at) VALUES ($1, $2, $3, 0, $4, $5)',
      [rowId, rookie.id, actName, actName === 'gta' ? 'success' : actName === 'npc:car' ? 'grant' : 'salvage', oldAt],
    );
    if (actName !== 'crime') keepIds.push(rowId);
  }
  await sweepRngAudit(pool, Date.now());
  const surviving = (await pool.query("SELECT id, action FROM rng_audit WHERE id LIKE 'w8-rng-%'")).rows;
  assert.equal(surviving.length, RNG_AUDIT_KEEP_ACTIONS.length, 'sweepRngAudit deletes stale non-car rows while keeping car-conservation actions');
  assert.deepEqual(surviving.map((r) => r.id).sort(), keepIds.sort(), 'all car conservation actions survive 90d rng_audit pruning');

  assert.equal(isSyntheticProbeAgentName('smoke 2026-11-16 83baa4'), true);
  assert.equal(isSyntheticProbeAgentName('wave2i20a'), true);
  assert.equal(isSyntheticProbeAgentName('Fixture Runner'), false);
  const smokeGuest = (await call('POST', '/v1/auth/guest')).body;
  const smokeAgent = (await call('POST', '/v1/auth/agent-key', { token: smokeGuest.token })).body;
  await call('POST', '/v1/character', { token: smokeAgent.token, body: { name: 'smoke 2026-11-16 dead01' } });
  clearArenaCache(pool);
  const arenaAfterSmoke = (await call('GET', '/v1/arena')).body;
  assert.ok(!arenaAfterSmoke.leaderboard.some((r) => r.name === 'smoke 2026-11-16 dead01'),
    'synthetic smoke fixture agents are excluded from public /v1/arena leaderboard');

  const dayR = await call('GET', '/v1/day', { token: rookie.token });
  assert.equal(dayR.code, 200);
  assert.ok(dayR.body.flashpointCoop && typeof dayR.body.flashpointCoop.filledCount === 'number'
    && dayR.body.flashpointCoop.totalRoles === 4 && Array.isArray(dayR.body.flashpointCoop.crewNames),
    '/v1/day exposes flashpointCoop summary for Start Here callout');

  const healthR = await call('GET', '/health');
  assert.equal(healthR.code, 200);
  assert.equal(healthR.body.ok, true);

  console.log('wave5-coop-warroom: PASS (async flashpoints, War Room, retainer KPI pause/resume, retro hubs, Wave 6 agent co-op & arena liveCity, Wave 7 L1->L2 activation, Wave 8 hardening)');
} finally {
  await app.close();
}
