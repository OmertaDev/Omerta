import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanQueryCalls } from './sqlscan.js';
import { makeDb } from '../src/db.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DML = /^\s*(select|insert|update|delete|with|values)\b/i;

const scan = new URL('../src/', import.meta.url);
const { readable, unreadable } = scanQueryCalls(fileURLToPath(scan), { root: ROOT });
const stmts = [];
const interpolated = [];
const skipped = [];

for (const r of readable) {
  if (r.interpolated) interpolated.push(r);
  else if (!DML.test(r.sql)) skipped.push(r);
  else stmts.push(r);
}

const pool = await makeDb();
const client = await pool.connect();
const failures = [];
let idx = 0;

try {
  for (const s of stmts) {
    const name = `pgq_${++idx}`;
    try {
      await client.query(`PREPARE ${name} AS ${s.sql}`);
      await client.query(`DEALLOCATE ${name}`);
    } catch (e) {
      failures.push({ ...s, error: e.message, hint: e.hint || '' });
    }
  }
} finally {
  client.release();
  await pool.end();
}

console.log(`pgquery — ${stmts.length} static statements prepared (${interpolated.length} interpolated, ${skipped.length} non-DML, ${unreadable.length} non-literal)`);

if (failures.length) {
  console.error(`✗ ${failures.length} statement(s) DO NOT PARSE on PostgreSQL:\n`);
  for (const f of failures) {
    console.error(`  ${f.where}`);
    console.error(`    ${f.error}${f.hint ? `\n    HINT: ${f.hint}` : ''}`);
    console.error(`    ${f.sql.replace(/\s+/g, ' ').slice(0, 220)}\n`);
  }
  process.exit(1);
}
console.log('✅ pgquery passed — every static SQL string in src/ parses and type-resolves on PostgreSQL.');
