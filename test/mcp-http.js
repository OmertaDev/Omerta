import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { buildServer } from './server-fixture.js';
import { SCOPES } from '../src/gateway/security.js';
import { adultAuthFixture } from './auth-fixture.js';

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
  assert.equal(listed.body.result.tools.length, 10);
  assert(listed.body.result.tools.some((t) => t.name === 'omerta_syndicate'));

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
  assert.ok(Object.keys(coreSlice.json().paths).length < 45, 'core OpenAPI slice stays compact for tool-calling LLMs');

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

  console.log('✓ mcp-http: Streamable HTTP /mcp (autonomous + delegated Consigliere), solveChallenge, and non-colliding crime challenge cadence passed');
} finally {
  await app.close();
}
