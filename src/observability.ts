import type { DomainValue } from './types.ts';
import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';

export interface RequestLogContext {
  reqId?: string;
  method?: string;
  url?: string;
}

export const requestLogContext = new AsyncLocalStorage<RequestLogContext>();

export function getRequestLogContext(): RequestLogContext {
  return requestLogContext.getStore() || {};
}

const REDACT_KEYS = new Set([
  'authorization', 'cookie', 'sec-websocket-protocol', 'x-mod-key',
  'x-rwa-reviewer-key', 'bootstrapsecret', 'token', 'bottoken',
  'webhookurl', 'code', 'password', 'secret', 'privatekey',
]);

export function redactLogObject(input: unknown, depth = 0): unknown {
  if (depth > 4 || input == null || typeof input !== 'object') return input;
  if (Array.isArray(input)) return input.slice(0, 50).map((item) => redactLogObject(item, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
    if (REDACT_KEYS.has(k.toLowerCase())) out[k] = '[REDACTED]';
    else out[k] = redactLogObject(v, depth + 1);
  }
  return out;
}

export function logStructured(level: 'info' | 'warn' | 'error', event: string, fields: Record<string, unknown> = {}) {
  const ctx = getRequestLogContext();
  const redacted = redactLogObject(fields);
  const entry = {
    level,
    event,
    at: new Date().toISOString(),
    ...(ctx.reqId ? { reqId: ctx.reqId } : {}),
    ...(ctx.method ? { method: ctx.method } : {}),
    ...(ctx.url ? { url: ctx.url } : {}),
    ...(redacted && typeof redacted === 'object' ? (redacted as Record<string, unknown>) : {}),
  };
  const line = JSON.stringify(entry);
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.log(line);
}

export function parseStackFrames(stack: string) {
  const frames: Array<{ filename: string; function: string; lineno?: number; colno?: number }> = [];
  for (const line of String(stack || '').split('\n').slice(1, 25)) {
    const trimmed = line.trim();
    const m = /^at\s+(?:(.+?)\s+\()?(.+?):(\d+):(\d+)\)?$/.exec(trimmed);
    if (!m) continue;
    frames.push({
      function: m[1] || '<anonymous>',
      filename: m[2].replace(/^file:\/\/\/?/, ''),
      lineno: Number(m[3]),
      colno: Number(m[4]),
    });
  }
  return frames.reverse();
}

export function fastifyLoggerConfig(env: Record<string, string | undefined> | null = null) {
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
      const releaseSha = String(process.env.RENDER_GIT_COMMIT || process.env.GIT_SHA || '').trim();
      const frames = parseStackFrames(payload.stack);
      const body = JSON.stringify({
        event_id: eventId,
        timestamp: payload.at,
        platform: 'node',
        level: 'error',
        environment: process.env.NODE_ENV || 'production',
        ...(releaseSha ? { release: releaseSha } : {}),
        logger: payload.service,
        exception: {
          values: [{
            type: payload.name,
            value: payload.message,
            ...(frames.length ? { stacktrace: { frames } } : {}),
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

const promEscape = (v: string) => String(v || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');

export function formatPrometheusMetrics(snapshot: {
  uptimeSeconds: number;
  rssBytes: number;
  heapUsedBytes: number;
  eventLoopLagP95Ms: number;
  pgPool: { total: number; idle: number; waiting: number };
  http: { total: number; err4xx: number; err5xx: number; p95Ms: number; maxMs: number };
  routes?: Array<{ route: string; count: number; p95Ms: number }>;
  cluster?: { peers?: number; localOnline?: number; clusterOnline?: number };
  cspTotal?: number;
}) {
  const lines: string[] = [
    '# HELP omerta_process_uptime_seconds Process uptime in seconds',
    '# TYPE omerta_process_uptime_seconds gauge',
    `omerta_process_uptime_seconds ${Number(snapshot.uptimeSeconds || 0)}`,
    '# HELP omerta_process_rss_bytes Resident set size in bytes',
    '# TYPE omerta_process_rss_bytes gauge',
    `omerta_process_rss_bytes ${Number(snapshot.rssBytes || 0)}`,
    '# HELP omerta_process_heap_used_bytes V8 heap used in bytes',
    '# TYPE omerta_process_heap_used_bytes gauge',
    `omerta_process_heap_used_bytes ${Number(snapshot.heapUsedBytes || 0)}`,
    '# HELP omerta_event_loop_lag_p95_ms Event loop delay p95 in milliseconds',
    '# TYPE omerta_event_loop_lag_p95_ms gauge',
    `omerta_event_loop_lag_p95_ms ${Number(snapshot.eventLoopLagP95Ms || 0)}`,
    '# HELP omerta_pg_pool_connections PostgreSQL connection pool counts by state',
    '# TYPE omerta_pg_pool_connections gauge',
    `omerta_pg_pool_connections{state="total"} ${Number(snapshot.pgPool?.total || 0)}`,
    `omerta_pg_pool_connections{state="idle"} ${Number(snapshot.pgPool?.idle || 0)}`,
    `omerta_pg_pool_connections{state="waiting"} ${Number(snapshot.pgPool?.waiting || 0)}`,
    '# HELP omerta_http_requests_total Cumulative HTTP requests handled by this process',
    '# TYPE omerta_http_requests_total counter',
    `omerta_http_requests_total ${Number(snapshot.http?.total || 0)}`,
    '# HELP omerta_http_errors_total Cumulative HTTP error responses by class',
    '# TYPE omerta_http_errors_total counter',
    `omerta_http_errors_total{class="4xx"} ${Number(snapshot.http?.err4xx || 0)}`,
    `omerta_http_errors_total{class="5xx"} ${Number(snapshot.http?.err5xx || 0)}`,
    '# HELP omerta_http_latency_p95_ms Rolling HTTP response latency p95 in milliseconds',
    '# TYPE omerta_http_latency_p95_ms gauge',
    `omerta_http_latency_p95_ms ${Number(snapshot.http?.p95Ms || 0)}`,
    '# HELP omerta_http_latency_max_ms Rolling HTTP response latency max in milliseconds',
    '# TYPE omerta_http_latency_max_ms gauge',
    `omerta_http_latency_max_ms ${Number(snapshot.http?.maxMs || 0)}`,
    '# HELP omerta_csp_violations_total Cumulative CSP violation reports received',
    '# TYPE omerta_csp_violations_total counter',
    `omerta_csp_violations_total ${Number(snapshot.cspTotal ?? cspTotal)}`,
  ];
  if (snapshot.cluster) {
    lines.push(
      '# HELP omerta_ws_online_connections Live WebSocket online count',
      '# TYPE omerta_ws_online_connections gauge',
      `omerta_ws_online_connections{scope="local"} ${Number(snapshot.cluster.localOnline || 0)}`,
      `omerta_ws_online_connections{scope="cluster"} ${Number(snapshot.cluster.clusterOnline || 0)}`,
      '# HELP omerta_cluster_peers Active cluster peers',
      '# TYPE omerta_cluster_peers gauge',
      `omerta_cluster_peers ${Number(snapshot.cluster.peers || 0)}`,
    );
  }
  if (Array.isArray(snapshot.routes) && snapshot.routes.length) {
    const routes = snapshot.routes.slice(0, 250);
    lines.push(
      '# HELP omerta_http_route_requests_total Cumulative requests per API route',
      '# TYPE omerta_http_route_requests_total counter',
    );
    for (const r of routes) {
      const label = promEscape(r.route);
      lines.push(`omerta_http_route_requests_total{route="${label}"} ${Number(r.count || 0)}`);
    }
    lines.push(
      '# HELP omerta_http_route_latency_p95_ms Rolling p95 latency in ms per API route',
      '# TYPE omerta_http_route_latency_p95_ms gauge',
    );
    for (const r of routes) {
      const label = promEscape(r.route);
      lines.push(`omerta_http_route_latency_p95_ms{route="${label}"} ${Number(r.p95Ms || 0)}`);
    }
  }
  return `${lines.join('\n')}\n`;
}
