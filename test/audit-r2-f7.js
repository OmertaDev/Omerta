// Round 2 Audit Verification — Fixer F7 (Agent Loop, MCP, Consigliere Gateway, Commands, Auth,
// Realtime, Push, ModTools, Worker, Server & Game Core) + Wave 1 Handoff Integrations + §10.4 Invariants.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import WebSocket from 'ws';
import webpush from 'web-push';

process.env.RATE_LIMIT = 'off';
process.env.SEARCH_MS = '0';
process.env.TRAIN_CD_MS = '0';
process.env.STREET_ACTION_CD_MS = '0';
process.env.MOD_KEY = 'r2-f7-mod-secret';
process.env.PUSH_SKIP_ACTIVE_MIN = '0';
process.env.AGENT_CLOUD_SHIFT_MAX_PER_IP = '2';

const vapid = webpush.generateVAPIDKeys();
process.env.VAPID_PUBLIC_KEY = vapid.publicKey;
process.env.VAPID_PRIVATE_KEY = vapid.privateKey;

const { buildServer } = await import('./server-fixture.js');
const G = await import('../src/game.ts');
const Push = await import('../src/push.ts');
const { buildAgentActionLockHooks } = await import('../src/agent-dispatch.ts');
const { agentTurn } = await import('../src/agentturn.ts');
const { runLedgerInvariants } = await import('../src/invariants.ts');
const { sweepTelemetry } = await import('../src/worker.ts');
const { lpReaderReady } = await import('../src/dexbot.ts');
const { marketV2WorkerConfig } = await import('../src/marketv2worker.ts');
const { SCOPES } = await import('../src/gateway/security.ts');
const { LAW, PACING } = await import('../src/rules.ts');

const app = await buildServer();
const pool = app.pool;
const modH = { 'x-mod-key': process.env.MOD_KEY };

const call = async (method, url, { token, body, headers = {}, remoteAddress } = {}) => {
  const res = await app.inject({
    method,
    url,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    ...(body !== undefined ? { payload: body } : {}),
    ...(remoteAddress ? { remoteAddress } : {}),
  });
  let parsed = {};
  try { parsed = res.json(); } catch { parsed = { raw: res.body }; }
  return { code: res.statusCode, body: parsed, headers: res.headers, raw: res.body };
};

const mk = async (name, { agent = false, cash = 0, bank = 0, lvl = 1 } = {}) => {
  let token;
  if (agent) {
    const secret = crypto.randomBytes(32).toString('base64url');
    const authRes = await call('POST', '/v1/auth/agent', { body: { bootstrapSecret: secret } });
    assert.equal(authRes.code, 200, JSON.stringify(authRes.body));
    token = authRes.body.token;
    await call('POST', '/v1/auth/guest/bootstrap/ack', { token });
  } else {
    const authRes = await call('POST', '/v1/auth/guest');
    assert.equal(authRes.code, 200, JSON.stringify(authRes.body));
    token = authRes.body.token;
  }
  const cr = await call('POST', '/v1/character', { token, body: { name } });
  assert.equal(cr.code, 200, JSON.stringify(cr.body));
  const me = (await call('GET', '/v1/me', { token })).body.character;
  const acctId = (await pool.query('SELECT account_id FROM characters WHERE id=$1', [me.id])).rows[0].account_id;
  if (lvl > 1) {
    const rep = PACING.LEVEL_DIVISOR * (lvl - 1) * (lvl - 1) + 5;
    await pool.query('UPDATE characters SET respect=$2 WHERE id=$1', [me.id, rep]);
  }
  if (cash > 0) {
    await pool.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [me.id, cash]);
    await pool.query(
      "INSERT INTO transactions (id, character_id, account_id, currency, amount, reason) VALUES ($1,$2,$3,'cash',$4,'crime:pick')",
      [crypto.randomUUID(), me.id, acctId, cash],
    );
  }
  if (bank > 0) {
    await pool.query('UPDATE characters SET bank = bank + $2 WHERE id=$1', [me.id, bank]);
    await pool.query(
      "INSERT INTO transactions (id, character_id, account_id, currency, amount, reason) VALUES ($1,$2,$3,'cash',$4,'crime:pick')",
      [crypto.randomUUID(), me.id, acctId, bank],
    );
  }
  return { token, id: me.id, acctId, name };
};

const grantTreasury = async (gangId, amt) => {
  await pool.query('UPDATE gangs SET treasury = treasury + $2 WHERE id=$1', [gangId, amt]);
  await pool.query(
    "INSERT INTO transactions (id, character_id, currency, amount, reason, counterparty) VALUES ($1,NULL,'cash',$2,'territory:income',$3)",
    [crypto.randomUUID(), amt, gangId],
  );
};

const insertBleedOut = async (victim, killer, extraCtx = {}) => {
  await pool.query(
    `INSERT INTO bleed_outs (victim_id, victim_account, killer_id, killer_account, killer_name, ctx, status, started_at, expires_at)
     VALUES ($1,$2,$3,$4,$5,$6,'bleeding',now(),now() + interval '5 minutes')
     ON CONFLICT (victim_id) DO UPDATE SET
       victim_account=EXCLUDED.victim_account, killer_id=EXCLUDED.killer_id, killer_account=EXCLUDED.killer_account,
       killer_name=EXCLUDED.killer_name, ctx=EXCLUDED.ctx, status='bleeding', rescued_by=NULL,
       started_at=now(), expires_at=EXCLUDED.expires_at, resolved_at=NULL`,
    [victim.id, victim.acctId, killer.id, killer.acctId, killer.name, JSON.stringify(extraCtx)],
  );
};

try {
  // ── 1. R2-H5-001: Global NUL-byte guard across public & authenticated routes (zero 500s) ──
  {
    const p = await mk('NulTester');
    const pubChecks = [
      ['GET', '/v1/u/abc%00def', undefined],
      ['GET', '/v1/digest/unsubscribe?a=1%002&t=abc', undefined],
      ['GET', '/v1/digest/confirm?a=1%002&e=a@b.com&t=abc', undefined],
    ];
    for (const [m, u, b] of pubChecks) {
      const r = await call(m, u, { body: b });
      assert.equal(r.code, 400, `R2-H5-001 public ${m} ${u} -> 400, got ${r.code}`);
      assert.equal(r.body.error, 'invalid_input');
    }
    const authChecks = [
      ['POST', '/v1/loans/bad%00id/take', {}],
      ['POST', '/v1/streets/bad%00id/bounty', { amount: 5000 }],
      ['POST', '/v1/bank/deposit', { amount: 100, note: 'x\u0000y' }],
      ['GET', '/v1/people/history/bad%00id', undefined],
    ];
    for (const [m, u, b] of authChecks) {
      const r = await call(m, u, { token: p.token, body: b });
      assert.equal(r.code, 400, `R2-H5-001 auth ${m} ${u} -> 400, got ${r.code}`);
      assert.equal(r.body.error, 'invalid_input');
    }
    console.log('✓ R2-H5-001 (global NUL-byte guard -> 400 invalid_input across public & auth routes)');
  }

  // ── 2. R2-H10-007: CSP_ENFORCE=on auto-enables per-request CSP nonces ──
  {
    const prevEnforce = process.env.CSP_ENFORCE;
    const prevNonce = process.env.CSP_NONCE;
    process.env.CSP_ENFORCE = 'on';
    delete process.env.CSP_NONCE;
    try {
      const res = await app.inject({ method: 'GET', url: '/' });
      assert.equal(res.statusCode, 200);
      const csp = String(res.headers['content-security-policy'] || '');
      const m = /'nonce-([A-Za-z0-9+/=]+)'/.exec(csp);
      assert.ok(m, `R2-H10-007: CSP_ENFORCE=on must auto-emit script nonce, got: ${csp}`);
      assert.ok(res.body.includes(`nonce="${m[1]}"`), 'R2-H10-007: HTML script tags carry matching nonce');
    } finally {
      if (prevEnforce === undefined) delete process.env.CSP_ENFORCE; else process.env.CSP_ENFORCE = prevEnforce;
      if (prevNonce === undefined) delete process.env.CSP_NONCE; else process.env.CSP_NONCE = prevNonce;
    }
    console.log('✓ R2-H10-007 (CSP_ENFORCE=on auto-enables CSP_NONCE)');
  }

  // ── 3. R2-H1-011: Lv50+ crime direct Federal Scrutiny emits indictment notif, telemetry & bus event ──
  {
    const crim = await mk('IndictTest', { lvl: 60, cash: 50_000 });
    await pool.query('UPDATE characters SET muscle=999, cunning=999, speed=999, heat_exposure=$2, indicted_at=NULL WHERE id=$1', [crim.id, LAW.INDICT_AT - 5]);
    let busFired = false;
    const onBus = (ev) => { if (ev?.characterId === crim.id) busFired = true; };
    G.bus.on('agent:indicted', onBus);
    try {
      // Solve diamond challenge and run until success (with 999 stats odds are near 100%)
      let indictedOk = false;
      for (let i = 0; i < 4; i++) {
        await pool.query('UPDATE characters SET nerve=100, jail_until=NULL, hosp_until=NULL, street_action_at=NULL WHERE id=$1', [crim.id]);
        const chal = await call('GET', '/v1/crimes/diamond/challenge?approach=standard', { token: crim.token });
        assert.equal(chal.code, 200, JSON.stringify(chal.body));
        const mg = { token: chal.body.minigame.token, moves: chal.body.minigame.rounds.flat() };
        const res = await call('POST', '/v1/crimes/diamond', { token: crim.token, body: { approach: 'standard', minigame: mg } });
        assert.equal(res.code, 200, JSON.stringify(res.body));
        if (res.body.ok) { indictedOk = true; break; }
      }
      assert.ok(indictedOk, 'R2-H1-011: Lv60 crime succeeded');
      const notifs = (await pool.query("SELECT id FROM notifications WHERE character_id=$1 AND type='indicted'", [crim.id])).rows;
      const tel = (await pool.query("SELECT id FROM telemetry WHERE account_id=$1 AND event='indicted'", [crim.acctId])).rows;
      assert.ok(notifs.length >= 1, 'R2-H1-011: indicted notification emitted after Lv50+ crime');
      assert.ok(tel.length >= 1, 'R2-H1-011: indicted telemetry emitted after Lv50+ crime');
      assert.equal(busFired, true, 'R2-H1-011: agent:indicted bus event emitted after Lv50+ crime');
    } finally {
      G.bus.off('agent:indicted', onBus);
    }
    console.log('✓ R2-H1-011 (Lv50+ crime direct indictment emits notif, telemetry & bus event)');
  }

  // ── 4. R2-H3-004 & R2-H3-008: withTwoCharacters blocks bleeding counterparty, preserves rescue + eligibleRescuers ──
  {
    const victim = await mk('BleedVictim', { lvl: 25, cash: 250_000 });
    const killer = await mk('BleedKiller', { lvl: 25, cash: 50_000 });
    const accomplice = await mk('BleedAccomp', { lvl: 25, cash: 250_000 });
    const ally = await mk('BleedAlly', { lvl: 25, cash: 50_000 });
    const lateJoiner = await mk('BleedLate', { lvl: 25, cash: 50_000, agent: true });

    // Create gang with victim + ally BEFORE bleed
    const g = await call('POST', '/v1/gangs', { token: victim.token, body: { name: 'Bleed Family', tag: 'BLD' } });
    assert.equal(g.code, 200);
    await call('POST', `/v1/gangs/${g.body.gangId}/join`, { token: ally.token });

    // Victim lists starter ammo on exchange
    const listRes = await call('POST', '/v1/exchange/list', { token: victim.token, body: { kind: 'ammo', qty: 5, unitPrice: 100 } });
    assert.equal(listRes.code, 200, JSON.stringify(listRes.body));

    // Put victim into bleed_outs with eligibleRescuers=[ally.id]
    await insertBleedOut(victim, killer, { eligibleRescuers: [ally.id] });

    // Accomplice tries exchange buyout while victim is bleeding -> blocked 400 bleeding
    const exBuy = await call('POST', `/v1/exchange/${listRes.body.listingId}/buy`, { token: accomplice.token });
    assert.equal(exBuy.code, 400);
    assert.equal(exBuy.body.error, 'bleeding', 'R2-H3-004: withTwoCharacters blocks exchange buy on bleeding counterparty');

    // Late joiner manually inserted into gang after bleed snapshot should NOT get rescue action in agentTurn (R2-H3-008)
    await pool.query("INSERT INTO gang_members (gang_id, character_id, role) VALUES ($1,$2,'soldier')", [g.body.gangId, lateJoiner.id]);
    const lateTurn = await call('GET', '/v1/agent/turn', { token: lateJoiner.token });
    assert.equal(lateTurn.code, 200);
    assert.ok(!(lateTurn.body.actions || []).some((a) => a.kind === 'ally_rescue' && a.id === `rescue:${victim.id}`),
      'R2-H3-008: rescueActions excludes late joiner not in eligibleRescuers snapshot');

    // Legitimate ally rescues victim via HTTP POST /v1/streets/:id/rescue -> 200!
    const resc = await call('POST', `/v1/streets/${victim.id}/rescue`, { token: ally.token });
    assert.equal(resc.code, 200, `R2-H3-004: legitimate rescue must succeed: ${JSON.stringify(resc.body)}`);
    console.log('✓ R2-H3-004 & R2-H3-008 (withTwoCharacters counterparty bleed gate, rescue opt-out & eligibleRescuers)');
  }

  // ── 5. R2-H3-011: Direct-pool routes blocked during bleed-out; stopCloudShift & chat allowed; reroll/forge street gate ──
  {
    const ag = await mk('BleedAgent', { agent: true, cash: 50_000 });
    const killer = await mk('BleedAgentKiller');
    await pool.query('UPDATE account_persistent SET mint_credits=1, reroll_credits=1 WHERE account_id=$1', [ag.acctId]);

    // Start cloud shift before bleeding
    const shStart = await call('POST', '/v1/agent/shift', { token: ag.token, body: { enabled: true }, remoteAddress: '198.51.100.1' });
    assert.equal(shStart.code, 200);

    // Enter bleed-out
    await insertBleedOut(ag, killer);

    assert.equal((await call('POST', '/v1/character/mint', { token: ag.token })).body.error, 'bleeding', 'R2-H3-011: mint blocked while bleeding');
    assert.equal((await call('POST', '/v1/character/reroll', { token: ag.token })).body.error, 'bleeding', 'R2-H3-011: reroll blocked while bleeding');
    assert.equal((await call('POST', '/v1/character/forge', { token: ag.token })).body.error, 'bleeding', 'R2-H3-011: forge blocked while bleeding');
    assert.equal((await call('POST', '/v1/bonds/fake-bond/claim', { token: ag.token })).body.error, 'bleeding', 'R2-H3-011: bond claim blocked while bleeding');
    assert.equal((await call('POST', '/v1/identity/mint', { token: ag.token })).body.error, 'bleeding', 'R2-H3-011: identity mint blocked while bleeding');
    assert.equal((await call('POST', '/v1/agent/shift', { token: ag.token, body: { enabled: true }, remoteAddress: '198.51.100.1' })).body.error, 'bleeding', 'R2-H3-011: startCloudShift blocked while bleeding');

    // stopCloudShift and chat MUST remain allowed during bleed-out
    const shStop = await call('POST', '/v1/agent/shift', { token: ag.token, body: { enabled: false } });
    assert.equal(shStop.code, 200, 'R2-H3-011: stopCloudShift allowed while bleeding');
    const chatRes = await call('POST', '/v1/chat', { token: ag.token, body: { text: 'Need a medic!' } });
    assert.equal(chatRes.code, 200, 'R2-H3-011: chat allowed while bleeding');

    // Clear bleed-out, verify reroll/forge respect jailed/safeHoused (R2-H5-007 folded into R2-H3-011)
    await pool.query('DELETE FROM bleed_outs WHERE victim_id=$1', [ag.id]);
    await pool.query("UPDATE characters SET jail_until = now() + interval '10 minutes' WHERE id=$1", [ag.id]);
    assert.equal((await call('POST', '/v1/character/reroll', { token: ag.token })).body.error, 'jailed', 'R2-H3-011: reroll blocked in jail');
    assert.equal((await call('POST', '/v1/character/forge', { token: ag.token })).body.error, 'jailed', 'R2-H3-011: forge blocked in jail');
    await pool.query('UPDATE characters SET jail_until=NULL WHERE id=$1', [ag.id]);
    console.log('✓ R2-H3-011 (bleed-out gate on mint/reroll/forge/bond/identity/startShift; stopShift & chat allowed)');
  }

  // ── 6. R2-H5-011 & R2-H5-015: Diner Coffee & Second Wind safe/witpro + train strict int ──
  {
    const rk = await mk('DinerRookie', { cash: 5000 });
    await pool.query("UPDATE characters SET energy=5, nerve=2, safe_until = now() + interval '10 minutes' WHERE id=$1", [rk.id]);
    assert.equal((await call('POST', '/v1/streets/diner', { token: rk.token })).body.error, 'safe', 'R2-H5-011: diner blocked while safehoused');
    assert.equal((await call('POST', '/v1/streets/second-wind', { token: rk.token })).body.error, 'safe', 'R2-H5-011: second-wind blocked while safehoused');
    await pool.query("UPDATE characters SET safe_until=NULL, witpro_until = now() + interval '10 minutes' WHERE id=$1", [rk.id]);
    assert.equal((await call('POST', '/v1/streets/diner', { token: rk.token })).body.error, 'witpro', 'R2-H5-011: diner blocked while witpro');
    assert.equal((await call('POST', '/v1/streets/second-wind', { token: rk.token })).body.error, 'witpro', 'R2-H5-011: second-wind blocked while witpro');
    await pool.query('UPDATE characters SET witpro_until=NULL, energy=50 WHERE id=$1', [rk.id]);

    for (const badReps of [true, false, [2], 1.5, '', '1.5', {}]) {
      const tr = await call('POST', '/v1/train', { token: rk.token, body: { stat: 'muscle', reps: badReps } });
      assert.equal(tr.code, 400, `R2-H5-015: train rejects ${JSON.stringify(badReps)}`);
      assert.equal(tr.body.error, 'bad_reps');
    }
    const okTr = await call('POST', '/v1/train', { token: rk.token, body: { stat: 'muscle', reps: 2 } });
    assert.equal(okTr.code, 200, JSON.stringify(okTr.body));
    console.log('✓ R2-H5-011 & R2-H5-015 (diner/second-wind safe+witpro gates & train strict int)');
  }

  // ── 7. R2-H3-010 & R2-H7-002: /v1/mod/ban living-corpse cleanup + webhook/push/SSE cut + /v1/agent/events/stream DB check ──
  {
    const boss = await mk('BanBoss', { lvl: 25, cash: 500_000 });
    const underboss = await mk('BanUnderboss', { lvl: 25, cash: 50_000 });
    const crewMate = await mk('BanCrewMate', { lvl: 10, cash: 50_000 });
    const spouse = await mk('BanSpouse', { lvl: 15, cash: 50_000 });

    // Gang Boss + Underboss
    const g = await call('POST', '/v1/gangs', { token: boss.token, body: { name: 'Ban Test Family', tag: 'BNF' } });
    assert.equal(g.code, 200);
    await call('POST', `/v1/gangs/${g.body.gangId}/join`, { token: underboss.token });
    await call('POST', `/v1/gangs/promote/${underboss.id}`, { token: boss.token, body: { role: 'underboss' } });

    // Crew Leader + Mate
    const cr = await call('POST', '/v1/crew', { token: boss.token, body: { name: 'Ban Test Crew' } });
    assert.equal(cr.code, 200, JSON.stringify(cr.body));
    await pool.query('INSERT INTO crew_members (crew_id, account_id, name) VALUES ($1,$2,$3)', [cr.body.id, crewMate.acctId, crewMate.name]);

    // Docks Speakeasy owner
    await pool.query('INSERT INTO speakeasies (district_id, owner_character, name) VALUES ($1,$2,$3)', ['docks', boss.id, 'Banned Joint']);

    // Dynasty Marriage (accepted)
    const [ma, mb] = [boss.acctId, spouse.acctId].sort();
    await pool.query('INSERT INTO dynasty_marriages (account_a, account_b, proposed_by, accepted) VALUES ($1,$2,$3,true)', [ma, mb, boss.acctId]);

    // Webhook, Push sub, Alert channel
    await pool.query(
      "INSERT INTO agent_webhooks (id, account_id, url, secret_hash, signing_secret, topics_json, active) VALUES ($1,$2,'https://hooks.example/a','sh','ss','[\"law.indicted\"]',true)",
      [crypto.randomUUID(), boss.acctId],
    );
    await Push.saveSubscription(pool, boss.acctId, { endpoint: 'https://push.example/ban1', keys: { p256dh: 'p', auth: 'a' } });
    await pool.query(
      "INSERT INTO alert_channels (id, account_id, kind, endpoint, enabled) VALUES ($1,$2,'discord','https://discord.com/api/webhooks/123456789012345678/abcdefghijklmnopqrstuvwxyz123456',true)",
      [crypto.randomUUID(), boss.acctId],
    );

    // Execute ban
    const banRes = await call('POST', '/v1/mod/ban', { headers: modH, body: { accountId: boss.acctId, reason: 'r2-f7-test' } });
    assert.equal(banRes.code, 200, JSON.stringify(banRes.body));

    assert.equal((await pool.query('SELECT alive FROM characters WHERE id=$1', [boss.id])).rows[0].alive, false, 'R2-H3-010: banned char alive=false');
    assert.equal((await pool.query('SELECT role FROM gang_members WHERE gang_id=$1 AND character_id=$2', [g.body.gangId, underboss.id])).rows[0]?.role, 'boss', 'R2-H3-010: underboss succeeded as boss');
    assert.equal((await pool.query('SELECT leader_account FROM crews WHERE id=$1', [cr.body.id])).rows[0]?.leader_account, crewMate.acctId, 'R2-H3-010: crew leader succeeded');
    assert.equal(Number((await pool.query("SELECT COUNT(*) n FROM speakeasies WHERE district_id='docks'")).rows[0].n), 0, 'R2-H3-010: docks speakeasy vacated');
    assert.equal(Number((await pool.query('SELECT COUNT(*) n FROM dynasty_marriages WHERE account_a=$1 OR account_b=$1', [boss.acctId])).rows[0].n), 0, 'R2-H3-010: marriage annulled');
    assert.equal(Number((await pool.query('SELECT COUNT(*) n FROM dynasty_divorces WHERE account_a=$1 OR account_b=$1', [boss.acctId])).rows[0].n), 0, 'R2-H3-010: no divorce penalty tombstone on spouse');
    assert.equal((await pool.query('SELECT active FROM agent_webhooks WHERE account_id=$1', [boss.acctId])).rows[0].active, false, 'R2-H7-002: webhooks deactivated on ban');
    assert.equal(Number((await pool.query('SELECT COUNT(*) n FROM push_subscriptions WHERE account_id=$1', [boss.acctId])).rows[0].n), 0, 'R2-H7-002: push subs removed on ban');
    assert.equal(Number((await pool.query('SELECT COUNT(*) n FROM alert_channels WHERE account_id=$1', [boss.acctId])).rows[0].n), 0, 'R2-H7-002: alert channels removed on ban');

    // Push sweep ignores banned accounts even if manually re-inserted
    await pool.query("INSERT INTO push_subscriptions (id, account_id, endpoint, p256dh, auth) VALUES ($1,$2,'https://push.example/ban2','p','a')", [crypto.randomUUID(), boss.acctId]);
    await pool.query("INSERT INTO notifications (id, character_id, type, payload) VALUES ($1,$2,'whacked','{}')", [crypto.randomUUID(), boss.id]);
    let deliveredToBanned = 0;
    Push.__setDeliver(async () => { deliveredToBanned++; return true; });
    await Push.sweepPush(pool);
    assert.equal(deliveredToBanned, 0, 'R2-H7-002: sweepPush skips banned accounts');

    // /v1/mod/revoke also disables agent_webhooks
    const revUser = await mk('RevokeWebhook', { agent: true });
    await pool.query(
      "INSERT INTO agent_webhooks (id, account_id, url, secret_hash, signing_secret, topics_json, active) VALUES ($1,$2,'https://hooks.example/b','sh','ss','[\"law.indicted\"]',true)",
      [crypto.randomUUID(), revUser.acctId],
    );
    assert.equal((await call('POST', '/v1/mod/revoke', { headers: modH, body: { accountId: revUser.acctId } })).code, 200);
    assert.equal((await pool.query('SELECT active FROM agent_webhooks WHERE account_id=$1', [revUser.acctId])).rows[0].active, false, 'R2-H7-002: mod/revoke disables agent_webhooks');

    console.log('✓ R2-H3-010 & R2-H7-002 (ban cleanup, succession, webhooks/push/alerts revoked, sweepPush filters banned)');
  }

  // ── 8. Live server checks: R2-H7-002 (Consigliere SSE & Agent SSE DB revalidation) + R2-H7-003 (WS solitary/jail filter) ──
  await app.listen({ port: 0, host: '127.0.0.1' });
  const port = app.server.address().port;
  const baseHttp = `http://127.0.0.1:${port}`;
  {
    // 8a. Consigliere Gateway SSE closed immediately on POST /v1/mod/ban
    const gwPlayer = await mk('GwSseBan');
    const conn = await call('POST', '/v1/gateway/connections', {
      token: gwPlayer.token,
      body: { provider: 'custom', label: 'BanSSE', scopes: SCOPES, expiresInSeconds: 3600 },
    });
    assert.equal(conn.code, 200, JSON.stringify(conn.body));
    const gwToken = conn.body.token;
    const subRes = await call('POST', '/v1/gateway/subscriptions', {
      headers: { authorization: `Bearer ${gwToken}` },
      body: { topics: ['world.event.resolved'] },
    });
    assert.equal(subRes.code, 200, JSON.stringify(subRes.body));
    const subId = subRes.body.id;

    const ac = new AbortController();
    const sseResp = await fetch(`${baseHttp}/v1/gateway/events/stream?subscriptionId=${encodeURIComponent(subId)}`, {
      headers: { authorization: `Bearer ${gwToken}` },
      signal: ac.signal,
    });
    assert.equal(sseResp.status, 200);
    const reader = sseResp.body.getReader();
    // Ban player -> Consigliere SSE must end promptly (< 1000ms)
    const banPromise = call('POST', '/v1/mod/ban', { headers: modH, body: { accountId: gwPlayer.acctId } });
    const streamEnded = await Promise.race([
      (async () => {
        try {
          while (true) {
            const { done } = await reader.read();
            if (done) return true;
          }
        } catch { return true; }
      })(),
      new Promise((res) => setTimeout(() => res(false), 1500)),
    ]);
    await banPromise;
    ac.abort();
    assert.equal(streamEnded, true, 'R2-H7-002: Consigliere Gateway SSE closes immediately on /v1/mod/ban');

    // 8b. /v1/agent/events/stream revalidates DB ban & token_version on drain()
    const sseAg = await mk('AgentSseReval', { agent: true });
    const ac2 = new AbortController();
    const agSseResp = await fetch(`${baseHttp}/v1/agent/events/stream?stream=1`, {
      headers: { authorization: `Bearer ${sseAg.token}` },
      signal: ac2.signal,
    });
    assert.equal(agSseResp.status, 200);
    const agReader = agSseResp.body.getReader();
    const dec = new TextDecoder();
    const firstChunk = await agReader.read();
    assert.ok(dec.decode(firstChunk.value).includes(': ready'));
    // Simulate out-of-band DB ban & token_version bump (no localCloseSockets called)
    await pool.query("UPDATE accounts SET status='banned', token_version=token_version+1 WHERE id=$1", [sseAg.acctId]);
    const Syndicate = await import('../src/syndicate.ts');
    await Syndicate.emitAgentWakeup(pool, { accountId: sseAg.acctId, topic: 'law.indicted', payload: { secret: 'PostBanLeak' } }, G.bus);
    let leaked = '';
    const agClosed = await Promise.race([
      (async () => {
        while (true) {
          const { done, value } = await agReader.read();
          if (value) leaked += dec.decode(value);
          if (done) return true;
        }
      })(),
      new Promise((res) => setTimeout(() => res(false), 1500)),
    ]);
    ac2.abort();
    assert.equal(agClosed, true, 'R2-H7-002: /v1/agent/events/stream closes on DB ban/tv bump during drain');
    assert.ok(!leaked.includes('PostBanLeak'), 'R2-H7-002: post-ban event never delivered to /v1/agent/events/stream');

    // 8c. R2-H7-003: WebSocket /v1/ws blocks chat/district/gang in solitary (inHole) and district in jail
    const wsUser = await mk('SolitaryWs', { lvl: 20, cash: 250_000 });
    const wsGang = await call('POST', '/v1/gangs', { token: wsUser.token, body: { name: 'Solitary Gang', tag: 'SOL' } });
    assert.equal(wsGang.code, 200);
    const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/ws`, ['bearer', wsUser.token]);
    const frames = [];
    await new Promise((resolve, reject) => {
      ws.onmessage = (e) => {
        const msg = JSON.parse(String(e.data));
        frames.push(msg);
        if (msg.channel === 'hello') resolve();
      };
      ws.onerror = reject;
      setTimeout(() => reject(new Error('ws hello timeout')), 4000);
    });
    // Put in solitary (jail + hole)
    await pool.query("UPDATE characters SET jail_until=now()+interval '10 minutes', hole_until=now()+interval '10 minutes' WHERE id=$1", [wsUser.id]);
    frames.length = 0;
    G.bus.emit('chat', { type: 'chat', text: 'SOL_CITY_LEAK' });
    G.bus.emit('district:docks', { type: 'district_chat', text: 'SOL_DIST_LEAK' });
    G.bus.emit(`gang:${wsGang.body.gangId}`, { type: 'gang_chat', text: 'SOL_GANG_LEAK' });
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(frames.length, 0, `R2-H7-003: solitary inmate received leaked WS frames: ${JSON.stringify(frames)}`);

    // Clear hole (still jailed) -> district must still be blocked, chat & gang allowed
    await pool.query('UPDATE characters SET hole_until=NULL WHERE id=$1', [wsUser.id]);
    frames.length = 0;
    G.bus.emit('chat', { type: 'chat', text: 'JAIL_CITY_OK' });
    G.bus.emit('district:docks', { type: 'district_chat', text: 'JAIL_DIST_LEAK' });
    G.bus.emit(`gang:${wsGang.body.gangId}`, { type: 'gang_chat', text: 'JAIL_GANG_OK' });
    await new Promise((r) => setTimeout(r, 150));
    assert.ok(frames.some((f) => f.text === 'JAIL_CITY_OK'), 'jailed inmate receives city chat');
    assert.ok(frames.some((f) => f.text === 'JAIL_GANG_OK'), 'jailed inmate receives gang chat');
    assert.ok(!frames.some((f) => f.text === 'JAIL_DIST_LEAK'), 'R2-H7-003: jailed inmate does NOT receive district chat');
    ws.close();
    console.log('✓ R2-H7-002 (Consigliere SSE & Agent SSE live checks) & R2-H7-003 (WS solitary/jail chat blackout)');
  }

  // ── 9. R2-H1-013, R2-H7-004, R2-H7-005, R2-H7-006, R2-H7-009, R2-H7-011: Agent Turn & Act ──
  {
    const apex = await mk('ApexF7', { agent: true, lvl: 60, cash: 30_000_000, bank: 5_000_000 });
    await pool.query("UPDATE characters SET heat_exposure=1100, crew_heist_at=now()+interval '4 hours' WHERE id=$1", [apex.id]);
    const agGang = await call('POST', '/v1/gangs', { token: apex.token, body: { name: 'Apex F7 Fam', tag: 'AF7' } });
    assert.equal(agGang.code, 200);
    await grantTreasury(agGang.body.gangId, 800_000);

    // R2-H1-013: Even with 4h crew_heist_at cooldown, all Wave 10 sinks appear!
    const t1 = await call('GET', '/v1/agent/turn', { token: apex.token });
    assert.equal(t1.code, 200);
    const acts1 = t1.body.actions || [];
    const kinds1 = new Set(acts1.map((a) => a.kind));
    assert.ok(kinds1.has('dynasty_crown'), 'R2-H1-013: dynasty_crown emitted during crewHeistCd');
    assert.ok(kinds1.has('estate_upgrade'), 'R2-H1-013: estate_upgrade emitted during crewHeistCd');
    assert.ok(kinds1.has('law_retainer'), 'R2-H1-013: law_retainer emitted during crewHeistCd');
    assert.ok(kinds1.has('law_bribe'), 'R2-H1-013: law_bribe emitted during crewHeistCd');
    assert.ok(kinds1.has('commission_stipend'), 'R2-H1-013: commission_stipend emitted during crewHeistCd');
    assert.ok(kinds1.has('hotloot_insure'), 'R2-H1-013: hotloot_insure emitted during crewHeistCd');
    // Unique IDs + negative cash EV on law_retainer & law_bribe (R2-H7-005)
    assert.equal(new Set(acts1.map((a) => a.id)).size, acts1.length, 'R2-H7-005: all action IDs unique');
    const bribeAct = acts1.find((a) => a.kind === 'law_bribe');
    const retAct = acts1.find((a) => a.kind === 'law_retainer');
    assert.ok(bribeAct.ev.cash < 0, 'R2-H7-005: law_bribe EV cash is negative cost');
    assert.ok(retAct.ev.cash < 0, 'R2-H7-005: law_retainer EV cash is negative cost');

    // R2-H7-004: Stale turnToken fast-path rejects commission:stipend after out-of-band treasury drop
    const stipAct = acts1.find((a) => a.kind === 'commission_stipend');
    assert.ok(stipAct);
    await grantTreasury(agGang.body.gangId, -250_000);
    const staleRes = await call('POST', '/v1/agent/act', {
      token: apex.token,
      body: { turnId: t1.body.turnId, turnToken: t1.body.turnToken, actionId: stipAct.id },
    });
    assert.equal(staleRes.code, 409, `R2-H7-004: stale turnToken must return 409 stale_turn, got ${staleRes.code}`);
    assert.equal(staleRes.body.error, 'stale_turn');
    assert.equal(Number((await pool.query('SELECT treasury FROM gangs WHERE id=$1', [agGang.body.gangId])).rows[0].treasury), 550000, 'R2-H7-004: treasury not drained');

    // R2-H1-013 precondition: pending war truce suppresses commission_stipend
    await grantTreasury(agGang.body.gangId, 650_000);
    await pool.query(
      "INSERT INTO family_war_ops (war_id, truce_by, truce_bps) VALUES ($1,$2,500) ON CONFLICT (war_id) DO UPDATE SET truce_by=$2, truce_bps=500",
      [`war_${agGang.body.gangId}`, agGang.body.gangId],
    );
    const tTruce = await call('GET', '/v1/agent/turn', { token: apex.token });
    assert.ok(!(tTruce.body.actions || []).some((a) => a.kind === 'commission_stipend'), 'R2-H1-013: pending truce suppresses commission_stipend');
    await pool.query('DELETE FROM family_war_ops WHERE truce_by=$1', [agGang.body.gangId]);

    // R2-H1-013 & R2-H7-005: Indicted agent gets ZERO law_bribe and exactly ONE law:retainer
    await pool.query('UPDATE characters SET heat_exposure=3200, indicted_at=now() WHERE id=$1', [apex.id]);
    const tInd = await call('GET', '/v1/agent/turn', { token: apex.token });
    assert.ok(!(tInd.body.actions || []).some((a) => a.kind === 'law_bribe'), 'R2-H7-005: indicted agent never receives law_bribe');
    assert.equal((tInd.body.actions || []).filter((a) => a.id === 'law:retainer').length, 1, 'R2-H7-005: single law:retainer action');
    await pool.query('UPDATE characters SET indicted_at=NULL, heat_exposure=0 WHERE id=$1', [apex.id]);

    // R2-H1-013: Expired cash auction lot (closes_at <= now()) does NOT emit cash_auction_bid
    const { cashAuctionLotOf } = await import('../src/rules.ts');
    const curSpec = cashAuctionLotOf();
    await pool.query(
      `INSERT INTO cash_auctions (lot_id, cycle_id, perk_id, title, blurb, min_bid, current_bid, status, closes_at)
       VALUES ($1,$2,$3,$4,$5,$6,0,'live',now() - interval '10 seconds')
       ON CONFLICT (lot_id) DO UPDATE SET status='live', closes_at=now() - interval '10 seconds'`,
      [curSpec.lotId, curSpec.cycleId, curSpec.perkId, curSpec.title, curSpec.blurb, curSpec.minBid],
    );
    const tExpLot = await call('GET', '/v1/agent/turn', { token: apex.token });
    assert.ok(!(tExpLot.body.actions || []).some((a) => a.kind === 'cash_auction_bid'), 'R2-H1-013: expired cash_auction lot suppressed');
    await pool.query("UPDATE cash_auctions SET closes_at = now() + interval '1 hour' WHERE lot_id=$1", [curSpec.lotId]);

    // R2-H7-009: Capo Directive dailySpendCap blocks Wave 10 sinks exceeding cap
    const dirRes = await call('POST', '/v1/syndicate/directives', { token: apex.token, body: { dailySpendCap: 10000 } });
    assert.equal(dirRes.code, 200, JSON.stringify(dirRes.body));
    const tCap = await call('GET', '/v1/agent/turn', { token: apex.token });
    const capKinds = new Set((tCap.body.actions || []).map((a) => a.kind));
    assert.ok(!capKinds.has('dynasty_crown'), 'R2-H7-009: dailySpendCap blocks dynasty_crown');
    assert.ok(!capKinds.has('estate_upgrade'), 'R2-H7-009: dailySpendCap blocks estate_upgrade');
    assert.ok(!capKinds.has('cash_auction_bid'), 'R2-H7-009: dailySpendCap blocks cash_auction_bid');
    assert.ok(!capKinds.has('hotloot_insure'), 'R2-H7-009: dailySpendCap blocks hotloot_insure');

    // R2-H7-011: defense:rico:counsel uses wealth-scaled counselFee (not $25k) & respects witpro
    const wealthyRico = await mk('WealthyRico', { agent: true, lvl: 25, cash: 35_000, bank: 9_965_000 });
    await pool.query('UPDATE characters SET heat=90, heat_exposure=1500 WHERE id=$1', [wealthyRico.id]);
    const tRico = await call('GET', '/v1/agent/turn', { token: wealthyRico.token });
    assert.ok(!(tRico.body.actions || []).some((a) => a.id === 'defense:rico:counsel'), 'R2-H7-011: wealthy low-pocket agent does not receive doomed $25k defense:rico:counsel');
    await pool.query("UPDATE characters SET witpro_until = now() + interval '1 hour', cash = cash + 500000 WHERE id=$1", [wealthyRico.id]);
    await pool.query(
      "INSERT INTO transactions (id, character_id, account_id, currency, amount, reason) VALUES ($1,$2,$3,'cash',500000,'crime:pick')",
      [crypto.randomUUID(), wealthyRico.id, wealthyRico.acctId],
    );
    const tWit = await call('GET', '/v1/agent/turn', { token: wealthyRico.token });
    assert.ok(!(tWit.body.actions || []).some((a) => a.id === 'defense:rico:counsel' || a.id === 'concession:refund'), 'R2-H7-011: witpro suppresses defense:rico:counsel & concession:refund');

    // R2-H4-002, R2-H4-003, R2-H4-007, R2-H4-009, R2-H4-010, R2-H4-012: buildAgentActionLockHooks per-call prelocked Sets
    for (const sampleId of [
      'cash_auction:bid:lot1:1000000',
      'flashpoint:coop:lookout',
      'convoy:collect:cv1',
      'loan:bounty:ln1',
      'wg:market:buy:m1',
      'wg:market:tool:buy:t1',
      'hotloot:market:buy:h1',
      'business:collect',
      'territory:collect',
      'syndicate:rounds',
    ]) {
      const h1 = buildAgentActionLockHooks(sampleId);
      const h2 = buildAgentActionLockHooks(sampleId);
      assert.ok(h1?.beforeCharacterLock, `lock hook exists for ${sampleId}`);
      assert.ok(h1?.prelocked instanceof Set, `prelocked Set exposed for ${sampleId}`);
      assert.notEqual(h1.prelocked, h2.prelocked, `per-call fresh prelocked Set for ${sampleId}`);
    }
    console.log('✓ R2-H1-013, R2-H7-004/005/006/009/011 & lock hooks (agent turn, stale_turn, directives, RICO, lock hooks)');
  }

  // ── 10. R2-H7-001 & R2-H7-010: Consigliere law_bribe liquidWealth + 10 state gates ──
  {
    const gwRich = await mk('GwRich', { lvl: 25, cash: 50_000, bank: 9_950_000 });
    await pool.query('UPDATE characters SET heat_exposure=1500, indicted_at=NULL WHERE id=$1', [gwRich.id]);
    const cRes = await call('POST', '/v1/gateway/connections', {
      token: gwRich.token,
      body: { provider: 'custom', label: 'F7Consig', scopes: SCOPES, expiresInSeconds: 3600 },
    });
    assert.equal(cRes.code, 200);
    const gwTok = cRes.body.token;
    const gwCall = (capability, args) => call('POST', '/v1/gateway/call', {
      headers: { authorization: `Bearer ${gwTok}` },
      body: { capability, arguments: args, requestId: crypto.randomUUID() },
    });

    // $50k cash + $9.95M bank -> true bribe cost is $150,000 -> must refuse 409 action_not_available!
    const lowPocketBribe = await gwCall('prepare_transaction', { action: 'law_bribe' });
    assert.equal(lowPocketBribe.code, 409, `R2-H7-001: law_bribe unavailable when pocket cash < wealth-scaled cost: ${JSON.stringify(lowPocketBribe.body)}`);
    assert.equal(lowPocketBribe.body.error, 'action_not_available');

    // Grant $450k cash -> pocket $500k, total $10.45M -> wealth-scaled cost >= $150k, maxSpend covers full cost
    await pool.query('UPDATE characters SET cash = cash + 450000 WHERE id=$1', [gwRich.id]);
    await pool.query(
      "INSERT INTO transactions (id, character_id, account_id, currency, amount, reason) VALUES ($1,$2,$3,'cash',450000,'crime:pick')",
      [crypto.randomUUID(), gwRich.id, gwRich.acctId],
    );
    const okBribe = await gwCall('prepare_transaction', { action: 'law_bribe' });
    assert.equal(okBribe.code, 200, JSON.stringify(okBribe.body));
    assert.equal(okBribe.body.data?.summary?.available, true);
    assert.ok(Number(okBribe.body.data?.summary?.cost) >= 150000, `R2-H7-001: prepared cost includes liquidWealth, got ${JSON.stringify(okBribe.body)}`);
    assert.ok(Number(okBribe.body.data?.summary?.maxSpend) >= Number(okBribe.body.data?.summary?.cost), 'R2-H7-001: maxSpend covers wealth-scaled bribe');

    // R2-H7-010: Hospitalized blocks syndicate_rounds, business_buy, safehouse, trade_buy, law_bribe
    await pool.query("UPDATE characters SET hosp_until = now() + interval '10 minutes' WHERE id=$1", [gwRich.id]);
    assert.equal((await gwCall('prepare_transaction', { action: 'syndicate_rounds' })).code, 409, 'R2-H7-010: hosp blocks syndicate_rounds');
    assert.equal((await gwCall('prepare_transaction', { action: 'business_buy', businessKind: 'laundromat' })).code, 409, 'R2-H7-010: hosp blocks business_buy');
    assert.equal((await gwCall('prepare_transaction', { action: 'safehouse' })).code, 409, 'R2-H7-010: hosp blocks safehouse');
    assert.equal((await gwCall('prepare_transaction', { action: 'law_bribe' })).code, 409, 'R2-H7-010: hosp blocks law_bribe');
    assert.equal((await gwCall('prepare_trade', { side: 'buy', goodId: 'gin', qty: 1 })).code, 409, 'R2-H7-010: hosp blocks trade buy');

    // Safehoused blocks business_buy & trade_buy
    await pool.query("UPDATE characters SET hosp_until=NULL, safe_until = now() + interval '10 minutes' WHERE id=$1", [gwRich.id]);
    assert.equal((await gwCall('prepare_transaction', { action: 'business_buy', businessKind: 'laundromat' })).code, 409, 'R2-H7-010: safe blocks business_buy');
    assert.equal((await gwCall('prepare_trade', { side: 'buy', goodId: 'gin', qty: 1 })).code, 409, 'R2-H7-010: safe blocks trade buy');

    // Witpro blocks safehouse & business_buy
    await pool.query("UPDATE characters SET safe_until=NULL, witpro_until = now() + interval '10 minutes' WHERE id=$1", [gwRich.id]);
    assert.equal((await gwCall('prepare_transaction', { action: 'safehouse' })).code, 409, 'R2-H7-010: witpro blocks safehouse');
    assert.equal((await gwCall('prepare_transaction', { action: 'business_buy', businessKind: 'laundromat' })).code, 409, 'R2-H7-010: witpro blocks business_buy');
    await pool.query('UPDATE characters SET witpro_until=NULL WHERE id=$1', [gwRich.id]);
    console.log('✓ R2-H7-001 & R2-H7-010 (Consigliere law_bribe liquidWealth & 10 state-gate alignments)');
  }

  // ── 11. R2-H4-014 & R2-H7-012: Command Center myx assertStreetActor & buildWorldBoard actorBlocked ──
  {
    const cmdUser = await mk('CmdF7', { lvl: 10, cash: 50_000 });
    const startMyst = await call('POST', '/v1/worldgraph/mysteries/belladonna-demo/start', {
      token: cmdUser.token,
      headers: { 'idempotency-key': crypto.randomUUID() },
      body: {},
    });
    assert.equal(startMyst.code, 200, JSON.stringify(startMyst.body));
    const board1 = await call('GET', '/v1/projections/world', { token: cmdUser.token });
    assert.equal(board1.code, 200);
    const cancelCmd = (board1.body.commands || []).find((c) => c.commandId === 'mystery:cancel:belladonna-demo');
    assert.ok(cancelCmd?.executionIdentity?.executionId, 'pre-jail cancel command signed');

    // Jail user -> replaying pre-jail myx executionId must fail 400 jailed!
    await pool.query("UPDATE characters SET jail_until = now() + interval '10 minutes' WHERE id=$1", [cmdUser.id]);
    const myxRes = await call('POST', '/v1/commands/execute', {
      token: cmdUser.token,
      body: { executionId: cancelCmd.executionIdentity.executionId, confirmed: true },
    });
    assert.equal(myxRes.code, 400, `R2-H4-014: jailed myx must fail 400, got ${myxRes.code}`);
    assert.equal(myxRes.body.error, 'jailed');

    // R2-H7-012: Safehoused & witpro must NOT receive AVAILABLE train/checkin commands in /v1/projections/world
    await pool.query("UPDATE characters SET jail_until=NULL, safe_until = now() + interval '10 minutes' WHERE id=$1", [cmdUser.id]);
    const safeBoard = await call('GET', '/v1/projections/world', { token: cmdUser.token });
    assert.ok(!(safeBoard.body.commands || []).some((c) => c.commandType === 'train' && c.availability === 'AVAILABLE'), 'R2-H7-012: safehoused gets no AVAILABLE train command');
    await pool.query("UPDATE characters SET safe_until=NULL, witpro_until = now() + interval '10 minutes' WHERE id=$1", [cmdUser.id]);
    const witBoard = await call('GET', '/v1/projections/world', { token: cmdUser.token });
    assert.ok(!(witBoard.body.commands || []).some((c) => c.commandType === 'train' && c.availability === 'AVAILABLE'), 'R2-H7-012: witpro gets no AVAILABLE train command');
    await pool.query('UPDATE characters SET witpro_until=NULL WHERE id=$1', [cmdUser.id]);
    console.log('✓ R2-H4-014 & R2-H7-012 (Command Center myx street-actor guard & safe/witpro actorBlocked)');
  }

  // ── 12. R2-H7-008 & R2-H7-016: MCP pick_trait + omerta_act explicit turnId + solveChallenge cache miss ──
  {
    const mcpAg = await mk('McpF7Agent', { agent: true, lvl: 60, cash: 50_000 });
    await pool.query('UPDATE characters SET muscle=999, cunning=999, speed=999, nerve=100 WHERE id=$1', [mcpAg.id]);
    await pool.query(
      "INSERT INTO masteries (character_id, track_id, xp) VALUES ($1,'larceny',999999) ON CONFLICT (character_id, track_id) DO UPDATE SET xp=999999",
      [mcpAg.id],
    );
    const mcpCall = (name, args) => call('POST', '/mcp', {
      token: mcpAg.token,
      body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
    });

    // R2-H7-008: pick_trait via HTTP MCP
    const traitRes = await mcpCall('omerta_skills', { op: 'pick_trait', trackId: 'larceny', traitId: 'virtuoso' });
    assert.equal(traitRes.code, 200, JSON.stringify(traitRes.body));
    const traitPayload = JSON.parse(traitRes.body.result.content[0].text);
    assert.ok(!traitRes.body.result.isError, JSON.stringify(traitPayload));
    assert.equal(traitPayload.body?.trait || traitPayload.trait, 'virtuoso', 'R2-H7-008: MCP pick_trait succeeded');

    // Static verification on STDIO MCP (omerta-mcp/index.js)
    const stdioSrc = fs.readFileSync('omerta-mcp/index.js', 'utf8');
    assert.ok(stdioSrc.includes('trait: args.trait ?? args.traitId'), 'R2-H7-008: omerta-mcp/index.js sends { trait }');

    // R2-H7-016: Explicit turnId + turnToken + solveChallenge:true on cache miss even when city board shifts
    const tDirect = await call('GET', '/v1/agent/turn', { token: mcpAg.token });
    const highCrime = (tDirect.body.actions || []).find((a) => a.kind === 'crime' && a.minigame?.required);
    assert.ok(highCrime, 'Lv60 agent has minigame-required crime in turn');
    // Another player changes city board (e.g., opens retainer) so fresh turnId differs while mcpAg stateFp is unchanged
    const other = await mk('RetainerPoster', { cash: 50_000 });
    await call('POST', '/v1/syndicate/retainers', { token: other.token, body: { duty: 'muscle', reward: 5000, district: 'docks' } });
    // Now call MCP omerta_act WITHOUT prior omerta_turn (cold MCP cache) using explicit turnId + turnToken + solveChallenge:true
    const actMcp = await mcpCall('omerta_act', {
      turnId: tDirect.body.turnId,
      turnToken: tDirect.body.turnToken,
      actionId: highCrime.id,
      solveChallenge: true,
    });
    assert.equal(actMcp.code, 200);
    const actPayload = JSON.parse(actMcp.body.result.content[0].text);
    assert.equal(actPayload.status, 200, `R2-H7-016: explicit turnId + solveChallenge solved minigame on cache miss: ${JSON.stringify(actPayload)}`);
    console.log('✓ R2-H7-008 & R2-H7-016 (MCP pick_trait & omerta_act explicit turnId + solveChallenge on cache miss)');
  }

  // ── 13. R2-H7-013: Cloud Shift per-IP cap enforced on renewal from different IP ──
  {
    const a1 = await mk('ShiftIp1', { agent: true });
    const a2 = await mk('ShiftIp2', { agent: true });
    const a3 = await mk('ShiftIp3', { agent: true });
    assert.equal((await call('POST', '/v1/agent/shift', { token: a1.token, body: { enabled: true }, remoteAddress: '198.51.100.55' })).code, 200);
    assert.equal((await call('POST', '/v1/agent/shift', { token: a2.token, body: { enabled: true }, remoteAddress: '198.51.100.55' })).code, 200);
    // 3rd agent rejected on IP A
    assert.equal((await call('POST', '/v1/agent/shift', { token: a3.token, body: { enabled: true }, remoteAddress: '198.51.100.55' })).body.error, 'cloud_shift_ip_limit');
    // 3rd agent starts on IP B, then tries to renew from IP A -> MUST be rejected!
    assert.equal((await call('POST', '/v1/agent/shift', { token: a3.token, body: { enabled: true }, remoteAddress: '203.0.113.77' })).code, 200);
    const renew = await call('POST', '/v1/agent/shift', { token: a3.token, body: { enabled: true }, remoteAddress: '198.51.100.55' });
    assert.equal(renew.code, 400, 'R2-H7-013: cross-IP renewal hitting capped IP rejected');
    assert.equal(renew.body.error, 'cloud_shift_ip_limit');
    // Same-IP renewal on IP B still succeeds
    assert.equal((await call('POST', '/v1/agent/shift', { token: a3.token, body: { enabled: true }, remoteAddress: '203.0.113.77' })).code, 200);
    console.log('✓ R2-H7-013 (Cloud Shift per-IP cap enforced on cross-IP renewal)');
  }

  // ── 14. R2-H7-014, R2-H7-015 & Wave 1 Handoffs (Push SSRF, Worker Lease/Chunk, MarketV2, DexBot, ModTools) ──
  {
    const pushSrc = fs.readFileSync('src/push.ts', 'utf8');
    assert.ok(pushSrc.includes('createPinnedPushAgent') && pushSrc.includes("redirect: 'error'"), 'R2-H7-014: src/push.ts uses pinned DNS agent and redirect:error');

    const workerSrc = fs.readFileSync('src/worker.ts', 'utf8');
    assert.ok(workerSrc.includes("safe('house ring', () => runHouseAgentRingTurns(pool), { leaseTtlMs: 30_000 })"), 'R2-H7-015: guardedHouseRingTick uses safe/withWorkerJobLease');
    assert.ok(workerSrc.includes('sweepStaleWorldGraphOperations'), 'R2-H3-009: worker wires sweepStaleWorldGraphOperations');
    assert.ok(workerSrc.indexOf('syncDeedTransferEvents(pool') < workerSrc.indexOf('syncDeedRedeemedEvents(pool'), 'R2-H8-005: deed transfers sync before deed redeems');
    const sweptTel = await sweepTelemetry(pool);
    assert.equal(typeof sweptTel, 'number', 'R2-H7-015: chunked sweepTelemetry executes cleanly');

    // R2-H8-004: lpReaderReady disabled on Ink (57073) or Market V2 manifest
    const prevChain = process.env.CHAIN_ID;
    const prevRpc = process.env.CHAIN_RPC_URL;
    const prevPm = process.env.POSITION_MANAGER_ADDRESS;
    const prevSv = process.env.STATE_VIEW_ADDRESS;
    const prevOmr = process.env.OMR_ADDRESS;
    const prevHook = process.env.OMERTA_HOOK_ADDRESS;
    process.env.CHAIN_RPC_URL = 'https://rpc.example';
    process.env.POSITION_MANAGER_ADDRESS = '0x1';
    process.env.STATE_VIEW_ADDRESS = '0x2';
    process.env.OMR_ADDRESS = '0x3';
    process.env.OMERTA_HOOK_ADDRESS = '0x4';
    process.env.CHAIN_ID = '57073';
    assert.equal(lpReaderReady(), false, 'R2-H8-004: lpReaderReady disabled on Ink 57073');
    if (prevChain === undefined) delete process.env.CHAIN_ID; else process.env.CHAIN_ID = prevChain;
    if (prevRpc === undefined) delete process.env.CHAIN_RPC_URL; else process.env.CHAIN_RPC_URL = prevRpc;
    if (prevPm === undefined) delete process.env.POSITION_MANAGER_ADDRESS; else process.env.POSITION_MANAGER_ADDRESS = prevPm;
    if (prevSv === undefined) delete process.env.STATE_VIEW_ADDRESS; else process.env.STATE_VIEW_ADDRESS = prevSv;
    if (prevOmr === undefined) delete process.env.OMR_ADDRESS; else process.env.OMR_ADDRESS = prevOmr;
    if (prevHook === undefined) delete process.env.OMERTA_HOOK_ADDRESS; else process.env.OMERTA_HOOK_ADDRESS = prevHook;

    // R2-H8-011: modtools checkpoint rejects boolean/null/blank baselineDrift
    for (const badDrift of [true, false, null, undefined, '']) {
      const cpRes = await call('POST', '/v1/mod/invariants/checkpoint', {
        headers: modH,
        body: { name: 'car conservation', reason: 'audit test reason', baselineDrift: badDrift },
      });
      assert.equal(cpRes.code, 400, `R2-H8-011: checkpoint rejects baselineDrift=${JSON.stringify(badDrift)}`);
    }
    assert.equal(typeof marketV2WorkerConfig, 'function', 'R2-H8-003: marketV2WorkerConfig exported');
    console.log('✓ R2-H7-014, R2-H7-015 & Wave 1 handoffs (push SSRF, worker lease/chunk/order, dexbot, modtools)');
  }

  // ── 15. §10.4 Zero-Drift Ledger Invariants ──
  {
    const inv = await runLedgerInvariants(pool);
    assert.equal(inv.ok, true, `§10.4 ledger invariants failed: ${JSON.stringify(inv.checks.filter((c) => !c.ok))}`);
    console.log('✓ §10.4 zero-drift ledger invariants hold');
  }

  console.log('ALL audit-r2-f7 checks passed!');
} finally {
  await app.close();
}
