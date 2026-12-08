import type { DomainValue } from './types.ts';
import crypto from 'node:crypto';

export function fastifyLoggerConfig(env: DomainValue = null) {
  const level = (env ? env.LOG_LEVEL : process.env.LOG_LEVEL)
    || ((env ? env.NODE_ENV : process.env.NODE_ENV) === 'production' ? 'info' : '');
  if (!level) return false;
  return {
    level,
    redact: {
      paths: [
        'req.headers.authorization',
        'req.headers.cookie',
        'req.headers["sec-websocket-protocol"]',
        'req.headers["x-mod-key"]',
        'req.headers["x-rwa-reviewer-key"]',
        '*.bootstrapSecret',
        '*.token',
        '*.botToken',
        '*.webhookUrl',
        '*.code',
        '*.password',
      ],
      censor: '[REDACTED]',
    },
  };
}

interface ErrorReportPayload {
  service: string;
  surface: string;
  message: string;
  name: string;
  stack: string;
  method?: string;
  url?: string;
  reqId?: string;
  statusCode?: number;
  job?: string;
  at: string;
}

const REPORT_WINDOW_MS = 60_000;
const REPORT_MAX_PER_MIN = 10;
let reportTimestamps: number[] = [];

function parseSentryDsn(dsn: string) {
  try {
    const u = new URL(dsn);
    const pubKey = u.username;
    const projectId = u.pathname.replace(/^\/+|\/+$/g, '');
    if (!pubKey || !projectId || (u.protocol !== 'https:' && u.protocol !== 'http:')) return null;
    const envelopeUrl = `${u.protocol}//${u.host}/api/${projectId}/envelope/`;
    return { envelopeUrl, pubKey, dsn };
  } catch {
    return null;
  }
}

let transport = async (kind: 'sentry' | 'webhook', url: string, payload: ErrorReportPayload, meta?: { dsn?: string; pubKey?: string }) => {
  try {
    if (kind === 'sentry' && meta?.dsn && meta?.pubKey) {
      const eventId = crypto.randomBytes(16).toString('hex');
      const header = JSON.stringify({ event_id: eventId, dsn: meta.dsn, sent_at: payload.at });
      const itemHeader = JSON.stringify({ type: 'event' });
      const body = JSON.stringify({
        event_id: eventId,
        timestamp: payload.at,
        platform: 'node',
        level: 'error',
        environment: process.env.NODE_ENV || 'production',
        logger: payload.service,
        exception: {
          values: [{
            type: payload.name,
            value: payload.message,
          }],
        },
        tags: {
          surface: payload.surface,
          ...(payload.method ? { method: payload.method } : {}),
          ...(payload.job ? { job: payload.job } : {}),
        },
        extra: {
          url: payload.url || null,
          reqId: payload.reqId || null,
          statusCode: payload.statusCode || 500,
          stack: payload.stack.slice(0, 1500),
        },
      });
      const sentryRes = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-sentry-envelope',
          'x-sentry-auth': `Sentry sentry_version=7, sentry_key=${meta.pubKey}, sentry_client=omerta/1.6`,
        },
        signal: AbortSignal.timeout(5_000),
        body: `${header}\n${itemHeader}\n${body}`,
      });
      await sentryRes.body?.cancel().catch(() => {});
      return;
    }
    const line = `🚨 **OMERTÀ 5xx (${payload.surface})** ${payload.method || payload.job || ''} ${payload.url || ''} — \`${payload.name}: ${payload.message}\` (reqId: ${payload.reqId || 'n/a'})`.trim();
    const whRes = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: AbortSignal.timeout(5_000),
      body: JSON.stringify({ content: line, text: line }),
    });
    await whRes.body?.cancel().catch(() => {});
  } catch {
    /* never throw from error telemetry */
  }
};

export function __setErrorReportTransport(fn: DomainValue) {
  transport = fn;
}

export async function reportUnhandledError(
  err: DomainValue,
  ctx: { service?: string; surface: string; method?: string; url?: string; reqId?: string; statusCode?: number; job?: string },
) {
  const sentryDsn = String(process.env.SENTRY_DSN || '').trim();
  const webhookUrl = String(process.env.OPS_ERROR_WEBHOOK_URL || '').trim();
  if (!sentryDsn && !webhookUrl) return false;
  const now = Date.now();
  reportTimestamps = reportTimestamps.filter((t) => now - t < REPORT_WINDOW_MS);
  if (reportTimestamps.length >= REPORT_MAX_PER_MIN) return false;
  reportTimestamps.push(now);

  const payload: ErrorReportPayload = {
    service: ctx.service || 'omerta-api',
    surface: ctx.surface,
    name: String(err?.name || 'Error').slice(0, 80),
    message: String(err?.message || err || 'Unknown error').slice(0, 500),
    stack: String(err?.stack || '').slice(0, 1800),
    method: ctx.method,
    url: ctx.url ? String(ctx.url).split('?')[0].slice(0, 200) : undefined,
    reqId: ctx.reqId,
    statusCode: ctx.statusCode,
    job: ctx.job,
    at: new Date(now).toISOString(),
  };

  const tasks: Promise<void>[] = [];
  if (sentryDsn) {
    const parsed = parseSentryDsn(sentryDsn);
    if (parsed) tasks.push(transport('sentry', parsed.envelopeUrl, payload, { dsn: parsed.dsn, pubKey: parsed.pubKey }));
  }
  if (webhookUrl && /^https?:\/\//.test(webhookUrl)) {
    tasks.push(transport('webhook', webhookUrl, payload));
  }
  await Promise.allSettled(tasks);
  return tasks.length > 0;
}

export function observabilityStatus(env = process.env) {
  return {
    structuredLogs: Boolean(env.LOG_LEVEL || env.NODE_ENV === 'production'),
    sentryConfigured: Boolean(String(env.SENTRY_DSN || '').trim()),
    opsWebhookConfigured: Boolean(String(env.OPS_ERROR_WEBHOOK_URL || '').trim()),
    cspMode: env.CSP_ENFORCE === 'on' ? 'enforce' : 'report-only',
  };
}

interface CspReportEntry {
  directive: string;
  blockedUri: string;
  documentUri: string;
  at: string;
}

const CSP_RING_MAX = 50;
const CSP_ALLOWED_DIRECTIVES = new Set([
  'default-src', 'script-src', 'script-src-elem', 'script-src-attr',
  'style-src', 'style-src-elem', 'style-src-attr', 'img-src', 'media-src',
  'font-src', 'connect-src', 'frame-src', 'frame-ancestors', 'object-src',
  'base-uri', 'form-action', 'manifest-src', 'worker-src', 'child-src',
  'navigate-to', 'upgrade-insecure-requests', 'unknown',
]);
const cspRing: CspReportEntry[] = [];
let cspTotal = 0;
const cspByDirective = new Map<string, number>();

export function recordCspViolation(raw: DomainValue) {
  const rep = raw?.['csp-report'] && typeof raw['csp-report'] === 'object' ? raw['csp-report'] : raw;
  const rawDirective = String(rep?.['effective-directive'] || rep?.['violated-directive'] || 'unknown')
    .trim().toLowerCase().split(/\s+/)[0].slice(0, 80);
  const directive = CSP_ALLOWED_DIRECTIVES.has(rawDirective) ? rawDirective : 'other';
  const blockedUri = String(rep?.['blocked-uri'] || 'unknown').split('?')[0].slice(0, 200);
  const documentUri = String(rep?.['document-uri'] || '/').split('?')[0].slice(0, 200);
  const entry: CspReportEntry = { directive, blockedUri, documentUri, at: new Date().toISOString() };
  cspTotal++;
  cspByDirective.set(directive, (cspByDirective.get(directive) || 0) + 1);
  cspRing.push(entry);
  if (cspRing.length > CSP_RING_MAX) cspRing.shift();
  return entry;
}

export function cspViolationSummary() {
  return {
    mode: process.env.CSP_ENFORCE === 'on' ? 'enforce' : 'report-only',
    total: cspTotal,
    byDirective: Object.fromEntries(cspByDirective),
    recent: cspRing.slice(-10),
  };
}
