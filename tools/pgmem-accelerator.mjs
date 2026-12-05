// Test-only preload that caches pgsql-ast-parser ASTs for large DDL files (schema.sql)
// using Node's built-in v8 serializer in os.tmpdir(). Production code is untouched.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import v8 from 'node:v8';

const MIN_SQL_LENGTH = 50_000;
const memoryCache = new Map();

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
      if (typeof sql !== 'string' || sql.length < MIN_SQL_LENGTH) {
        return original.call(this, sql, options);
      }
      const key = createHash('sha256')
        .update(`${process.versions.node}:${pkgVersion}:${method}:${JSON.stringify(options ?? null)}:${sql}`)
        .digest('hex')
        .slice(0, 24);
      const inMem = memoryCache.get(key);
      if (inMem) {
        try {
          return v8.deserialize(inMem);
        } catch {
          memoryCache.delete(key);
        }
      }
      const cacheFile = path.join(os.tmpdir(), `omerta-sql-ast-${key}.v8`);
      try {
        const bytes = fs.readFileSync(cacheFile);
        const parsed = v8.deserialize(bytes);
        memoryCache.set(key, bytes);
        return parsed;
      } catch {
        // Cold cache or incompatible bytes; parse normally below.
      }
      const parsed = original.call(this, sql, options);
      try {
        const bytes = v8.serialize(parsed);
        memoryCache.set(key, bytes);
        const tempFile = `${cacheFile}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
        fs.writeFileSync(tempFile, bytes);
        try {
          fs.renameSync(tempFile, cacheFile);
        } catch {
          fs.rmSync(tempFile, { force: true });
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
