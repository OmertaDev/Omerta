import type { DomainValue } from './types.ts';
import { capoPerksOf } from './rules.ts';

const buckets = new Map<DomainValue, DomainValue>(); // key → {tokens, updatedAt}

const BUCKET_TTL_MS = 5 * 60_000;
let sweeper: DomainValue = null;
function ensureSweeper() {
  if (sweeper || process.env.REDIS_URL) return;
  sweeper = setInterval(() => {
    const cutoff = Date.now() - BUCKET_TTL_MS;
    for (const [k, b] of buckets) if (b.updatedAt < cutoff) buckets.delete(k);
  }, BUCKET_TTL_MS);
  sweeper.unref?.(); // never hold the process open (clean test/CLI exit)
}

function takeMemory(key: DomainValue, ratePerSec: DomainValue, burst: DomainValue, now = Date.now()) {
  ensureSweeper();
  const b = buckets.get(key) || { tokens: burst, updatedAt: now };
  b.tokens = Math.min(burst, b.tokens + ((now - b.updatedAt) / 1000) * ratePerSec);
  b.updatedAt = now;
  if (b.tokens >= 1) { b.tokens -= 1; buckets.set(key, b); return { ok: true }; }
  buckets.set(key, b);
  return { ok: false, retryAfter: Math.ceil((1 - b.tokens) / ratePerSec) };
}

let redis: DomainValue = null;
const REDIS_TAKE_LUA = `
local n = redis.call('INCR', KEYS[1])
local ttl = redis.call('PTTL', KEYS[1])
if n == 1 or ttl < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  ttl = tonumber(ARGV[1])
end
return { n, ttl }
`;
async function takeRedis(key: DomainValue, ratePerSec: DomainValue, burst: DomainValue) {
  const windowMs = Math.max(1000, Math.ceil((burst / ratePerSec) * 1000));
  try {
    const res = await redis.eval(REDIS_TAKE_LUA, 1, `rl:${key}`, windowMs);
    const n = Number(Array.isArray(res) ? res[0] : res);
    const ttl = Math.max(1000, Number(Array.isArray(res) ? res[1] : windowMs));
    if (n <= burst) return { ok: true };
    return { ok: false, retryAfter: Math.max(1, Math.ceil(ttl / 1000)) };
  } catch (err: DomainValue) {
    console.warn('[ratelimit] redis fallback to local memory bucket:', err?.message || err);
    return takeMemory(key, ratePerSec, burst);
  }
}

export function rateLimitsEnabled() {
  if (process.env.RATE_LIMIT === 'off') return false;
  return process.env.NODE_ENV === 'production' || process.env.RATE_LIMIT === 'on' || !!process.env.DATABASE_URL;
}

export async function initRateLimiter() {
  if (process.env.REDIS_URL) {
    const ioredisMod: DomainValue = await import('ioredis');
    const Redis = ioredisMod.default || ioredisMod;
    redis = new Redis(process.env.REDIS_URL, {
      connectTimeout: 2500,
      commandTimeout: 1500,
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
    });
    redis.on('error', (err: DomainValue) => {
      console.warn('[ratelimit] redis connection error (local fallback active):', err?.message || err);
    });
    console.log('[ratelimit] redis-backed atomic buckets');
  }
}

const AGENT_RATE = 1 / 3, AGENT_BURST = 1;   // §10.2: hard, no burst
const SWAP_RATE = 6 / 60, SWAP_BURST = 6;    // 6 per minute

export async function checkAuthRateLimit({ ip }: DomainValue) {
  const take = redis ? takeRedis : takeMemory;
  const rate = Number(process.env.RATE_AUTH_PER_SEC || 1);
  const burst = Number(process.env.RATE_AUTH_BURST || 20);
  const r = await take(`auth:${ip || 'unknown'}`, rate, burst);
  return r.ok ? null : { retryAfter: r.retryAfter };
}

export async function checkReadLimit({ accountId }: DomainValue) {
  const take = redis ? takeRedis : takeMemory;
  const rate = Number(process.env.RATE_READ_PER_SEC || 15);
  const burst = Number(process.env.RATE_READ_BURST || 60);
  const r = await take(`rd:${accountId}`, rate, burst);
  return r.ok ? null : { retryAfter: r.retryAfter };
}

export async function checkObservationLimit({ accountId }: DomainValue) {
  const take = redis ? takeRedis : takeMemory;
  const result = await take(`observation:${accountId}`, 3, 32);
  return result.ok ? null : { retryAfter: result.retryAfter };
}

export async function checkPublicRateLimit({ ip }: DomainValue) {
  const take = redis ? takeRedis : takeMemory;
  const rate = Number(process.env.RATE_PUBLIC_PER_SEC || 5);
  const burst = Number(process.env.RATE_PUBLIC_BURST || 30);
  const r = await take(`pub:${ip || 'unknown'}`, rate, burst);
  return r.ok ? null : { retryAfter: r.retryAfter };
}

export async function checkRateLimit({ accountId, agent, path, capoRecruits = 0, turnObservation = false, crimeChallenge = false }: DomainValue) {
  const take = redis ? takeRedis : takeMemory;
  const humanRate = Number(process.env.RATE_HUMAN_PER_SEC || 1);
  const humanBurst = Number(process.env.RATE_HUMAN_BURST || 5);
  const agentRate = agent ? (capoPerksOf(capoRecruits).rate || AGENT_RATE) : null;
  const agentKey = turnObservation ? `a:turn:${accountId}` : crimeChallenge ? `a:challenge:${accountId}` : `a:${accountId}`;
  const main = agent
    ? await take(agentKey, agentRate, AGENT_BURST)
    : await take(`h:${accountId}`, humanRate, humanBurst);
  if (!main.ok) return { retryAfter: main.retryAfter };
  if (path === '/v1/swap' || /^\/v1\/business\/[^/]+\/launder$/.test(path)) {
    const swap = await take(`s:${accountId}`, SWAP_RATE, SWAP_BURST);
    if (!swap.ok) return { retryAfter: swap.retryAfter };
  }
  return null;
}
