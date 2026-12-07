// Schema migration & lock-order verification on PGlite.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeDb, columnMigrations, migrateColumns } from '../src/db.ts';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCHEMA = fs.readFileSync(path.join(ROOT, 'schema.sql'), 'utf8');

const stmts = columnMigrations(SCHEMA);
assert(stmts.length > 50, 'columnMigrations extracts idempotent ADD COLUMN IF NOT EXISTS statements');
for (const s of stmts) {
  assert.match(s, /^ALTER TABLE \w+ ADD COLUMN IF NOT EXISTS \w+ /);
  assert(!/\b(?:PRIMARY KEY|UNIQUE|REFERENCES)\b/i.test(s), `Constraint leaked into ADD COLUMN: ${s}`);
}

const pool = await makeDb();
try {
  // Clean no-op on a freshly migrated database
  await migrateColumns(pool, SCHEMA);

  // Drop a later-added column and verify migrateColumns restores it idempotently
  await pool.query('ALTER TABLE characters DROP COLUMN IF EXISTS respect');
  const before = await pool.query(
    "SELECT column_name FROM information_schema.columns WHERE table_name='characters' AND column_name='respect'",
  );
  assert.equal(before.rows.length, 0);
  await migrateColumns(pool, SCHEMA);
  const after = await pool.query(
    "SELECT column_name FROM information_schema.columns WHERE table_name='characters' AND column_name='respect'",
  );
  assert.equal(after.rows.length, 1, 'dropped column is restored by migrateColumns');
} finally {
  await pool.end();
}

// Verify districts -> gangs lock ordering across all top-level functions holding both locks
{
  const candidates = ['sov', 'territory', 'social/gangs', 'economy', 'world', 'commission', 'diplomacy'];
  const offenders = [], both = [], unreadable = [];
  for (const base of candidates) {
    const rel = fs.existsSync(path.join(ROOT, `src/${base}.ts`)) ? `src/${base}.ts` : `src/${base}.js`;
    const text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    const lines = text.split('\n');
    let fn = null, body = [];
    const flush = () => {
      if (!fn) return;
      const src = body.join('\n');
      const at = (t) => {
        const m = src.match(new RegExp(`FROM ${t}\\b[\\s\\S]{0,200}?FOR UPDATE`));
        return m ? m.index : -1;
      };
      const dIdx = at('districts'), gIdx = at('gangs');
      if (dIdx >= 0 && gIdx >= 0) {
        both.push(`${rel}:${fn}`);
        if (gIdx < dIdx) offenders.push(`${rel}:${fn} locks gangs before districts`);
      }
      fn = null; body = [];
    };
    for (const line of lines) {
      const m = line.match(/^(?:export )?(?:async )?function (\w+)\s*[<(]/);
      if (m) { flush(); fn = m[1]; }
      else if (/^(?:export )?(?:const|let|class) /.test(line)) flush();
      if (fn) body.push(line);
    }
    flush();
    if (!/^(?:export )?(?:async )?function \w+\s*[<(]/m.test(text)) unreadable.push(rel);
  }
  assert.equal(unreadable.length, 0, `lock-order scan parsed no top-level function from: ${unreadable.join(', ')}`);
  assert(both.length >= 3, `expected >=3 functions holding both districts and gangs locks, found ${both.length}`);
  assert.equal(offenders.length, 0, `districts->gangs lock-order inversion: ${offenders.join('; ')}`);
}

console.log(`✅ Schema-integrity test passed — ${stmts.length} idempotent ADD COLUMN statements verified on PGlite + districts->gangs lock order clean.`);
