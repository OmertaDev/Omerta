// Pre-launch Batch 3 verification: Render blueprint parity, CSP nonce HTML injection,
// SSRF IPv6/RFC6890 hardening, MOD_KEYS preflight validation, invite-mode email pre-check,
// EIP-4361 SIWE wallet link, MCP/OpenAPI/docs parity, and payment receipt PUBLIC_URL derivation.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { privateKeyToAccount } from 'viem/accounts';
import { makeDb } from '../src/db.ts';
import { buildServer } from './server-fixture.js';
import { isPrivateAddr, endpointAllowed } from '../src/push.ts';
import { preflight } from '../src/preflight.ts';
import { startEmailAuth } from '../src/auth.ts';
import { walletChallenge, walletVerify } from '../src/chain.ts';
import { queuePaymentReceipt, sweepPaymentReceipts } from '../src/payment-receipts.ts';
import { renderPng } from '../src/cardpng.ts';

let passed = 0;
async function check(name, fn) {
  await fn();
  passed++;
  console.log(`PASS ${name}`);
}

const pool = await makeDb();
try {
  await check('render.yaml declares standard API plan, worker preDeploy migrations, SKIP_BOOT_DDL=on, and X secrets', () => {
    const yaml = fs.readFileSync('render.yaml', 'utf8');
    assert.match(yaml, /name:\s*omerta-api[\s\S]*?plan:\s*standard/);
    assert.match(yaml, /name:\s*omerta-worker[\s\S]*?preDeployCommand:\s*npm run db:migrate/);
    assert.match(yaml, /key:\s*SKIP_BOOT_DDL\s*\r?\n\s*value:\s*"on"/);
    assert.match(yaml, /key:\s*X_BEARER_TOKEN/);
    assert.match(yaml, /key:\s*X_TARGET_USER_ID/);
  });

  await check('SSRF guard blocks IPv4-compatible IPv6, RFC 6890 special ranges, .internal and .home.arpa', async () => {
    for (const badIp of ['::127.0.0.1', '::7f00:1', '::ffff:169.254.169.254', '192.0.0.1', '192.0.2.1', '198.18.0.1', '198.19.255.254', '198.51.100.5', '203.0.113.9']) {
      assert.equal(isPrivateAddr(badIp), true, `expected private/blocked: ${badIp}`);
    }
    assert.equal(isPrivateAddr('8.8.8.8'), false);
    assert.equal(await endpointAllowed('https://service.internal/hook'), false);
    assert.equal(await endpointAllowed('https://router.home.arpa/push'), false);
    assert.equal(await endpointAllowed('https://[::127.0.0.1]/push'), false);
    assert.equal(await endpointAllowed('https://198.18.0.1/push'), false);
  });

  await check('preflight validates MOD_KEYS format, strength, duplicates, and collisions', () => {
    const base = {
      NODE_ENV: 'production',
      DATABASE_URL: 'postgres://u:p@host/db',
      JWT_SECRET: 'a-very-long-random-jwt-secret-1234567890',
      MARKET_SEED: 'a-very-long-random-market-seed-1234567890',
      MOD_KEY: 'a-very-long-random-mod-key-1234567890',
      SOCIAL_VERIFY_MODE: 'off',
      LEGAL_PROFILE_DEFER: 'on',
      SELL_TAX_BPS: '0',
    };
    assert(preflight({ ...base, MOD_KEYS: 'badentry' }).errors.some((e) => /malformed/.test(e)));
    assert(preflight({ ...base, MOD_KEYS: 'alice:short' }).errors.some((e) => /too weak/.test(e)));
    assert(preflight({ ...base, MOD_KEYS: `alice:${base.MOD_KEY}` }).errors.some((e) => /distinct from MOD_KEY/.test(e)));
    const strongA = 'alice-distinct-secret-0123456789abcdef';
    const strongB = 'bob-distinct-secret-fedcba9876543210xy';
    assert(preflight({ ...base, MOD_KEYS: `alice:${strongA},alice:${strongB}` }).errors.some((e) => /duplicate operator/.test(e)));
    assert.equal(preflight({ ...base, MOD_KEYS: `alice:${strongA},bob:${strongB}` }).errors.length, 0);
  });

  await check('startEmailAuth rejects uninvited new emails when invite mode is required before sending email', async () => {
    const prevKey = process.env.EMAIL_API_KEY;
    try {
      process.env.EMAIL_API_KEY = 're_test_key_never_used';
      await assert.rejects(
        startEmailAuth(pool, { email: 'newcomer@example.com', requireInvite: true }),
        (e) => e.code === 'invite',
      );
      await assert.rejects(
        startEmailAuth(pool, { email: 'newcomer@example.com', inviteCode: 'NO-SUCH-CODE', requireInvite: true }),
        (e) => e.code === 'invite',
      );
      const pendingRows = (await pool.query("SELECT 1 FROM email_auth_codes WHERE email='newcomer@example.com'")).rows;
      assert.equal(pendingRows.length, 0, 'rejected invite must never store a code or trigger email send');
    } finally {
      if (prevKey === undefined) delete process.env.EMAIL_API_KEY;
      else process.env.EMAIL_API_KEY = prevKey;
    }
  });

  await check('walletChallenge issues EIP-4361 domain-bound SIWE message and walletVerify validates signature', async () => {
    const acctId = 'acct-siwe-batch3';
    await pool.query("INSERT INTO accounts (id, auth_provider, auth_subject, status) VALUES ($1, 'guest', $1, 'active')", [acctId]);
    await pool.query('INSERT INTO account_persistent (account_id) VALUES ($1)', [acctId]);
    const prevUrl = process.env.PUBLIC_URL;
    process.env.PUBLIC_URL = 'https://www.omerta.fun';
    try {
      const ch = await walletChallenge(pool, acctId);
      assert.match(ch.message, /www\.omerta\.fun wants you to sign in/);
      assert.match(ch.message, /URI: https:\/\/www\.omerta\.fun/);
      assert.match(ch.message, /Version: 1/);
      assert.match(ch.message, /Chain ID: \d+/);
      assert.match(ch.message, /Nonce: [0-9a-f]{32}/);
      assert.match(ch.message, /Issued At: \d{4}-\d{2}-\d{2}T/);
      assert.match(ch.message, new RegExp(`- omerta:account:${acctId}`));

      const wallet = privateKeyToAccount(`0x${'55'.repeat(32)}`);
      const sig = await wallet.signMessage({ message: ch.message });
      const res = await walletVerify(pool, acctId, wallet.address, sig);
      assert.equal(res.wallet.toLowerCase(), wallet.address.toLowerCase());
    } finally {
      if (prevUrl === undefined) delete process.env.PUBLIC_URL;
      else process.env.PUBLIC_URL = prevUrl;
    }
  });

  await check('payment receipt derives terms URL from PUBLIC_URL', async () => {
    const acctId = 'acct-receipt-batch3';
    await pool.query("INSERT INTO accounts (id, auth_provider, auth_subject, status) VALUES ($1, 'email', 'receipt@example.com', 'active')", [acctId]);
    await pool.query("INSERT INTO account_persistent (account_id, email, email_verified) VALUES ($1, 'receipt@example.com', true)", [acctId]);
    const prevUrl = process.env.PUBLIC_URL;
    process.env.PUBLIC_URL = 'https://play.omerta.fun/';
    try {
      const id = await queuePaymentReceipt(pool, acctId, { kind: 'made', amount: 25, durationSeconds: 7200 });
      assert(id);
      let capturedText = '';
      const sent = await sweepPaymentReceipts(pool, {
        send: async ({ text }) => { capturedText = text; return true; },
      });
      assert.equal(sent, 1);
      assert(capturedText.includes('https://play.omerta.fun/terms#payments'), `got: ${capturedText}`);
    } finally {
      if (prevUrl === undefined) delete process.env.PUBLIC_URL;
      else process.env.PUBLIC_URL = prevUrl;
    }
  });

  await check('CSP_NONCE=on injects matching nonces onto script/style tags and sets no-store', async () => {
    const prevNonce = process.env.CSP_NONCE;
    process.env.CSP_NONCE = 'on';
    const app = await buildServer();
    try {
      const res = await app.inject({ method: 'GET', url: '/defi' });
      assert.equal(res.statusCode, 200);
      const csp = String(res.headers['content-security-policy'] || res.headers['content-security-policy-report-only'] || '');
      const m = csp.match(/'nonce-([^']+)'/);
      assert(m && m[1], `CSP header includes nonce: ${csp}`);
      assert(res.body.includes(`<script nonce="${m[1]}"`), 'inline script receives matching nonce');
      assert(res.body.includes(`<style nonce="${m[1]}"`), 'inline style receives matching nonce');
      assert.match(String(res.headers['cache-control'] || ''), /no-store/);
    } finally {
      await app.close();
      if (prevNonce === undefined) delete process.env.CSP_NONCE;
      else process.env.CSP_NONCE = prevNonce;
    }
  });

  await check('cardpng bounded renderPng handles concurrent burst safely and docs/MCP/OpenAPI parity holds', async () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="200"><rect width="400" height="200" fill="#111"/></svg>';
    const results = await Promise.all(Array.from({ length: 4 }, (_, i) => renderPng(svg.replace('200', String(200 + i)))));
    assert(results.every((r) => r === null || Buffer.isBuffer(r)));

    const guide = fs.readFileSync('docs/AGENT-PLAYER-GUIDE.md', 'utf8');
    assert(guide.includes('POST /v1/agent/builder') && !guide.includes('POST /v1/syndicate/builder'));
    assert(guide.includes('GET /v1/syndicate') && !guide.includes('GET /v1/syndicate/status'));

    const mcp = fs.readFileSync('omerta-mcp/index.js', 'utf8');
    assert(mcp.includes("version: '1.6.0'"));
    assert(mcp.includes("'balanced', 'trade', 'empire', 'retainers', 'scores', 'hotloot'"));

    const gw = fs.readFileSync('src/agentgateway.ts', 'utf8');
    assert(gw.includes("'POST /v1/auth/email/start'") && !gw.includes("'POST /v1/auth/email/request'"));
  });

  console.log(`✅ prelaunch-ops-security: ${passed} test groups passed`);
} finally {
  await pool.end();
}
