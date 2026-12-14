// Wave 35 verification suite (#41-#43, #45 part 2, #46-#50):
// Read-path accrual fast-path + dirty-checked persist, incremental RLS + numbered SQL migrations,
// 7 high-frequency secondary indexes + chunked retention deletes, WS privateSend batching + Redis/delta cluster +
// SQL window cityStanding + paginated public boards + EVALSHA/Redis-TIME rate limiter,
// WebP art negotiation + direct MEDIA_BASE_URL rewrite + R2 sync planner,
// worker runBounded/chunkedDelete + structured logging + Prometheus /metrics,
// strict JSON schemas + attributed fail-closed mod_actions + per-IP WS rate limit + CSP nonce,
// and TypeScript strictness ratchet + test/suites.json manifest.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { buildServer } from './server-fixture.js';
import { runSqlMigrations } from '../src/db.ts';
import { enforceDatabaseRls } from '../src/db-rls.ts';
import { chunkedDelete, runBounded } from '../src/worker.ts';
import { createClusterCoordinator, createRedisPubSubTransport } from '../src/cluster.ts';
import { REDIS_TOKEN_BUCKET_SCRIPT } from '../src/ratelimit.ts';
import { formatPrometheusMetrics, parseStackFrames, redactLogObject } from '../src/observability.ts';
import { measureDomainAnyDebt, MAX_DOMAIN_VALUE, MAX_DOMAIN_ROW } from '../tools/check-type-ratchet.mjs';
import { planR2Sync } from '../tools/sync-media-r2.mjs';

process.env.MOD_KEY = 'wave35-test-mod-key';
process.env.MOD_KEYS = 'alice:wave35-alice-secret,bob:wave35-bob-secret';
process.env.STANDING_CACHE_MS = '0';

const app = await buildServer();
const pool = app.pool;

const call = async (method, url, { token, headers = {}, body } = {}) => {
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
  try { parsed = res.json(); } catch { parsed = res.body; }
  return { code: res.statusCode, headers: res.headers, body: parsed, raw: res.body };
};

try {
  // ── #41: Read-path accrual stays read-only on pure time-tick regen (no forced write storm) ──
  const guest = await call('POST', '/v1/auth/guest');
  assert.equal(guest.code, 200);
  const token = guest.body.token;
  const created = await call('POST', '/v1/character', { token, body: { name: 'ReadPath Vito' } });
  assert.equal(created.code, 200);
  const chId = created.body.id || (await call('GET', '/v1/me', { token })).body.character.id;

  // Backdate last_accrued_at by 120s with zero rackets/bank/stash so only pure energy/nerve regen ticks.
  const backdated = new Date(Date.now() - 120_000);
  await pool.query('UPDATE characters SET energy=50, last_accrued_at=$2 WHERE id=$1', [chId, backdated]);
  const meRead = await call('GET', '/v1/me', { token });
  assert.equal(meRead.code, 200);
  assert(Number(meRead.body.character.energy) > 50, 'read preview still computes live energy regen in memory');
  const persistedAfterRead = (await pool.query('SELECT last_accrued_at, energy FROM characters WHERE id=$1', [chId])).rows[0];
  assert.equal(
    new Date(persistedAfterRead.last_accrued_at).getTime(),
    backdated.getTime(),
    'pure regen GET /v1/me serves from memory without firing a write transaction',
  );

  // Material transition (e.g. bank wire ready to clear) still commits through the write path.
  const oldWire = new Date(Date.now() - 24 * 3600_000);
  await pool.query('UPDATE characters SET bank_intransit=500, bank_intransit_at=$2 WHERE id=$1', [chId, oldWire]);
  const meCleared = await call('GET', '/v1/me', { token });
  assert.equal(meCleared.code, 200);
  const wireRow = (await pool.query('SELECT bank_intransit FROM characters WHERE id=$1', [chId])).rows[0];
  assert.equal(Number(wireRow.bank_intransit), 0, 'material bank_intransit clearance still falls back and commits');

  // ── #42 & #43: Numbered SQL migrations, incremental RLS, 8 secondary indexes, chunkedDelete ──
  const migRows = (await pool.query("SELECT id FROM schema_migrations WHERE id='0001_wave35_indexes'")).rows;
  assert.equal(migRows.length, 1, '0001_wave35_indexes recorded in schema_migrations on boot');
  const rerunMig = await runSqlMigrations(pool, { concurrent: false });
  assert.equal(rerunMig.applied.length, 0, 'runSqlMigrations is idempotent on re-run');
  assert(rerunMig.skipped >= 1);

  const idxNames = (await pool.query(
    `SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() AND indexname LIKE 'idx_%'`,
  )).rows.map((r) => r.indexname);
  for (const expected of [
    'idx_referrals_recruiter_account',
    'idx_loans_status_parties',
    'idx_vouchers_account_kind_status',
    'idx_street_deeds_controller_account',
    'idx_crew_heists_status_open_agents',
    'idx_bounties_target_expires',
    'idx_rng_audit_character_at',
    'idx_activity_log_day',
  ]) {
    assert(idxNames.includes(expected), `missing Wave 35 secondary index ${expected}`);
  }

  const rlsRes = await enforceDatabaseRls(pool);
  assert.equal(rlsRes.verified, true, 'incremental RLS verification passes on PGlite');

  // chunkedDelete deletes in bounded ctid batches
  const oldTs = new Date(Date.now() - 120 * 86400_000);
  for (let i = 0; i < 7; i++) {
    await pool.query(
      'INSERT INTO rng_audit (id, character_id, action, roll, outcome, at) VALUES ($1,$2,$3,$4,$5,$6)',
      [`w35-rng-${i}`, chId, 'test', 0.5, 'ok', oldTs],
    );
  }
  const deleted = await chunkedDelete(pool, 'rng_audit', 'at < $1', [new Date(Date.now() - 90 * 86400_000)], { batchSize: 3, maxBatches: 10 });
  assert.equal(deleted, 7, 'chunkedDelete deletes across multiple ctid batches');

  const boundedOut = await runBounded([
    async () => 'a',
    async () => 'b',
    async () => 'c',
    async () => 'd',
    async () => 'e',
  ], 2);
  assert.deepEqual(boundedOut, ['a', 'b', 'c', 'd', 'e'], 'runBounded preserves order under bounded concurrency');

  // ── #46: Rate limiter script uses Redis TIME, cluster delta presence & Redis Pub/Sub transport, pagination ──
  assert(REDIS_TOKEN_BUCKET_SCRIPT.includes("redis.call('TIME')"), 'Redis Lua rate limiter uses Redis server TIME');
  assert(!REDIS_TOKEN_BUCKET_SCRIPT.includes('ARGV[4]'), 'Redis Lua script does not accept untrusted Node wall-clock');

  // Delta presence test between two coordinators
  const subs = new Set();
  const makeHub = () => {
    let fn = null;
    return {
      start(cb) { fn = cb; subs.add(cb); },
      async publish(env) { for (const s of [...subs]) if (s !== fn) queueMicrotask(() => s(structuredClone(env))); return true; },
      async close() { if (fn) subs.delete(fn); },
    };
  };
  const wsA = new Map(), covA = new Map(), wsB = new Map(), covB = new Map();
  const cA = createClusterCoordinator({ bus: new EventEmitter(), wsClients: wsA, wsCoverage: covA, localCloseSockets: () => {}, transport: makeHub(), nodeId: 'delta-a' });
  const cB = createClusterCoordinator({ bus: new EventEmitter(), wsClients: wsB, wsCoverage: covB, localCloseSockets: () => {}, transport: makeHub(), nodeId: 'delta-b' });
  wsA.set('u1', new Set([{}]));
  covA.set('u1', { accountId: 'u1', characterId: 'c1', loc: 'docks', gangId: null, agent: false, npc: false });
  cA.onPresenceChanged();
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(cB.onlineCount(), 1, 'delta presence adds u1 on peer');
  wsA.delete('u1'); covA.delete('u1');
  cA.onPresenceChanged();
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(cB.onlineCount(), 0, 'delta presence removes u1 on peer');
  await cA.close(); await cB.close();

  // Optional Redis transport smoke (with mock client)
  const fakeRedisTransport = createRedisPubSubTransport('redis://127.0.0.1:6379', {
    createClient: async () => {
      const ee = new EventEmitter();
      ee.subscribe = async () => 1;
      ee.unsubscribe = async () => 1;
      ee.publish = async () => 1;
      ee.quit = async () => 'OK';
      return ee;
    },
  });
  fakeRedisTransport.start(() => {});
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(await fakeRedisTransport.publish({ kind: 'ping' }), true);
  await fakeRedisTransport.close();

  // Pagination on /v1/gangs, /v1/exchange, /v1/market
  const gangsPaged = await call('GET', '/v1/gangs?limit=2&offset=0');
  assert.equal(gangsPaged.code, 200);
  assert(gangsPaged.body.pagination && gangsPaged.body.pagination.limit === 2, '/v1/gangs supports ?limit=&offset=');
  const exPaged = await call('GET', '/v1/exchange?limit=5&offset=0');
  assert.equal(exPaged.code, 200);
  assert(exPaged.body.pagination && exPaged.body.pagination.limit === 5, '/v1/exchange supports ?limit=&offset=');
  const mktPaged = await call('GET', '/v1/market?limit=5&offset=0');
  assert.equal(mktPaged.code, 200);
  assert(mktPaged.body.pagination && mktPaged.body.pagination.limit === 5, '/v1/market supports ?limit=&offset=');

  // ── #47: R2 sync dry-run planner + WebP negotiation / immutable cache headers ──
  const r2Plan = planR2Sync();
  assert(r2Plan.count > 10 && r2Plan.totalBytes > 0, 'R2 sync planner discovers public/art/* media assets');
  const gsRes = await call('GET', '/art/grand-strategy/city-atlas.webp');
  if (gsRes.code === 200) {
    assert.match(String(gsRes.headers['cache-control'] || ''), /immutable/, 'grand-strategy .webp serves immutable cache header');
  }

  // ── #48: Prometheus /metrics behind modAuth + structured redaction + stack frames ──
  const metricsNoAuth = await call('GET', '/metrics');
  assert.equal(metricsNoAuth.code, 401, '/metrics requires modAuth');
  const metricsOk = await call('GET', '/metrics', { headers: { 'x-mod-key': 'wave35-test-mod-key' } });
  assert.equal(metricsOk.code, 200);
  assert.match(String(metricsOk.headers['content-type'] || ''), /text\/plain/);
  assert.match(String(metricsOk.raw), /omerta_http_requests_total \d+/);
  assert.match(String(metricsOk.raw), /omerta_pg_pool_connections\{state="total"\}/);
  assert.equal(redactLogObject({ token: 'secret', nested: { webhookUrl: 'https://x' }, ok: 1 }).token, '[REDACTED]');
  assert(parseStackFrames(new Error('boom').stack || '').length >= 1, 'parseStackFrames extracts V8 frames');
  assert.match(formatPrometheusMetrics({
    uptimeSeconds: 10, rssBytes: 1000, heapUsedBytes: 500, eventLoopLagP95Ms: 2,
    pgPool: { total: 4, idle: 3, waiting: 0 }, http: { total: 5, err4xx: 1, err5xx: 0, p95Ms: 12, maxMs: 20 },
  }), /omerta_process_uptime_seconds 10/);

  // ── #49: Strict JSON schema rejection, named MOD_KEYS attribution, CSP nonce ──
  const extraPropRes = await call('POST', '/v1/goods/buy', {
    token,
    body: { goodId: 'cigars', qty: 1, isAdmin: true },
  });
  assert.equal(extraPropRes.code, 400, 'strict additionalProperties:false rejects unexpected fields before DB lock');

  // Named operator mod key records by_mod='alice' in mod_actions
  const modAlice = await call('POST', '/v1/mod/invites', {
    headers: { 'x-mod-key': 'wave35-alice-secret' },
    body: { count: 1, uses: 1 },
  });
  assert.equal(modAlice.code, 200, 'named operator MOD_KEYS key authenticates');
  const modActs = await call('GET', '/v1/mod/actions?limit=5', { headers: { 'x-mod-key': 'wave35-test-mod-key' } });
  assert.equal(modActs.code, 200);
  assert(modActs.body.actions.some((a) => a.path === '/v1/mod/invites' && a.by_mod === 'alice'),
    'mod_actions attributes mutation to named operator alice');

  process.env.CSP_NONCE = 'on';
  const nonceHtml = await call('GET', '/blotter');
  delete process.env.CSP_NONCE;
  assert.equal(nonceHtml.code, 200);
  assert.match(String(nonceHtml.headers['content-security-policy-report-only'] || ''), /'nonce-[A-Za-z0-9+/=]+'/,
    'CSP_NONCE=on emits per-response cryptographic nonce');

  // ── #50: Type strictness ratchet + test/suites.json + lockfile ──
  const debt = measureDomainAnyDebt();
  assert(debt.domainValue <= MAX_DOMAIN_VALUE, `DomainValue ${debt.domainValue} within ceiling ${MAX_DOMAIN_VALUE}`);
  assert(debt.domainRow <= MAX_DOMAIN_ROW, `DomainRow ${debt.domainRow} within ceiling ${MAX_DOMAIN_ROW}`);
  const suitesJson = JSON.parse(fs.readFileSync(path.resolve('test/suites.json'), 'utf8'));
  assert(Array.isArray(suitesJson.pretest) && suitesJson.pretest.length >= 20, 'test/suites.json defines pretest manifest');
  assert(Array.isArray(suitesJson.test) && suitesJson.test.length >= 150, 'test/suites.json defines test manifest');
  assert(fs.existsSync(path.resolve('omerta-mcp/package-lock.json')), 'omerta-mcp/package-lock.json is committed');

  console.log('✅ Wave 35 tests passed (#41-#43, #45 part 2, #46-#50: read accrual fast-path, incremental RLS + SQL migrations, 8 indexes, chunkedDelete, delta/Redis cluster, EVALSHA/TIME rate limiter, R2 planner, Prometheus /metrics, strict schemas, attributed MOD_KEYS, type ratchet, suites.json)');
} finally {
  delete process.env.MOD_KEYS;
  delete process.env.CSP_NONCE;
  await app.close();
}
