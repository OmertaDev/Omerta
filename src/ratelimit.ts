import type { DomainValue } from './types.ts';
import { capoPerksOf } from './rules.ts';

interface MemoryBucket {
  tokens: number;
  updatedAt: number;
}
const buckets = new Map<string, MemoryBucket>(); // key → {tokens, updatedAt}

const BUCKET_TTL_MS = 5 * 60_000;
const MAX_BUCKETS = 50_000;
let sweeper: ReturnType<typeof setInterval> | null = null;
function ensureSweeper() {
  if (sweeper) return;
  sweeper = setInterval(() => {
    const cutoff = Date.now() - BUCKET_TTL_MS;
    for (const [k, b] of buckets) if (b.updatedAt < cutoff) buckets.delete(k);
  }, BUCKET_TTL_MS);
  sweeper.unref?.(); // never hold the process open (clean test/CLI exit)
}

function takeMemory(key: string, ratePerSec: number, burst: number, now = Date.now()) {
  ensureSweeper();
  let b = buckets.get(key);
  if (!b) {
    if (buckets.size >= MAX_BUCKETS) {
      const cutoff = now - BUCKET_TTL_MS;
      for (const [k, entry] of buckets) {
        if (entry.updatedAt < cutoff) buckets.delete(k);
        if (buckets.size < MAX_BUCKETS) break;
      }
      if (buckets.size >= MAX_BUCKETS) {
        const oldest = buckets.keys().next().value;
        if (oldest !== undefined) buckets.delete(oldest);
      }
    }
    b = { tokens: burst, updatedAt: now };
  }
  const elapsedSec = Math.max(0, (now - b.updatedAt) / 1000);
  b.tokens = Math.min(burst, b.tokens + elapsedSec * ratePerSec);
  b.updatedAt = now;
  if (b.tokens >= 1) {
    b.tokens -= 1;
    buckets.delete(key);
    buckets.set(key, b);
    return { ok: true };
  }
  buckets.delete(key);
  buckets.set(key, b);
  return { ok: false, retryAfter: Math.max(1, Math.ceil((1 - b.tokens) / ratePerSec)) };
}

let redis: DomainValue = null;
// Wave 35 (#46): Authoritative Redis TIME inside Lua (no cross-replica Node clock skew) +
// registered via defineCommand so ioredis transmits SHA-1 via EVALSHA instead of raw script text.
const REDIS_TOKEN_BUCKET_LUA = `
local rate = tonumber(ARGV[1])
local burst = tonumber(ARGV[2])
local ttl_ms = tonumber(ARGV[3])
local t = redis.call('TIME')
local now_ms = (tonumber(t[1]) * 1000) + math.floor(tonumber(t[2]) / 1000)
local vals = redis.call('HMGET', KEYS[1], 'tokens', 'ts')
local tokens = tonumber(vals[1])
local ts = tonumber(vals[2])
if tokens == nil or ts == nil then
  tokens = burst
  ts = now_ms
else
  local elapsed = math.max(0, (now_ms - ts) / 1000.0)
  tokens = math.min(burst, tokens + elapsed * rate)
  ts = now_ms
end
local ok = 0
local retry_ms = 1000
if tokens >= 1.0 then
  tokens = tokens - 1.0
  ok = 1
  retry_ms = 0
else
  retry_ms = math.ceil(((1.0 - tokens) / rate) * 1000.0)
end
redis.call('HSET', KEYS[1], 'tokens', tostring(tokens), 'ts', tostring(ts))
redis.call('PEXPIRE', KEYS[1], ttl_ms)
return { ok, retry_ms }
`;
export const REDIS_TOKEN_BUCKET_SCRIPT = REDIS_TOKEN_BUCKET_LUA;
async function takeRedis(key: string, ratePerSec: number, burst: number) {
  const safeRate = Number.isFinite(Number(ratePerSec)) && Number(ratePerSec) > 0 ? Number(ratePerSec) : 1;
  const safeBurst = Number.isFinite(Number(burst)) && Number(burst) > 0 ? Number(burst) : 1;
  const ttlMs = Math.max(5000, Math.ceil((safeBurst / safeRate) * 1000 * 2));
  try {
    const res = typeof redis.takeTokenBucket === 'function'
      ? await redis.takeTokenBucket(`rl:${key}`, String(safeRate), String(safeBurst), String(ttlMs))
      : await redis.eval(REDIS_TOKEN_BUCKET_LUA, 1, `rl:${key}`, String(safeRate), String(safeBurst), String(ttlMs));
    const ok = Number(Array.isArray(res) ? res[0] : 0) === 1;
    const rawRetry = Number(Array.isArray(res) ? res[1] : 1000);
    const retryMs = Number.isFinite(rawRetry) ? Math.max(1000, rawRetry) : 1000;
    if (ok) return { ok: true };
    return { ok: false, retryAfter: Math.max(1, Math.ceil(retryMs / 1000)) };
  } catch (err: DomainValue) {
    console.warn('[ratelimit] redis fallback to local memory bucket:', err?.message || err);
    return takeMemory(key, safeRate, safeBurst);
  }
}

export async function closeRateLimiter() {
  if (sweeper) {
    clearInterval(sweeper);
    sweeper = null;
  }
  const r = redis;
  redis = null;
  if (r) {
    try { await r.quit(); } catch { try { r.disconnect(); } catch { /* ignore */ } }
  }
}

export function rateLimitsEnabled() {
  if (process.env.RATE_LIMIT === 'off') return false;
  return process.env.NODE_ENV === 'production' || process.env.RATE_LIMIT === 'on' || !!process.env.DATABASE_URL;
}

export async function initRateLimiter() {
  if (process.env.REDIS_URL) {
    if (redis) {
      const prev = redis;
      redis = null;
      try { await prev.quit(); } catch { try { prev.disconnect(); } catch { /* ignore */ } }
    }
    const ioredisMod: DomainValue = await import('ioredis');
    const Redis = ioredisMod.default || ioredisMod;
    redis = new Redis(process.env.REDIS_URL, {
      connectTimeout: 2500,
      commandTimeout: 1500,
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
    });
    if (typeof redis.defineCommand === 'function') {
      redis.defineCommand('takeTokenBucket', { numberOfKeys: 1, lua: REDIS_TOKEN_BUCKET_LUA });
    }
    redis.on('error', (err: DomainValue) => {
      console.warn('[ratelimit] redis connection error (local fallback active):', err?.message || err);
    });
    console.log('[ratelimit] redis-backed atomic buckets (EVALSHA + Redis TIME)');
  }
}

const AGENT_RATE = 1 / 3, AGENT_BURST = 1;   // §10.2: hard, no burst
const SWAP_RATE = 6 / 60, SWAP_BURST = 6;    // 6 per minute

export async function checkAuthRateLimit({ ip }: { ip?: string }) {
  const take = redis ? takeRedis : takeMemory;
  const rate = Number(process.env.RATE_AUTH_PER_SEC || 1);
  const burst = Number(process.env.RATE_AUTH_BURST || 20);
  const r = await take(`auth:${ip || 'unknown'}`, rate, burst);
  return r.ok ? null : { retryAfter: r.retryAfter };
}

export async function checkReadLimit({ accountId }: { accountId: string }) {
  const take = redis ? takeRedis : takeMemory;
  const rate = Number(process.env.RATE_READ_PER_SEC || 15);
  const burst = Number(process.env.RATE_READ_BURST || 60);
  const r = await take(`rd:${accountId}`, rate, burst);
  return r.ok ? null : { retryAfter: r.retryAfter };
}

export async function checkObservationLimit({ accountId }: { accountId: string }) {
  const take = redis ? takeRedis : takeMemory;
  const result = await take(`observation:${accountId}`, 3, 32);
  return result.ok ? null : { retryAfter: result.retryAfter };
}

export async function checkPublicRateLimit({ ip }: { ip?: string }) {
  const take = redis ? takeRedis : takeMemory;
  const rate = Number(process.env.RATE_PUBLIC_PER_SEC || 5);
  const burst = Number(process.env.RATE_PUBLIC_BURST || 30);
  const r = await take(`pub:${ip || 'unknown'}`, rate, burst);
  return r.ok ? null : { retryAfter: r.retryAfter };
}

export async function checkEmailProbeLimit({ ip, accountId }: { ip?: string; accountId?: string }) {
  const take = redis ? takeRedis : takeMemory;
  // Tight budget on email-change / email-ownership probes (default 5 per 15 minutes per IP & per account)
  // so free guest JWT rotation cannot enumerate registered or verified player emails.
  const rate = Number(process.env.RATE_EMAIL_PROBE_PER_SEC || (5 / 900));
  const burst = Number(process.env.RATE_EMAIL_PROBE_BURST || 5);
  if (ip) {
    const ipRes = await take(`eprobe:ip:${ip}`, rate, burst);
    if (!ipRes.ok) return { retryAfter: ipRes.retryAfter };
  }
  if (accountId) {
    const acctRes = await take(`eprobe:acct:${accountId}`, rate, burst);
    if (!acctRes.ok) return { retryAfter: acctRes.retryAfter };
  }
  return null;
}

export async function checkRateLimit({ accountId, agent, path, capoRecruits = 0, turnObservation = false, crimeChallenge = false, agentRead = false }: DomainValue) {
  const take = redis ? takeRedis : takeMemory;
  const humanRate = Number(process.env.RATE_HUMAN_PER_SEC || 1);
  const humanBurst = Number(process.env.RATE_HUMAN_BURST || 5);
  const agentRate = agent ? (capoPerksOf(capoRecruits).rate || AGENT_RATE) : null;
  const agentKey = turnObservation
    ? `a:turn:${accountId}`
    : crimeChallenge
      ? `a:challenge:${accountId}`
      : agentRead
        ? `a:read:${accountId}`
        : `a:${accountId}`;
  if (path === '/v1/swap' || /^\/v1\/business\/[^/]+\/launder$/.test(path)) {
    const swap = await take(`s:${accountId}`, SWAP_RATE, SWAP_BURST);
    if (!swap.ok) return { retryAfter: swap.retryAfter };
  }
  const main = agent
    ? await take(agentKey, agentRate, AGENT_BURST)
    : await take(`h:${accountId}`, humanRate, humanBurst);
  if (!main.ok) return { retryAfter: main.retryAfter };
  return null;
}
