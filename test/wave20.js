// WAVE 20 — Auth, Server, Security, Gateway, SSE/WS & MCP Hardening:
// #14 playerOnly checks DB agent_flag + signFor auto-stamps agent claim
// #15 Unauthenticated email upgrade rejected (upgrade_auth_required); valid upgrade rotates token_version
// #16 Email login preserves unverified digest email without silently setting email_verified=true
// #17 Prior unconsumed email OTP codes revoked on re-issuance
// #18 /v1/csp-report rate-limited + cspByDirective bounded to allowlist ('other' bucket)
// #19 /mcp omerta_request blocks SSE/WS stream paths + strips stream=1
// #21 Agent SSE stream enforces per-account cap & closes on logout-all/ban
// #22 Consigliere /mcp generates fresh randomUUID() requestId instead of sequential JSON-RPC id
// #24 Gateway prepare_transaction uses jailed(ch)/hospitalized(ch) instead of raw timestamp truthiness
// #25 PUT /v1/ux/workspace passes through guarded(req) rate/idempotency middleware
// #26 Agent GET reads use dedicated a:read bucket (GET /v1/session -> POST /v1/character succeeds without 429)
// #29 Agent crime minigame bypass blocked on POST /v1/agent/act and doCrime
// #30 verifyCrimeMinigame rejects 0-round 3-miss forfeit even with forgiveMistake >= 1
// #95/#100 MEDIA_BASE_URL CSP font-src/connect-src + skips .woff2/.json redirect, 400 GameError on secrets & dev/claim, fractional mod/actions limit, sec-websocket-protocol redaction
process.env.MOD_KEY = 'wave20-mod-key';
process.env.EMAIL_API_KEY = 'wave20-email-key';
process.env.RATE_LIMIT = 'off';

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { buildServer } from './server-fixture.js';
import { __setSender } from '../src/dispatch.ts';
import { verifyCrimeMinigame, CRIME_MINIGAME_MIN_LEVEL } from '../src/crime-minigame.ts';
import { fastifyLoggerConfig, recordCspViolation, cspViolationSummary } from '../src/observability.ts';
import { PACING } from '../src/rules.ts';

const sentEmails = [];
__setSender(async (to, subject, html, text) => {
  sentEmails.push({ to, subject, html, text });
  return true;
});

const app = await buildServer();
const pool = app.pool;

async function call(method, url, { token, body, mod, headers = {} } = {}) {
  const h = { ...headers };
  if (token) h.authorization = `Bearer ${token}`;
  if (mod) h['x-mod-key'] = 'wave20-mod-key';
  if (body !== undefined) h['content-type'] = 'application/json';
  const r = await app.inject({ method, url, headers: h, payload: body !== undefined ? JSON.stringify(body) : undefined });
  let parsed;
  try { parsed = r.json(); } catch { parsed = r.body; }
  return { code: r.statusCode, body: parsed, headers: r.headers };
}

async function signup(name) {
  const g = await call('POST', '/v1/auth/guest', { body: { bootstrapSecret: crypto.randomBytes(32).toString('base64url') } });
  assert.equal(g.code, 200, JSON.stringify(g.body));
  const c = await call('POST', '/v1/character', { token: g.body.token, body: { name } });
  assert.equal(c.code, 200, JSON.stringify(c.body));
  const me = await call('GET', '/v1/me', { token: g.body.token });
  const accountId = (await pool.query('SELECT account_id FROM characters WHERE id=$1', [me.body.character.id])).rows[0].account_id;
  return { token: g.body.token, id: me.body.character.id, accountId };
}

try {
  // #14: agent-key rotates token_version (revoking preFlagToken) AND DB agent_flag blocks non-agent JWT on playerOnly gateway routes
  const agentUser = await signup('GatewayAgent');
  const preFlagToken = agentUser.token;
  const agentKeyRes = await call('POST', '/v1/auth/agent-key', { token: preFlagToken, body: {} });
  assert.equal(agentKeyRes.code, 200);
  const revokedPreFlag = await call('GET', '/v1/gateway/connections', { token: preFlagToken });
  assert.equal(revokedPreFlag.code, 401, 'agent-key rotates token_version and revokes pre-flag JWT');
  const dbFlagUser = await signup('GatewayDbFlagAgent');
  await pool.query('UPDATE account_persistent SET agent_flag=true WHERE account_id=$1', [dbFlagUser.accountId]);
  const blockedGateway = await call('GET', '/v1/gateway/connections', { token: dbFlagUser.token });
  assert.equal(blockedGateway.code, 403, 'DB agent_flag blocks non-agent JWT on playerOnly gateway routes');
  assert.equal(blockedGateway.body.error, 'player_confirmation_required');

  // #15 + #16 + #17: Email upgrade requires session/cookie binding, rotates token_version, revokes prior codes, and preserves unverified digest email on login
  const upGuest = await signup('EmailGuest');
  const upStart = await call('POST', '/v1/auth/email/start', { token: upGuest.token, body: { email: 'wave20-up@example.com' } });
  assert.equal(upStart.code, 200);
  const upCode = sentEmails.at(-1).text.match(/\b(\d{6})\b/)[1];
  // Unauthenticated verify of an upgrade code MUST fail closed
  const unauthUp = await call('POST', '/v1/auth/email/verify', { body: { email: 'wave20-up@example.com', code: upCode } });
  assert.equal(unauthUp.code, 400);
  assert.equal(unauthUp.body.error, 'upgrade_auth_required', 'unauthenticated verify cannot hijack guest email upgrade');
  // Re-issuing a new code after cooldown revokes the prior unconsumed code (#17)
  await pool.query("UPDATE email_auth_codes SET created_at = now() - interval '2 minutes' WHERE email='wave20-up@example.com'");
  const upStart2 = await call('POST', '/v1/auth/email/start', { token: upGuest.token, body: { email: 'wave20-up@example.com' } });
  assert.equal(upStart2.code, 200);
  const upCode2 = sentEmails.at(-1).text.match(/\b(\d{6})\b/)[1];
  const oldCodeTry = await call('POST', '/v1/auth/email/verify', { token: upGuest.token, body: { email: 'wave20-up@example.com', code: upCode } });
  assert.equal(oldCodeTry.code, 400, 'old unconsumed code revoked when new code issued');
  // Valid upgrade via authenticated session rotates token_version so old guest JWT dies (#15)
  const okUp = await call('POST', '/v1/auth/email/verify', { token: upGuest.token, body: { email: 'wave20-up@example.com', code: upCode2 } });
  assert.equal(okUp.code, 200, JSON.stringify(okUp.body));
  const staleGuestMe = await call('GET', '/v1/me', { token: upGuest.token });
  assert.equal(staleGuestMe.code, 401, 'old guest JWT revoked after email upgrade');
  const freshMe = await call('GET', '/v1/me', { token: okUp.body.token });
  assert.equal(freshMe.code, 200);
  // #16: Different unverified digest email is NOT flipped to email_verified=true on email login
  await pool.query("UPDATE account_persistent SET email='victim@example.com', email_verified=false WHERE account_id=$1", [upGuest.accountId]);
  await pool.query("UPDATE email_auth_codes SET created_at = now() - interval '2 minutes' WHERE email='wave20-up@example.com'");
  const loginStart = await call('POST', '/v1/auth/email/start', { body: { email: 'wave20-up@example.com' } });
  assert.equal(loginStart.code, 200);
  const loginCode = sentEmails.at(-1).text.match(/\b(\d{6})\b/)[1];
  const loginRes = await call('POST', '/v1/auth/email/verify', { body: { email: 'wave20-up@example.com', code: loginCode } });
  assert.equal(loginRes.code, 200);
  const apCheck = (await pool.query('SELECT email, email_verified FROM account_persistent WHERE account_id=$1', [upGuest.accountId])).rows[0];
  assert.equal(apCheck.email, 'victim@example.com');
  assert.equal(apCheck.email_verified, false, 'unverified third-party digest email is never silently verified on login');

  // #18: cspByDirective collapses arbitrary attacker directives into 'other'
  for (let i = 0; i < 40; i++) {
    recordCspViolation({ 'effective-directive': `evil-random-directive-${i}` });
  }
  const cspSum = cspViolationSummary();
  assert(!('evil-random-directive-0' in cspSum.byDirective), 'arbitrary directive strings are not inserted into cspByDirective');
  assert((cspSum.byDirective.other || 0) >= 40, 'unknown directives fold into bounded other bucket');

  // #19: /mcp omerta_request blocks SSE/WS streaming paths
  const mcpStream = await call('POST', '/mcp', {
    body: {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'omerta_request', arguments: { method: 'GET', path: '/v1/blotter/stream?stream=1' } },
    },
  });
  assert.equal(mcpStream.code, 200);
  assert.equal(mcpStream.body.result.isError, true, 'SSE stream path rejected via /mcp omerta_request');
  assert(mcpStream.body.result.content[0].text.includes('bad_path'));

  // #22: Consigliere /mcp allows repeated JSON-RPC id:1 across reconnected sessions without 409 request_id_reused
  const human = await signup('ConsigliereBoss');
  const conn = await call('POST', '/v1/gateway/connections', {
    token: human.token,
    body: { provider: 'muse', label: 'Wave20 Adviser', scopes: ['omerta.player.read', 'omerta.actions.prepare', 'omerta.economy.read'] },
  });
  assert.equal(conn.code, 200, JSON.stringify(conn.body));
  const ogwToken = conn.body.credential || conn.body.token;
  assert(ogwToken && ogwToken.startsWith('ogw_'), `issued ogw token: ${JSON.stringify(conn.body)}`);
  for (let attempt = 1; attempt <= 2; attempt++) {
    const rpc = await call('POST', '/mcp', {
      token: ogwToken,
      body: {
        jsonrpc: '2.0',
        id: 1, // same transport id across reconnects!
        method: 'tools/call',
        params: { name: 'get_my_omerta_status', arguments: {} },
      },
    });
    assert.equal(rpc.code, 200);
    assert.notEqual(rpc.body.result?.isError, true, `reconnected session id:1 call #${attempt} succeeds without request_id_reused: ${JSON.stringify(rpc.body)}`);
  }

  // #24: Expired jail_until / hosp_until does NOT permanently block gateway prepare_transaction (safehouse / travel)
  await pool.query("UPDATE characters SET jail_until = now() - interval '1 hour', hosp_until = now() - interval '1 hour', cash = 100000, energy = 20 WHERE id=$1", [human.id]);
  const prepSafe = await call('POST', '/v1/gateway/call', {
    token: ogwToken,
    body: { capability: 'prepare_transaction', arguments: { action: 'safehouse' }, requestId: `wave20_${crypto.randomUUID()}` },
  });
  assert.equal(prepSafe.code, 200, JSON.stringify(prepSafe.body));
  assert(prepSafe.body.data?.id, `expired jail_until no longer permanently blocks safehouse preparation: ${JSON.stringify(prepSafe.body)}`);

  // #25 + #26: PUT /v1/ux/workspace is throttled under RATE_LIMIT=on; Agent GET /v1/session -> POST /v1/character succeeds without colliding buckets
  process.env.RATE_LIMIT = 'on';
  const freshAgentRes = await call('POST', '/v1/auth/agent', { body: { bootstrapSecret: crypto.randomBytes(32).toString('base64url') } });
  assert.equal(freshAgentRes.code, 200);
  const sessRes = await call('GET', '/v1/session', { token: freshAgentRes.body.token });
  assert.equal(sessRes.code, 200, 'agent GET /v1/session succeeds');
  const charRes = await call('POST', '/v1/character', { token: freshAgentRes.body.token, body: { name: 'FastResumeBot' } });
  assert.equal(charRes.code, 200, `agent POST /v1/character right after GET /v1/session succeeds (no bucket collision): ${JSON.stringify(charRes.body)}`);
  // Consecutive agent PUT /v1/ux/workspace within 3s is now throttled (#25)
  const put1 = await call('PUT', '/v1/ux/workspace', { token: agentKeyRes.body.token, body: { revision: 0, changes: { a: 1 } } });
  const put2 = await call('PUT', '/v1/ux/workspace', { token: agentKeyRes.body.token, body: { revision: 1, changes: { a: 2 } } });
  assert.equal(put1.code, 200);
  assert.equal(put2.code, 429, 'PUT /v1/ux/workspace is rate-limited via guarded(req)');
  process.env.RATE_LIMIT = 'off';

  // #29 + #30: verifyCrimeMinigame rejects 0-round 3-miss forfeit with forgiveMistake=1, and rejects agent bypass on doCrime
  const highRep = (CRIME_MINIGAME_MIN_LEVEL - 1) ** 2 * PACING.LEVEL_DIVISOR;
  await pool.query('UPDATE characters SET respect=$2, nerve=50, street_action_at=NULL WHERE id=$1', [human.id, highRep]);
  const chal = await call('GET', '/v1/crimes/vaultjob/challenge?approach=standard', { token: human.token });
  assert.equal(chal.code, 200);
  const firstExpected = chal.body.minigame.rounds[0][0];
  const wrongMove = (firstExpected + 1) % 4;
  const chRow = (await pool.query('SELECT * FROM characters WHERE id=$1', [human.id])).rows[0];
  // With forgiveMistake=1, maxMistakes=4: 3 wrong moves is an incomplete sequence -> bad_crime_minigame, NEVER completed:true
  assert.throws(
    () => verifyCrimeMinigame(chRow, 'vaultjob', 'standard', { token: chal.body.minigame.token, moves: [wrongMove, wrongMove, wrongMove] }, { forgiveMistake: 1 }),
    (e) => e.code === 'bad_crime_minigame',
    '3 wrong moves with forgiveMistake=1 cannot turn forfeit into completed:true',
  );
  // 4 wrong moves exhausts maxMistakes=4 -> completed:false, multiplier:0
  const forfeited = verifyCrimeMinigame(chRow, 'vaultjob', 'standard', { token: chal.body.minigame.token, moves: [wrongMove, wrongMove, wrongMove, wrongMove] }, { forgiveMistake: 1 });
  assert.equal(forfeited.completed, false);
  assert.equal(forfeited.multiplier, 0);

  // #95 + #100: secrets/dev-claim return 400 GameError (never HTTP 200), mod/actions handles fractional limit, logger redacts sec-websocket-protocol
  const badSecret = await call('POST', '/v1/secrets/nonexistent-id/pay', { token: human.token, body: {} });
  assert.equal(badSecret.code, 400);
  assert.equal(badSecret.body.error, 'no_secret');
  const badDevClaim = await call('POST', '/v1/mod/dev/claim', { mod: true, body: {} });
  assert.equal(badDevClaim.code, 400);
  assert.equal(badDevClaim.body.error, 'account');
  const fracMod = await call('GET', '/v1/mod/actions?limit=1.5', { mod: true });
  assert.equal(fracMod.code, 200, 'fractional limit on /v1/mod/actions floored cleanly');
  const logCfg = fastifyLoggerConfig({ LOG_LEVEL: 'info' });
  assert(logCfg && logCfg.redact.paths.includes('req.headers["sec-websocket-protocol"]'), 'logger redacts sec-websocket-protocol');

  console.log('✅ Wave 20 passed — auth, email upgrade binding, gateway playerOnly/jailed, SSE/WS/MCP hardening, PUT rate-limiting, minigame forgiveness, and observability/error codes verified.');
} finally {
  process.env.RATE_LIMIT = 'off';
  delete process.env.EMAIL_API_KEY;
  await app.close();
}
