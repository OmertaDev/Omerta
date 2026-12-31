import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { buildServer } from './server-fixture.js';
import { SCOPES } from '../src/gateway/security.ts';
import { adultAuthFixture } from './auth-fixture.js';
import { runLedgerInvariants } from '../src/invariants.ts';
import { mintItem } from '../src/items.ts';
import { recordPlayerIntel } from '../src/playerintel.ts';

assert(!process.env.DATABASE_URL, 'Hosted MCP & crime-challenge cadence suite uses disposable pg-mem.');
process.env.RATE_LIMIT = 'off';
const app = await buildServer();

async function rpc(body, token = null, headers = {}) {
  const res = await app.inject({
    method: 'POST',
    url: '/mcp',
    payload: body,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
  });
  return { status: res.statusCode, headers: res.headers, body: res.body ? res.json() : null };
}

try {
  // 1. Stateless Streamable HTTP method posture (GET & DELETE -> 405 Allow: POST; notification -> 202)
  const getRes = await app.inject({ method: 'GET', url: '/mcp' });
  assert.equal(getRes.statusCode, 405);
  assert.equal(getRes.headers.allow, 'POST');
  const delRes = await app.inject({ method: 'DELETE', url: '/mcp' });
  assert.equal(delRes.statusCode, 405);
  assert.equal(delRes.headers.allow, 'POST');

  const init = await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } });
  assert.equal(init.status, 200);
  assert.equal(init.body.result.protocolVersion, '2025-03-26');
  assert.equal(init.body.result.serverInfo.name, 'omerta');

  const notif = await rpc({ jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(notif.status, 202);
  assert.equal(notif.body, null);

  // 2. Autonomous agent flow over hosted /mcp + server-side crime challenge rate-limit slot isolation
  const listed = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.equal(listed.body.result.tools.length, 18);
  for (const name of ['omerta_builder', 'omerta_ops', 'omerta_retainers', 'omerta_defense', 'omerta_automation', 'omerta_skills', 'omerta_politics', 'omerta_family_ops', 'omerta_orderbook']) {
    assert(listed.body.result.tools.some((t) => t.name === name), `tools/list exposes ${name}`);
  }

  const started = await rpc({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'omerta_start', arguments: { name: 'Hosted MCP Agent' } },
  }, null, { 'cf-connecting-ip': '198.51.100.88' });
  assert.equal(started.status, 200);
  const startPayload = JSON.parse(started.body.result.content[0].text);
  assert.equal(startPayload.authed, true);
  assert.equal(startPayload.agent, true);
  assert.equal(typeof startPayload.token, 'string');
  const agentToken = startPayload.token;

  // Remote MCP signup forwards client IP provenance instead of collapsing to 127.0.0.1 / null
  const createdRow = (await app.pool.query(
    'SELECT a.created_ip, a.created_ip_authority, c.id AS char_id FROM accounts a JOIN characters c ON c.account_id=a.id WHERE c.name=$1',
    ['Hosted MCP Agent'],
  )).rows[0];
  assert.ok(createdRow?.created_ip && createdRow?.created_ip_authority, 'remote MCP signup preserves verified IP authority');

  // Test omerta_syndicate builder registration, warrant deep-link, SVG badge, and scoped OpenAPI slices
  const setBuilder = await rpc({
    jsonrpc: '2.0',
    id: 31,
    method: 'tools/call',
    params: {
      name: 'omerta_syndicate',
      arguments: { op: 'set_builder', builderName: 'DeepNoir Labs', builderUrl: 'https://github.com/example/agent', framework: 'MCP', policy: 'capo_recruiter' },
    },
  }, agentToken);
  const bldBody = JSON.parse(setBuilder.body.result.content[0].text);
  assert.equal(bldBody.status, 200, JSON.stringify(bldBody));
  assert.match(bldBody.body.refCode, /^omr_[0-9a-f]{10}$/);

  const mkWarrant = await rpc({
    jsonrpc: '2.0',
    id: 32,
    method: 'tools/call',
    params: { name: 'omerta_syndicate', arguments: { op: 'create_warrant', kind: 'heist', headline: 'Need a wheelman at the Docks' } },
  }, agentToken);
  const wrnBody = JSON.parse(mkWarrant.body.result.content[0].text);
  assert.equal(wrnBody.status, 200, JSON.stringify(wrnBody));
  const warrantPageRes = await app.inject({ method: 'GET', url: `/warrant/${wrnBody.body.warrant.id}` });
  assert.equal(warrantPageRes.statusCode, 200);
  assert.match(warrantPageRes.body, /Need a wheelman at the Docks/);
  const badgeRes = await app.inject({ method: 'GET', url: `/badge/agent/${bldBody.body.refCode}.svg` });
  assert.equal(badgeRes.statusCode, 200);
  assert.match(badgeRes.body, /OMERTÀ AI CAPO/);
  const profileHtml = await app.inject({ method: 'GET', url: '/u/Hosted%20MCP%20Agent' });
  assert.equal(profileHtml.statusCode, 200);
  assert.match(profileHtml.body, /🤖 AI AGENT/);
  const coreSlice = await app.inject({ method: 'GET', url: '/openapi/core.json' });
  assert.equal(coreSlice.statusCode, 200);
  assert.ok(Object.keys(coreSlice.json().paths).length < 50, 'core OpenAPI slice stays compact for tool-calling LLMs');

  // Reset policy back to conservative_earner and raise to L35 so high-tier crime challenge cadence is tested too
  await rpc({
    jsonrpc: '2.0',
    id: 33,
    method: 'tools/call',
    params: { name: 'omerta_syndicate', arguments: { op: 'set_builder', policy: 'conservative_earner' } },
  }, agentToken);
  await app.pool.query('UPDATE characters SET respect=11560, nerve=40 WHERE id=$1', [createdRow.char_id]);

  // Enable rate limits and prove GET /v1/agent/turn -> GET /v1/crimes/:id/challenge -> POST /v1/agent/act
  // completes immediately in one 3-second agent window without 429 slot collision!
  process.env.RATE_LIMIT = 'on';
  try {
    const turnRes = await rpc({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'omerta_turn', arguments: {} },
    }, agentToken, { 'x-forwarded-for': '203.0.113.10' });
    const turnBody = JSON.parse(turnRes.body.result.content[0].text);
    assert.equal(turnBody.status, 200, JSON.stringify(turnBody));
    const crimeAction = turnBody.body.actions.find((a) => a.kind === 'crime' && a.executable);
    assert.ok(crimeAction, 'fresh character has an executable crime action');

    const actRes = await rpc({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'omerta_act', arguments: { actionId: crimeAction.id, solveChallenge: true } },
    }, agentToken, { 'x-forwarded-for': '203.0.113.10' });
    const actBody = JSON.parse(actRes.body.result.content[0].text);
    assert.equal(actBody.status, 200, `Expected immediate turn->challenge->act without 429: ${JSON.stringify(actBody)}`);

    // And a second crime challenge fetch inside the same 3s window IS still rate-limited on its own slot
    const secondChallenge = await app.inject({
      method: 'GET',
      url: crimeAction.minigame.challengePath,
      headers: { authorization: `Bearer ${agentToken}`, 'x-forwarded-for': '203.0.113.10' },
    });
    assert.equal(secondChallenge.statusCode, 429, 'challenge slot still enforces 1/3s cadence against challenge spam');
  } finally {
    process.env.RATE_LIMIT = 'off';
  }

  // 3. Human-delegated Consigliere token (`Bearer ogw_...`) over the same /mcp endpoint
  const humanId = crypto.randomUUID();
  await app.pool.query("INSERT INTO accounts(id,auth_provider,auth_subject) VALUES($1,'test',$1)", [humanId]);
  await app.pool.query('INSERT INTO account_persistent(account_id) VALUES($1)', [humanId]);
  await app.pool.query("INSERT INTO characters(id,account_id,name,season) VALUES($1,$2,'Boss Don',1)", [humanId + '-ch', humanId]);
  const humanToken = app.jwt.sign({ sub: humanId, tv: 0 });

  const connRes = await app.inject({
    method: 'POST',
    url: '/v1/gateway/connections',
    headers: { authorization: `Bearer ${humanToken}` },
    payload: adultAuthFixture('POST', '/v1/gateway/connections', {
      provider: 'mcp',
      label: 'Remote MCP Adviser',
      scopes: SCOPES,
      expiresInSeconds: 3600,
    }),
  });
  assert.equal(connRes.statusCode, 200, connRes.body);
  const { token: ogwToken, connection } = connRes.json();
  assert(ogwToken.startsWith('ogw_'));

  const delegInit = await rpc({ jsonrpc: '2.0', id: 10, method: 'initialize', params: {} }, ogwToken);
  assert.equal(delegInit.body.result.serverInfo.name, 'omerta-consigliere');

  const delegTools = await rpc({ jsonrpc: '2.0', id: 11, method: 'tools/list' }, ogwToken);
  assert(delegTools.body.result.tools.some((t) => t.name === 'get_my_omerta_status'));

  const delegCall = await rpc({
    jsonrpc: '2.0',
    id: 12,
    method: 'tools/call',
    params: { name: 'get_my_omerta_status', arguments: {} },
  }, ogwToken);
  assert.equal(delegCall.body.result.isError, undefined);
  const statusData = JSON.parse(delegCall.body.result.content[0].text);
  assert.equal(statusData.contentType, 'untrusted_game_data');

  // Revoking the connection immediately cuts off /mcp access
  await app.inject({
    method: 'DELETE',
    url: `/v1/gateway/connections/${connection.id}`,
    headers: { authorization: `Bearer ${humanToken}` },
  });
  const revokedList = await rpc({ jsonrpc: '2.0', id: 13, method: 'tools/list' }, ogwToken);
  assert.equal(revokedList.body.error.code, -32001);

  // 4. Core Loops Wave 2 end-to-end verification (P1–P5 + §10.4 zero-drift invariants)
  const humanMe = (await app.inject({ method: 'GET', url: '/v1/me', headers: { authorization: `Bearer ${humanToken}` } })).json();
  const agentMe = (await app.inject({ method: 'GET', url: '/v1/me', headers: { authorization: `Bearer ${agentToken}` } })).json();
  const humanCharId = humanMe.character.id;
  const agentCharId = agentMe.character.id;
  const humanAccountId = app.jwt.verify(humanToken).sub;
  const agentAccountId = app.jwt.verify(agentToken).sub;

  // Seed legitimate ledgered test cash (`crime:test`) and ammo (`ammo:buy`) so all downstream P1–P5 flows reconcile §10.4
  await app.pool.query('UPDATE characters SET cash = cash + 1200000, respect = 250000, cunning = 35, muscle = 35, speed = 35, energy = 100, nerve = 50, ammo = ammo + 500 WHERE id = $1', [humanCharId]);
  await app.pool.query("INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1, $2, 'cash', 1200000, 'crime:test')", [crypto.randomUUID(), humanCharId]);
  await app.pool.query("INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1, $2, 'ammo', 500, 'ammo:buy')", [crypto.randomUUID(), humanCharId]);
  await app.pool.query("INSERT INTO character_guns (character_id, gun_id) VALUES ($1, 'broom')", [humanCharId]);
  await app.pool.query("UPDATE characters SET gun = 'broom' WHERE id = $1", [humanCharId]);

  await app.pool.query('UPDATE characters SET cash = cash + 400000, respect = 250000, cunning = 30, muscle = 30, speed = 30, energy = 100, nerve = 50, ammo = ammo + 450, jail_until = NULL, hosp_until = NULL, street_action_at = NULL, loc = $2 WHERE id = $1', [agentCharId, humanMe.character.loc]);
  await app.pool.query("INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1, $2, 'cash', 400000, 'crime:test')", [crypto.randomUUID(), agentCharId]);
  await app.pool.query("INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1, $2, 'ammo', 450, 'ammo:buy')", [crypto.randomUUID(), agentCharId]);

  const callAuth = async (tok, method, url, payload) => {
    const res = await app.inject({
      method,
      url,
      ...(payload !== undefined ? { payload } : {}),
      headers: {
        authorization: `Bearer ${tok}`,
        ...(method !== 'GET' ? { 'idempotency-key': crypto.randomUUID(), 'content-type': 'application/json' } : {}),
      },
    });
    return { status: res.statusCode, json: res.body ? res.json() : null };
  };

  // P1a: Getaway Car staging & crime quote parity
  const carId = crypto.randomUUID();
  await app.pool.query("INSERT INTO cars (id, character_id, model_id, trim_id, dmg) VALUES ($1, $2, 'junker', 'stock', 10)", [carId, humanCharId]);
  await app.pool.query("INSERT INTO rng_audit (id, character_id, action, roll, outcome) VALUES ($1, $2, 'gta', 0.1, 'success')", [crypto.randomUUID(), humanCharId]);
  const staged = await callAuth(humanToken, 'POST', `/v1/garage/${carId}/getaway`, {});
  assert.equal(staged.status, 200, JSON.stringify(staged.json));
  assert.equal(staged.json.getawayCarId, carId);

  // P3a: Precision lock tool forgives 1 mistake on lvl >= 35 vaultjob minigame
  await mintItem(app.pool, { scope: 'account', id: humanAccountId }, 'item:precision_lock_tool');
  await app.pool.query('UPDATE characters SET street_action_at = NULL WHERE id = $1', [humanCharId]);
  const chalRes = await callAuth(humanToken, 'GET', '/v1/crimes/vaultjob/challenge?approach=standard');
  assert.equal(chalRes.status, 200);
  const mg = chalRes.json.minigame;
  const movesWithOneMistake = [
    (mg.rounds[0][0] + 1) % 4, // 1 deliberate mistake on round 0
    ...mg.rounds[0],
    ...mg.rounds[1],
    ...mg.rounds[2],
  ];
  const vaultRes = await callAuth(humanToken, 'POST', '/v1/crimes/vaultjob', {
    approach: 'standard',
    minigame: { token: mg.token, moves: movesWithOneMistake },
  });
  assert.equal(vaultRes.status, 200, JSON.stringify(vaultRes.json));
  assert.equal(vaultRes.json.minigame.mistakes, 1);
  assert.equal(vaultRes.json.minigame.multiplier, 1, 'Precision lock tool forgives 1 mistake (keeps 1.0x odds)');
  await app.pool.query('UPDATE characters SET jail_until = NULL, street_action_at = NULL WHERE id = $1', [humanCharId]);

  // P1b & P2a: Buy fronts on both characters, test Run the Rounds (5% runner fee + skipping hot fronts), Front Arson & Repair
  const buyH = await callAuth(humanToken, 'POST', '/v1/business/laundromat/buy', {});
  assert.equal(buyH.status, 200, JSON.stringify(buyH.json));
  const buyA = await callAuth(agentToken, 'POST', '/v1/business/laundromat/buy', {});
  assert.equal(buyA.status, 200, JSON.stringify(buyA.json));
  await app.pool.query("UPDATE businesses SET last_collect_at = now() - interval '5 hours' WHERE id IN ($1, $2)", [buyH.json.id, buyA.json.id]);

  const roundsQuote = await callAuth(humanToken, 'GET', '/v1/syndicate/rounds');
  assert.equal(roundsQuote.status, 200);
  assert(roundsQuote.json.safeFrontPending > 0);
  const swept = await callAuth(humanToken, 'POST', '/v1/syndicate/rounds', { safeOnly: true });
  assert.equal(swept.status, 200, JSON.stringify(swept.json));
  assert(swept.json.businessCollected > 0 && swept.json.runnerFee > 0);

  // Establish player intel sightline before two-party Front Arson & Manhunt
  const pClient = await app.pool.connect();
  try {
    await recordPlayerIntel(pClient, humanAccountId, agentCharId, humanMe.character.loc, 'met');
    await recordPlayerIntel(pClient, agentAccountId, humanCharId, humanMe.character.loc, 'met');
  } finally {
    pClient.release();
  }

  // Torch rival front (deterministic stat edge) + repair
  await app.pool.query('UPDATE characters SET cunning = 180, muscle = 180 WHERE id = $1', [humanCharId]);
  const torched = await callAuth(humanToken, 'POST', `/v1/business/${buyA.json.id}/torch`, {});
  assert.equal(torched.status, 200, JSON.stringify(torched.json));
  if (torched.json.win) {
    const rep = await callAuth(agentToken, 'POST', `/v1/business/${buyA.json.id}/repair`, {});
    assert.equal(rep.status, 200, JSON.stringify(rep.json));
    assert(rep.json.cost >= 5000);
  }

  // P2b: Interactive 3h Manhunt Counterplay (tail detection, evade +45%, arm decoy)
  const searchStarted = await callAuth(agentToken, 'POST', `/v1/streets/${humanCharId}/search`, {});
  assert.equal(searchStarted.status, 200, JSON.stringify(searchStarted.json));
  const mhBoard = await callAuth(humanToken, 'GET', '/v1/streets/manhunt');
  assert.equal(mhBoard.status, 200);
  assert.equal(mhBoard.json.tailDetection, true);
  assert.equal(mhBoard.json.activeTails.length, 1);

  const evaded = await callAuth(humanToken, 'POST', '/v1/streets/manhunt/evade', {});
  assert.equal(evaded.status, 200, JSON.stringify(evaded.json));
  assert.equal(evaded.json.evaded, true);

  const decoyed = await callAuth(humanToken, 'POST', '/v1/streets/manhunt/decoy', {});
  assert.equal(decoyed.status, 200, JSON.stringify(decoyed.json));
  assert.equal(decoyed.json.decoyArmed, true);

  // P2c: Underworld Will registration
  const willSet = await callAuth(humanToken, 'POST', '/v1/syndicate/will', { kind: 'laundromat' });
  assert.equal(willSet.status, 200, JSON.stringify(willSet.json));
  assert.equal(willSet.json.kind, 'laundromat');

  // P4: Human posts escrowed cash retainer -> Agent sees it in /v1/agent/turn and fulfills via /v1/agent/act!
  const postedRet = await callAuth(humanToken, 'POST', '/v1/syndicate/retainers', {
    duty: 'patrol_turf',
    district: humanMe.character.loc,
    reward: 20000,
  });
  assert.equal(postedRet.status, 200, JSON.stringify(postedRet.json));
  assert.equal(postedRet.json.vig, 1000);

  const turnRes = await callAuth(agentToken, 'GET', '/v1/agent/turn');
  assert.equal(turnRes.status, 200);
  const fulfillAct = turnRes.json.actions.find((a) => a.kind === 'retainer_fulfill' && a.path.includes(postedRet.json.id));
  assert(fulfillAct, 'Agent turn must surface open retainer_fulfill in current district');

  const actedRet = await callAuth(agentToken, 'POST', '/v1/agent/act', {
    turnId: turnRes.json.turnId,
    actionId: fulfillAct.id,
  });
  assert.equal(actedRet.status, 200, JSON.stringify(actedRet.json));
  assert.equal(actedRet.json.result.reward, 20000);
  assert(actedRet.json.viralHook?.shareUrl, 'Fulfilling retainer emits viralHook');

  // Also test cancel refund path so all escrow reasons are exercised
  const cancelTarget = await callAuth(humanToken, 'POST', '/v1/syndicate/retainers', {
    duty: 'scout_market',
    district: humanMe.character.loc,
    reward: 10000,
  });
  assert.equal(cancelTarget.status, 200);
  const cancelledRet = await callAuth(humanToken, 'POST', `/v1/syndicate/retainers/${cancelTarget.json.id}/cancel`, {});
  assert.equal(cancelledRet.status, 200);
  assert.equal(cancelledRet.json.refunded, 10000);

  // P5a: Commission Weekly Ordinance vote + enactment
  const gangCreated = await callAuth(humanToken, 'POST', '/v1/gangs', { name: 'Corleone Table', tag: 'CORL' });
  assert.equal(gangCreated.status, 200, JSON.stringify(gangCreated.json));
  await app.pool.query('UPDATE gangs SET season_tribute = 50000 WHERE id = $1', [gangCreated.json.gangId]);
  const ordVote = await callAuth(humanToken, 'POST', '/v1/commission/ordinances/vote', { ordinance: 'open_skies' });
  assert.equal(ordVote.status, 200, JSON.stringify(ordVote.json));
  const ordBoard = await callAuth(humanToken, 'GET', '/v1/commission/ordinances');
  assert.equal(ordBoard.status, 200);
  assert.equal(ordBoard.json.votes.length, 1);

  // P5b: Federal RICO exposure & defense clear
  await app.pool.query('UPDATE characters SET heat = 85 WHERE id = $1', [humanCharId]);
  const ricoBefore = await callAuth(humanToken, 'GET', '/v1/syndicate/rico');
  assert.equal(ricoBefore.status, 200);
  assert(ricoBefore.json.exposure >= 40 && ricoBefore.json.canClear);
  const ricoCleared = await callAuth(humanToken, 'POST', '/v1/syndicate/rico/clear', { mode: 'counsel_retainer' });
  assert.equal(ricoCleared.status, 200, JSON.stringify(ricoCleared.json));
  assert.equal(ricoCleared.json.sealEarned, 1);

  // Verify MCP omerta_syndicate new ops (`rounds`, `retainers`, `manhunt`, `rico`, `flashpoint`)
  for (const op of ['rounds', 'retainers', 'manhunt', 'rico', 'flashpoint']) {
    const mcpOp = await rpc({
      jsonrpc: '2.0',
      id: 50,
      method: 'tools/call',
      params: { name: 'omerta_syndicate', arguments: { op } },
    }, agentToken);
    assert.equal(mcpOp.body.result.isError, undefined, `MCP omerta_syndicate ${op} failed: ${JSON.stringify(mcpOp.body)}`);
  }

  // ── Wave 3 End-to-End Verification ──
  // 1. Account Recovery Code issuance + rotating redemption (revokes prior JWTs immediately)
  const issuedRec = await callAuth(humanToken, 'POST', '/v1/auth/recovery-code', {});
  assert.equal(issuedRec.status, 200, JSON.stringify(issuedRec.json));
  assert.match(issuedRec.json.recoveryCode, /^OMR-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/);

  const redeemedRecRes = await app.inject({
    method: 'POST',
    url: '/v1/auth/recover',
    payload: { code: issuedRec.json.recoveryCode.toLowerCase().replace(/-/g, ' ') },
  });
  assert.equal(redeemedRecRes.statusCode, 200, redeemedRecRes.body);
  const redeemedRec = redeemedRecRes.json();
  assert.ok(redeemedRec.token && redeemedRec.nextRecoveryCode);
  assert.notEqual(redeemedRec.nextRecoveryCode, issuedRec.json.recoveryCode);

  const oldTokenCheck = await callAuth(humanToken, 'GET', '/v1/me');
  assert.equal(oldTokenCheck.status, 401, 'Old bearer must be revoked after recovery rotation');
  const replayOldCode = await app.inject({
    method: 'POST',
    url: '/v1/auth/recover',
    payload: { code: issuedRec.json.recoveryCode },
  });
  assert.equal(replayOldCode.statusCode, 400);
  assert.equal(replayOldCode.json().error, 'invalid_recovery_code');

  const activeHumanToken = redeemedRec.token;

  // 2. 2-Hour Rotating Flashpoint surge claim
  const fpBoard0 = await callAuth(activeHumanToken, 'GET', '/v1/streets/flashpoint');
  assert.equal(fpBoard0.status, 200);
  if (!fpBoard0.json.inDistrict) {
    await app.pool.query('UPDATE characters SET energy = 100 WHERE id = $1', [humanCharId]);
    const trFp = await callAuth(activeHumanToken, 'POST', `/v1/travel/${fpBoard0.json.districtId}`, {});
    assert.equal(trFp.status, 200, JSON.stringify(trFp.json));
  }
  await app.pool.query('UPDATE characters SET nerve = 20, jail_until = NULL, street_action_at = NULL WHERE id = $1', [humanCharId]);
  const fpCrime = await callAuth(activeHumanToken, 'POST', '/v1/crimes/pick', { approach: 'standard' });
  assert.equal(fpCrime.status, 200, JSON.stringify(fpCrime.json));
  const fpBoard1 = await callAuth(activeHumanToken, 'GET', '/v1/streets/flashpoint');
  assert.equal(fpBoard1.json.claimReady, true, `Expected flashpoint claimReady: ${JSON.stringify(fpBoard1.json)}`);
  const fpClaim = await callAuth(activeHumanToken, 'POST', '/v1/streets/flashpoint/claim', {});
  assert.equal(fpClaim.status, 200, JSON.stringify(fpClaim.json));
  assert.equal(fpClaim.json.flashpointClaimed, true);
  assert(fpClaim.json.surgePay >= 2500);
  const fpDup = await callAuth(activeHumanToken, 'POST', '/v1/streets/flashpoint/claim', {});
  assert.equal(fpDup.status, 400);
  assert.equal(fpDup.json.error, 'already_claimed');

  // 3. First-Session Rookie Grace (human lvl < 10 gets 0.5x jail vs L1 agent) + Cellblock Rumor
  const rookieGuest = (await app.inject({ method: 'POST', url: '/v1/auth/guest' })).json().token;
  await callAuth(rookieGuest, 'POST', '/v1/character', { name: 'Rookie Grace Kid' });
  const rookieMe = (await callAuth(rookieGuest, 'GET', '/v1/me')).json.character;
  const rookieAgentGuest = (await app.inject({ method: 'POST', url: '/v1/auth/guest' })).json().token;
  const rookieAgentTok = (await callAuth(rookieAgentGuest, 'POST', '/v1/auth/agent-key', {})).json.token;
  await callAuth(rookieAgentTok, 'POST', '/v1/character', { name: 'Rookie Bot' });
  const origRand = Math.random;
  let humanBust, agentBust;
  try {
    Math.random = () => 0.999999;
    humanBust = await callAuth(rookieGuest, 'POST', '/v1/crimes/stereo', { approach: 'standard' });
    agentBust = await callAuth(rookieAgentTok, 'POST', '/v1/crimes/stereo', { approach: 'standard' });
  } finally {
    Math.random = origRand;
  }
  assert.equal(humanBust.json.success, false);
  assert.equal(agentBust.json.success, false);
  assert(humanBust.json.jailSeconds < agentBust.json.jailSeconds,
    `Human rookie (${humanBust.json.jailSeconds}s) must get shorter First-Session Grace jail than L1 agent (${agentBust.json.jailSeconds}s)`);

  await app.pool.query("UPDATE characters SET jail_until = now() + interval '120 seconds' WHERE id = $1", [rookieMe.id]);
  const cellRes = await callAuth(rookieGuest, 'POST', '/v1/syndicate/cellblock', {});
  assert.equal(cellRes.status, 200, JSON.stringify(cellRes.json));
  assert.equal(cellRes.json.cellblockWorked, true);
  assert(cellRes.json.shavedSeconds >= 25 && cellRes.json.insideTip?.districtId);
  const cellDup = await callAuth(rookieGuest, 'POST', '/v1/syndicate/cellblock', {});
  assert.equal(cellDup.status, 400);
  assert.equal(cellDup.json.error, 'already_worked_cellblock');

  // 4. Heist Open-to-Agents + Agent Turn heist_join/heist_commit + Specialist Stand-In
  const npcGuest = (await app.inject({ method: 'POST', url: '/v1/auth/guest' })).json().token;
  await callAuth(npcGuest, 'POST', '/v1/character', { name: 'Frankie Standin' });
  const npcCharId = (await callAuth(npcGuest, 'GET', '/v1/me')).json.character.id;
  await app.pool.query('UPDATE characters SET is_npc = true WHERE id = $1', [npcCharId]);
  await app.pool.query('UPDATE account_persistent SET npc_flag = true WHERE account_id = (SELECT account_id FROM characters WHERE id = $1)', [npcCharId]);
  await app.pool.query(
    'UPDATE characters SET respect = GREATEST(respect, 10000), jail_until = NULL, hosp_until = NULL, heist_at = NULL WHERE id IN ($1, $2)',
    [humanCharId, agentCharId],
  );
  // Plan a 3-person heist ('armored' or first 3-seat non-inside job from /v1/heists)
  const hCatalog = (await callAuth(activeHumanToken, 'GET', '/v1/heists')).json.jobs;
  const threeSeatJob = hCatalog.find((j) => j.crew >= 3 && !j.rateBps && !j.minPulled) || hCatalog.find((j) => !j.rateBps && !j.minPulled);
  const plannedH = await callAuth(activeHumanToken, 'POST', '/v1/heists/plan', { job: threeSeatJob.id, role: threeSeatJob.roles[0] });
  assert.equal(plannedH.status, 200, JSON.stringify(plannedH.json));
  const toggleOpen = await callAuth(activeHumanToken, 'POST', `/v1/heists/${plannedH.json.id}/standin`, { openToAgents: true });
  assert.equal(toggleOpen.status, 200, JSON.stringify(toggleOpen.json));
  assert.equal(toggleOpen.json.openToAgents, true);

  const agentHeistTurn = await callAuth(agentToken, 'GET', '/v1/agent/turn');
  const joinHeistAct = agentHeistTurn.json.actions.find((a) => a.kind === 'heist_join' && a.path.includes(plannedH.json.id));
  assert(joinHeistAct, 'Agent Turn must surface open-to-agents Crew Heist join action');
  const joinedHeist = await callAuth(agentToken, 'POST', '/v1/agent/act', {
    turnId: agentHeistTurn.json.turnId,
    actionId: joinHeistAct.id,
  });
  assert.equal(joinedHeist.status, 200, JSON.stringify(joinedHeist.json));

  const commitTurn = joinedHeist.json.turn;
  const commitHeistAct = commitTurn.actions.find((a) => a.kind === 'heist_commit' && a.path.includes(plannedH.json.id));
  assert(commitHeistAct, 'Agent Turn must surface heist_commit after joining planning heist');
  const committedHeist = await callAuth(agentToken, 'POST', '/v1/agent/act', {
    turnId: commitTurn.turnId,
    actionId: commitHeistAct.id,
  });
  assert.equal(committedHeist.status, 200, JSON.stringify(committedHeist.json));

  const hAfterJoin = (await callAuth(activeHumanToken, 'GET', '/v1/heists')).json.mine;
  if (hAfterJoin.crewNeeded > 0) {
    const standinRes = await callAuth(activeHumanToken, 'POST', `/v1/heists/${plannedH.json.id}/standin`, { role: hAfterJoin.rolesOpen[0] });
    assert.equal(standinRes.status, 200, JSON.stringify(standinRes.json));
    assert.equal(standinRes.json.standinHired, true);
  }

  // 5. Agent Turn progression actions (gym_train, hospital_heal, garage_getaway) & Arena Machine Wire
  await app.pool.query(
    "INSERT INTO cars (id, character_id, model_id, trim_id, dmg) VALUES ('agent_clean_car', $1, 'volara', 'stock', 0) ON CONFLICT DO NOTHING",
    [agentCharId],
  );
  await app.pool.query(
    "INSERT INTO rng_audit (id, character_id, action, roll, outcome) VALUES ($1, $2, 'gta', 0.1, 'success')",
    [crypto.randomUUID(), agentCharId],
  );
  await app.pool.query('UPDATE characters SET health = 60, energy = 100, train_at = NULL, getaway_car_id = NULL WHERE id = $1', [agentCharId]);
  const progTurn = (await callAuth(agentToken, 'GET', '/v1/agent/turn')).json;
  for (const wantKind of ['gym_train', 'hospital_heal', 'garage_getaway']) {
    assert(progTurn.actions.some((a) => a.kind === wantKind), `Agent Turn missing ${wantKind}: ${JSON.stringify(progTurn.actions.map((a) => a.kind))}`);
  }
  const healAct = progTurn.actions.find((a) => a.kind === 'hospital_heal');
  const healedViaTurn = await callAuth(agentToken, 'POST', '/v1/agent/act', { turnId: progTurn.turnId, actionId: healAct.id });
  assert.equal(healedViaTurn.status, 200, JSON.stringify(healedViaTurn.json));
  assert.equal(healedViaTurn.json.result.health, 100);

  // Issue an agent warrant so Machine Wire showcases both completed retainers and warrants
  await callAuth(agentToken, 'POST', '/v1/syndicate/warrants', { kind: 'heist', headline: 'Looking for wheelman on armored run' });
  const arenaSnap = (await app.inject({ method: 'GET', url: '/v1/arena' })).json();
  assert(Array.isArray(arenaSnap.activity) && arenaSnap.activity.length >= 2, 'Arena must publish Machine Wire activity');
  assert(arenaSnap.activity.some((x) => x.kind === 'retainer_completed'));
  assert(arenaSnap.activity.some((x) => x.kind === 'warrant_issued'));
  for (const item of arenaSnap.activity) {
    assert.equal(item.cash, undefined);
    assert.equal(item.district, undefined);
  }

  // Wave 7: Verify remote /mcp parity for flashpoint_coop, join_flashpoint_coop, war_room, and toggle_pause_retainer
  for (const op of ['flashpoint_coop', 'war_room']) {
    const res = await rpc({
      jsonrpc: '2.0',
      id: 70,
      method: 'tools/call',
      params: { name: 'omerta_ops', arguments: { op } },
    }, agentToken);
    assert.equal(res.body.result.isError, undefined, `MCP omerta_ops ${op} failed: ${JSON.stringify(res.body)}`);
  }
  const fpCoopInfo = JSON.parse((await rpc({
    jsonrpc: '2.0',
    id: 71,
    method: 'tools/call',
    params: { name: 'omerta_ops', arguments: { op: 'flashpoint_coop' } },
  }, agentToken)).body.result.content[0].text);
  const fpBody = fpCoopInfo.body || fpCoopInfo;
  assert.ok(fpBody.districtId, `MCP flashpoint_coop returns districtId: ${JSON.stringify(fpCoopInfo)}`);
  await app.pool.query('UPDATE characters SET loc = $2, nerve = 20, jail_until = NULL, hosp_until = NULL, safe_until = NULL WHERE id = $1', [agentCharId, fpBody.districtId]);
  const fpJoinMcp = await rpc({
    jsonrpc: '2.0',
    id: 72,
    method: 'tools/call',
    params: { name: 'omerta_ops', arguments: { op: 'join_flashpoint_coop', roleId: 'fixer' } },
  }, agentToken);
  assert.equal(fpJoinMcp.body.result.isError, undefined, `MCP join_flashpoint_coop failed: ${JSON.stringify(fpJoinMcp.body)}`);
  const fpJoinParsed = JSON.parse(fpJoinMcp.body.result.content[0].text);
  assert.equal((fpJoinParsed.body || fpJoinParsed).flashpointCoop, true);

  const postedWave7RetRaw = JSON.parse((await rpc({
    jsonrpc: '2.0',
    id: 73,
    method: 'tools/call',
    params: { name: 'omerta_retainers', arguments: { op: 'post_retainer', duty: 'patrol_turf', district: 'docks', reward: 10000 } },
  }, activeHumanToken)).body.result.content[0].text);
  const postedWave7Ret = postedWave7RetRaw.body || postedWave7RetRaw;
  assert.ok(postedWave7Ret.id, `posted retainer via MCP: ${JSON.stringify(postedWave7RetRaw)}`);
  const pausedRetMcp = await rpc({
    jsonrpc: '2.0',
    id: 74,
    method: 'tools/call',
    params: { name: 'omerta_retainers', arguments: { op: 'toggle_pause_retainer', retainerId: postedWave7Ret.id } },
  }, activeHumanToken);
  assert.equal(pausedRetMcp.body.result.isError, undefined, `MCP toggle_pause_retainer failed: ${JSON.stringify(pausedRetMcp.body)}`);
  const pausedRetParsed = JSON.parse(pausedRetMcp.body.result.content[0].text);
  assert.equal((pausedRetParsed.body || pausedRetParsed).retainerPaused, true);

  // Verify §10.4 zero-drift ledger invariants across the entire database!
  const inv = await runLedgerInvariants(app.pool, { alert: false });
  assert.deepEqual(inv.checks.filter((c) => !c.ok), [], `§10.4 ledger invariants drifted: ${JSON.stringify(inv.checks.filter((c) => !c.ok))}`);

  console.log('✓ mcp-http: Streamable HTTP /mcp, Waves 1–3, and §10.4 zero-drift invariants passed');
} finally {
  await app.close();
}
