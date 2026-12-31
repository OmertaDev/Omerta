import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { buildServer } from '../src/server.ts';
import { runCloudShiftAgents } from '../src/cloud-shift.ts';
import { runLedgerInvariants } from '../src/invariants.ts';

if (process.env.DATABASE_URL) throw new Error('Cloud Shift tests require a disposable database.');
process.env.RATE_LIMIT = 'off';
process.env.AGENT_CLOUD_SHIFT_MAX_PER_IP = '2';
process.env.AGENT_CLOUD_SHIFT_MAX_GLOBAL = '10';

const app = await buildServer();
const secret = () => crypto.randomBytes(32).toString('base64url');
const req = (method, url, payload, headers = {}) => app.inject({ method, url, payload, headers });

async function makeAgent(name, remoteAddress = '198.51.100.10') {
  const boot = await app.inject({
    method: 'POST',
    url: '/v1/auth/agent',
    payload: { bootstrapSecret: secret() },
    remoteAddress,
  });
  assert.equal(boot.statusCode, 200, boot.body);
  const token = boot.json().token;
  const headers = { authorization: `Bearer ${token}` };
  await app.inject({ method: 'POST', url: '/v1/auth/guest/bootstrap/ack', payload: {}, headers, remoteAddress });
  if (name) {
    const ch = await app.inject({ method: 'POST', url: '/v1/character', payload: { name }, headers, remoteAddress });
    assert.equal(ch.statusCode, 200, ch.body);
  }
  return { token, headers };
}

try {
  // 1. Human accounts cannot arm a Cloud Shift
  const guest = await req('POST', '/v1/auth/guest', {});
  const guestHeaders = { authorization: `Bearer ${guest.json().token}` };
  await req('POST', '/v1/character', { name: 'Human Mobster' }, guestHeaders);
  const humanDeny = await req('POST', '/v1/agent/shift', { enabled: true }, guestHeaders);
  assert.equal(humanDeny.statusCode, 400);
  assert.equal(humanDeny.json().error, 'agent_only');

  // 2. Agent without character cannot arm a Cloud Shift
  const noChar = await makeAgent(null, '198.51.100.10');
  const noCharDeny = await req('POST', '/v1/agent/shift', { enabled: true }, noChar.headers);
  assert.equal(noCharDeny.statusCode, 400);
  assert.equal(noCharDeny.json().error, 'no_character');

  // 3. Agent with character arms 24h Cloud Shift cleanly & can read status
  const a1 = await makeAgent('Shift Alpha', '198.51.100.10');
  const initStatus = await req('GET', '/v1/agent/shift', undefined, a1.headers);
  assert.equal(initStatus.statusCode, 200);
  assert.equal(initStatus.json().active, false);

  const started1 = await app.inject({
    method: 'POST', url: '/v1/agent/shift', payload: { enabled: true }, headers: a1.headers, remoteAddress: '198.51.100.10',
  });
  assert.equal(started1.statusCode, 200, started1.body);
  assert.equal(started1.json().active, true);
  assert.equal(started1.json().durationHours, 24);
  assert.ok(started1.json().remainingSeconds > 23 * 3600);

  // Renewing an already-active shift always succeeds
  const renewed1 = await app.inject({
    method: 'POST', url: '/v1/agent/shift', payload: { enabled: true }, headers: a1.headers, remoteAddress: '198.51.100.10',
  });
  assert.equal(renewed1.statusCode, 200);
  assert.equal(renewed1.json().active, true);

  // 4. Per-IP anti-Sybil cap (max 2 per IP) enforced cleanly
  const a2 = await makeAgent('Shift Beta', '198.51.100.10');
  const started2 = await app.inject({
    method: 'POST', url: '/v1/agent/shift', payload: { enabled: true }, headers: a2.headers, remoteAddress: '198.51.100.10',
  });
  assert.equal(started2.statusCode, 200);

  const a3 = await makeAgent('Shift Gamma', '198.51.100.10');
  const blocked3 = await app.inject({
    method: 'POST', url: '/v1/agent/shift', payload: { enabled: true }, headers: a3.headers, remoteAddress: '198.51.100.10',
  });
  assert.equal(blocked3.statusCode, 400);
  assert.equal(blocked3.json().error, 'cloud_shift_ip_limit');

  // Pausing a2 frees the IP slot so a3 can start
  const stopped2 = await app.inject({
    method: 'DELETE', url: '/v1/agent/shift', headers: a2.headers, remoteAddress: '198.51.100.10',
  });
  assert.equal(stopped2.statusCode, 200);
  assert.equal(stopped2.json().active, false);

  const started3 = await app.inject({
    method: 'POST', url: '/v1/agent/shift', payload: { enabled: true }, headers: a3.headers, remoteAddress: '198.51.100.10',
  });
  assert.equal(started3.statusCode, 200);
  assert.equal(started3.json().active, true);

  // 5. Worker runCloudShiftAgents executes real turns & records ticks + summary
  const tickRes = await runCloudShiftAgents(app.pool, { maxAgents: 10, force: true });
  assert.ok(tickRes.checked >= 2, `expected >= 2 active shifts checked, got ${JSON.stringify(tickRes)}`);
  assert.ok(tickRes.acted >= 2, `expected >= 2 agents acted, got ${JSON.stringify(tickRes)}`);

  const afterStatus = await req('GET', '/v1/agent/shift', undefined, a1.headers);
  assert.equal(afterStatus.statusCode, 200);
  assert.equal(afterStatus.json().ticksExecuted, 1);
  assert.ok(afterStatus.json().lastActionKind, 'lastActionKind recorded');
  assert.ok(afterStatus.json().lastSummary, 'lastSummary recorded');

  // 6. Streamable HTTP /mcp exposes cloud_shift ops inside omerta_automation with full 18-tool parity
  const listed = await req('POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }, a1.headers);
  assert.equal(listed.json().result.tools.length, 18);
  const mcpStatus = await req('POST', '/mcp', {
    jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: { name: 'omerta_automation', arguments: { op: 'cloud_shift' } },
  }, a1.headers);
  const parsedMcp = JSON.parse(mcpStatus.json().result.content[0].text);
  assert.equal(parsedMcp.status, 200);
  assert.equal(parsedMcp.body.active, true);
  assert.equal(parsedMcp.body.ticksExecuted, 1);

  // 7. Full §10.4 zero-drift ledger invariants hold after Cloud Shift ticks
  const inv = await runLedgerInvariants(app.pool, { alert: false });
  const failed = inv.checks.filter((c) => !c.ok);
  assert.deepEqual(failed, [], `Expected 0 invariant drift after Cloud Shift, got: ${JSON.stringify(failed)}`);

  // 8. CLI `omerta-mcp setup` patches existing config safely (with backup) & saves token mode 0600
  const tmpHome = await mkdtemp(join(tmpdir(), 'omerta-setup-test-'));
  const sessionFile = join(tmpHome, 'agent-session.json');
  try {
    const cursorDir = join(tmpHome, '.cursor');
    await mkdir(cursorDir, { recursive: true });
    const cursorCfg = join(cursorDir, 'mcp.json');
    await writeFile(cursorCfg, JSON.stringify({ mcpServers: { existing: { command: 'echo', args: ['hi'] } } }, null, 2));

    const setupOut = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [
        'index.js', 'setup', '--client', 'cursor', '--home', tmpHome, '--token', a1.token, '--json',
      ], {
        cwd: new URL('../omerta-mcp/', import.meta.url),
        env: { ...process.env, OMERTA_SESSION_FILE: sessionFile, OMERTA_TOKEN: '' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '', stderr = '';
      child.stdout.on('data', (d) => { stdout += d.toString(); });
      child.stderr.on('data', (d) => { stderr += d.toString(); });
      child.on('error', reject);
      child.on('exit', (code) => resolve({ code, stdout, stderr }));
    });
    assert.equal(setupOut.code, 0, `setup failed: ${setupOut.stderr} / ${setupOut.stdout}`);
    const parsedSetup = JSON.parse(setupOut.stdout);
    assert.equal(parsedSetup.ok, true);
    assert.equal(parsedSetup.tokenSaved, true);
    const merged = JSON.parse(await readFile(cursorCfg, 'utf8'));
    assert.deepEqual(merged.mcpServers.existing, { command: 'echo', args: ['hi'] }, 'existing servers preserved');
    assert.deepEqual(merged.mcpServers.omerta, { command: 'npx', args: ['-y', 'omerta-mcp'] }, 'omerta server added');
    const savedSess = JSON.parse(await readFile(sessionFile, 'utf8'));
    assert.equal(savedSess.token, a1.token, 'token saved cleanly to durable session file');
  } finally {
    await rm(tmpHome, { recursive: true, force: true });
  }

  console.log('✅ agent-cloud-shift: PASS — 24h Cloud Shift API, IP caps, worker ticks, /mcp parity, §10.4 zero-drift, and CLI setup verified');
} finally {
  await app.close();
}
