// WAVE 17 — Structured Pino logging with redaction, Sentry/Ops 5xx telemetry hook,
// CSP violation reporting (/v1/csp-report) & enforcement mode, JSON API CSP hardening,
// Fastify Ajv schema validation, and extracted self-contained route modules.
process.env.MOD_KEY = 'test-mod-key';
process.env.RATE_LIMIT = 'off';

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildServer } from './server-fixture.js';
import {
  fastifyLoggerConfig,
  reportUnhandledError,
  __setErrorReportTransport,
  cspViolationSummary,
} from '../src/observability.ts';

const app = await buildServer();

try {
  // 1) Structured Pino logger config: quiet in test, structured + redacted in prod or when LOG_LEVEL is set
  assert.equal(fastifyLoggerConfig({ NODE_ENV: 'test' }), false, 'logger stays silent by default in tests');
  const prodLog = fastifyLoggerConfig({ NODE_ENV: 'production' });
  assert.equal(typeof prodLog, 'object');
  assert.equal(prodLog.level, 'info');
  assert(prodLog.redact.paths.includes('req.headers.authorization'), 'redacts bearer authorization headers');
  assert(prodLog.redact.paths.includes('req.headers.cookie'), 'redacts cookie headers');
  assert(prodLog.redact.paths.includes('*.bootstrapSecret'), 'redacts bootstrap secrets');

  // 2) Sentry + Ops webhook 5xx error reporting hook
  const reported = [];
  __setErrorReportTransport(async (kind, url, payload) => {
    reported.push({ kind, url, payload });
  });
  process.env.SENTRY_DSN = 'https://publickey123@o123.ingest.sentry.io/456789';
  process.env.OPS_ERROR_WEBHOOK_URL = 'https://discord.com/api/webhooks/111111111111111111/TestWebhookToken1234567890';
  const okSent = await reportUnhandledError(new Error('synthetic_crash_wave17'), {
    service: 'omerta-api',
    surface: 'http',
    method: 'POST',
    url: '/v1/test?secret=redacted',
    reqId: 'req-w17-1',
    statusCode: 500,
  });
  assert.equal(okSent, true);
  assert.equal(reported.length, 2, 'reports to both Sentry envelope endpoint and Ops webhook');
  assert(reported.some((r) => r.kind === 'sentry' && r.url === 'https://o123.ingest.sentry.io/api/456789/envelope/'));
  assert(reported.some((r) => r.kind === 'webhook' && r.payload.url === '/v1/test'), 'strips query params from reported URLs');
  delete process.env.SENTRY_DSN;
  delete process.env.OPS_ERROR_WEBHOOK_URL;

  // 3) CSP headers (report-uri on HTML, strict default-src 'none' on JSON API, CSP_ENFORCE toggle)
  const htmlRes = await app.inject({ method: 'GET', url: '/blotter' });
  assert.equal(htmlRes.statusCode, 200);
  const ro = String(htmlRes.headers['content-security-policy-report-only'] || '');
  assert(ro.includes('report-uri /v1/csp-report'), 'HTML CSP-Report-Only wires report-uri /v1/csp-report');

  const jsonRes = await app.inject({ method: 'GET', url: '/v1/city' });
  assert.equal(jsonRes.statusCode, 200);
  assert.equal(jsonRes.headers['content-security-policy'], "default-src 'none'; frame-ancestors 'none'", 'JSON API responses enforce strict CSP');

  process.env.CSP_ENFORCE = 'on';
  const enforcedHtml = await app.inject({ method: 'GET', url: '/blotter' });
  assert(String(enforcedHtml.headers['content-security-policy'] || '').includes('report-uri /v1/csp-report'), 'CSP_ENFORCE=on switches HTML to enforced Content-Security-Policy');
  delete process.env.CSP_ENFORCE;

  // 4) POST /v1/csp-report (both application/csp-report and application/json) + mod integrations visibility
  const rep1 = await app.inject({
    method: 'POST',
    url: '/v1/csp-report',
    headers: { 'content-type': 'application/csp-report' },
    payload: JSON.stringify({
      'csp-report': {
        'document-uri': 'https://www.omerta.fun/?token=secret',
        'effective-directive': 'script-src',
        'blocked-uri': 'https://evil.example/x.js?k=1',
      },
    }),
  });
  assert.equal(rep1.statusCode, 204);
  const cspSum = cspViolationSummary();
  assert(cspSum.total >= 1);
  assert.equal(cspSum.byDirective['script-src'], 1);
  assert.equal(cspSum.recent.at(-1).documentUri, 'https://www.omerta.fun/', 'strips query strings from CSP reports');

  const modInt = await app.inject({
    method: 'GET',
    url: '/v1/mod/integrations',
    headers: { 'x-mod-key': 'test-mod-key' },
  });
  assert.equal(modInt.statusCode, 200);
  const modBody = modInt.json();
  assert(modBody.observability && typeof modBody.observability.cspMode === 'string', '/v1/mod/integrations exposes observability status');
  assert(modBody.csp && modBody.csp.total >= 1, '/v1/mod/integrations exposes CSP violation summary');

  // 5) Fastify Ajv schema validation rejects wrong payload types cleanly (400 bad_request)
  const badSchema = await app.inject({
    method: 'POST',
    url: '/v1/auth/email/start',
    payload: { email: { nested: 'object' } },
  });
  assert.equal(badSchema.statusCode, 400);
  assert.equal(badSchema.json().error, 'bad_request');

  // 6) Extracted route modules (wire, market, alerts, social-hub) remain mounted and functional
  const mkt = await app.inject({ method: 'GET', url: '/v1/market' });
  assert.equal(mkt.statusCode, 200);
  const ev = await app.inject({ method: 'GET', url: '/v1/events' });
  assert.equal(ev.statusCode, 200);
  const fair = await app.inject({ method: 'GET', url: '/v1/fairness' });
  assert.equal(fair.statusCode, 200);

  // 7) Backup script supports client-side encryption + custom S3/R2 endpoint
  const backupSrc = readFileSync(new URL('../tools/backup.sh', import.meta.url), 'utf8');
  assert(backupSrc.includes('BACKUP_PASSPHRASE') && backupSrc.includes('openssl enc -aes-256-cbc'), 'backup.sh supports passphrase encryption');
  assert(backupSrc.includes('BACKUP_S3_ENDPOINT') && backupSrc.includes('--endpoint-url'), 'backup.sh supports S3/R2 custom endpoints');

  console.log('✅ WAVE 17 test passed — structured Pino logger redaction, Sentry/Ops 5xx hook, CSP reporting & enforcement toggle, Ajv schemas, extracted route modules, and encrypted off-site backup support verified.');
} finally {
  delete process.env.SENTRY_DSN;
  delete process.env.OPS_ERROR_WEBHOOK_URL;
  delete process.env.CSP_ENFORCE;
  await app.close();
}
