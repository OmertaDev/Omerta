// Test-only preload that caches pgsql-ast-parser ASTs in memory (bounded LRU) and persists
// large DDL ASTs (schema.sql) in os.tmpdir() using Node's built-in v8 serializer.
// Every hit returns a fresh v8.deserialize() clone so callers cannot observe shared mutation.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import v8 from 'node:v8';

const DISK_CACHE_MIN_SQL_LENGTH = 50_000;
const MAX_MEMORY_ENTRIES = 4096;
const memoryCache = new Map();

function remember(key, bytes) {
  if (memoryCache.has(key)) memoryCache.delete(key);
  else if (memoryCache.size >= MAX_MEMORY_ENTRIES) {
    memoryCache.delete(memoryCache.keys().next().value);
  }
  memoryCache.set(key, bytes);
}

try {
  const require = createRequire(import.meta.url);
  const parser = require('pgsql-ast-parser');
  const pkgVersion = (() => {
    try {
      return require('pgsql-ast-parser/package.json')?.version || '0';
    } catch {
      return '0';
    }
  })();

  for (const method of ['parse', 'parseWithComments']) {
    const original = parser?.[method];
    if (typeof original !== 'function') continue;
    parser[method] = function cachedParse(sql, options) {
      if (typeof sql !== 'string' || sql.length === 0) {
        return original.call(this, sql, options);
      }
      const optTag = options ? JSON.stringify(options) : '';
      const memKey = sql.length < 512
        ? `${method}:${optTag}:${sql}`
        : createHash('sha256')
          .update(`${process.versions.node}:${pkgVersion}:${method}:${optTag}:${sql}`)
          .digest('hex')
          .slice(0, 24);
      const inMem = memoryCache.get(memKey);
      if (inMem) {
        try {
          return v8.deserialize(inMem);
        } catch {
          memoryCache.delete(memKey);
        }
      }
      const useDisk = sql.length >= DISK_CACHE_MIN_SQL_LENGTH;
      const cacheFile = useDisk ? path.join(os.tmpdir(), `omerta-sql-ast-${memKey}.v8`) : null;
      if (cacheFile) {
        try {
          const bytes = fs.readFileSync(cacheFile);
          const parsed = v8.deserialize(bytes);
          remember(memKey, bytes);
          return parsed;
        } catch {
          // Cold cache or incompatible bytes; parse normally below.
        }
      }
      const parsed = original.call(this, sql, options);
      try {
        const bytes = v8.serialize(parsed);
        remember(memKey, bytes);
        if (cacheFile) {
          const tempFile = `${cacheFile}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
          fs.writeFileSync(tempFile, bytes);
          try {
            fs.renameSync(tempFile, cacheFile);
          } catch {
            fs.rmSync(tempFile, { force: true });
          }
        }
      } catch {
        // Caching is best-effort only.
      }
      return parsed;
    };
  }
} catch {
  // Fall back transparently if pgsql-ast-parser is absent.
}
