import crypto from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';

interface CacheEntry {
  at: number;
  body: string;
  etag: string;
}

const MAX_CACHE_ENTRIES = 256;
const entries = new Map<string, CacheEntry>();
const inFlight = new Map<string, Promise<CacheEntry>>();

export function publicCacheTtlMs(defaultMs = 15_000): number {
  if (process.env.PUBLIC_READ_CACHE_MS !== undefined) {
    return Math.max(0, Math.floor(Number(process.env.PUBLIC_READ_CACHE_MS) || 0));
  }
  return process.env.NODE_ENV === 'production' ? Math.max(0, Math.floor(defaultMs)) : 0;
}

export function clearPublicJsonCache(prefix?: string): void {
  if (!prefix) {
    entries.clear();
    return;
  }
  for (const key of entries.keys()) {
    if (key.startsWith(prefix)) entries.delete(key);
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
        pending = Promise.resolve()
          .then(() => opts.compute())
          .then((val) => {
            const built = serializeEntry(val);
            storeEntry(opts.key, built);
            return built;
          })
          .finally(() => {
            inFlight.delete(opts.key);
          });
        inFlight.set(opts.key, pending);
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
