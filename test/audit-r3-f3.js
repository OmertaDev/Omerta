// Round 3 Audit Fixer R3-F3 Regression Suite
// Covers: R3-H3-001, R3-H3-002, R3-H3-003 (ratelimit helpers), R3-H3-005, R3-H3-006,
// R3-H3-007, R3-H3-008, R3-H3-009, R3-H3-010, R3-H3-011, R3-H3-013, R3-H3-014, R3-H3-015.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { adultAuthFixture } from './auth-fixture.js';
import { buildServer } from './server-fixture.js';
import * as Auth from '../src/auth.ts';
import * as Dispatch from '../src/dispatch.ts';
import * as WalletForge from '../src/walletforge.ts';
import * as AgentReferrals from '../src/agentreferrals.ts';
import * as PublicCache from '../src/public-cache.ts';
import * as Db from '../src/db.ts';
import * as Obs from '../src/observability.ts';
import { createClusterCoordinator } from '../src/cluster.ts';
import { CLIENT_IP_AUTHORITY, clientIpContextForRequest } from '../src/client-ip.ts';
import { runLedgerInvariants } from '../src/invariants.ts';
import { socialShareUrl } from '../src/rules.ts';
import { checkPublicRateLimit } from '../src/ratelimit.ts';

process.env.EMAIL_API_KEY = 'test-email-key';
process.env.LEGAL_POSTAL_ADDRESS = '123 Test Street, Miami, FL';
process.env.MOD_KEY = 'test-mod-key-r3-f3-long-enough';

const sentEmails = [];
Dispatch.__setSender(async (to, subject, html, text) => {
  sentEmails.push({ to, subject, html, text });
  return true;
});

const app = await buildServer();
const pool = app.pool;

const call = async (method, url, { token, body, headers = {}, remoteAddress } = {}) => {
  const res = await app.inject({
    method,
    url,
    remoteAddress,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    payload: adultAuthFixture(method, url, body),
  });
  let parsed;
  try { parsed = res.json(); } catch { parsed = res.body; }
  return { code: res.statusCode, body: parsed, headers: res.headers };
};

const mk = async (name) => {
  const g = await call('POST', '/v1/auth/guest');
  assert.equal(g.code, 200);
  const token = g.body.token;
  await call('POST', '/v1/character', { token, body: { name } });
  const me = (await call('GET', '/v1/me', { token })).body.character;
  const acctId = (await pool.query('SELECT account_id FROM characters WHERE id=$1', [me.id])).rows[0].account_id;
  return { token, id: me.id, acctId, name };
};

const extractSixDigitCode = (text) => {
  const m = /\b(\d{6})\b/.exec(String(text || ''));
  assert.ok(m, `expected 6-digit code in email text: ${text}`);
  return m[1];
};

try {
  // ═══════════════════════════════════════════════════════════════════════════════════════════
  // R3-H3-001: invalidatePendingAuthFlows revokes purpose='login' codes (account_id IS NULL)
  //            matching verified account emails AND deactivates agent_webhooks; ignores unverified emails
  // ═══════════════════════════════════════════════════════════════════════════════════════════
  {
    const victimEmail = 'r3-h3-001-victim@example.com';
    sentEmails.length = 0;
    await Auth.startEmailAuth(pool, { email: victimEmail });
    const createCode = extractSixDigitCode(sentEmails.at(-1).text);
    const created = await Auth.verifyEmailAuth(pool, { email: victimEmail, code: createCode, ip: '203.0.113.11' });
    assert.equal(created.ok, true);
    const victimAcct = created.accountId;

    // Issue a fresh login code (purpose='login', account_id IS NULL) and register an active webhook.
    await pool.query('DELETE FROM email_auth_codes WHERE email=$1', [victimEmail]);
    sentEmails.length = 0;
    await Auth.startEmailAuth(pool, { email: victimEmail });
    const pendingLoginCode = extractSixDigitCode(sentEmails.at(-1).text);
    const preCodeRow = (await pool.query(
      'SELECT account_id, consumed_at FROM email_auth_codes WHERE email=$1 ORDER BY created_at DESC LIMIT 1',
      [victimEmail],
    )).rows[0];
    assert.equal(preCodeRow.account_id, null, 'R3-H3-001 precondition: login code has account_id IS NULL');
    assert.equal(preCodeRow.consumed_at, null);

    await pool.query(
      `INSERT INTO agent_webhooks (id, account_id, url, secret_hash, signing_secret, topics_json, active)
       VALUES ($1,$2,'https://example.com/hook','h','s','["all"]',true)`,
      ['whk_r3_001', victimAcct],
    );

    // Anti-DoS check: an unrelated account holding victimEmail UNVERIFIED in account_persistent
    // must NOT be able to consume victimEmail's login code via logout-all!
    const stranger = await mk('Unverified Stranger');
    await pool.query(
      'UPDATE account_persistent SET email=$2, email_verified=false WHERE account_id=$1',
      [stranger.acctId, victimEmail],
    );
    await call('POST', '/v1/auth/logout-all', { token: stranger.token });
    const afterStranger = (await pool.query(
      'SELECT consumed_at FROM email_auth_codes WHERE email=$1 ORDER BY created_at DESC LIMIT 1',
      [victimEmail],
    )).rows[0];
    assert.equal(afterStranger.consumed_at, null, 'R3-H3-001: unverified email holder cannot cancel another user login code');

    // Victim invokes logout-all -> both the pending login code AND agent_webhooks are revoked.
    const victimToken = app.jwt.sign({ sub: victimAcct, tv: 0 }, { expiresIn: '1h' });
    const lo = await call('POST', '/v1/auth/logout-all', { token: victimToken });
    assert.equal(lo.code, 200);

    const afterLogoutCode = (await pool.query(
      'SELECT consumed_at FROM email_auth_codes WHERE email=$1 ORDER BY created_at DESC LIMIT 1',
      [victimEmail],
    )).rows[0];
    assert.notEqual(afterLogoutCode.consumed_at, null, 'R3-H3-001: logout-all consumes pending purpose=login code');
    await assert.rejects(
      () => Auth.verifyEmailAuth(pool, { email: victimEmail, code: pendingLoginCode, ip: '203.0.113.12' }),
      (e) => e.code === 'bad_code',
      'R3-H3-001: pre-logout login code can no longer mint a new JWT',
    );
    const whAfter = (await pool.query('SELECT active FROM agent_webhooks WHERE id=$1', ['whk_r3_001'])).rows[0];
    assert.equal(whAfter.active, false, 'R3-H3-001: logout-all deactivates agent_webhooks');

    // Also verify redeemAccountRecoveryCode revokes pending login codes + webhooks
    await pool.query('UPDATE agent_webhooks SET active=true WHERE id=$1', ['whk_r3_001']);
    await pool.query('DELETE FROM email_auth_codes WHERE email=$1', [victimEmail]);
    sentEmails.length = 0;
    await Auth.startEmailAuth(pool, { email: victimEmail });
    const recCodeBefore = extractSixDigitCode(sentEmails.at(-1).text);
    const issued = await Auth.issueAccountRecoveryCode(pool, victimAcct);
    await Auth.redeemAccountRecoveryCode(pool, { code: issued.recoveryCode, ip: '203.0.113.13' });
    await assert.rejects(
      () => Auth.verifyEmailAuth(pool, { email: victimEmail, code: recCodeBefore, ip: '203.0.113.13' }),
      (e) => e.code === 'bad_code',
      'R3-H3-001: recovery redemption revokes pending login code',
    );
    assert.equal(
      (await pool.query('SELECT active FROM agent_webhooks WHERE id=$1', ['whk_r3_001'])).rows[0].active,
      false,
      'R3-H3-001: recovery redemption deactivates agent_webhooks',
    );
    console.log('✓ R3-H3-001: logout-all/recover revoke login email codes & agent_webhooks without unverified-email DoS');
  }

  // ═══════════════════════════════════════════════════════════════════════════════════════════
  // R3-H3-002: No duplicate email_verified=true ownership across distinct accounts
  // ═══════════════════════════════════════════════════════════════════════════════════════════
  {
    const sharedEmail = 'dup-verified-r3@example.com';
    const guestA = await mk('Email Owner A');
    const guestB = await mk('Email Challenger B');
    await Dispatch.setDigestPrefs(pool, guestA.acctId, { email: sharedEmail, optin: true });
    const tokA = Dispatch.confirmToken(guestA.acctId, sharedEmail, { tokenVersion: 0 });
    assert.deepEqual(await Dispatch.confirmEmail(pool, guestA.acctId, sharedEmail, tokA), { ok: true });

    // Upgrade attempt by Guest B on startEmailAuth must fail with linked_elsewhere.
    await assert.rejects(
      () => Auth.startEmailAuth(pool, { email: sharedEmail, accountId: guestB.acctId }),
      (e) => e.code === 'linked_elsewhere',
      'R3-H3-002: startEmailAuth upgrade refuses email already verified on another account',
    );

    // Even if Guest B obtained an upgrade code before A verified, verifyEmailAuth must reject it.
    const raceEmail = 'dup-race-r3@example.com';
    const racerA = await mk('Email Racer A');
    const racerB = await mk('Email Racer B');
    sentEmails.length = 0;
    await Auth.startEmailAuth(pool, { email: raceEmail, accountId: racerB.acctId });
    const bCode = extractSixDigitCode(sentEmails.at(-1).text);
    await Dispatch.setDigestPrefs(pool, racerA.acctId, { email: raceEmail, optin: true });
    assert.deepEqual(
      await Dispatch.confirmEmail(pool, racerA.acctId, raceEmail, Dispatch.confirmToken(racerA.acctId, raceEmail, { tokenVersion: 0 })),
      { ok: true },
    );
    await assert.rejects(
      () => Auth.verifyEmailAuth(pool, { email: raceEmail, code: bCode, ip: '203.0.113.14', callerAccountId: racerB.acctId }),
      (e) => e.code === 'linked_elsewhere',
      'R3-H3-002: verifyEmailAuth upgrade rejects when another account verified the email first',
    );

    // Login flow with an email already verified on guestA must NOT create a second email_verified=true row.
    sentEmails.length = 0;
    await Auth.startEmailAuth(pool, { email: sharedEmail });
    const loginCode = extractSixDigitCode(sentEmails.at(-1).text);
    const loggedIn = await Auth.verifyEmailAuth(pool, { email: sharedEmail, code: loginCode, ip: '203.0.113.15' });
    assert.equal(loggedIn.ok, true);
    const verifiedOwners = (await pool.query(
      'SELECT account_id FROM account_persistent WHERE lower(email)=$1 AND email_verified',
      [sharedEmail],
    )).rows;
    assert.equal(verifiedOwners.length, 1, 'R3-H3-002: strictly one account holds email_verified=true');
    assert.equal(verifiedOwners[0].account_id, guestA.acctId);
    console.log('✓ R3-H3-002: single verified-email ownership enforced across startEmailAuth, verifyEmailAuth, and confirmEmail');
  }

  // ═══════════════════════════════════════════════════════════════════════════════════════════
  // R3-H3-003: Per-IP public rate limiter unit check (server.ts route check in r3-handoff-F3.md)
  // ═══════════════════════════════════════════════════════════════════════════════════════════
  {
    const testIp = '198.51.100.203';
    let blocked = false;
    for (let i = 0; i < 35; i++) {
      const res = await checkPublicRateLimit({ ip: testIp });
      if (res) { blocked = true; break; }
    }
    assert.equal(blocked, true, 'R3-H3-003: checkPublicRateLimit enforces per-IP burst ceiling');
    console.log('✓ R3-H3-003: checkPublicRateLimit per-IP bucket verified (server.ts patch in handoff)');
  }

  // ═══════════════════════════════════════════════════════════════════════════════════════════
  // R3-H3-005: walletforge pre-checks before RPC read & pruned-vs-transient error handling
  // ═══════════════════════════════════════════════════════════════════════════════════════════
  {
    let rpcCalls = 0;
    WalletForge.__setReader(async () => { rpcCalls++; return { ageDays: 1200, txCount: 500 }; });
    try {
      // 1) Account with linked wallet but NO living character must NOT invoke RPC reader
      const noCharGuest = await call('POST', '/v1/auth/guest');
      const noCharAcct = app.jwt.decode(noCharGuest.body.token).sub;
      await pool.query(
        'UPDATE account_persistent SET wallet_address=$2 WHERE account_id=$1',
        [noCharAcct, '0x111100000000000000000000000000000000r305'],
      );
      for (let i = 0; i < 3; i++) {
        await assert.rejects(
          () => WalletForge.forgeCharacter(pool, noCharAcct),
          (e) => e.code === 'no_character',
        );
      }
      assert.equal(rpcCalls, 0, 'R3-H3-005: no_character rejects BEFORE calling RPC reader');

      // 2) Account above FREE_LVL with 0 reroll_credits must NOT invoke RPC reader
      const highLvl = await mk('HighLvl Forge');
      await pool.query('UPDATE characters SET respect=2500 WHERE id=$1', [highLvl.id]);
      await pool.query(
        'UPDATE account_persistent SET wallet_address=$2, reroll_credits=0 WHERE account_id=$1',
        [highLvl.acctId, '0x222200000000000000000000000000000000r305'],
      );
      for (let i = 0; i < 3; i++) {
        await assert.rejects(
          () => WalletForge.forgeCharacter(pool, highLvl.acctId),
          (e) => e.code === 'no_reroll_credit',
        );
      }
      assert.equal(rpcCalls, 0, 'R3-H3-005: no_reroll_credit rejects BEFORE calling RPC reader');
    } finally {
      WalletForge.__setReader(null);
    }

    // 3) isPrunedHistoryRpcError + readWalletFeaturesFromClient transient vs pruned behavior
    assert.equal(WalletForge.isPrunedHistoryRpcError(new Error('missing trie node abcdef')), true);
    assert.equal(WalletForge.isPrunedHistoryRpcError(new Error('state for block 100 is not available')), true);
    assert.equal(WalletForge.isPrunedHistoryRpcError(new Error('HTTP 429 Too Many Requests')), false);
    assert.equal(WalletForge.isPrunedHistoryRpcError(new Error('The operation timed out')), false);
    assert.equal(WalletForge.isPrunedHistoryRpcError(Object.assign(new Error('missing trie node'), { status: 503 })), false);

    // Transient 429 during binary search must rethrow (fail closed), NOT silently under-age!
    const transientClient = {
      async getBlockNumber() { return 1000n; },
      async getTransactionCount({ blockNumber }) {
        if (blockNumber === 1000n) return 50;
        const err = new Error('HTTP request failed: 429 Too Many Requests');
        err.status = 429;
        throw err;
      },
      async getBlock() { return { timestamp: BigInt(Math.floor(Date.now() / 1000)) }; },
    };
    await assert.rejects(
      () => WalletForge.readWalletFeaturesFromClient(transientClient, '0x0000000000000000000000000000000000000001'),
      /429/,
      'R3-H3-005: transient RPC error during binary search rethrows instead of under-aging wallet',
    );

    // Explicit pruned trie error narrows lo = mid + 1n conservatively
    const oldTs = BigInt(Math.floor(Date.now() / 1000) - 400 * 86400);
    const prunedClient = {
      async getBlockNumber() { return 100n; },
      async getTransactionCount({ blockNumber }) {
        if (blockNumber === 100n) return 25;
        if (blockNumber < 60n) throw new Error('missing trie node 0xdeadbeef');
        return 10;
      },
      async getBlock({ blockNumber }) {
        assert.equal(blockNumber, 60n, 'binary search converges to first non-pruned block with nonce > 0');
        return { timestamp: oldTs };
      },
    };
    const prunedFeatures = await WalletForge.readWalletFeaturesFromClient(prunedClient, '0x0000000000000000000000000000000000000001');
    assert.equal(prunedFeatures.txCount, 25);
    assert(prunedFeatures.ageDays >= 399, 'pruned history still resolves valid age from first available block');
    console.log('✓ R3-H3-005: walletforge pre-checks before RPC and fails closed on transient errors');
  }

  // ═══════════════════════════════════════════════════════════════════════════════════════════
  // R3-H3-006: agentreferrals budget conflict/cross-campaign/lowering + banned recruit sweep
  // ═══════════════════════════════════════════════════════════════════════════════════════════
  {
    await AgentReferrals.provisionAgentAcquisitionBudget(pool, {
      id: 'bud-r3-a1', campaignId: 'campA', epochKey: 'ep1', qualifiedCash: 2000, maxRecruits: 5, active: true,
    });
    await AgentReferrals.provisionAgentAcquisitionBudget(pool, {
      id: 'bud-r3-b1', campaignId: 'campB', epochKey: 'ep1', qualifiedCash: 2000, maxRecruits: 5, active: true,
    });

    // (a) Epoch collision throws clean GameError (not raw PG 23505)
    await assert.rejects(
      () => AgentReferrals.provisionAgentAcquisitionBudget(pool, {
        id: 'bud-r3-a2', campaignId: 'campA', epochKey: 'ep1', qualifiedCash: 2000, maxRecruits: 5, active: true,
      }),
      (e) => e.code === 'budget_epoch_exists',
      'R3-H3-006: duplicate (campaign_id, epoch_key) raises clean 400 GameError',
    );

    // (b) Cross-campaign id reuse rejected BEFORE deactivating campB's active budget
    await assert.rejects(
      () => AgentReferrals.provisionAgentAcquisitionBudget(pool, {
        id: 'bud-r3-a1', campaignId: 'campB', epochKey: 'ep1', qualifiedCash: 2000, maxRecruits: 5, active: true,
      }),
      (e) => e.code === 'budget_campaign_mismatch',
      'R3-H3-006: cross-campaign id reuse rejected cleanly',
    );
    const campBActive = (await pool.query(
      "SELECT id FROM agent_acquisition_budgets WHERE campaign_id='campB' AND active=true",
    )).rows;
    assert.equal(campBActive.length, 1, 'R3-H3-006: campB active budget untouched after rejected cross-campaign reuse');
    assert.equal(campBActive[0].id, 'bud-r3-b1');

    // (c) Lowering qualifiedCash on partially-paid budget preserves headroom for remaining slots
    await pool.query("UPDATE agent_acquisition_budgets SET paid=2000, qualified_claims_paid=1 WHERE id='bud-r3-a1'");
    const lowered = await AgentReferrals.provisionAgentAcquisitionBudget(pool, {
      id: 'bud-r3-a1', campaignId: 'campA', epochKey: 'ep1', qualifiedCash: 400, maxRecruits: 5, active: true,
    });
    assert.equal(lowered.reserved, 3600, 'R3-H3-006: lowered budget keeps paid (2000) + 4 remaining * 400 = 3600');
    await pool.query("DELETE FROM agent_acquisition_budgets WHERE id IN ('bud-r3-a1','bud-r3-b1')");

    // (d) sweepHeldAgentReferrals never pays out for banned recruits & keeps invariants green
    const agRecruiter = await mk('Sweep Agent R3');
    const bannedRecruit = await mk('Banned Recruit R3');
    const goodRecruit = await mk('Good Recruit R3');
    await pool.query('UPDATE account_persistent SET agent_flag=true WHERE account_id=$1', [agRecruiter.acctId]);
    await pool.query("UPDATE accounts SET status='banned' WHERE id=$1", [bannedRecruit.acctId]);
    await pool.query(
      `INSERT INTO agent_referral_claims
         (recruit_account, milestone, recruiter_account, campaign_id, budget_id,
          qualifier_version, amount, state, hold_reason, recruit_agent_at_claim)
       VALUES
         ($1,'qualified_activation',$3,'campSweep',NULL,'agent_human_v1',0,'held','budget_unavailable',false),
         ($2,'qualified_activation',$3,'campSweep',NULL,'agent_human_v1',0,'held','budget_unavailable',false)`,
      [bannedRecruit.acctId, goodRecruit.acctId, agRecruiter.acctId],
    );
    await AgentReferrals.provisionAgentAcquisitionBudget(pool, {
      id: 'bud-r3-sweep', campaignId: 'campSweep', epochKey: 'ep1', qualifiedCash: 3000, maxRecruits: 5, active: true,
    });
    const cashBefore = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [agRecruiter.id])).rows[0].cash);
    const swept = await AgentReferrals.sweepHeldAgentReferrals(pool, { campaignId: 'campSweep' });
    assert.equal(swept.released, 1, 'R3-H3-006: only the non-banned recruit claim pays out');
    assert.equal(swept.totalPaid, 3000);
    const cashAfter = Number((await pool.query('SELECT cash FROM characters WHERE id=$1', [agRecruiter.id])).rows[0].cash);
    assert.equal(cashAfter, cashBefore + 3000);
    const bannedClaim = (await pool.query(
      "SELECT state, hold_reason, amount FROM agent_referral_claims WHERE recruit_account=$1 AND milestone='qualified_activation'",
      [bannedRecruit.acctId],
    )).rows[0];
    assert.equal(bannedClaim.state, 'held');
    assert.equal(bannedClaim.hold_reason, 'banned_recruit');
    assert.equal(Number(bannedClaim.amount), 0);

    const inv = (await runLedgerInvariants(pool, { alert: false })).checks;
    assert.equal(inv.find((c) => c.name === 'agent acquisition budget accounting')?.ok, true, 'R3-H3-006: budget accounting invariant stays green');
    assert.equal(inv.find((c) => c.name === 'agent referral claim ledger')?.ok, true, 'R3-H3-006: referral claim ledger invariant stays green');
    console.log('✓ R3-H3-006: budget conflict/cross-campaign/headroom & banned-recruit sweep protection verified');
  }

  // ═══════════════════════════════════════════════════════════════════════════════════════════
  // R3-H3-007: public-cache generation invalidation + no cache-eviction DoS via caper/gangs query params
  // ═══════════════════════════════════════════════════════════════════════════════════════════
  {
    const prevCacheMs = process.env.PUBLIC_READ_CACHE_MS;
    process.env.PUBLIC_READ_CACHE_MS = '60000';
    PublicCache.clearPublicJsonCache();
    try {
      // (a) clearPublicJsonCache() while compute() is in-flight must NOT allow stale repopulation
      let resolveSlow;
      const slowGate = new Promise((r) => { resolveSlow = r; });
      const mkReply = () => {
        const res = { statusCode: 200, headers: {}, body: null };
        const reply = {
          type() { return reply; },
          header(k, v) { res.headers[k.toLowerCase()] = v; return reply; },
          code(c) { res.statusCode = c; return reply; },
          send(b) { res.body = b; return res; },
        };
        return { reply, res };
      };
      const req1 = { headers: {} };
      const r1 = mkReply();
      const firstPromise = PublicCache.sendCachedJson(req1, r1.reply, {
        key: 'test:r3-h3-007:stale',
        ttlMs: 60_000,
        compute: async () => {
          await slowGate;
          return { v: 'stale' };
        },
      });
      // Clear cache BEFORE slow compute finishes
      PublicCache.clearPublicJsonCache();
      resolveSlow();
      await firstPromise;

      const r2 = mkReply();
      await PublicCache.sendCachedJson({ headers: {} }, r2.reply, {
        key: 'test:r3-h3-007:stale',
        ttlMs: 60_000,
        compute: async () => ({ v: 'fresh' }),
      });
      assert.equal(JSON.parse(r2.res.body).v, 'fresh', 'R3-H3-007: cleared in-flight compute never repopulates stale cache entry');

      // (b) Parameterized /v1/caper/public?ghost=... and /v1/gangs?limit=...&offset=... cannot evict hot entries
      let sentinelComputes = 0;
      const runSentinel = async () => {
        const r = mkReply();
        await PublicCache.sendCachedJson({ headers: {} }, r.reply, {
          key: 'v1:rules:sentinel',
          ttlMs: 60_000,
          compute: () => ({ n: ++sentinelComputes }),
        });
      };
      await runSentinel();
      assert.equal(sentinelComputes, 1);

      for (let i = 0; i < 270; i++) {
        const c = await call('GET', `/v1/caper/public?ghost=ghost-evict-${i}`);
        assert.equal(c.code, 200);
      }
      for (let i = 0; i < 270; i++) {
        const g = await call('GET', `/v1/gangs?limit=5&offset=${i}`);
        assert.equal(g.code, 200);
      }
      await runSentinel();
      assert.equal(sentinelComputes, 1, 'R3-H3-007: 540 parameterized caper/gangs requests did not evict hot global cache entry');
    } finally {
      PublicCache.clearPublicJsonCache();
      if (prevCacheMs === undefined) delete process.env.PUBLIC_READ_CACHE_MS;
      else process.env.PUBLIC_READ_CACHE_MS = prevCacheMs;
    }
    console.log('✓ R3-H3-007: public-cache generation guard & bounded caper/gangs keys verified');
  }

  // ═══════════════════════════════════════════════════════════════════════════════════════════
  // R3-H3-008: Postgres connection pool discard on failed timeout restoration or advisory unlock
  // ═══════════════════════════════════════════════════════════════════════════════════════════
  {
    const tmpMigDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omerta-r3-h3-008-'));
    try {
      fs.writeFileSync(path.join(tmpMigDir, '0001_noop.sql'), 'SELECT 1;');
      const makeMockMigClient = () => ({
        async query(sql, params) {
          const s = String(sql);
          if (s.includes('FROM schema_migrations')) return { rows: [] };
          if (s.includes("current_setting('statement_timeout'")) {
            return { rows: [{ st: '15s', lt: '5s' }] };
          }
          if (s.includes("set_config('statement_timeout', $1") && params?.[0] === '15s') {
            throw new Error('connection lost restoring statement_timeout');
          }
          return { rows: [] };
        },
        release() {},
      });

      // (a) With onDiscard callback -> signals discard cleanly
      let discarded = false;
      await Db.runSqlMigrations(makeMockMigClient(), {
        migrationsDir: tmpMigDir,
        concurrent: true,
        onDiscard: () => { discarded = true; },
      });
      assert.equal(discarded, true, 'R3-H3-008: runSqlMigrations invokes onDiscard when timeout restoration fails');

      // (b) Without onDiscard callback -> throws instead of silently returning poisoned client
      await assert.rejects(
        () => Db.runSqlMigrations(makeMockMigClient(), { migrationsDir: tmpMigDir, concurrent: true }),
        /connection lost restoring statement_timeout/,
        'R3-H3-008: runSqlMigrations throws on timeout restore failure when caller passed no onDiscard',
      );

      // (c) withPostgresBootSchemaLock discards boot client on failed pg_advisory_unlock
      let bootReleasedArg = 'unset';
      const unlockFailPool = {
        async connect() {
          return {
            async query(sql) {
              if (String(sql).includes('pg_advisory_unlock')) throw new Error('unlock transport dropped');
              return { rows: [{ ok: true }] };
            },
            release(arg) { bootReleasedArg = arg; },
          };
        },
      };
      await Db.withPostgresBootSchemaLock(
        unlockFailPool,
        { statementTimeoutMs: 15000, lockTimeoutMs: 5000 },
        async () => 'ok',
      );
      assert.equal(bootReleasedArg, true, 'R3-H3-008: failed pg_advisory_unlock discards boot client (release(true))');

      // (d) withPostgresBootSchemaLock discards boot client on failed timeout restore
      let restoreFailReleasedArg = 'unset';
      const restoreFailPool = {
        async connect() {
          return {
            async query(sql, params) {
              if (String(sql).includes('set_config') && Array.isArray(params)) {
                throw new Error('restore timeout failed');
              }
              return { rows: [{ ok: true }] };
            },
            release(arg) { restoreFailReleasedArg = arg; },
          };
        },
      };
      await assert.rejects(
        () => Db.withPostgresBootSchemaLock(
          restoreFailPool,
          { statementTimeoutMs: 15000, lockTimeoutMs: 5000 },
          async () => 'ok',
        ),
        /restore timeout failed/,
      );
      assert.equal(restoreFailReleasedArg, true, 'R3-H3-008: failed timeout restore discards boot client (release(true))');

      // (e) Clean path returns boot client to pool without discard
      let cleanReleasedArg = 'unset';
      const cleanPool = {
        async connect() {
          return {
            async query() { return { rows: [{ ok: true }] }; },
            release(arg) { cleanReleasedArg = arg; },
          };
        },
      };
      await Db.withPostgresBootSchemaLock(
        cleanPool,
        { statementTimeoutMs: 15000, lockTimeoutMs: 5000 },
        async () => 'ok',
      );
      assert.equal(cleanReleasedArg, undefined, 'R3-H3-008: healthy boot lock teardown returns client normally');
    } finally {
      fs.rmSync(tmpMigDir, { recursive: true, force: true });
    }
    console.log('✓ R3-H3-008: DB connection discard on failed timeout restore / advisory unlock verified');
  }

  // ═══════════════════════════════════════════════════════════════════════════════════════════
  // R3-H3-009: formatPrometheusMetrics emits contiguous (non-interleaved) per-route families
  // ═══════════════════════════════════════════════════════════════════════════════════════════
  {
    const text = Obs.formatPrometheusMetrics({
      uptimeSeconds: 100,
      rssBytes: 1024,
      heapUsedBytes: 512,
      eventLoopLagP95Ms: 1,
      pgPool: { total: 4, idle: 3, waiting: 0 },
      http: { total: 10, err4xx: 1, err5xx: 0, p95Ms: 5, maxMs: 12 },
      routes: [
        { route: 'GET /v1/me', count: 5, p95Ms: 3 },
        { route: 'POST /v1/crimes/:id', count: 3, p95Ms: 7 },
        { route: 'GET /v1/rules', count: 2, p95Ms: 1 },
      ],
    });
    const sampleLines = text.split('\n').filter((l) => l && !l.startsWith('#'));
    const familyOrder = sampleLines.map((l) => l.split(/[\s{]/)[0]);
    const seenFinished = new Set();
    let current = null;
    for (const fam of familyOrder) {
      if (fam !== current) {
        assert.equal(seenFinished.has(fam), false, `R3-H3-009: metric family ${fam} must not be interleaved`);
        if (current) seenFinished.add(current);
        current = fam;
      }
    }
    assert.ok(text.includes('# TYPE omerta_http_route_requests_total counter\nomerta_http_route_requests_total{'));
    assert.ok(text.includes('# TYPE omerta_http_route_latency_p95_ms gauge\nomerta_http_route_latency_p95_ms{'));
    console.log('✓ R3-H3-009: Prometheus exposition format emits strictly contiguous metric families');
  }

  // ═══════════════════════════════════════════════════════════════════════════════════════════
  // R3-H3-010: cluster.ts oversized presence_delta falls back to chunked <=7400B frames & clears stale chunks
  // ═══════════════════════════════════════════════════════════════════════════════════════════
  {
    const MAX_NOTIFY_BYTES = 7400;
    const droppedFrames = [];
    const deliveredFrames = [];
    const subscribers = new Set();
    const makeStrictNotifyTransport = () => {
      let handler = null;
      return {
        start(onMessage) { handler = onMessage; subscribers.add(handler); },
        async publish(envelope) {
          const bytes = Buffer.byteLength(JSON.stringify(envelope), 'utf8');
          if (bytes > MAX_NOTIFY_BYTES) {
            droppedFrames.push({ kind: envelope.kind, bytes });
            return false;
          }
          deliveredFrames.push({ kind: envelope.kind, bytes });
          for (const sub of [...subscribers]) {
            if (sub !== handler) queueMicrotask(() => sub(structuredClone(envelope)));
          }
          return true;
        },
        async close() { if (handler) subscribers.delete(handler); handler = null; },
      };
    };

    const wsClientsA = new Map();
    const wsCoverageA = new Map();
    const wsClientsB = new Map();
    const wsCoverageB = new Map();
    const coordA = createClusterCoordinator({
      bus: new EventEmitter(),
      wsClients: wsClientsA,
      wsCoverage: wsCoverageA,
      transport: makeStrictNotifyTransport(),
      nodeId: 'r3-node-a',
      heartbeatMs: 600_000,
    });
    const coordB = createClusterCoordinator({
      bus: new EventEmitter(),
      wsClients: wsClientsB,
      wsCoverage: wsCoverageB,
      transport: makeStrictNotifyTransport(),
      nodeId: 'r3-node-b',
      heartbeatMs: 600_000,
    });
    try {
      // Seed 64 initial UUID accounts on A
      for (let i = 0; i < 64; i++) {
        const id = crypto.randomUUID();
        wsClientsA.set(id, new Set([{}]));
        wsCoverageA.set(id, {
          accountId: id,
          characterId: crypto.randomUUID(),
          loc: 'docks',
          gangId: crypto.randomUUID(),
          agent: false,
          npc: false,
        });
      }
      coordA.onPresenceChanged();
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(coordB.onlineCount(), 64, 'R3-H3-010 precondition: peer synced 64 initial accounts');

      // Now remove all 64 and add 32 brand-new UUID accounts (~10 KB if sent as one presence_delta!)
      wsClientsA.clear();
      wsCoverageA.clear();
      const nextIds = [];
      for (let i = 0; i < 32; i++) {
        const id = crypto.randomUUID();
        nextIds.push(id);
        wsClientsA.set(id, new Set([{}]));
        wsCoverageA.set(id, {
          accountId: id,
          characterId: crypto.randomUUID(),
          loc: 'harbor',
          gangId: crypto.randomUUID(),
          agent: true,
          npc: false,
        });
      }
      coordA.onPresenceChanged();
      await new Promise((r) => setTimeout(r, 80));

      assert.equal(droppedFrames.length, 0, 'R3-H3-010: zero oversized frames (>7400B) attempted on notify transport');
      assert.equal(coordB.onlineCount(), 32, 'R3-H3-010: peer received full 32-account transition via chunked fallback');
      assert.deepEqual(new Set(coordB.onlineIds()), new Set(nextIds));

      // Verify presence_delta advancing peer.seq clears stale incomplete chunks from an earlier presence frame
      let peerHandler = null;
      const customTransport = {
        start(onMsg) { peerHandler = onMsg; },
        async publish() { return true; },
        async close() {},
      };
      const coordC = createClusterCoordinator({
        bus: new EventEmitter(),
        wsClients: new Map(),
        wsCoverage: new Map(),
        transport: customTransport,
        nodeId: 'r3-node-c',
        heartbeatMs: 600_000,
      });
      try {
        // Peer sends chunk 0 of 2 for seq=10 (incomplete!)
        peerHandler({ v: 1, src: 'remote-x', kind: 'presence', seq: 10, idx: 0, total: 2, accounts: [{ accountId: 'stale-acct' }] });
        // Peer advances to seq=11 via presence_delta
        peerHandler({ v: 1, src: 'remote-x', kind: 'presence_delta', seq: 11, added: [{ accountId: 'fresh-acct' }], removed: [] });
        // Late chunk 1 of 2 from seq=10 arrives -> must be ignored and must not resurrect stale-acct
        peerHandler({ v: 1, src: 'remote-x', kind: 'presence', seq: 10, idx: 1, total: 2, accounts: [{ accountId: 'late-acct' }] });
        assert.deepEqual(coordC.onlineIds(), ['fresh-acct'], 'R3-H3-010: presence_delta clears incomplete chunks and rejects older chunks');
      } finally {
        await coordC.close();
      }
    } finally {
      await coordA.close();
      await coordB.close();
    }
    console.log('✓ R3-H3-010: cluster presence_delta byte-cap fallback and stale-chunk cleanup verified');
  }

  // ═══════════════════════════════════════════════════════════════════════════════════════════
  // R3-H3-011: Social verification routes run api.x.com HTTP fetches OUTSIDE DB transactions/locks
  // ═══════════════════════════════════════════════════════════════════════════════════════════
  {
    const prevMode = process.env.SOCIAL_VERIFY_MODE;
    const prevBearer = process.env.X_BEARER_TOKEN;
    const prevTarget = process.env.X_TARGET_USER_ID;
    const prevCd = process.env.X_CHECK_CD_MS;
    const prevFetch = globalThis.fetch;
    const origConnect = pool.connect.bind(pool);
    let activeTransactions = 0;

    pool.connect = async (...args) => {
      const client = await origConnect(...args);
      let inTx = false;
      const origQuery = client.query.bind(client);
      const origRelease = client.release.bind(client);
      client.query = async (sql, params) => {
        const s = typeof sql === 'string' ? sql.trim().toUpperCase() : '';
        if (s === 'BEGIN') { inTx = true; activeTransactions++; }
        else if ((s === 'COMMIT' || s === 'ROLLBACK') && inTx) { inTx = false; activeTransactions--; }
        return origQuery(sql, params);
      };
      client.release = (...rArgs) => {
        if (inTx) { inTx = false; activeTransactions--; }
        return origRelease(...rArgs);
      };
      return client;
    };

    try {
      process.env.SOCIAL_VERIFY_MODE = 'live';
      process.env.X_BEARER_TOKEN = 'test-bearer-r3-011';
      process.env.X_TARGET_USER_ID = '999999';
      process.env.X_CHECK_CD_MS = '0';

      const xPlayer = await mk('X TwoPhase Player');
      await pool.query("UPDATE accounts SET auth_provider='x', auth_subject='888111' WHERE id=$1", [xPlayer.acctId]);

      const observedTxDuringFetch = [];
      globalThis.fetch = async (url) => {
        const u = String(url);
        observedTxDuringFetch.push({ url: u, activeTransactions });
        if (u.includes('/following')) {
          return { ok: true, status: 200, json: async () => ({ data: [{ id: '999999' }] }) };
        }
        if (u.includes('/2/tweets/99000000000001')) {
          const share = new URL(socialShareUrl('general', xPlayer.name));
          return {
            ok: true,
            status: 200,
            json: async () => ({
              data: {
                author_id: '888111',
                text: share.searchParams.get('text'),
                created_at: new Date().toISOString(),
                entities: { urls: [{ expanded_url: share.searchParams.get('url') }] },
              },
            }),
          };
        }
        if (u.includes('/2/tweets/99000000000002')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              data: {
                author_id: '888111',
                text: 'Running the city @OmertaOnRH',
                created_at: new Date().toISOString(),
                entities: { urls: [{ expanded_url: `https://www.omerta.fun/?ref=${encodeURIComponent(xPlayer.name)}` }] },
              },
            }),
          };
        }
        return prevFetch(url);
      };

      // (1) POST /v1/onboard/ob_x/claim
      const obRes = await call('POST', '/v1/onboard/ob_x/claim', { token: xPlayer.token });
      assert.equal(obRes.code, 200, JSON.stringify(obRes.body));

      // (2) POST /v1/social/sw_post/claim (register -> mature -> settle)
      const regRes = await call('POST', '/v1/social/sw_post/claim', {
        token: xPlayer.token,
        body: { proof: 'https://x.com/u/status/99000000000001' },
      });
      assert.equal(regRes.code, 200, JSON.stringify(regRes.body));
      await pool.query(
        "UPDATE social_claims SET posted_at = now() - interval '5 hours' WHERE account_id=$1 AND task_id='sw_post'",
        [xPlayer.acctId],
      );
      const postedRow = (await pool.query(
        "SELECT posted_at, proof_contract FROM social_claims WHERE account_id=$1 AND task_id='sw_post'",
        [xPlayer.acctId],
      )).rows[0];
      const parsedContract = JSON.parse(postedRow.proof_contract);
      const baseFetch = globalThis.fetch;
      globalThis.fetch = async (url) => {
        if (String(url).includes('/2/tweets/99000000000001')) {
          observedTxDuringFetch.push({ url: String(url), activeTransactions });
          return {
            ok: true,
            status: 200,
            json: async () => ({
              data: {
                author_id: '888111',
                text: parsedContract.text,
                created_at: new Date(postedRow.posted_at).toISOString(),
                entities: { urls: [{ expanded_url: parsedContract.url }] },
              },
            }),
          };
        }
        return baseFetch(url);
      };
      const swRes = await call('POST', '/v1/social/sw_post/claim', { token: xPlayer.token });
      assert.equal(swRes.code, 200, JSON.stringify(swRes.body));
      assert.ok(swRes.body.cash > 0);

      // (3) POST /v1/social/boost/buzz
      const boostRes = await call('POST', '/v1/social/boost/buzz', {
        token: xPlayer.token,
        body: { proof: 'https://x.com/u/status/99000000000002' },
      });
      assert.equal(boostRes.code, 200, JSON.stringify(boostRes.body));

      assert.equal(observedTxDuringFetch.length, 3, 'all 3 X verification fetches ran');
      for (const entry of observedTxDuringFetch) {
        assert.equal(
          entry.activeTransactions,
          0,
          `R3-H3-011: ZERO DB transactions may be open during api.x.com fetch (${entry.url})`,
        );
      }
    } finally {
      pool.connect = origConnect;
      globalThis.fetch = prevFetch;
      if (prevMode === undefined) delete process.env.SOCIAL_VERIFY_MODE; else process.env.SOCIAL_VERIFY_MODE = prevMode;
      if (prevBearer === undefined) delete process.env.X_BEARER_TOKEN; else process.env.X_BEARER_TOKEN = prevBearer;
      if (prevTarget === undefined) delete process.env.X_TARGET_USER_ID; else process.env.X_TARGET_USER_ID = prevTarget;
      if (prevCd === undefined) delete process.env.X_CHECK_CD_MS; else process.env.X_CHECK_CD_MS = prevCd;
    }
    console.log('✓ R3-H3-011: onboard, social claim, and social boost verify api.x.com completely outside DB transactions');
  }

  // ═══════════════════════════════════════════════════════════════════════════════════════════
  // R3-H3-013: clientIpContextForRequest refuses trusted Render authority for 0.0.0.0 / ::
  // ═══════════════════════════════════════════════════════════════════════════════════════════
  {
    for (const badHeader of ['0.0.0.0', '::', '::ffff:0.0.0.0', '0:0:0:0:0:0:0:0']) {
      const ctx = clientIpContextForRequest(
        { ip: '10.0.0.1', headers: { 'cf-connecting-ip': badHeader } },
        { trustRenderProxy: true, isRender: true },
      );
      assert.equal(ctx.authority, null, `R3-H3-013: unspecified cf-connecting-ip "${badHeader}" gets authority: null`);
    }
    const okCtx = clientIpContextForRequest(
      { ip: '10.0.0.1', headers: { 'cf-connecting-ip': '::ffff:203.0.113.42' } },
      { trustRenderProxy: true, isRender: true },
    );
    assert.deepEqual(okCtx, { ip: '203.0.113.42', authority: CLIENT_IP_AUTHORITY.render });
    console.log('✓ R3-H3-013: unspecified placeholder cf-connecting-ip never receives Render IP authority');
  }

  // ═══════════════════════════════════════════════════════════════════════════════════════════
  // R3-H3-014: optin:false never leaks email_taken; optin:true preserves D8-018; probes throttled
  // ═══════════════════════════════════════════════════════════════════════════════════════════
  {
    const victim = await mk('Probe Victim');
    const victimEmail = 'probe-victim-r3@example.com';
    await Dispatch.setDigestPrefs(pool, victim.acctId, { email: victimEmail, optin: true });
    await Dispatch.confirmEmail(pool, victim.acctId, victimEmail, Dispatch.confirmToken(victim.acctId, victimEmail, { tokenVersion: 0 }));

    // (a) optin: false returns identical 200 OK for verified victim email & unregistered email (no leak, no mail)
    const prober = await mk('Silent Prober');
    sentEmails.length = 0;
    const p1 = await call('POST', '/v1/digest', { token: prober.token, body: { email: victimEmail, optin: false } });
    const p2 = await call('POST', '/v1/digest', { token: prober.token, body: { email: 'never-registered-r3@example.com', optin: false } });
    assert.equal(p1.code, 200, 'R3-H3-014: optin:false does not leak email_taken');
    assert.equal(p2.code, 200);
    assert.equal(p1.body.verified, false);
    assert.equal(sentEmails.length, 0);

    // (b) optin: true STILL returns 400 email_taken (preserving D8-018 / test/audit-fix-g8.js:488)
    const optInProbe = await call('POST', '/v1/digest', { token: prober.token, body: { email: victimEmail, optin: true } });
    assert.equal(optInProbe.code, 400, 'R3-H3-014/D8-018: optin:true preserves 400 email_taken');
    assert.equal(optInProbe.body.error, 'email_taken');

    // (c) With RATE_LIMIT=on, rotating fresh guest JWTs from the same IP hits 429 on /v1/digest probes
    const prevRl = process.env.RATE_LIMIT;
    process.env.RATE_LIMIT = 'on';
    try {
      const probeIp = '198.51.100.214';
      let saw429 = false;
      for (let i = 0; i < 8; i++) {
        const g = await call('POST', '/v1/auth/guest', { remoteAddress: probeIp });
        assert.equal(g.code, 200);
        const r = await call('POST', '/v1/digest', {
          token: g.body.token,
          remoteAddress: probeIp,
          body: { email: `cand-${i}@example.com`, optin: true },
        });
        if (r.code === 429) {
          saw429 = true;
          assert.equal(r.body.error, 'rate_limited');
          break;
        }
      }
      assert.equal(saw429, true, 'R3-H3-014: rotating guest JWTs from one IP hits per-IP email probe throttle on /v1/digest');

      // (d) startEmailAuth (upgrade) enforces per-account probe throttle BEFORE leaking linked_elsewhere
      const gUpgrade = await call('POST', '/v1/auth/guest', { remoteAddress: '198.51.100.215' });
      const gUpgradeAcct = app.jwt.decode(gUpgrade.body.token).sub;
      let sawCooldown = false;
      for (let i = 0; i < 8; i++) {
        try {
          await Auth.startEmailAuth(pool, { email: victimEmail, accountId: gUpgradeAcct });
        } catch (err) {
          if (err.code === 'cooldown') { sawCooldown = true; break; }
          assert.equal(err.code, 'linked_elsewhere');
        }
      }
      assert.equal(sawCooldown, true, 'R3-H3-014: startEmailAuth upgrade throttles repeated probes per account');
    } finally {
      if (prevRl === undefined) delete process.env.RATE_LIMIT; else process.env.RATE_LIMIT = prevRl;
    }
    console.log('✓ R3-H3-014: optin:false enumeration closed, D8-018 preserved, per-IP & per-account probe throttles verified');
  }

  // ═══════════════════════════════════════════════════════════════════════════════════════════
  // R3-H3-015: POST /v1/auth/x/start demotes already-upgraded (non-guest) accounts to purpose='login'
  // ═══════════════════════════════════════════════════════════════════════════════════════════
  {
    const prevCid = process.env.X_CLIENT_ID;
    const prevPub = process.env.PUBLIC_URL;
    process.env.X_CLIENT_ID = 'r3-x-client';
    process.env.PUBLIC_URL = 'https://omerta.test';
    try {
      // Non-guest (email) account calling /v1/auth/x/start must get purpose='login', account_id=null
      const upgraded = await mk('Already Upgraded');
      await Auth.upgradeAccount(pool, upgraded.acctId, { provider: 'email', subject: 'upgraded-r3-15@example.com' }, { rotateToken: false });
      const resEmail = await call('POST', '/v1/auth/x/start', { token: upgraded.token, body: {} });
      assert.equal(resEmail.code, 200);
      const stateEmail = new URL(resEmail.body.url).searchParams.get('state');
      const rowEmail = (await pool.query('SELECT purpose, account_id FROM oauth_states WHERE state=$1', [stateEmail])).rows[0];
      assert.equal(rowEmail.purpose, 'login', 'R3-H3-015: already-upgraded email account starts clean login OAuth flow');
      assert.equal(rowEmail.account_id, null);

      // Genuine guest account still gets purpose='upgrade' bound to its account_id
      const realGuest = await mk('Genuine Guest');
      const resGuest = await call('POST', '/v1/auth/x/start', { token: realGuest.token, body: {} });
      assert.equal(resGuest.code, 200);
      const stateGuest = new URL(resGuest.body.url).searchParams.get('state');
      const rowGuest = (await pool.query('SELECT purpose, account_id FROM oauth_states WHERE state=$1', [stateGuest])).rows[0];
      assert.equal(rowGuest.purpose, 'upgrade', 'R3-H3-015: real guest account still starts upgrade flow');
      assert.equal(rowGuest.account_id, realGuest.acctId);
    } finally {
      if (prevCid === undefined) delete process.env.X_CLIENT_ID; else process.env.X_CLIENT_ID = prevCid;
      if (prevPub === undefined) delete process.env.PUBLIC_URL; else process.env.PUBLIC_URL = prevPub;
    }
    console.log('✓ R3-H3-015: non-guest /v1/auth/x/start cleanly starts login flow while guests keep upgrade flow');
  }

  console.log('\n✅ audit-r3-f3: ALL R3-F3 regressions passed!');
} finally {
  await app.close();
}
process.exit(0);
