#!/usr/bin/env node
// Auto-pins TASK_PUZZLE_CATALOG_SOURCE (LF git blob + SHA-256) and verifies
// TASK_PUZZLE_ACTUAL_TABLES against physical schema.sql so schema appends no longer
// require manual hash/table-count calculation.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const schemaPath = path.join(root, 'schema.sql');
const catalogPath = path.join(root, 'tools', 'task-puzzle-native-catalog.js');
const checkOnly = process.argv.includes('--check');

const rawSchema = fs.readFileSync(schemaPath, 'utf8');
const lfSchema = rawSchema.replaceAll('\r\n', '\n');
assert(!lfSchema.includes('\r'), 'schema.sql must have uniform line endings');

const sha256 = crypto.createHash('sha256').update(lfSchema).digest('hex');
const blob = crypto.createHash('sha1').update(`blob ${Buffer.byteLength(lfSchema)}\0`).update(lfSchema).digest('hex');
const actualTables = (lfSchema.match(/^CREATE TABLE IF NOT EXISTS /gm) || []).length;

const rawCatalog = fs.readFileSync(catalogPath, 'utf8');
const eol = rawCatalog.includes('\r\n') ? '\r\n' : '\n';
const sourceLineRe = /export const TASK_PUZZLE_CATALOG_SOURCE=freeze\(\{file:'schema\.sql',mode:'100755',blob:'[0-9a-f]{40}',sha256:'[0-9a-f]{64}'\}\);/;
assert.match(rawCatalog, sourceLineRe, 'TASK_PUZZLE_CATALOG_SOURCE line not found in tools/task-puzzle-native-catalog.js');

let updated = rawCatalog.replace(
  sourceLineRe,
  `export const TASK_PUZZLE_CATALOG_SOURCE=freeze({file:'schema.sql',mode:'100755',blob:'${blob}',sha256:'${sha256}'});`,
);
const tableConstRe = /export const TASK_PUZZLE_ACTUAL_TABLES=\d+;/;
if (tableConstRe.test(updated)) {
  updated = updated.replace(tableConstRe, `export const TASK_PUZZLE_ACTUAL_TABLES=${actualTables};`);
}

if (checkOnly) {
  assert.equal(updated, rawCatalog, 'tools/task-puzzle-native-catalog.js is out of sync with schema.sql; run npm run schema:pin');
  console.log(`schema:pin check passed — ${actualTables} tables, blob=${blob}, sha256=${sha256}`);
} else {
  if (updated !== rawCatalog) {
    fs.writeFileSync(catalogPath, updated.replaceAll('\r\n', '\n').replaceAll('\n', eol));
  }
  const { taskPuzzleCatalogSource } = await import('./task-puzzle-native-catalog.js');
  const verified = taskPuzzleCatalogSource(lfSchema);
  assert.equal(verified.actualTables, actualTables);
  console.log(`schema:pin synced — ${actualTables} tables, blob=${blob}, sha256=${sha256}`);
}
