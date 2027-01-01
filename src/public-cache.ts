import crypto from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';

interface CacheEntry {
  at: number;
  body: string;
  etag: string;
}

interface ValueCacheEntry<T = unknown> {
  at: number;
  value: T;
}

const MAX_CACHE_ENTRIES = 256;
const MAX_VALUE_CACHE_ENTRIES = 64;
const MAX_PREFIX_CLEAR_HISTORY = 256;
const entries = new Map<string, CacheEntry>();
const inFlight = new Map<string, Promise<CacheEntry>>();
const valueEntries = new Map<string, ValueCacheEntry>();
const valueInFlight = new Map<string, Promise<ValueCacheEntry>>();
let clearGeneration = 0;
let globalClearGeneration = 0;
const prefixClearGenerations = new Map<string, number>();

export function publicCacheTtlMs(defaultMs = 15_000): number {
  if (process.env.PUBLIC_READ_CACHE_MS !== undefined) {
    return Math.max(0, Math.floor(Number(process.env.PUBLIC_READ_CACHE_MS) || 0));
  }
  return process.env.NODE_ENV === 'production' ? Math.max(0, Math.floor(defaultMs)) : 0;
}

function wasClearedSince(key: string, startGen: number): boolean {
  if (globalClearGeneration > startGen) return true;
  for (const [prefix, gen] of prefixClearGenerations) {
    if (gen > startGen && key.startsWith(prefix)) return true;
  }
  return false;
}

export function clearPublicJsonCache(prefix?: string): void {
  clearGeneration += 1;
  if (!prefix) {
    globalClearGeneration = clearGeneration;
    prefixClearGenerations.clear();
    entries.clear();
    inFlight.clear();
    valueEntries.clear();
    valueInFlight.clear();
    return;
  }
  if (prefixClearGenerations.has(prefix)) prefixClearGenerations.delete(prefix);
  prefixClearGenerations.set(prefix, clearGeneration);
  while (prefixClearGenerations.size > MAX_PREFIX_CLEAR_HISTORY) {
    const oldest = prefixClearGenerations.keys().next().value;
    if (oldest === undefined) break;
    prefixClearGenerations.delete(oldest);
  }
  for (const key of entries.keys()) {
    if (key.startsWith(prefix)) entries.delete(key);
  }
  for (const key of inFlight.keys()) {
    if (key.startsWith(prefix)) inFlight.delete(key);
  }
  for (const key of valueEntries.keys()) {
    if (key.startsWith(prefix)) valueEntries.delete(key);
  }
  for (const key of valueInFlight.keys()) {
    if (key.startsWith(prefix)) valueInFlight.delete(key);
  }
}

function serializeEntry(value: unknown): CacheEntry {
  const body = JSON.stringify(value);
  const etag = `"${crypto.createHash('sha256').update(body).digest('hex').slice(0, 16)}"`;
  return { at: Date.now(), body, etag };
}

function storeEntry(key: string, entry: CacheEntry): void {
  if (entries.has(key)) entries.delete(key);
  entries.set(key, entry);
  while (entries.size > MAX_CACHE_ENTRIES) {
    const oldest = entries.keys().next().value;
    if (oldest === undefined) break;
    entries.delete(oldest);
  }
}

function storeValueEntry<T>(key: string, entry: ValueCacheEntry<T>): void {
  if (valueEntries.has(key)) valueEntries.delete(key);
  valueEntries.set(key, entry);
  while (valueEntries.size > MAX_VALUE_CACHE_ENTRIES) {
    const oldest = valueEntries.keys().next().value;
    if (oldest === undefined) break;
    valueEntries.delete(oldest);
  }
}

export async function getCachedValue<T>(opts: {
  key: string;
  ttlMs: number;
  compute: () => Promise<T> | T;
}): Promise<T> {
  const ttlMs = Math.max(0, Math.floor(opts.ttlMs));
  if (ttlMs <= 0) return await opts.compute();
  const now = Date.now();
  const hit = valueEntries.get(opts.key) as ValueCacheEntry<T> | undefined;
  if (hit && now - hit.at < ttlMs) return hit.value;
  let pending = valueInFlight.get(opts.key) as Promise<ValueCacheEntry<T>> | undefined;
  if (!pending) {
    const startGen = clearGeneration;
    const created: Promise<ValueCacheEntry<T>> = Promise.resolve()
      .then(() => opts.compute())
      .then((value) => {
        const built: ValueCacheEntry<T> = { at: Date.now(), value };
        if (!wasClearedSince(opts.key, startGen)) {
          storeValueEntry(opts.key, built);
        }
        return built;
      })
      .finally(() => {
        if (valueInFlight.get(opts.key) === created) valueInFlight.delete(opts.key);
      });
    pending = created;
    valueInFlight.set(opts.key, created);
  }
  return (await pending).value;
}

export async function sendCachedJson(
  req: FastifyRequest,
  reply: FastifyReply,
  opts: {
    key: string;
    ttlMs: number;
    cacheControl?: string;
    compute: () => Promise<unknown> | unknown;
  },
) {
  const ttlMs = Math.max(0, Math.floor(opts.ttlMs));
  const now = Date.now();
  let entry: CacheEntry | undefined;

  if (ttlMs > 0) {
    const hit = entries.get(opts.key);
    if (hit && now - hit.at < ttlMs) {
      entry = hit;
    } else {
      let pending = inFlight.get(opts.key);
      if (!pending) {
        const startGen = clearGeneration;
        const created = Promise.resolve()
          .then(() => opts.compute())
          .then((val) => {
            const built = serializeEntry(val);
            if (!wasClearedSince(opts.key, startGen)) {
              storeEntry(opts.key, built);
            }
            return built;
          })
          .finally(() => {
            if (inFlight.get(opts.key) === created) inFlight.delete(opts.key);
          });
        pending = created;
        inFlight.set(opts.key, created);
      }
      entry = await pending;
    }
  } else {
    entry = serializeEntry(await opts.compute());
  }

  reply.type('application/json; charset=utf-8');
  reply.header('etag', entry.etag);
  reply.header('Vary', 'Accept-Encoding');
  if (opts.cacheControl) reply.header('Cache-Control', opts.cacheControl);
  if (req.headers['if-none-match'] === entry.etag) {
    return reply.code(304).send();
  }
  return reply.send(entry.body);
}
