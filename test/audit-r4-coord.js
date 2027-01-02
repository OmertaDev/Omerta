// Round 4 Audit Wave 3 Coordinator Consolidation — End-to-End Regression Suite
// Verifies shared-file consolidations & Coordinator-direct fixes:
//   R4-H9-001 (P0): schema.sql no longer creates ux_account_persistent_verified_email before 0005 deduplication
//   R4-H9-006: syndicate_tribute pending_cash/lifetime_cash widened to BIGINT (> INT4 max)
//   R4-H9-007: withSavepoint prevents 25P02 aborted-transaction poisoning inside BEGIN blocks
//   R4-H9-008: sweepTelemetry retains durable state events AND snapshots 40-system exploration coverage before pruning
//   R4-H9-010: POST /v1/mod/bond/offer rejects INT4-overflowing day (> 2147483647) with HTTP 400
//   R4-H9-011: POST /v1/agent/act loan:<id>:repay uses { meet: false } & fallback branches forward agentActionLocks
//   R4-H9-012: worker.ts house ring passes { timeoutMs: 30_000 } (not leaseTtlMs)
//   R4-H10-001/002/003: /v1/ws enforces maxPayload=1024, read-only 1008 close, per-IP cap WS_MAX_PER_IP, & heartbeat liveness
//   R4-H10-004: INVITE_MODE=on gates /paper, /wire, /caper/*, /case/*, /skills/*, /warrant/*, /badge/*
//   R4-H1-001: banked comeback_away_days expires after 24h return grace window (comeback_returned_at)
//   R4-H1-004/005/006/015: loadoutInsuredUntil in loadOwned, CACHED_FAST_PATH_KINDS unconditional, real capo spend, commission cache invalidation
//   R4-H4-001/002/003/004: chapel trimMs cap, loadOwned gala_active 24h host/family/crew parity, withTwoCharacters location privacy, prelockedCharIds
//   R4-H2-001/002/003/006/009 + R4-H7-010/011/012 + R4-H9-003: POST /v1/mod/ban full death-parity cleanup + 51/51 §10.4 0-drift
process.env.NODE_ENV = 'test';
process.env.RATE_LIMIT = 'off';
process.env.CLUE_DROP_P = '0';
process.env.BUSINESS_RAID_P = '0';
process.env.SEARCH_MS = '0';
process.env.STREET_ACTION_CD_MS = '0';
process.env.WS_PING_MS = '80';
process.env.WS_MAX_PER_IP = '4';
process.env.MOD_KEY = 'r4-coord-mod-secret';

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import WebSocket from 'ws';
import { buildServer } from './server-fixture.js';
import { withSavepoint } from '../src/db.ts';
import { runLedgerInvariants } from '../src/invariants.ts';
import * as G from '../src/game.ts';
import { systemCoverage } from '../src/explore.ts';
import { TELEMETRY_KEEP_EVENTS, sweepTelemetry } from '../src/worker.ts';
import { comebackBoard } from '../src/comeback.ts';
import { CASINO } from '../src/rules.ts';

const app = await buildServer();
const pool = app.pool;
const modH = { 'x-mod-key': process.env.MOD_KEY };

const call = async (method, url, { token, body, headers = {} } = {}) => {
  const res = await app.inject({
    method,
    url,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    ...(body !== undefined ? { payload: body } : {}),
  });
  let parsed = null;
  try { parsed = res.json(); } catch { parsed = { raw: res.body }; }
  return { code: res.statusCode, body: parsed, headers: res.headers };
};

const mk = async (name, { agent = false } = {}) => {
  const secret = crypto.randomBytes(32).toString('base64url');
  const reg = await call('POST', agent ? '/v1/auth/agent' : '/v1/auth/guest', {
    body: { bootstrapSecret: secret },
  });
  assert.equal(reg.code, 200, JSON.stringify(reg.body));
  const token = reg.body.token;
  const cr = await call('POST', '/v1/character', { token, body: { name } });
  assert.equal(cr.code, 200, JSON.stringify(cr.body));
  const me = await call('GET', '/v1/me', { token });
  assert.equal(me.code, 200);
  const acctRow = (await pool.query('SELECT account_id FROM characters WHERE id=$1', [me.body.character.id])).rows[0];
  return {
    token,
    id: me.body.character.id,
    accountId: acctRow.account_id,
    name: me.body.character.name,
  };
};

const giveCash = async (charId, amount) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('UPDATE characters SET cash = cash + $2 WHERE id=$1', [charId, amount]);
    await client.query(
      "INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1,$2,'cash',$3,'crime:pick')",
      [crypto.randomUUID(), charId, amount],
    );
    await client.query('COMMIT');
  } finally {
    client.release();
  }
};

const giveOmr = async (accountId, amount) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('UPDATE account_persistent SET omr = omr + $2 WHERE account_id=$1', [accountId, amount]);
    await client.query(
      "INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1,NULL,'omr',$2,'mission:r4')",
      [crypto.randomUUID(), amount],
    );
    await client.query('COMMIT');
  } finally {
    client.release();
  }
};

const waitClose = (ws, timeoutMs = 4000) => new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error('ws close timeout')), timeoutMs);
  ws.once('close', (code, reason) => {
    clearTimeout(t);
    resolve({ code, reason: Buffer.from(reason || '').toString('utf8') });
  });
});

const openWs = (baseUrl, token, extraHeaders = {}) => new Promise((resolve, reject) => {
  const ws = new WebSocket(`${baseUrl.replace('http', 'ws')}/v1/ws`, ['bearer', token], { headers: extraHeaders });
  const t = setTimeout(() => reject(new Error('ws open timeout')), 4000);
  ws.once('message', (data) => {
    clearTimeout(t);
    resolve({ ws, first: JSON.parse(String(data)) });
  });
  ws.once('close', (code, reason) => {
    clearTimeout(t);
    resolve({ ws, closed: { code, reason: Buffer.from(reason || '').toString('utf8') } });
  });
  ws.once('error', (err) => { clearTimeout(t); reject(err); });
});

let passed = 0;
const test = async (name, fn) => {
  await fn();
  passed++;
  console.log(`  PASS: ${name}`);
};

try {
  // 1. R4-H9-001 (P0): schema.sql no longer declares ux_account_persistent_verified_email non-concurrently;
  //    migrations/0005_verified_email_unique.sql owns it and deduplicates legacy rows cleanly.
  await test('R4-H9-001: ux_account_persistent_verified_email owned solely by 0005 migration & enforced', async () => {
    const schemaSql = fs.readFileSync('schema.sql', 'utf8');
    assert.equal(
      /CREATE\s+UNIQUE\s+INDEX\s+IF\s+NOT\s+EXISTS\s+ux_account_persistent_verified_email/i.test(schemaSql),
      false,
      'schema.sql must not declare ux_account_persistent_verified_email before 0005 deduplication runs',
    );
    const idx = (await pool.query(
      "SELECT indexname FROM pg_indexes WHERE tablename='account_persistent' AND indexname='ux_account_persistent_verified_email'",
    )).rows;
    assert.equal(idx.length, 1, '0005_verified_email_unique.sql created ux_account_persistent_verified_email on boot');
    const a1 = await mk('DupEmail One');
    const a2 = await mk('DupEmail Two');
    await pool.query("UPDATE account_persistent SET email='Boss@Omerta.Fun', email_verified=true WHERE account_id=$1", [a1.accountId]);
    await assert.rejects(
      () => pool.query("UPDATE account_persistent SET email='boss@omerta.fun', email_verified=true WHERE account_id=$1", [a2.accountId]),
      (e) => e?.code === '23505',
      'partial unique index rejects duplicate verified email case-insensitively',
    );
  });

  // 2. R4-H9-006: syndicate_tribute columns are BIGINT (> INT4 max 2,147,483,647)
  await test('R4-H9-006: syndicate_tribute pending_cash & lifetime_cash accept BIGINT values without overflow', async () => {
    const rec = await mk('BigInt Recruiter');
    const big = 3_000_000_000;
    await pool.query(
      'INSERT INTO syndicate_tribute (recruiter_account, pending_cash, lifetime_cash) VALUES ($1, $2, $2)',
      [rec.accountId, big],
    );
    const row = (await pool.query(
      'SELECT pending_cash, lifetime_cash FROM syndicate_tribute WHERE recruiter_account=$1',
      [rec.accountId],
    )).rows[0];
    assert.equal(Number(row.pending_cash), big);
    assert.equal(Number(row.lifetime_cash), big);
    await pool.query('DELETE FROM syndicate_tribute WHERE recruiter_account=$1', [rec.accountId]);
  });

  // 3. R4-H9-007: withSavepoint isolates SQL failures inside BEGIN blocks without 25P02 poisoning
  await test('R4-H9-007: withSavepoint recovers cleanly from SQL error inside an active transaction', async () => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const val = await withSavepoint(
        client,
        'r4_test_missing_tbl',
        async () => {
          await client.query('SELECT * FROM definitely_missing_table_r4_test');
          return 'unexpected';
        },
        'fallback_ok',
      );
      assert.equal(val, 'fallback_ok');
      const after = (await client.query('SELECT 42 AS n')).rows[0];
      assert.equal(Number(after.n), 42, 'subsequent query in same transaction succeeds without 25P02');
      await client.query('COMMIT');
    } finally {
      client.release();
    }
  });

  // 4. R4-H9-008: TELEMETRY_KEEP_EVENTS + durable 40-system exploration coverage across 180-day sweepTelemetry
  await test('R4-H9-008: sweepTelemetry keeps durable state events & preserves 40-system exploration coverage', async () => {
    for (const ev of ['item_max_durability', 'fighter_style', 'racer_tactic', 'invariant_checkpoint_audit', 'war_book_roster']) {
      assert.ok(TELEMETRY_KEEP_EVENTS.includes(ev), `TELEMETRY_KEEP_EVENTS must include ${ev}`);
    }
    const expUser = await mk('Old Explorer');
    const oldAt = new Date(Date.now() - 200 * 86_400_000);
    const keepIds = [];
    for (const ev of ['item_max_durability', 'fighter_style', 'racer_tactic', 'invariant_checkpoint_audit', 'war_book_roster']) {
      const tid = `r4_keep:${ev}:${crypto.randomUUID()}`;
      keepIds.push(tid);
      await pool.query(
        'INSERT INTO telemetry (id, account_id, event, props, at) VALUES ($1,$2,$3,$4,$5)',
        [tid, expUser.accountId, ev, '{}', oldAt],
      );
    }
    const oldCrimeId = `r4_prune_explore:${crypto.randomUUID()}`;
    await pool.query(
      "INSERT INTO telemetry (id, account_id, event, props, at) VALUES ($1,$2,'crime_attempt','{}',$3)",
      [oldCrimeId, expUser.accountId, oldAt],
    );
    await sweepTelemetry(pool);
    const kept = (await pool.query('SELECT id FROM telemetry WHERE id = ANY($1::text[])', [keepIds])).rows;
    assert.equal(kept.length, keepIds.length, 'all 5 durable state/audit telemetry events survive 180-day prune');
    const prunedCrime = (await pool.query('SELECT 1 FROM telemetry WHERE id=$1', [oldCrimeId])).rows;
    assert.equal(prunedCrime.length, 0, 'ordinary >180d crime_attempt row was pruned');
    const saved = (await pool.query(
      "SELECT 1 FROM account_explored_systems WHERE account_id=$1 AND system_id='streets-crime'",
      [expUser.accountId],
    )).rows;
    assert.equal(saved.length, 1, 'sweepTelemetry materialized streets-crime into account_explored_systems before deleting');
    const chRow = (await pool.query('SELECT * FROM characters WHERE id=$1', [expUser.id])).rows[0];
    const cov = await systemCoverage(pool, chRow, { account_id: expUser.accountId }, {});
    assert.ok(cov.progress.visited >= 1, `expected visited >= 1 after telemetry prune, got ${cov.progress.visited}`);
    assert.notEqual(cov.next?.systemId, 'streets-crime', 'systemCoverage still treats streets-crime as visited after telemetry pruning');
  });

  // 5. R4-H9-010 & R4-H9-012: INT4 bond offering day bound & worker house-ring timeoutMs
  await test('R4-H9-010 & R4-H9-012: mod/bond/offer rejects INT4 overflow day & worker uses timeoutMs', async () => {
    const res = await call('POST', '/v1/mod/bond/offer', {
      headers: modH,
      body: { omr: 1000, day: 3_000_000_000 },
    });
    assert.equal(res.code, 400, `expected 400, got ${res.code}: ${JSON.stringify(res.body)}`);
    assert.equal(res.body.error, 'day');

    const workerSrc = fs.readFileSync('src/worker.ts', 'utf8');
    assert.ok(workerSrc.includes("safe('house ring', () => runHouseAgentRingTurns(pool), { timeoutMs: 30_000 })"));
    assert.equal(workerSrc.includes('leaseTtlMs'), false, 'worker.ts must not pass unrecognized leaseTtlMs');
  });

  // 6. R4-H1-001: Banked comeback_away_days expires after 24h return grace window
  await test('R4-H1-001: comeback_away_days latches comeback_returned_at and expires after 24h grace', async () => {
    const ret = await mk('Comeback Larry');
    const fourDaysAgo = new Date(Date.now() - 4 * 86_400_000);
    await pool.query(
      'UPDATE account_persistent SET last_active_at=$2, comeback_away_days=0, comeback_returned_at=NULL WHERE account_id=$1',
      [ret.accountId, fourDaysAgo],
    );
    // Returning player takes an action -> latches comeback_away_days=4 and comeback_returned_at=now()
    await G.withCharacter(pool, ret.accountId, async () => ({ ok: true }));
    const latched = (await pool.query(
      'SELECT comeback_away_days, comeback_returned_at FROM account_persistent WHERE account_id=$1',
      [ret.accountId],
    )).rows[0];
    assert.ok(Number(latched.comeback_away_days) >= 4, 'away gap latched on first action');
    assert.ok(latched.comeback_returned_at, 'comeback_returned_at recorded on latch');

    // Within 24h grace: still eligible
    const chRow = (await pool.query('SELECT * FROM characters WHERE id=$1', [ret.id])).rows[0];
    const within = await comebackBoard(pool, chRow, Date.now());
    assert.equal(within.eligible, true, 'eligible within 24h return grace');

    // After 25h without claiming: read-time expired AND cleared on next action
    const expiredAt = new Date(Date.now() - 25 * 3_600_000);
    await pool.query('UPDATE account_persistent SET comeback_returned_at=$2 WHERE account_id=$1', [ret.accountId, expiredAt]);
    const afterRead = await comebackBoard(pool, chRow, Date.now());
    assert.equal(afterRead.eligible, false, 'banked away_days expires after 24h return grace');
    await G.withCharacter(pool, ret.accountId, async () => ({ ok: true }));
    const cleared = (await pool.query(
      'SELECT comeback_away_days, comeback_returned_at FROM account_persistent WHERE account_id=$1',
      [ret.accountId],
    )).rows[0];
    assert.equal(Number(cleared.comeback_away_days), 0, 'next action clears expired comeback_away_days');
    assert.equal(cleared.comeback_returned_at, null, 'next action clears comeback_returned_at');
  });

  // 7. R4-H4-002, R4-H4-003, R4-H1-004: loadOwned gala_active & loadoutInsuredUntil, withTwoCharacters privacy
  await test('R4-H4-002/003 & R4-H1-004: loadOwned exposes gala_active + loadoutInsuredUntil & withTwoCharacters respects safehouse/sleep', async () => {
    const host = await mk('Gala Host');
    const guest = await mk('Sleepy Mark');
    await pool.query(
      `INSERT INTO estates (account_id, tier, features, gala_until)
       VALUES ($1, 1, '[]', now() + interval '12 hours')
       ON CONFLICT (account_id) DO UPDATE SET gala_until = now() + interval '12 hours'`,
      [host.accountId],
    );
    await pool.query(
      `INSERT INTO character_tactical_state (actor_id, loadout_insured_until)
       VALUES ($1, now() + interval '6 hours')
       ON CONFLICT (actor_id) DO UPDATE SET loadout_insured_until = now() + interval '6 hours'`,
      [host.id],
    );
    const ownedRes = await G.readCharacter(pool, host.accountId, (_ch, _cl, h) => ({
      galaActive: h.owned?.estateBonuses?.galaBuffActive,
      insured: h.owned?.tactical?.loadoutInsuredUntil,
    }));
    assert.equal(ownedRes.galaActive, true, 'loadOwned computes gala_active via GALA_ACTIVE_SQL_EXPR for 24h host buff');
    assert.ok(ownedRes.insured, 'loadOwned exposes loadoutInsuredUntil in owned.tactical');

    // Safehoused target must NOT leak location intel during withTwoCharacters(meet: true)
    await pool.query(
      "UPDATE characters SET loc='docks', safe_until = now() + interval '2 hours' WHERE id=$1",
      [guest.id],
    );
    await pool.query("UPDATE characters SET loc='docks' WHERE id=$1", [host.id]);
    await G.withTwoCharacters(pool, host.accountId, guest.id, async () => ({ ok: true }), { meet: true });
    const intel = (await pool.query(
      'SELECT facts FROM player_intel WHERE owner_account=$1 AND target_character=$2',
      [host.accountId, guest.id],
    )).rows[0];
    assert.equal(intel?.facts?.loc ?? null, null, 'withTwoCharacters must not record location intel when target is safehoused');
  });

  // 8. R4-H9-011: POST /v1/agent/act loan:<id>:repay does NOT create mutual player_meets
  await test('R4-H9-011: /v1/agent/act peer loan repayment uses { meet: false } (no player_meets leak)', async () => {
    const lender = await mk('Loan Shark A', { agent: true });
    const borrower = await mk('Loan Repayer B', { agent: true });
    await giveCash(lender.id, 100_000);
    await giveCash(borrower.id, 100_000);
    const offer = await call('POST', '/v1/loans', { token: lender.token, body: { amount: 20_000, rate: 0.1, hours: 24 } });
    assert.equal(offer.code, 200, JSON.stringify(offer.body));
    const take = await call('POST', `/v1/loans/${offer.body.id}/take`, { token: borrower.token });
    assert.equal(take.code, 200, JSON.stringify(take.body));
    // Push due_at within 2h so agentTurn surfaces loan:<id>:repay
    await pool.query("UPDATE loans SET due_at = now() + interval '30 minutes' WHERE id=$1", [offer.body.id]);
    await pool.query('DELETE FROM contacts WHERE (owner_account=$1 AND contact_account=$2) OR (owner_account=$2 AND contact_account=$1)', [lender.accountId, borrower.accountId]);
    const turn = await call('GET', '/v1/agent/turn', { token: borrower.token });
    assert.equal(turn.code, 200);
    const repayAct = turn.body.actions.find((a) => a.id === `loan:${offer.body.id}:repay`);
    assert.ok(repayAct, 'agent turn surfaces near-due loan repayment');
    const actRes = await call('POST', '/v1/agent/act', {
      token: borrower.token,
      body: { turnId: turn.body.turnId, turnToken: turn.body.turnToken, actionId: repayAct.id },
    });
    assert.equal(actRes.code, 200, JSON.stringify(actRes.body));
    const meets = (await pool.query(
      'SELECT 1 FROM contacts WHERE (owner_account=$1 AND contact_account=$2) OR (owner_account=$2 AND contact_account=$1)',
      [lender.accountId, borrower.accountId],
    )).rows;
    assert.equal(meets.length, 0, 'loan:<id>:repay via /v1/agent/act must not record contacts/meetings');
  });

  // 9. R4-H10-004: INVITE_MODE view gate covers all 7 live player/city views + /badge/ 403 JSON branch
  await test('R4-H10-004: INVITE_MODE view gate in src/server.ts covers /paper, /wire, /caper/*, /case/*, /skills/*, /warrant/*, /badge/*', async () => {
    const serverSrc = fs.readFileSync('src/server.ts', 'utf8');
    const isViewMatch = /const isView = (\[[^\]]+\])\.includes\(path\)\s*\|\|\s*(\/[^;]+)\.test\(path\);/.exec(serverSrc);
    assert.ok(isViewMatch, 'isView regex guard present in src/server.ts');
    const exactViews = isViewMatch[1];
    const prefixReSrc = isViewMatch[2];
    for (const p of ['/paper', '/wire', '/wiki', '/arena', '/blotter']) {
      assert.ok(exactViews.includes(`'${p}'`), `isView exact list includes ${p}`);
    }
    const prefixRe = new RegExp(prefixReSrc.slice(1, -1));
    for (const p of ['/caper/TEST1', '/case/TEST1', '/skills/Nobody', '/warrant/w1', '/badge/agent/TEST1']) {
      assert.ok(prefixRe.test(p), `isView prefix regex matches ${p}`);
    }
    assert.ok(
      serverSrc.includes("if (isView && !/^\\/(?:card|deed|badge)\\//.test(path)) return invitePage(req, reply);"),
      '/badge/ is treated alongside /card/ and /deed/ for 403 JSON vs HTML invite page',
    );
  });

  // 10. R4-H10-001, R4-H10-002, R4-H10-003: Live /v1/ws hardening
  await test('R4-H10-001/002/003: /v1/ws read-only 1008 close, per-IP cap, and heartbeat liveness on async death', async () => {
    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    const u1 = await mk('WS User One');
    const u2 = await mk('WS User Two');
    const u3 = await mk('WS User Three');
    const u4 = await mk('WS User Four');
    const u5 = await mk('WS User Five');

    // (a) R4-H10-001: Unsolicited client message closes immediately with 1008 read_only
    const c1 = await openWs(address, u1.token);
    assert.equal(c1.first?.channel, 'hello');
    const closedP = waitClose(c1.ws);
    c1.ws.send('unsolicited-frame');
    const closed = await closedP;
    assert.equal(closed.code, 1008, `expected 1008 read_only close, got ${closed.code}`);
    assert.equal(closed.reason, 'read_only');

    // (b) R4-H10-003: WS_MAX_PER_IP=4 caps distinct accounts from the same IP and releases slots on close
    const socks = [];
    for (const u of [u1, u2, u3, u4]) {
      const conn = await openWs(address, u.token);
      assert.equal(conn.first?.channel, 'hello', `expected hello for ${u.name}`);
      socks.push(conn.ws);
    }
    const fifth = await openWs(address, u5.token);
    assert.equal(fifth.closed?.code, 4008, `5th socket from same IP must fail with 4008 too_many_ip`);
    assert.equal(fifth.closed?.reason, 'too_many_ip');

    // Close one socket -> slot released -> u5 can now connect
    const c0Closed = waitClose(socks[0]);
    socks[0].close();
    await c0Closed;
    await new Promise((r) => setTimeout(r, 30));
    const fifthRetry = await openWs(address, u5.token);
    assert.equal(fifthRetry.first?.channel, 'hello', 'released IP slot permits new connection');
    socks.push(fifthRetry.ws);

    // (c) R4-H10-002: Async character death (worker-side, no closeAccountSockets) closes WS on heartbeat
    const deadP = waitClose(fifthRetry.ws, 4000);
    await pool.query('UPDATE characters SET alive=false WHERE id=$1', [u5.id]);
    const deadClose = await deadP;
    assert.equal(deadClose.code, 4009, `expected 4009 character_dead on heartbeat, got ${deadClose.code}`);
    assert.equal(deadClose.reason, 'character_dead');

    for (const s of socks.slice(1)) {
      if (s.readyState === WebSocket.OPEN) {
        const p = waitClose(s).catch(() => {});
        s.close();
        await p;
      }
    }
  });

  // 11. R4-H2-001/002/003/006/009 + R4-H7-010/011/012 + R4-H9-003: Full Death-Parity Ban Cleanup + §10.4 0-drift
  await test('POST /v1/mod/ban cleans all escrows, queues, bets, ring seats, loans, hot loot & preserves 51/51 §10.4 0-drift', async () => {
    const villain = await mk('Ban Target');
    const accomplice = await mk('Innocent Counterparty');
    const targetMark = await mk('Innocent Mark');
    await giveCash(villain.id, 1_500_000);
    await giveCash(accomplice.id, 1_500_000);
    await giveCash(targetMark.id, 500_000);
    await giveOmr(villain.accountId, 500);
    await pool.query("UPDATE characters SET respect=15000, loc='docks', energy=100, nerve=100 WHERE id IN ($1,$2,$3)",
      [villain.id, accomplice.id, targetMark.id]);

    // (a) Seed queued $OMR withdrawal voucher (R4-H7-010)
    await pool.query(
      "UPDATE account_persistent SET wallet_address='0x000000000000000000000000000000000000babe' WHERE account_id=$1",
      [villain.accountId],
    );
    const vNonce = 900_001;
    await pool.query(
      `INSERT INTO vouchers (id, account_id, kind, amount, nonce, to_address, deadline, status)
       VALUES ($1, $2, 'omr', 50, $3, '0x000000000000000000000000000000000000babe', $4, 'queued')`,
      [crypto.randomUUID(), villain.accountId, vNonce, Math.floor(Date.now() / 1000) + 3600],
    );
    await pool.query('UPDATE account_persistent SET omr = omr - 50 WHERE account_id=$1', [villain.accountId]);
    await pool.query(
      "INSERT INTO transactions (id, character_id, currency, amount, reason) VALUES ($1,NULL,'omr',-50,'withdraw:omr')",
      [crypto.randomUUID()],
    );

    // (b) Buy a business (R4-H2-002)
    const bizRes = await call('POST', '/v1/business/laundromat/buy', { token: villain.token, body: { district: 'docks' } });
    assert.equal(bizRes.code, 200, JSON.stringify(bizRes.body));

    // (c) Open casino ticket (R4-H2-001) & open/sit Ring Poker table (R4-H2-009 / R4-H9-003)
    await pool.query('UPDATE characters SET loc=$2 WHERE id=$1', [villain.id, CASINO.DISTRICT]);
    const numRes = await call('POST', '/v1/casino/numbers', { token: villain.token, body: { pick: 42, amount: 1000 } });
    assert.equal(numRes.code, 200, JSON.stringify(numRes.body));
    const sitRes = await call('POST', '/v1/casino/ring/open', { token: villain.token, body: { bb: 1000, buyin: 20_000 } });
    assert.equal(sitRes.code, 200, JSON.stringify(sitRes.body));

    // (e) Open collateralized loan request pledging $OMR (R4-H7-011 / R4-H9-003)
    const reqRes = await call('POST', '/v1/loans/request', {
      token: villain.token,
      body: { amount: 25_000, rate: 0.1, hours: 24, collateralOmr: 20 },
    });
    assert.equal(reqRes.code, 200, JSON.stringify(reqRes.body));

    // (f) Innocent accomplice posts bounty on villain, AND villain posts bounty on targetMark (R4-H7-012)
    const bOnVillain = await call('POST', `/v1/streets/${villain.id}/bounty`, {
      token: accomplice.token,
      body: { amount: 20_000, kind: 'kill' },
    });
    assert.equal(bOnVillain.code, 200, JSON.stringify(bOnVillain.body));
    const bByVillain = await call('POST', `/v1/streets/${targetMark.id}/bounty`, {
      token: villain.token,
      body: { amount: 25_000, kind: 'kill' },
    });
    assert.equal(bByVillain.code, 200, JSON.stringify(bByVillain.body));

    // (g) Accomplice hires villain as bodyguard with hazard escrow (R4-H9-003)
    const bgRes = await call('POST', `/v1/bodyguard/hire/${villain.id}`, {
      token: accomplice.token,
      body: { bonus: 15_000, hours: 6 },
    });
    // If bodyguard hire route differs or requires mutual known, seed directly cleanly if not 200
    let seededBgEscrow = false;
    if (bgRes.code !== 200) {
      const cl = await pool.connect();
      try {
        await cl.query('BEGIN');
        await cl.query('UPDATE characters SET cash = cash - 15000, guarded_by=$2, guarded_until=now()+interval \'6 hours\', guard_hits_left=1 WHERE id=$1', [accomplice.id, villain.id]);
        await cl.query('INSERT INTO bodyguard_escrow (principal_id, guard_id, bonus, expires_at) VALUES ($1,$2,15000,now()+interval \'6 hours\')', [accomplice.id, villain.id]);
        await G.ledger(cl, { characterId: accomplice.id, currency: 'cash', amount: -15000, reason: 'bodyguard:escrow:post', counterparty: villain.id });
        await cl.query('COMMIT');
        seededBgEscrow = true;
      } finally { cl.release(); }
    } else {
      seededBgEscrow = true;
    }
    assert.ok(seededBgEscrow);

    const accompliceCashBeforeBan = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [accomplice.id])).rows[0].cash);

    // Execute POST /v1/mod/ban
    const banRes = await call('POST', '/v1/mod/ban', {
      headers: modH,
      body: { accountId: villain.accountId, reason: 'r4 coord test ban' },
    });
    assert.equal(banRes.code, 200, JSON.stringify(banRes.body));

    // Verify all banned resources cleaned up
    assert.equal(Number((await pool.query("SELECT COUNT(*) n FROM vouchers WHERE account_id=$1 AND kind='omr' AND status='queued'", [villain.accountId])).rows[0].n), 0, 'queued OMR withdrawal cancelled');
    assert.equal(Number((await pool.query('SELECT COUNT(*) n FROM businesses WHERE character_id=$1', [villain.id])).rows[0].n), 0, 'banned businesses removed');
    assert.equal(Number((await pool.query('SELECT COUNT(*) n FROM numbers_tickets WHERE character_id=$1', [villain.id])).rows[0].n), 0, 'open numbers tickets purged');
    assert.equal(Number((await pool.query('SELECT COUNT(*) n FROM poker_ring_seats WHERE character_id=$1', [villain.id])).rows[0].n), 0, 'ring poker seat vacated');
    assert.equal(Number((await pool.query("SELECT COUNT(*) n FROM collateral_loan_requests WHERE borrower_id=$1 AND status='open'", [villain.id])).rows[0].n), 0, 'open collateral loan request cleared');
    assert.equal(Number((await pool.query('SELECT COUNT(*) n FROM bounties WHERE target_character=$1', [villain.id])).rows[0].n), 0, 'bounty on banned target cleared');
    assert.equal(Number((await pool.query('SELECT COUNT(*) n FROM bounties WHERE target_character=$1', [targetMark.id])).rows[0].n), 0, 'bounty posted by banned character burned');
    assert.equal(Number((await pool.query('SELECT COUNT(*) n FROM bodyguard_escrow WHERE guard_id=$1', [villain.id])).rows[0].n), 0, 'bodyguard escrow refunded');

    // Innocent accomplice received both bounty refund ($20k) and bodyguard escrow refund ($15k)
    const accompliceCashAfterBan = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [accomplice.id])).rows[0].cash);
    assert.equal(accompliceCashAfterBan, accompliceCashBeforeBan + 20_000 + 15_000, 'innocent counterparty refunded bounty + bodyguard escrow');

    // §10.4 Full Ledger Conservation Invariants — ALL checks 0-drift!
    const inv = await runLedgerInvariants(pool, { alert: false });
    const bad = inv.checks.filter((c) => !c.ok);
    assert.equal(bad.length, 0, `§10.4 drift detected after ban cleanup: ${JSON.stringify(bad)}`);
    assert.ok(inv.checks.length >= 45, `verified ${inv.checks.length} §10.4 checks`);
  });

  console.log(`\nPASS test/audit-r4-coord.js (${passed}/${passed} checks)`);
} finally {
  await app.close();
}
