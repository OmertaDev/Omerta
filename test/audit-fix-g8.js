import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { buildServer } from './server-fixture.js';
import { SCOPES } from '../src/gateway/security.ts';
import { runCloudShiftAgents } from '../src/cloud-shift.ts';
import { runHouseAgents } from '../src/house-agents.ts';
import { sendDailyCashReminders } from '../src/dailyreminder.ts';
import * as Dispatch from '../src/dispatch.ts';
import * as Push from '../src/push.ts';
import { buildAgentActionLockHooks } from '../src/agent-dispatch.ts';
import { upgradeAccount } from '../src/auth.ts';
import { runLedgerInvariants } from '../src/invariants.ts';

assert(!process.env.DATABASE_URL, 'audit-fix-g8 regression suite uses disposable pg-mem.');

process.env.RATE_LIMIT = 'off';
process.env.MOD_KEY = 'test-mod-key-g8';
process.env.EMAIL_API_KEY = 'test-email-key-g8';
process.env.LEGAL_POSTAL_ADDRESS = '123 Noir Ave, Miami FL';
delete process.env.VAPID_PUBLIC_KEY;
delete process.env.VAPID_PRIVATE_KEY;

const app = await buildServer();
const pool = app.pool;
const modH = { 'x-mod-key': process.env.MOD_KEY };
const sentEmails = [];
Dispatch.__setSender(async (to, subject, html, text) => {
  sentEmails.push({ to, subject, html, text });
  return true;
});

async function call(method, url, { token, body, headers = {}, remoteAddress } = {}) {
  const res = await app.inject({
    method,
    url,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    ...(remoteAddress ? { remoteAddress } : {}),
    ...(body !== undefined ? { payload: body } : {}),
  });
  let parsed;
  try { parsed = res.json(); } catch { parsed = res.body; }
  return { code: res.statusCode, headers: res.headers, body: parsed, raw: res.body };
}

async function rpc(body, token = null, headers = {}, remoteAddress = '127.0.0.1') {
  return call('POST', '/mcp', {
    token,
    body,
    remoteAddress,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

async function seedCash(charId, delta) {
  await pool.query('UPDATE characters SET cash = cash + $2 WHERE id = $1', [charId, delta]);
  await pool.query(
    "INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1,$2,'cash',$3,'crime:pick')",
    [crypto.randomUUID(), charId, delta],
  );
}

async function mkHuman(name) {
  const g = await call('POST', '/v1/auth/guest');
  assert.equal(g.code, 200, JSON.stringify(g.body));
  const c = await call('POST', '/v1/character', { token: g.body.token, body: { name } });
  assert.equal(c.code, 200, JSON.stringify(c.body));
  const me = await call('GET', '/v1/me', { token: g.body.token });
  const charId = me.body.character.id;
  const acctId = (await pool.query('SELECT account_id FROM characters WHERE id=$1', [charId])).rows[0].account_id;
  return { token: g.body.token, charId, acctId };
}

async function mkAgent(name) {
  const secret = crypto.randomBytes(32).toString('base64url');
  const g = await call('POST', '/v1/auth/agent', { body: { bootstrapSecret: secret } });
  assert.equal(g.code, 200, JSON.stringify(g.body));
  const token = g.body.token;
  await call('POST', '/v1/auth/guest/bootstrap/ack', { token });
  const c = await call('POST', '/v1/character', { token, body: { name } });
  assert.equal(c.code, 200, JSON.stringify(c.body));
  const me = await call('GET', '/v1/me', { token });
  const charId = me.body.character.id;
  const acctId = (await pool.query('SELECT account_id FROM characters WHERE id=$1', [charId])).rows[0].account_id;
  return { token, charId, acctId };
}

try {
  // ── D8-001 (P0 CRITICAL): MCP safeInternalPath traversal & '#' fragment truncation ──
  {
    const agent = await mkAgent('McpTraversalBot');
    await seedCash(agent.charId, 50000);
    const r1 = await rpc({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'omerta_leaderboard', arguments: { board: '../me' } },
    }, agent.token);
    assert.equal(r1.body.result.isError, true, 'D8-001: leaderboard ../me rejected');
    assert.ok(!r1.body.result.content[0].text.includes('McpTraversalBot'), 'D8-001: private /v1/me not leaked');

    const r2 = await rpc({
      jsonrpc: '2.0', id: 2, method: 'tools/call',
      params: { name: 'omerta_ops', arguments: { op: 'concession_bid', concessionId: '../bank/deposit#', price: 3333 } },
    }, agent.token);
    assert.equal(r2.body.result.isError, true, 'D8-001: concession_bid ../bank/deposit# rejected');
    const bankAfter = Number((await pool.query('SELECT bank FROM characters WHERE id=$1', [agent.charId])).rows[0].bank);
    assert.equal(bankAfter, 0, 'D8-001: bank deposit was NOT executed via traversal');

    const r3 = await rpc({
      jsonrpc: '2.0', id: 3, method: 'tools/call',
      params: { name: 'omerta_retainers', arguments: { op: 'cancel_retainer', retainerId: '../../../v1/auth/recovery-code#' } },
    }, agent.token);
    assert.equal(r3.body.result.isError, true, 'D8-001: cancel_retainer recovery-code# rejected');
    const recHash = (await pool.query('SELECT recovery_code_hash FROM accounts WHERE id=$1', [agent.acctId])).rows[0].recovery_code_hash;
    assert.equal(recHash, null, 'D8-001: recovery code was NOT minted via traversal');

    const r4 = await rpc({
      jsonrpc: '2.0', id: 4, method: 'tools/call',
      params: { name: 'omerta_retainers', arguments: { op: 'cancel_retainer', retainerId: '../../../v1/auth/logout-all#' } },
    }, agent.token);
    assert.equal(r4.body.result.isError, true, 'D8-001: cancel_retainer logout-all# rejected');
    assert.equal((await call('GET', '/v1/me', { token: agent.token })).code, 200, 'D8-001: session was NOT revoked');

    for (const badPath of [
      '/v1/leaderboard/..%2Fme',
      '/v1/concessions/..%2Fbank%2Fdeposit%23/bid',
      '/v1/leaderboard/%252e%252e%252fme',
      '/v1/leaderboard/../me',
      '/v1/me#frag',
      '/v1/%6dod/overview',
      '/v1/blotter/%73tream',
    ]) {
      const rr = await rpc({
        jsonrpc: '2.0', id: 5, method: 'tools/call',
        params: { name: 'omerta_request', arguments: { method: 'GET', path: badPath } },
      }, agent.token);
      assert.equal(rr.body.result.isError, true, `D8-001: omerta_request rejects ${badPath}`);
      const payload = JSON.parse(rr.body.result.content[0].text);
      assert.equal(payload.body?.error, 'bad_path', `D8-001: bad_path on ${badPath}`);
    }
  }

  // ── D8-002 (P1 HIGH): recovery_code_hash cleared on logout-all, /v1/mod/revoke, upgradeAccount ──
  {
    const u1 = await mkHuman('RecLogout');
    const c1 = (await call('POST', '/v1/auth/recovery-code', { token: u1.token })).body.recoveryCode;
    assert.ok(c1);
    assert.equal((await call('POST', '/v1/auth/logout-all', { token: u1.token })).code, 200);
    const try1 = await call('POST', '/v1/auth/recover', { body: { code: c1 } });
    assert.equal(try1.code, 400, 'D8-002: recovery code dead after logout-all');
    assert.equal(try1.body.error, 'invalid_recovery_code');

    const u2 = await mkHuman('RecModRevoke');
    const c2 = (await call('POST', '/v1/auth/recovery-code', { token: u2.token })).body.recoveryCode;
    assert.equal((await call('POST', '/v1/mod/revoke', { headers: modH, body: { accountId: u2.acctId } })).code, 200);
    const try2 = await call('POST', '/v1/auth/recover', { body: { code: c2 } });
    assert.equal(try2.code, 400, 'D8-002: recovery code dead after /v1/mod/revoke');
    assert.equal(try2.body.error, 'invalid_recovery_code');

    const u3 = await mkHuman('RecUpgrade');
    const c3 = (await call('POST', '/v1/auth/recovery-code', { token: u3.token })).body.recoveryCode;
    await upgradeAccount(pool, u3.acctId, { provider: 'email', subject: 'rec-upgrade@example.com' }, { rotateToken: true });
    const try3 = await call('POST', '/v1/auth/recover', { body: { code: c3 } });
    assert.equal(try3.code, 400, 'D8-002: recovery code dead after guest upgrade');
    assert.equal(try3.body.error, 'invalid_recovery_code');
  }

  // ── D8-003 (P1 HIGH): POST /v1/auth/agent-key rotates token_version & invalidates pending flows ──
  {
    const h = await mkHuman('ConvertHuman');
    await pool.query(
      "INSERT INTO oauth_states (state, verifier, purpose, account_id) VALUES ('st-d8-003', 'v', 'upgrade', $1)",
      [h.acctId],
    );
    const ak = await call('POST', '/v1/auth/agent-key', { token: h.token });
    assert.equal(ak.code, 200);
    assert.ok(ak.body.token);
    const oldMe = await call('GET', '/v1/me', { token: h.token });
    assert.equal(oldMe.code, 401, 'D8-003: pre-conversion human JWT revoked');
    assert.equal(oldMe.body.error, 'token_revoked');
    assert.equal((await call('GET', '/v1/me', { token: ak.body.token })).code, 200, 'D8-003: new agent JWT works');
    const oauthCount = Number((await pool.query('SELECT COUNT(*) n FROM oauth_states WHERE account_id=$1', [h.acctId])).rows[0].n);
    assert.equal(oauthCount, 0, 'D8-003: pending oauth_states invalidated');
  }

  // ── D8-004 (P1 HIGH): Cloud Shifts disabled on logout-all, /v1/mod/revoke, and /v1/auth/recover ──
  {
    const a1 = await mkAgent('CloudShiftRevoke1');
    assert.equal((await call('POST', '/v1/agent/shift', { token: a1.token, body: { enabled: true } })).code, 200);
    assert.equal((await call('POST', '/v1/auth/logout-all', { token: a1.token })).code, 200);
    assert.equal((await pool.query('SELECT enabled FROM agent_cloud_shifts WHERE account_id=$1', [a1.acctId])).rows[0].enabled, false, 'D8-004: logout-all disables Cloud Shift');
    await runCloudShiftAgents(pool, { force: true, maxAgents: 20 });
    assert.equal(Number((await pool.query('SELECT ticks_executed FROM agent_cloud_shifts WHERE account_id=$1', [a1.acctId])).rows[0].ticks_executed), 0, 'D8-004: worker does not tick disabled shift');

    const a2 = await mkAgent('CloudShiftRevoke2');
    assert.equal((await call('POST', '/v1/agent/shift', { token: a2.token, body: { enabled: true } })).code, 200);
    assert.equal((await call('POST', '/v1/mod/revoke', { headers: modH, body: { accountId: a2.acctId } })).code, 200);
    assert.equal((await pool.query('SELECT enabled FROM agent_cloud_shifts WHERE account_id=$1', [a2.acctId])).rows[0].enabled, false, 'D8-004: /v1/mod/revoke disables Cloud Shift');

    const a3 = await mkAgent('CloudShiftRevoke3');
    const recCode = (await call('POST', '/v1/auth/recovery-code', { token: a3.token })).body.recoveryCode;
    assert.equal((await call('POST', '/v1/agent/shift', { token: a3.token, body: { enabled: true } })).code, 200);
    const recRes = await call('POST', '/v1/auth/recover', { body: { code: recCode } });
    assert.equal(recRes.code, 200);
    assert.equal((await pool.query('SELECT enabled FROM agent_cloud_shifts WHERE account_id=$1', [a3.acctId])).rows[0].enabled, false, 'D8-004: /v1/auth/recover disables Cloud Shift');
  }

  // ── D8-005 (P1 HIGH): Rate limit runs BEFORE idempotency replay/422 lookups ──
  {
    const a = await mkAgent('IdemFloodAgent');
    await seedCash(a.charId, 50000);
    process.env.RATE_LIMIT = 'on';
    try {
      const k = 'd8-005-key-' + crypto.randomUUID();
      const first = await call('POST', '/v1/bank/deposit', { token: a.token, body: { amount: 10 }, headers: { 'idempotency-key': k } });
      assert.equal(first.code, 200);
      const replayWhileThrottled = await call('POST', '/v1/bank/deposit', { token: a.token, body: { amount: 10 }, headers: { 'idempotency-key': k } });
      assert.equal(replayWhileThrottled.code, 429, 'D8-005: throttled replay returns 429 before idempotency SELECT');
      const mismatchWhileThrottled = await call('POST', '/v1/bank/deposit', { token: a.token, body: { amount: 999 }, headers: { 'idempotency-key': k } });
      assert.equal(mismatchWhileThrottled.code, 429, 'D8-005: throttled mismatched-body returns 429 before 422');
    } finally {
      process.env.RATE_LIMIT = 'off';
    }
  }

  // ── D8-006 (P1 HIGH): Banned/revoked JWTs fall back to public IP bucket on /v1/* GET and /mcp ──
  {
    const banned = await mkHuman('BannedFlood');
    const revoked = await mkHuman('RevokedFlood');
    await call('POST', '/v1/mod/ban', { headers: modH, body: { accountId: banned.acctId } });
    await call('POST', '/v1/auth/logout-all', { token: revoked.token });
    process.env.RATE_LIMIT = 'on';
    try {
      let bannedHit429 = false;
      for (let i = 0; i < 35; i++) {
        const res = await call('GET', '/v1/rules', { token: banned.token, remoteAddress: '198.51.100.201' });
        if (res.code === 429) { bannedHit429 = true; break; }
      }
      assert.equal(bannedHit429, true, 'D8-006: banned JWT hits public IP bucket on GET /v1/rules (<=30 burst)');

      const revokedOnSameIp = await call('GET', '/v1/rules', { token: revoked.token, remoteAddress: '198.51.100.201' });
      assert.equal(revokedOnSameIp.code, 429, 'D8-006: revoked JWT shares public IP bucket on GET /v1/rules');

      // Exhaust /mcp IP bucket (20 pings)
      for (let i = 0; i < 25; i++) {
        await rpc({ jsonrpc: '2.0', id: i, method: 'ping' }, null, {}, '198.51.100.202');
      }
      const mcpBanned = await rpc({ jsonrpc: '2.0', id: 99, method: 'ping' }, banned.token, {}, '198.51.100.202');
      assert.equal(mcpBanned.code, 429, 'D8-006: banned JWT cannot bypass exhausted /mcp IP bucket');
      const mcpRevoked = await rpc({ jsonrpc: '2.0', id: 100, method: 'ping' }, revoked.token, {}, '198.51.100.202');
      assert.equal(mcpRevoked.code, 429, 'D8-006: revoked JWT cannot bypass exhausted /mcp IP bucket');
    } finally {
      process.env.RATE_LIMIT = 'off';
    }
  }

  // ── D8-007 (P1 HIGH) + D8-020 (P2 MEDIUM): Consigliere /confirm transient 429 does not poison Idempotency-Key & lowercase 'bearer' works ──
  {
    const h = await mkHuman('ConsigliereConfirm');
    await seedCash(h.charId, 10000);
    const conn = await call('POST', '/v1/gateway/connections', {
      token: h.token,
      body: { provider: 'muse', label: 'Advisor', scopes: [...SCOPES] },
    });
    assert.equal(conn.code, 200);
    const ogwToken = conn.body.token;

    // D8-020: lowercase RFC 7235 'bearer ' scheme works on /v1/gateway/call
    const prepRes = await call('POST', '/v1/gateway/call', {
      headers: { authorization: `bearer ${ogwToken}` },
      body: {
        capability: 'prepare_transaction',
        arguments: { action: 'bank_deposit', amount: 500 },
        requestId: 'd8-007-prep-' + crypto.randomUUID(),
      },
    });
    assert.equal(prepRes.code, 200, `D8-020: lowercase bearer accepted: ${JSON.stringify(prepRes.body)}`);
    const prepId = prepRes.body.data.id;
    const humanPrep = (await call('GET', `/v1/gateway/preparations/${prepId}`, { token: h.token })).body;
    const confirmKey = 'd8-007-confirm-' + crypto.randomUUID();

    // Drain human's 5-token bucket down to 1 token (4 deposits -> 1 left)
    // so outer /confirm consumes token #5 and inner /v1/bank/deposit hits 429!
    process.env.RATE_LIMIT = 'on';
    let hitInner429 = false;
    try {
      for (let i = 0; i < 4; i++) {
        const d = await call('POST', '/v1/bank/deposit', { token: h.token, body: { amount: 1 } });
        assert.equal(d.code, 200, `drain deposit ${i} should succeed`);
      }
      const c1 = await call('POST', `/v1/gateway/preparations/${prepId}/confirm`, {
        token: h.token,
        headers: { 'idempotency-key': confirmKey },
        body: { nonce: humanPrep.nonce, digest: humanPrep.digest },
      });
      assert.equal(c1.code, 429, `D8-007: inner 429 returns HTTP 429 instead of 200, got ${c1.code} ${JSON.stringify(c1.body)}`);
      assert.equal(c1.body.state, 'pending', `D8-007: preparation remains pending for retry (got ${JSON.stringify(c1.body)})`);
      assert.equal(c1.body.result?.status, 429, 'D8-007: inner 429 captured in preparation result');
      hitInner429 = true;
    } finally {
      process.env.RATE_LIMIT = 'off';
    }
    assert.equal(hitInner429, true);

    // Retry with the SAME Idempotency-Key now that rate limit cleared — must NOT replay cached 429 failure!
    const c2 = await call('POST', `/v1/gateway/preparations/${prepId}/confirm`, {
      token: h.token,
      headers: { 'idempotency-key': confirmKey },
      body: { nonce: humanPrep.nonce, digest: humanPrep.digest },
    });
    assert.equal(c2.code, 200, `D8-007: retry with same Idempotency-Key succeeds: ${JSON.stringify(c2.body)}`);
    assert.notEqual(c2.headers['x-idempotent-replay'], 'true', 'D8-007: not a poisoned cached replay');
    assert.equal(c2.body.state, 'completed', 'D8-007: deposit completed on retry');
  }

  // ── D8-008 (P1 HIGH) + D8-009 (P1 HIGH) + D8-011 (P2 MEDIUM): Single-use executionId, lock hooks, mapActionToOpcode ──
  {
    const h = await mkHuman('CmdCenterHero');
    await seedCash(h.charId, 10000);
    await pool.query('UPDATE characters SET health = 40, energy = 50 WHERE id = $1', [h.charId]);
    const board = await call('GET', '/v1/commands', { token: h.token });
    assert.equal(board.code, 200, JSON.stringify(board.body));
    const cmds = board.body.commands || [];
    // D8-011: hospital_heal, gym_train, and travel are surfaced instead of silently dropped
    const execIdOf = (c) => c?.executionIdentity?.executionId;
    const healCmd = cmds.find((c) => execIdOf(c) && /visit the doc|heal|hospital/i.test(c.label || c.title || ''));
    const travelCmd = cmds.find((c) => execIdOf(c) && /travel to /i.test(c.label || c.title || ''));
    const trainCmd = cmds.find((c) => execIdOf(c) && /train/i.test(c.label || c.title || ''));
    assert.ok(healCmd, `D8-011: hospital_heal surfaced in /v1/commands (got ${cmds.map((c) => c.label).join(', ')})`);
    assert.ok(travelCmd, `D8-011: travel commands surfaced in /v1/commands`);
    assert.ok(trainCmd, `D8-011: gym_train surfaced in /v1/commands`);

    // D8-008: Execute command once with K1 -> 200, replay with K2 -> 409 command_replayed, replay with K1 -> 200 replay
    const k1 = 'd8-008-k1-' + crypto.randomUUID();
    const k2 = 'd8-008-k2-' + crypto.randomUUID();
    const exec1 = await call('POST', '/v1/commands/execute', {
      token: h.token,
      headers: { 'idempotency-key': k1 },
      body: { executionId: execIdOf(trainCmd), confirmed: true },
    });
    assert.equal(exec1.code, 200, JSON.stringify(exec1.body));
    await pool.query('UPDATE characters SET train_at = NULL, energy = 50 WHERE id = $1', [h.charId]);
    const execReplayFreshKey = await call('POST', '/v1/commands/execute', {
      token: h.token,
      headers: { 'idempotency-key': k2 },
      body: { executionId: execIdOf(trainCmd), confirmed: true },
    });
    assert.equal(execReplayFreshKey.code, 409, `D8-008: reused executionId with fresh Idempotency-Key rejected: ${JSON.stringify(execReplayFreshKey.body)}`);
    assert.equal(execReplayFreshKey.body.error, 'command_replayed');
    const execReplaySameKey = await call('POST', '/v1/commands/execute', {
      token: h.token,
      headers: { 'idempotency-key': k1 },
      body: { executionId: execIdOf(trainCmd), confirmed: true },
    });
    assert.equal(execReplaySameKey.code, 200, 'D8-008: exact same Idempotency-Key still replays cached response');
    assert.equal(execReplaySameKey.headers['x-idempotent-replay'], 'true');

    // D8-009: buildAgentActionLockHooks returns sorted lock hook for business:stock-ally:<id>
    const allyHook = buildAgentActionLockHooks('business:stock-ally:biz-123');
    assert.ok(allyHook && typeof allyHook.beforeCharacterLock === 'function', 'D8-009: business:stock-ally lock hook exists');
    const cmdSrc = readFileSync(new URL('../src/routes/commands.ts', import.meta.url), 'utf8');
    assert.ok(cmdSrc.includes('Business.collectBusiness(ch, client, h, hooks.prelocked || null), hooks'), 'D8-009/R2-H4-010: bc wired with per-call collectWarBondLockHooks + prelocked');
    assert.ok(cmdSrc.includes('Territory.collectTerritory(ch, client, h, hooks.prelocked || null), hooks'), 'D8-009/R2-H4-010: tc wired with per-call collectWarBondLockHooks + prelocked');
  }

  // ── D8-010 (P2 MEDIUM) + D8-012 (P2 MEDIUM): Valid /v1/gangs/charter/:id path & stale_turn on gangRole demotion ──
  {
    const boss = await mkAgent('CharterBoss');
    await seedCash(boss.charId, 2000000);
    await pool.query('UPDATE characters SET respect = 10000 WHERE id = $1', [boss.charId]);
    const mkGang = await call('POST', '/v1/gangs', { token: boss.token, body: { name: 'Syndicate G8', tag: 'SG8' } });
    assert.equal(mkGang.code, 200, JSON.stringify(mkGang.body));

    const turn1 = await call('GET', '/v1/agent/turn', { token: boss.token });
    assert.equal(turn1.code, 200);
    const charterAct = turn1.body.actions.find((a) => a.kind === 'gang_charter');
    assert.ok(charterAct, 'D8-010: gang_charter action emitted');
    assert.match(charterAct.path, /^\/v1\/gangs\/charter\/[a-z0-9_-]+$/i, `D8-010: charter path includes :id (got ${charterAct.path})`);

    // D8-012: demote boss to soldier -> fast-path turnToken must return 409 stale_turn (NOT 400 rank)
    await pool.query("UPDATE gang_members SET role = 'soldier' WHERE character_id = $1", [boss.charId]);
    const staleAct = await call('POST', '/v1/agent/act', {
      token: boss.token,
      body: { turnId: turn1.body.turnId, turnToken: turn1.body.turnToken, actionId: charterAct.id },
    });
    assert.equal(staleAct.code, 409, `D8-012: demotion returns 409 stale_turn, got ${staleAct.code} ${JSON.stringify(staleAct.body)}`);
    assert.equal(staleAct.body.error, 'stale_turn');
    assert.ok(staleAct.body.turn?.turnId, 'D8-012: replacement turn included');

    // Restore boss and execute the advertised descriptor directly via HTTP (D8-010)
    await pool.query("UPDATE gang_members SET role = 'boss' WHERE character_id = $1", [boss.charId]);
    const directCharter = await call(charterAct.method, charterAct.path, { token: boss.token, body: charterAct.body });
    assert.equal(directCharter.code, 200, `D8-010: direct descriptor call succeeds (not 404): ${JSON.stringify(directCharter.body)}`);

    const agentTurnSrc = readFileSync(new URL('../src/agentturn.ts', import.meta.url), 'utf8');
    assert.ok(!agentTurnSrc.includes("'/v1/primetime/siege/join'"), 'D8-010: stale /v1/primetime/siege/join path removed');
    assert.ok(agentTurnSrc.includes("'/v1/primetime/siege'"), 'D8-010: canonical /v1/primetime/siege path used');
  }

  // ── D8-013 (P2 MEDIUM): Case-insensitive living name uniqueness in house-agents & population ──
  {
    await mkHuman('calculator conti');
    await runHouseAgents(pool, { force: true, maxTurns: 1 });
    const dupes = (await pool.query("SELECT name FROM characters WHERE LOWER(name) = 'calculator conti' AND alive")).rows;
    assert.equal(dupes.length, 1, `D8-013: no case-insensitive duplicate living names (got ${JSON.stringify(dupes)})`);
    const popSrc = readFileSync(new URL('../src/population.ts', import.meta.url), 'utf8');
    assert.ok(popSrc.includes('WHERE LOWER(name)=LOWER($1) AND alive'), 'D8-013: population.ts checks LOWER(name)');
  }

  // ── D8-014 (P2 MEDIUM): Duels retention > 90-day season rollover window ──
  {
    const workerSrc = readFileSync(new URL('../src/worker.ts', import.meta.url), 'utf8');
    assert.ok(!workerSrc.includes('60 * 86400000'), 'D8-014: 60-day duels prune removed');
    assert.ok(workerSrc.includes('100 * 86400000'), 'D8-014: duels retained >= 100 days (> 90d season)');
  }

  // ── D8-015 (P2 MEDIUM) + D8-016 (P2 MEDIUM): Consigliere prepare_trade slippage parity & jailed gates ──
  {
    const depleter = await mkHuman('GinDepleter');
    const buyer = await mkHuman('GinBuyer');
    await seedCash(depleter.charId, 200000);
    await seedCash(buyer.charId, 200000);
    await pool.query("UPDATE characters SET loc = 'docks', respect = 5000 WHERE id IN ($1, $2)", [depleter.charId, buyer.charId]);
    // Deplete 60 units of gin in docks as a human
    for (let i = 0; i < 6; i++) {
      const b = await call('POST', '/v1/goods/buy', { token: depleter.token, body: { goodId: 'gin', qty: 10 } });
      assert.equal(b.code, 200, JSON.stringify(b.body));
      await pool.query('DELETE FROM character_cargo WHERE character_id = $1', [depleter.charId]);
    }
    const conn = await call('POST', '/v1/gateway/connections', {
      token: buyer.token,
      body: { provider: 'muse', label: 'TradeAdvisor', scopes: [...SCOPES] },
    });
    const ogw = conn.body.token;
    const cashBefore = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [buyer.charId])).rows[0].cash);
    const prepTrade = await call('POST', '/v1/gateway/call', {
      headers: { authorization: `Bearer ${ogw}` },
      body: {
        capability: 'prepare_trade',
        arguments: { side: 'buy', goodId: 'gin', qty: 10 },
        requestId: 'd8-015-trade-' + crypto.randomUUID(),
      },
    });
    assert.equal(prepTrade.code, 200, JSON.stringify(prepTrade.body));
    const quotedTotal = prepTrade.body.data.summary.totalCost;
    const humanView = (await call('GET', `/v1/gateway/preparations/${prepTrade.body.data.id}`, { token: buyer.token })).body;
    const conf = await call('POST', `/v1/gateway/preparations/${prepTrade.body.data.id}/confirm`, {
      token: buyer.token,
      body: { nonce: humanView.nonce, digest: humanView.digest },
    });
    assert.equal(conf.code, 200, JSON.stringify(conf.body));
    assert.equal(conf.body.state, 'completed');
    const cashAfter = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [buyer.charId])).rows[0].cash);
    const actualSpent = Math.round(cashBefore - cashAfter);
    assert.equal(actualSpent, quotedTotal, `D8-015: quoted totalCost (${quotedTotal}) matches actual spend (${actualSpent}) with depth slippage`);

    // D8-016: jailed character cannot prepare syndicate_rounds or business_upkeep
    await pool.query("UPDATE characters SET jail_until = now() + interval '10 minutes' WHERE id = $1", [buyer.charId]);
    const jailedRounds = await call('POST', '/v1/gateway/call', {
      headers: { authorization: `Bearer ${ogw}` },
      body: { capability: 'prepare_transaction', arguments: { action: 'syndicate_rounds' }, requestId: 'd8-016-rounds' },
    });
    assert.equal(jailedRounds.code, 409, 'D8-016: syndicate_rounds rejected while jailed');
    assert.equal(jailedRounds.body.error, 'action_not_available');
    const jailedUpkeep = await call('POST', '/v1/gateway/call', {
      headers: { authorization: `Bearer ${ogw}` },
      body: { capability: 'prepare_transaction', arguments: { action: 'business_upkeep' }, requestId: 'd8-016-upkeep' },
    });
    assert.equal(jailedUpkeep.code, 409, 'D8-016: business_upkeep rejected while jailed');
    assert.equal(jailedUpkeep.body.error, 'action_not_available');
  }

  // ── D8-018 (P2 MEDIUM): Digest 254-char cap, email-auth account protection, expiring + tv-bound tokens ──
  {
    const alice = await mkHuman('DigestAlice');
    const bob = await mkHuman('DigestBob');
    const hugeEmail = 'a'.repeat(300) + '@example.com';
    const overLen = await call('POST', '/v1/digest', { token: alice.token, body: { email: hugeEmail, optin: true } });
    assert.equal(overLen.code, 400, 'D8-018: >254 char email rejected');
    assert.equal(overLen.body.error, 'bad_email');

    await upgradeAccount(pool, alice.acctId, { provider: 'email', subject: 'alice.login@example.com' }, { rotateToken: false });
    await call('POST', '/v1/digest', { token: alice.token, body: { email: 'alice.other@example.com', optin: true } });
    const stealEmail = await call('POST', '/v1/digest', { token: bob.token, body: { email: 'alice.login@example.com', optin: true } });
    assert.equal(stealEmail.code, 400, 'D8-018: another account cannot claim email-auth login address');
    assert.equal(stealEmail.body.error, 'email_taken');

    const expiredConfirm = Dispatch.confirmToken(bob.acctId, 'bob@example.com', { expSec: Math.floor(Date.now() / 1000) - 10 });
    assert.equal(Dispatch.verifyConfirm(bob.acctId, 'bob@example.com', expiredConfirm), false, 'D8-018: expired confirm token rejected');
    const expiredUnsub = Dispatch.unsubToken(bob.acctId, { expSec: Math.floor(Date.now() / 1000) - 10 });
    assert.equal(Dispatch.verifyUnsub(bob.acctId, expiredUnsub), false, 'D8-018: expired unsub token rejected');

    await call('POST', '/v1/digest', { token: bob.token, body: { email: 'bob.tv@example.com', optin: true } });
    const oldConfirmTok = Dispatch.confirmToken(bob.acctId, 'bob.tv@example.com', { tokenVersion: 0 });
    const oldUnsubTok = Dispatch.unsubToken(bob.acctId, { tokenVersion: 0 });
    await call('POST', '/v1/auth/logout-all', { token: bob.token });
    assert.equal((await Dispatch.confirmEmail(pool, bob.acctId, 'bob.tv@example.com', oldConfirmTok)).ok, false, 'D8-018: pre-logout confirm token invalid');
    assert.equal((await Dispatch.unsubscribe(pool, bob.acctId, oldUnsubTok)).ok, false, 'D8-018: pre-logout unsub token invalid');
  }

  // ── D8-019 (P2 MEDIUM): IPv6 multicast & RFC 6890 non-global prefixes blocked in isPrivateAddr ──
  {
    for (const badIp of ['ff02::1', 'ff00::', 'ff0e::1', '2001:db8::1', '100::1', 'fec0::1']) {
      assert.equal(Push.isPrivateAddr(badIp), true, `D8-019: ${badIp} blocked`);
    }
    assert.equal(Push.isPrivateAddr('2001:4860:4860::8888'), false, 'D8-019: public IPv6 allowed');
    const u = await mkHuman('PushMulticast');
    const subRes = await call('POST', '/v1/push/subscribe', {
      token: u.token,
      body: { subscription: { endpoint: 'https://[ff02::1]/push', keys: { p256dh: 'p', auth: 'a' } } },
    });
    assert.equal(subRes.code, 400, 'D8-019: IPv6 multicast push endpoint rejected');
    assert.equal(subRes.body.error, 'bad_sub');
  }

  // ── D8-021 (P2 MEDIUM): STDIO vs Streamable HTTP MCP tool and parameter parity ──
  {
    const a = await mkAgent('McpParityBot');
    const listRes = await rpc({ jsonrpc: '2.0', id: 21, method: 'tools/list' }, a.token);
    const httpTools = listRes.body.result.tools;
    const httpNames = new Set(httpTools.map((t) => t.name));
    for (const expected of ['omerta_skills', 'omerta_politics', 'omerta_family_ops', 'omerta_orderbook']) {
      assert.ok(httpNames.has(expected), `D8-021: HTTP /mcp exposes ${expected}`);
    }
    const skillsRes = await rpc({
      jsonrpc: '2.0', id: 22, method: 'tools/call',
      params: { name: 'omerta_skills', arguments: { op: 'grid' } },
    }, a.token);
    assert.equal(skillsRes.body.result.isError, undefined, `D8-021: omerta_skills grid works over HTTP /mcp: ${JSON.stringify(skillsRes.body)}`);

    const stdioSrc = readFileSync(new URL('../omerta-mcp/index.js', import.meta.url), 'utf8');
    assert.ok(stdioSrc.includes('clueAnswer'), 'D8-021: omerta-mcp exposes clueAnswer');
    assert.ok(stdioSrc.includes('autoTerritoryUpkeep'), 'D8-021: omerta-mcp exposes autoTerritoryUpkeep');
    assert.ok(stdioSrc.includes('autoRepayP2pLoan'), 'D8-021: omerta-mcp exposes autoRepayP2pLoan');
  }

  // ── D8-022 (P2 MEDIUM): Consigliere confirm forwards remoteAddress & cf-connecting-ip into app.inject ──
  {
    const gwSrc = readFileSync(new URL('../src/routes/gateway.ts', import.meta.url), 'utf8');
    assert.ok(gwSrc.includes("headers['cf-connecting-ip']") && gwSrc.includes('remoteAddress: remoteAddress || clientIp'), 'D8-022: gateway confirm dispatch forwards client IP headers');
  }

  // ── D8-023 (P3 LOW): Canonical JSON body hashing for HTTP Idempotency-Key ──
  {
    const h = await mkHuman('CanonIdem');
    await seedCash(h.charId, 20000);
    await pool.query("UPDATE characters SET loc = 'docks' WHERE id = $1", [h.charId]);
    const k = 'd8-023-canon-' + crypto.randomUUID();
    const first = await app.inject({
      method: 'POST',
      url: '/v1/goods/buy',
      headers: { authorization: `Bearer ${h.token}`, 'idempotency-key': k, 'content-type': 'application/json' },
      payload: JSON.stringify({ goodId: 'gin', qty: 1 }),
    });
    assert.equal(first.statusCode, 200, first.body);
    const reordered = await app.inject({
      method: 'POST',
      url: '/v1/goods/buy',
      headers: { authorization: `Bearer ${h.token}`, 'idempotency-key': k, 'content-type': 'application/json' },
      payload: JSON.stringify({ qty: 1, goodId: 'gin' }),
    });
    assert.equal(reordered.statusCode, 200, `D8-023: reordered JSON keys replay cleanly instead of 422: ${reordered.body}`);
    assert.equal(reordered.headers['x-idempotent-replay'], 'true');
  }

  // ── D8-024 (P3 LOW): Worker hygiene (agent reminder filter, no VAPID push enqueue, Sunday Wire clock, gateway/wakeup retention) ──
  {
    const bot = await mkAgent('NoDailyCashBot');
    await sendDailyCashReminders(pool, Date.UTC(2026, 10, 12, 12));
    const botNotes = (await pool.query(
      "SELECT id FROM notifications WHERE character_id=$1 AND type='daily_cash_reminder'",
      [bot.charId],
    )).rows;
    assert.equal(botNotes.length, 0, 'D8-024: autonomous agents do not receive daily_cash_reminder');

    // VAPID unconfigured: Web-Push-only user must NOT get matured notifications enqueued during sweepPush
    const webPushOnly = await mkHuman('WebPushOnlyUser');
    const tgUser = await mkHuman('TelegramUser');
    await pool.query(
      "UPDATE characters SET respect = 20, last_accrued_at = now() - interval '5 hours' WHERE id = $1",
      [webPushOnly.charId],
    );
    await pool.query(
      "INSERT INTO push_subscriptions (id, account_id, endpoint, p256dh, auth) VALUES ($1,$2,'https://push.example/novapid','p','a')",
      [crypto.randomUUID(), webPushOnly.acctId],
    );
    await pool.query(
      "INSERT INTO alert_channels (id, account_id, kind, endpoint, target, enabled) VALUES ($1,$2,'telegram','https://api.telegram.org/bot123456:abcdefghijklmnopqrstuvwx/sendMessage','99999',true)",
      [crypto.randomUUID(), tgUser.acctId],
    );
    Push.initPush(); // ensure configured === false
    assert.equal(Push.pushConfigured(), false);
    await Push.sweepPush(pool);
    const undeliverable = (await pool.query(
      "SELECT id FROM notifications WHERE character_id=$1 AND type='nerve_full_rested'",
      [webPushOnly.charId],
    )).rows;
    assert.equal(undeliverable.length, 0, 'D8-024: sweepPush skips Web-Push-only accounts when VAPID is unconfigured');

    // Sunday Wire respects opts.nowMs (Sunday vs Wednesday)
    const lapsed = await mkHuman('SundayWireUser');
    await pool.query("UPDATE characters SET last_accrued_at = now() - interval '72 hours' WHERE id = $1", [lapsed.charId]);
    await pool.query(
      "INSERT INTO push_subscriptions (id, account_id, endpoint, p256dh, auth) VALUES ($1,$2,'https://push.example/sun','p','a')",
      [crypto.randomUUID(), lapsed.acctId],
    );
    const wedMs = Date.UTC(2026, 6, 8, 12, 0, 0); // Wednesday
    const sunMs = Date.UTC(2026, 6, 12, 12, 0, 0); // Sunday
    await Push.enqueueMaturedPullNotifications(pool, { nowMs: wedMs });
    const wedRows = (await pool.query("SELECT id FROM notifications WHERE character_id=$1 AND type='sunday_wire'", [lapsed.charId])).rows;
    assert.equal(wedRows.length, 0, 'D8-024: Sunday Wire does not fire on Wednesday nowMs');
    await Push.enqueueMaturedPullNotifications(pool, { nowMs: sunMs });
    const sunRows = (await pool.query("SELECT id FROM notifications WHERE character_id=$1 AND type='sunday_wire'", [lapsed.charId])).rows;
    assert.equal(sunRows.length, 1, 'D8-024: Sunday Wire fires on Sunday nowMs');

    const workerSrc = readFileSync(new URL('../src/worker.ts', import.meta.url), 'utf8');
    assert.ok(workerSrc.includes("'agent_wakeup_events'"), 'D8-024: worker prunes agent_wakeup_events');
    assert.ok(workerSrc.includes("'agent_gateway_requests'"), 'D8-024: worker prunes agent_gateway_requests');
    assert.ok(workerSrc.includes("'agent_gateway_preparations'"), 'D8-024: worker prunes agent_gateway_preparations');
    assert.ok(!workerSrc.includes('sendDailyCashReminders'), 'D8-024: duplicate sendDailyCashReminders removed from worker.ts');
  }

  // ── Wave 1 Handoff #1 (D10-005): CSP nonces stamped on all direct text/html routes + style-src-attr ──
  {
    process.env.CSP_ENFORCE = 'on';
    process.env.CSP_NONCE = 'on';
    try {
      for (const route of ['/consigliere', '/privacy', '/terms', '/dmca', '/resources', '/path', '/path/gun', '/deed/1', '/nonexistent-route-g8-test']) {
        const res = await app.inject({ method: 'GET', url: route, headers: { accept: 'text/html' } });
        const csp = String(res.headers['content-security-policy'] || '');
        const m = /'nonce-([^']+)'/.exec(csp);
        assert.ok(m, `D10-005 (${route}): CSP carries nonce (got: ${csp})`);
        assert.ok(csp.includes("style-src-attr 'unsafe-inline'"), `D10-005 (${route}): CSP includes style-src-attr 'unsafe-inline'`);
        const cc = String(res.headers['cache-control'] || '');
        assert.ok(cc.includes('no-store'), `D10-005 (${route}): Cache-Control includes no-store (got: ${cc})`);
        const html = String(res.body || '');
        const unnonced = html.match(/<(?:script|style)(?=\s|>)(?![^>]*\bnonce=)/gi);
        assert.equal(unnonced, null, `D10-005 (${route}): zero un-nonced script/style tags (found ${JSON.stringify(unnonced)})`);
      }
    } finally {
      delete process.env.CSP_ENFORCE;
      delete process.env.CSP_NONCE;
    }
  }

  // ── Wave 1 Handoff #2 (D10-009): Public rate limit on /wire and /skills/:name ──
  {
    process.env.RATE_LIMIT = 'on';
    try {
      let wire429 = false;
      for (let i = 0; i < 35; i++) {
        const r = await call('GET', '/wire', { remoteAddress: '198.51.100.210' });
        if (r.code === 429) { wire429 = true; break; }
      }
      assert.equal(wire429, true, 'D10-009: GET /wire hits public 429 rate limit');
      let skills429 = false;
      for (let i = 0; i < 35; i++) {
        const r = await call('GET', '/skills/TestName', { remoteAddress: '198.51.100.211' });
        if (r.code === 429) { skills429 = true; break; }
      }
      assert.equal(skills429, true, 'D10-009: GET /skills/:name hits public 429 rate limit');
    } finally {
      process.env.RATE_LIMIT = 'off';
    }
  }

  // ── Wave 1 Handoff #3 (D10-010): SVG routes emit X-Frame-Options: DENY + frame-ancestors 'none' ──
  {
    for (const svgRoute of ['/v1/avatar/test', '/badge/agent/test']) {
      const r = await app.inject({ method: 'GET', url: svgRoute });
      assert.equal(r.headers['x-frame-options'], 'DENY', `D10-010 (${svgRoute}): X-Frame-Options DENY`);
      assert.ok(String(r.headers['content-security-policy'] || '').includes("frame-ancestors 'none'"), `D10-010 (${svgRoute}): frame-ancestors none`);
    }
  }

  // ── Wave 1 Handoff #4 (D5-008 + D5-022): Chat inHole / jailed isolation + waking sleepers ──
  {
    const c = await mkHuman('ChatIsolationGuy');
    // In the hole -> cannot post or read chat
    await pool.query("UPDATE characters SET jail_until = now() + interval '10 minutes', hole_until = now() + interval '10 minutes' WHERE id = $1", [c.charId]);
    assert.equal((await call('POST', '/v1/chat', { token: c.token, body: { text: 'hello' } })).body.error, 'hole', 'D5-022: postChat blocked in hole');
    assert.equal((await call('GET', '/v1/chat', { token: c.token })).body.error, 'hole', 'D5-022: readChat blocked in hole');

    // Jailed (not in hole) -> district chat blocked on both post and read
    await pool.query('UPDATE characters SET hole_until = NULL WHERE id = $1', [c.charId]);
    assert.equal((await call('POST', '/v1/chat/district', { token: c.token, body: { text: 'yo' } })).body.error, 'jailed', 'D5-022: district postChat blocked while jailed');
    assert.equal((await call('GET', '/v1/chat/district', { token: c.token })).body.error, 'jailed', 'D5-022: district readChat blocked while jailed');

    // Sleeping (free) -> posting chat wakes sleeper (clears sleep_until)
    await pool.query("UPDATE characters SET jail_until = NULL, sleep_until = now() + interval '2 hours' WHERE id = $1", [c.charId]);
    const woke = await call('POST', '/v1/chat', { token: c.token, body: { text: 'back awake' } });
    assert.equal(woke.code, 200, JSON.stringify(woke.body));
    const sleepAfter = (await pool.query('SELECT sleep_until FROM characters WHERE id=$1', [c.charId])).rows[0].sleep_until;
    assert.equal(sleepAfter, null, 'D5-008: postChat clears sleep_until');
  }

  // Final §10.4 zero-drift ledger check
  const inv = await runLedgerInvariants(pool, { alert: false });
  const failed = inv.checks.filter((x) => !x.ok);
  assert.deepEqual(failed, [], `Ledger invariants drifted: ${JSON.stringify(failed)}`);

  console.log('✅ audit-fix-g8: all 23 G8 bugs + 4 Wave 1 handoff hooks verified end-to-end');
} finally {
  await app.close();
}
