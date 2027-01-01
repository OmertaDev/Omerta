// Agent-interface regressions. Exercises the published MCP process over stdio against a real local
// HTTP server, so the assertions cover the same headers and session behavior an MCP host receives.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';

async function localApi() {
  const requests = [];
  const state = { sessionStatus: 200, hasCharacter: true, agent: true,
    characterStatus: 200, agentKeyStatus: 200, agentSignupStatus: 200 };
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString('utf8');
    requests.push({ method: req.method, path: req.url, headers: req.headers,
      body: raw ? JSON.parse(raw) : undefined });
    res.setHeader('content-type', 'application/json');
    if (req.url === '/v1/auth/guest') return res.end(JSON.stringify({ token: 'guest-token' }));
    if (req.url === '/v1/auth/agent') {
      if (state.beforeAgentResponse) await state.beforeAgentResponse();
      res.statusCode = state.agentSignupStatus;
      return res.end(JSON.stringify(state.agentSignupStatus === 200
        ? { token: 'agent-token', agent: true }
        : { error: 'agent_signup_unavailable', message: 'temporary agent signup failure' }));
    }
    if (req.url === '/v1/auth/agent-key') {
      res.statusCode = state.agentKeyStatus;
      return res.end(JSON.stringify(state.agentKeyStatus === 200
        ? { token: 'agent-token', agent: true }
        : { error: 'agent_key_failed', message: 'temporary agent-key failure' }));
    }
    if (req.url === '/v1/session') {
      res.statusCode = state.sessionStatus;
      return res.end(JSON.stringify(state.sessionStatus === 200
        ? { authed: true, hasCharacter: state.hasCharacter, agent: state.agent,
          character: state.hasCharacter ? { id: 'character-1', name: 'Existing Machine' } : null }
        : { error: 'unauthorized', message: 'expired token' }));
    }
    if (req.url === '/v1/character') {
      res.statusCode = state.characterStatus;
      return res.end(JSON.stringify(state.characterStatus === 200
        ? { id: 'character-new', name: raw ? JSON.parse(raw).name : null }
        : { error: 'name', message: 'name rejected' }));
    }
    if (req.url === '/v1/agent/turn') return res.end(JSON.stringify({
      turnId: 'turn_current',
      recommendedActionId: 'crime:pick:standard',
      actions: [{
        id: 'crime:pick:standard', kind: 'crime', method: 'POST', path: '/v1/crimes/pick',
        body: { approach: 'standard' }, executable: true,
        minigame: { required: true, kind: 'signal-lock', challengePath: '/v1/crimes/pick/challenge?approach=standard' },
      }, {
        id: 'crew:open', kind: 'crew_recruiting', method: 'POST', path: '/v1/crew/recruiting',
        body: { on: true }, executable: true,
      }],
    }));
    if (req.url === '/v1/crimes/pick/challenge?approach=standard') return res.end(JSON.stringify({
      minigame: { token: 'issued-signal-token', rounds: [[0, 1, 2], [3, 0, 1, 2], [1, 2, 3, 0, 1]] },
    }));
    if (req.url === '/v1/agent/act') {
      const action = raw ? JSON.parse(raw) : {};
      if (action.actionId?.startsWith('crime:') && !action.minigame) {
        res.statusCode = 400;
        return res.end(JSON.stringify({ error: 'crime_minigame_required' }));
      }
      if (state.dropNextAgentAct) { state.dropNextAgentAct = false; res.destroy(); return; }
      return res.end(JSON.stringify({ actionId: action.actionId, result: { ok: true },
        turn: { turnId: 'turn_next', recommendedActionId: null, actions: [] } }));
    }
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  return { requests, state, base: `http://127.0.0.1:${address.port}`,
    close: () => new Promise((resolve, reject) => server.close((e) => e ? reject(e) : resolve())) };
}

async function mcpProcess(base, sessionFile) {
  const child = spawn(process.execPath, ['index.js'], {
    cwd: new URL('../omerta-mcp/', import.meta.url),
    env: { ...process.env, OMERTA_BASE_URL: base, OMERTA_SESSION_FILE: sessionFile, OMERTA_TOKEN: '' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let seq = 0, stdout = '', stderr = '';
  const pending = new Map();
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
    while (stdout.includes('\n')) {
      const at = stdout.indexOf('\n');
      const line = stdout.slice(0, at).trim();
      stdout = stdout.slice(at + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      const waiter = pending.get(msg.id);
      if (waiter) { pending.delete(msg.id); waiter.resolve(msg); }
    }
  });
  // Capture the death at SPAWN. `stop()` below awaits an `exit` that has already fired if the
  // server died on its own, and that await carries no timeout — it would hang the suite outright.
  const childExited = new Promise((resolveExit) => child.once('exit', resolveExit));
  child.on('exit', (code) => {
    for (const waiter of pending.values()) waiter.reject(new Error(`MCP exited ${code}: ${stderr}`));
    pending.clear();
  });
  const request = (method, params) => new Promise((resolve, reject) => {
    const id = ++seq;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`MCP timeout for ${method}: ${stderr}`)); }, 5000);
    pending.set(id, { resolve: (value) => { clearTimeout(timer); resolve(value); }, reject });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  const init = await request('initialize', { protocolVersion: '2025-06-18', capabilities: {},
    clientInfo: { name: 'omerta-test', version: '1.0.0' } });
  if (init.error) throw new Error(JSON.stringify(init.error));
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  return {
    serverInfo: init.result.serverInfo,
    async listTools() { return (await request('tools/list', {})).result.tools; },
    async call(name, args = {}) {
      const reply = await request('tools/call', { name, arguments: args });
      if (reply.error) throw new Error(JSON.stringify(reply.error));
      return JSON.parse(reply.result.content[0].text);
    },
    async callRaw(name, args = {}) {
      const reply = await request('tools/call', { name, arguments: args });
      if (reply.error) throw new Error(JSON.stringify(reply.error));
      return reply.result;
    },
    async stop() {
      child.stdin.end();
      if (child.exitCode == null && child.signalCode == null) child.kill();
      await childExited;
    },
  };
}

const dir = await mkdtemp(join(tmpdir(), 'omerta-mcp-test-'));
const sessionFile = join(dir, 'session.json');
const api = await localApi();
let mcp, peer;
try {
  mcp = await mcpProcess(api.base, sessionFile);
  const mcpPkgVersion = JSON.parse(await readFile(new URL('../omerta-mcp/package.json', import.meta.url), 'utf8')).version;
  assert.equal(mcp.serverInfo.version, mcpPkgVersion,
    'the MCP handshake version stays aligned with the published package version');
  const started = await mcp.call('omerta_start');
  const admission = api.requests.find(r => r.path === '/v1/auth/agent');
  assert.match(admission.body.bootstrapSecret, /^[A-Za-z0-9_-]{43}$/, 'agent signup uses a durable recovery credential');
  assert.equal(admission.body.birthDate, undefined, 'machine signup never invents a date');
  assert.equal(api.requests.some(r => r.path === '/v1/auth/guest'), false, 'new machine signup uses only the agent exemption');
  assert.match(started.next, /No character/i,
    'an auth-only start directs the agent to finish character creation before requesting a turn');
  await mcp.call('omerta_request', { method: 'POST', path: '/v1/action', operationId: 'bodyless-1' });
  const action = api.requests.find((r) => r.path === '/v1/action');
  assert.ok(action?.headers['idempotency-key'], 'a bodyless mutation carries an idempotency key');

  await mcp.call('omerta_request', { method: 'POST', path: '/v1/repeat', body: { move: 'collect' }, operationId: 'collect-1' });
  await mcp.call('omerta_request', { method: 'POST', path: '/v1/repeat', body: { move: 'collect' }, operationId: 'collect-2' });
  const repeats = api.requests.filter((r) => r.path === '/v1/repeat');
  assert.notEqual(repeats[0].headers['idempotency-key'], repeats[1].headers['idempotency-key'],
    'two intentional identical mutations receive different idempotency keys');

  const firstTry = await mcp.call('omerta_request', { method: 'POST', path: '/v1/retry', body: { move: 'ship' } });
  assert.ok(firstTry.operationId, 'a mutation returns the operation id needed for an explicit retry');
  await mcp.call('omerta_request', { method: 'POST', path: '/v1/retry', body: { move: 'ship' }, operationId: firstTry.operationId });
  const retries = api.requests.filter((r) => r.path === '/v1/retry');
  assert.equal(retries[0].headers['idempotency-key'], retries[1].headers['idempotency-key'],
    'reusing the returned operation id retries with the same idempotency key');

  const turn = await mcp.call('omerta_turn');
  assert.equal(turn.body?.actions?.[0]?.id, 'crime:pick:standard', 'the MCP exposes the compact agent turn');
  const descriptor = turn.body.actions[0];
  assert.equal(descriptor.minigame.required, true, 'crime descriptors expose the required challenge');
  const actTool = (await mcp.listTools()).find(tool => tool.name === 'omerta_act');
  assert.deepEqual(actTool.inputSchema.properties.minigame, {
    type: 'object', additionalProperties: false, required: ['token', 'moves'], properties: {
      token: { type: 'string', maxLength: 2048 },
      moves: { type: 'array', maxItems: 64, items: { type: 'integer', minimum: 0, maximum: 3 } },
    }, description: 'Required for crime actions. Submit the issued token and your complete move sequence; preserve both unchanged for a retry.',
  }, 'the named tool advertises the same bounded submission as the game API');
  const missingGame = await mcp.call('omerta_act', { operationId: 'turn-missing-game' });
  assert.equal(missingGame.body.error, 'crime_minigame_required', 'the bridge leaves enforcement to the server without solving a game');
  assert.equal(api.requests.some(request => request.path.includes('/challenge')), false, 'omerta_act never fetches or solves a challenge itself');
  assert.deepEqual(api.requests.find(request => request.path === '/v1/agent/act').body,
    { turnId: 'turn_current', actionId: descriptor.id }, 'omitted minigame remains omitted on the wire');
  const issuedGame = (await mcp.call('omerta_request', { method: 'GET', path: descriptor.minigame.challengePath })).body.minigame;
  const minigame = { token: issuedGame.token, moves: [1, ...issuedGame.rounds.flat()] };
  api.state.dropNextAgentAct = true;
  const ambiguous = await mcp.call('omerta_act', { minigame, operationId: 'turn-action-1' });
  assert.equal(ambiguous.status, 0, 'a lost acknowledgement retains the current turn for an explicit retry');
  const acted = await mcp.call('omerta_act', { minigame, operationId: ambiguous.operationId });
  assert.equal(acted.status, 200, 'the MCP executes the latest turn\'s server-recommended action when no id is supplied');
  const turnAttempts = api.requests.filter(request => request.path === '/v1/agent/act').slice(-2);
  const turnAction = turnAttempts[0];
  assert.deepEqual(turnAction.body, { turnId: 'turn_current', actionId: descriptor.id, minigame },
    'the MCP forwards the supplied token and every move, including mistakes, without fabricating a score');
  assert.deepEqual(turnAttempts[1].body, turnAction.body, 'ambiguous retries preserve the exact minigame and turn body');
  assert.equal(turnAttempts[1].headers['idempotency-key'], turnAction.headers['idempotency-key'],
    'ambiguous turn retries retain the original idempotency key');
  assert.ok(turnAction.headers['idempotency-key'], 'turn actions retain mutation idempotency protection');
  const staleAction = await mcp.call('omerta_act', { actionId: 'crew:open' });
  assert.equal(staleAction.error, 'unknown_action',
    'a successful mutation invalidates every sibling action so the agent must refresh before acting again');
  await mcp.call('omerta_turn');
  await mcp.call('omerta_act', { actionId: 'crew:open', operationId: 'turn-noncrime-1' });
  assert.deepEqual(api.requests.filter(request => request.path === '/v1/agent/act').at(-1).body,
    { turnId: 'turn_current', actionId: 'crew:open' }, 'noncrime actions continue to omit the minigame field');

  await mcp.call('omerta_turn');
  api.state.dropNextAgentAct = true;
  const autoAmbiguous = await mcp.call('omerta_act', { solveChallenge: true, operationId: 'turn-auto-solve-1' });
  assert.equal(autoAmbiguous.status, 0);
  const autoActed = await mcp.call('omerta_act', { solveChallenge: true, operationId: 'turn-auto-solve-1' });
  assert.equal(autoActed.status, 200, 'opt-in solveChallenge fetches and submits the signal-lock sequence cleanly');
  const autoAttempts = api.requests.filter(request => request.path === '/v1/agent/act').slice(-2);
  assert.deepEqual(autoAttempts[0].body, autoAttempts[1].body, 'solveChallenge caches the exact challenge moves across same-operationId retries');

  const guestAuths = api.requests.filter((r) => r.path === '/v1/auth/agent').length;
  await mcp.stop();
  mcp = null;
  mcp = await mcpProcess(api.base, sessionFile);
  const resumed = await mcp.call('omerta_start');
  assert.equal(api.requests.filter((r) => r.path === '/v1/auth/agent').length, guestAuths,
    'restarting the MCP reuses the persisted agent identity instead of creating another guest');
  assert.equal(resumed.resumed, true, 'the start response identifies a resumed session');
  api.state.sessionStatus = 503;
  const unavailableSession = await mcp.call('omerta_start');
  assert.deepEqual({ error: unavailableSession.error, status: unavailableSession.status },
    { error: 'session_unavailable', status: 503 },
  'a transient session probe failure is not mislabeled as an expired identity');
  assert.equal(api.requests.filter((r) => r.path === '/v1/auth/agent').length, guestAuths,
    'a transient session probe failure never provisions a replacement guest');
  api.state.sessionStatus = 200;
  const refusedActiveReset = await mcp.call('omerta_start', { reset: true });
  assert.equal(refusedActiveReset.error, 'session_active',
    'reset cannot replace a healthy agent identity');
  assert.equal(api.requests.filter((r) => r.path === '/v1/auth/agent').length, guestAuths,
    'refusing an active-session reset creates no replacement account');

  api.state.hasCharacter = false;
  api.state.characterStatus = 400;
  const rejectedCharacter = await mcp.call('omerta_start', { name: 'Rejected Machine' });
  assert.deepEqual({ step: rejectedCharacter.step, status: rejectedCharacter.status,
    error: rejectedCharacter.body?.error }, { step: 'character', status: 400, error: 'name' },
  'a resumed session reports a rejected character creation as a structured failed step');
  assert.match(rejectedCharacter.next, /No character/i,
    'a rejected character creation never directs the agent into a turn it cannot take');
  api.state.hasCharacter = true;
  api.state.characterStatus = 200;

  await mcp.stop();
  mcp = null;
  await writeFile(sessionFile, '{not-json', 'utf8');
  mcp = await mcpProcess(api.base, sessionFile);
  const corrupt = await mcp.call('omerta_start');
  assert.equal(corrupt.error, 'session_invalid', 'a corrupt durable session fails closed');
  assert.equal(api.requests.filter((r) => r.path === '/v1/auth/agent').length, guestAuths,
    'a corrupt session never creates a replacement identity silently');

  await mcp.stop();
  mcp = null;
  await writeFile(sessionFile, `${JSON.stringify({ version: 1, base: 'https://another-city.invalid', token: 'other-token' })}\n`, 'utf8');
  mcp = await mcpProcess(api.base, sessionFile);
  const wrongOrigin = await mcp.call('omerta_start');
  assert.equal(wrongOrigin.error, 'session_invalid', 'a session bound to another API origin fails closed');
  assert.equal(api.requests.filter((r) => r.path === '/v1/auth/agent').length, guestAuths,
    'an origin mismatch never overwrites the existing identity with a new guest');

  const recovered = await mcp.call('omerta_start', { reset: true });
  assert.equal(recovered.authed, true,
    'an explicit reset recovers from an unreadable saved session without manual file surgery');
  assert.equal(api.requests.filter((r) => r.path === '/v1/auth/agent').length, guestAuths + 1,
    'session recovery creates a replacement identity only after the caller explicitly requests reset');

  await mcp.stop();
  mcp = null;
  await writeFile(sessionFile, '{not-json', 'utf8');
  mcp = await mcpProcess(api.base, sessionFile);
  api.state.agentKeyStatus = 503;
  api.state.agent = false;
  await mcp.stop();
  await writeFile(sessionFile, JSON.stringify({ version: 1, base: api.base, token: 'legacy-human-token' }), 'utf8');
  mcp = await mcpProcess(api.base, sessionFile);
  const failedUpgrade = await mcp.call('omerta_start');
  assert.deepEqual({ step: failedUpgrade.step, status: failedUpgrade.status,
    error: failedUpgrade.body?.error }, { step: 'agent_key', status: 503, error: 'agent_key_failed' },
  'a failed agent-key upgrade is reported as the failing step instead of a successful agent start');
  const guestsAfterFailedUpgrade = api.requests.filter((r) => r.path === '/v1/auth/agent').length;
  await mcp.stop();
  mcp = null;
  api.state.agentKeyStatus = 200;
  api.state.agent = false;
  mcp = await mcpProcess(api.base, sessionFile);
  const retriedUpgrade = await mcp.call('omerta_start');
  assert.equal(api.requests.filter((r) => r.path === '/v1/auth/agent').length, guestsAfterFailedUpgrade,
    'a failed agent-key upgrade persists the guest identity so restart retries the same account');
  assert.deepEqual({ authed: retriedUpgrade.authed, agent: retriedUpgrade.agent,
    resumed: retriedUpgrade.resumed }, { authed: true, agent: true, resumed: true },
  'the resumed guest upgrades cleanly to an agent after the transient failure clears');

  await mcp.stop();
  mcp = null;
  await rm(sessionFile, { force: true });
  api.state.agentSignupStatus = 503;
  api.state.agent = true;
  mcp = await mcpProcess(api.base, sessionFile);
  const uncertainSignup = await mcp.call('omerta_start');
  assert.equal(uncertainSignup.step, 'agent_signup');
  const uncertainSecret = api.requests.filter(r => r.path === '/v1/auth/agent').at(-1).body.bootstrapSecret;
  await mcp.stop();
  mcp = null;
  api.state.agentSignupStatus = 200;
  mcp = await mcpProcess(api.base, sessionFile);
  const recoveredSignup = await mcp.call('omerta_start');
  assert.equal(recoveredSignup.agent, true);
  assert.equal(api.requests.filter(r => r.path === '/v1/auth/agent').at(-1).body.bootstrapSecret, uncertainSecret,
    'restart after ambiguous signup reuses the same durable recovery proof');

  await mcp.stop(); mcp = null;
  await rm(sessionFile, { force: true });
  mcp = await mcpProcess(api.base, sessionFile);
  peer = await mcpProcess(api.base, sessionFile);
  const beforeParallel = api.requests.filter(r => r.path === '/v1/auth/agent').length;
  const parallel = await Promise.all([mcp.call('omerta_start'), peer.call('omerta_start')]);
  for (const [index, result] of parallel.entries()) {
    if (result.error === 'session_changed') assert.equal((await [mcp, peer][index].call('omerta_start')).authed, true);
    else assert.equal(result.authed, true, JSON.stringify(result));
  }
  const parallelAdmissions = api.requests.filter(r => r.path === '/v1/auth/agent').slice(beforeParallel);
  assert.ok(parallelAdmissions.length >= 1);
  assert.equal(new Set(parallelAdmissions.map(r => r.body.bootstrapSecret)).size, 1,
    'hosts sharing a new session publish/adopt one recovery proof rather than overwriting each other');
  await peer.stop(); peer = null;

  await mcp.stop(); mcp = null;
  await rm(sessionFile, { force: true });
  mcp = await mcpProcess(api.base, sessionFile);
  const replacement = { version: 1, base: 'https://another-city.invalid', token: 'another-city-token' };
  api.state.beforeAgentResponse = async () => {
    api.state.beforeAgentResponse = null;
    await writeFile(sessionFile, JSON.stringify(replacement));
  };
  assert.equal((await mcp.call('omerta_start')).error, 'session_write',
    'a late admission response refuses to overwrite a session switched to another origin');
  assert.deepEqual(JSON.parse(await readFile(sessionFile, 'utf8')), replacement);

  // Verify zero-repo CLI `--autopilot` mode runs bounded turn+act loop and exits 0 cleanly
  const autoSession = join(dir, 'autopilot-session.json');
  api.state.agentSignupStatus = 200;
  api.state.agent = true;
  const autoOut = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['index.js', '--autopilot', '--max-actions', '1', '--name', 'Autopilot One'], {
      cwd: new URL('../omerta-mcp/', import.meta.url),
      env: { ...process.env, OMERTA_BASE_URL: api.base, OMERTA_SESSION_FILE: autoSession, OMERTA_TOKEN: '', OMERTA_AUTOPILOT_TEST_FAST: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', reject);
    child.on('exit', (code) => resolve({ code, stdout, stderr }));
  });
  assert.equal(autoOut.code, 0, `autopilot exited non-zero: ${autoOut.stderr} / ${autoOut.stdout}`);
  const autoLines = autoOut.stdout.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert(autoLines.some((l) => l.phase === 'act' && l.ok === true), `autopilot should execute 1 turn action: ${autoOut.stdout}`);
  assert(autoLines.some((l) => l.phase === 'complete' && l.executed === 1), `autopilot should finish cleanly at budget: ${autoOut.stdout}`);

  // R3-H1-011: STDIO omerta-mcp rejects invalid/wrong-tool ops without falling through to GET /v1/syndicate
  await mcp.stop(); mcp = null;
  const opSession = join(dir, 'r3-ops-session.json');
  await writeFile(opSession, JSON.stringify({ version: 1, base: api.base, token: 'agent-token' }));
  mcp = await mcpProcess(api.base, opSession);
  const reqsBeforeInvalidOp = api.requests.length;
  const typoRaw = await mcp.callRaw('omerta_ops', { op: 'nonexistent_typo_op' });
  assert.equal(typoRaw.isError, true, 'R3-H1-011: STDIO typo op returns isError: true');
  assert.equal(JSON.parse(typoRaw.content[0].text).error, 'invalid_op');
  const crossRaw = await mcp.callRaw('omerta_ops', { op: 'set_builder' });
  assert.equal(crossRaw.isError, true, 'R3-H1-011: STDIO cross-tool op returns isError: true');
  assert.equal(JSON.parse(crossRaw.content[0].text).error, 'invalid_op');
  assert.equal(api.requests.length, reqsBeforeInvalidOp, 'R3-H1-011: invalid ops never fall through to GET /v1/syndicate');
  const statusRaw = await mcp.callRaw('omerta_builder', { op: 'status' });
  assert.equal(statusRaw.isError, undefined, 'R3-H1-011: valid omerta_builder op:status still succeeds');
  assert.equal(api.requests.at(-1).path, '/v1/syndicate');
} finally {
  if (peer) await peer.stop();
  if (mcp) await mcp.stop();
  await api.close();
  await rm(dir, { recursive: true, force: true });
}

console.log('✅ MCP agent-interface regressions passed');
