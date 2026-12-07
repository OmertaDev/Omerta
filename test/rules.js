import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { TABLES } from '../tools/extract-rules.js';

const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const source = read('../data/rules.js');
const gen = read('../src/rules.generated.ts');
const tail = read('../src/rules.tail.ts');
const facade = read('../src/rules.ts');

const genExports = [...gen.matchAll(/^export\s+(?:const|let|var|function|class)\s+([A-Za-z_$][\w$]*)/gm)].map((m) => m[1]);
assert.deepEqual(genExports.slice().sort(), TABLES.slice().sort(),
  'src/rules.generated.ts must export exactly the extractor\'s tables and nothing else');

for (const t of TABLES)
  assert.match(gen, new RegExp(`^export const ${t} = \\[`, 'm'), `${t} must be a plain array literal in the generated file`);

assert.equal(/^\s*import\s+(?!type\b)/m.test(gen), false,
  'src/rules.generated.ts must not import runtime modules — only erased type imports');

const sourceExports = [...source.matchAll(/^export\s+(?:const|let|var|function|class)\s+([A-Za-z_$][\w$]*)/gm)].map((m) => m[1]);
assert.deepEqual(sourceExports.slice().sort(), TABLES.slice().sort(),
  'data/rules.js must export exactly the current rule tables');
assert.equal(/^\s*import\s/m.test(source), false, 'data/rules.js must not import application logic');
for (const t of TABLES)
  assert.match(source, new RegExp(`^export const ${t} = \\[`, 'm'), `${t} must be a plain array literal in the rule source`);
const declarations = (text) => text.slice(text.indexOf('export const ')).replace(/\(\s*pl\s*\)\s*=>/g, '(pl) =>');
assert.equal(declarations(stripTypeScriptTypes(gen)), declarations(source),
  'generated rule declarations must match data/rules.js exactly; run node tools/extract-rules.js');

const extractor = read('../tools/extract-rules.js');
const addressed = [...extractor.matchAll(/new URL\('([^']+)'/g)].map((m) => m[1]);
assert.deepEqual(addressed, ['../data/rules.js', '../src/rules.generated.ts'],
  `tools/extract-rules.js may address only the current source and generated tables. It addresses: ${addressed.join(', ')}`);
assert.equal((extractor.match(/writeFileSync/g) || []).length, 1, 'the extractor writes exactly one file');
assert.match(extractor, /writeFileSync\(new URL\('\.\.\/src\/rules\.generated\.ts'/,
  'the one file the extractor writes must be src/rules.generated.ts');
assert.match(extractor, /readFileSync\(sourcePath/, 'the extractor reads only the selected rule source');
assert.match(extractor, /process\.argv\[2\] \|\| fileURLToPath\(new URL\('\.\.\/data\/rules\.js'/,
  'the extractor defaults to the checked-in current rule tables');

const names = (src) => new Set([...src.matchAll(/^export\s+(?:const|let|var|function|class)\s+([A-Za-z_$][\w$]*)/gm)].map((m) => m[1]));
const overlap = [...names(gen)].filter((n) => names(tail).has(n));
assert.deepEqual(overlap, [], `the two halves both export: ${overlap.join(', ')}`);
assert.match(facade, /export \* from '\.\/rules\.generated\.ts';/, 'the facade re-exports the generated half');
assert.match(facade, /export \* from '\.\/rules\.tail\.ts';/, 'the facade re-exports the hand-written half');

const R = await import('../src/rules.ts');
for (const t of TABLES) assert(Array.isArray(R[t]) && R[t].length, `${t} reaches callers through the facade`);
assert.equal(typeof R.levelOf(1444), 'number', 'levelOf (tail) reads PACING (tail) and works');
assert.equal(R.recruitRankOf(5), 'The Talent Scout', 'recruitRankOf (tail) reads RECRUIT_MILESTONES (generated)');
assert.equal(R.crimeOf ? typeof R.crimeOf('pick') : 'object', 'object', 'a table lookup helper resolves');
assert.equal(R.ONBOARD_TASKS.some((t) => t.id === 'ob_repo'), false,
  'the removed "Star the repo" First-Week task must stay absent from the current rule source');

console.log(`✅ rules seam test passed — ${TABLES.length} extractor tables match data/rules.js.`);
