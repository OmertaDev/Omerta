// Exact successor comparison only. Runtime and native execution use current source.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { CRIME_MINIGAME_SOURCE as source, CRIME_MINIGAME_SOURCE_SHA256 } from './crime-minigame-source-data.js';
import { RETRO_UI_SOURCE, RETRO_UI_GENERATED_FILES, qualifyRetroUiRelease,
  retroUiPredecessorActual, retroUiHistoricalInput, retroUiHistoricalEntry,
  retroUiHistoricalRecord } from './retro-ui-source-compatibility.js';

// Historical fixtures project later reads. Actual-current admission must keep
// reading the real file, with all HEAD/index/hash checks applied independently.
const readActualPhysical = fs.readFileSync.bind(fs);

export { source as CRIME_MINIGAME_SOURCE };
export const CRIME_MINIGAME_PREDECESSOR = '8672b0147daced1d957ef772c9bb3fc07b327f81';
export const CRIME_MINIGAME_GENERATED_FILES = Object.freeze([
  'tools/crime-minigame-source-data.js',
  'knowledge/generated/graph.json', 'knowledge/generated/graph.mmd', 'knowledge/generated/graph-summary.md',
  'knowledge/generated/github-history.md', 'knowledge/generated/inventory.md',
  'knowledge/generated/modules.md', 'knowledge/generated/routes.md', 'knowledge/generated/documents.md',
  'knowledge/generated/schema.md',
  'tools/enterprise-native-questing-inputs.js',
]);
const flags = Object.freeze({ sourceOnly: true, runtime: false, native: false, migration: false,
  financial: false, activation: false, deployment: false, priorResultsTransferred: false });
const sha = (input) => createHash('sha256').update(input).digest('hex');
const blob = (input) => createHash('sha1').update('blob ' + Buffer.byteLength(input) + '\0').update(input).digest('hex');
const git = (...args) => execFileSync('git', ['--no-replace-objects', ...args], {
  encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024,
});
const known = (file) => typeof file === 'string' && Object.hasOwn(source.files || {}, file);
const owned = (file) => known(file) || typeof file === 'string' && Object.hasOwn(source.additions || {}, file);
const entry = (file, pin, kind) => kind === 'tree' ? `${pin.mode} blob ${pin.blob}\t${file}` : `${pin.mode} ${pin.blob} 0\t${file}`;
function canonical(input) {
  const buffer = Buffer.isBuffer(input), text = buffer ? input.toString('utf8') : input;
  if (buffer) assert(Buffer.from(text).equals(input), 'Lossless UTF-8 source required; lossless UTF-8 required');
  if (typeof text !== 'string' || /[\0\ufeff]/.test(text)) return null;
  const lf = text.replaceAll('\r\n', '\n');
  if (lf.includes('\r') || text !== lf && text !== lf.replaceAll('\n', '\r\n')) return null;
  return { buffer, lf };
}
function fingerprint(input, pin) {
  assert.equal(Buffer.byteLength(input), pin.bytes, 'Whole crime-minigame source length');
  assert.equal(sha(input), pin.sha256, 'Whole crime-minigame source SHA256');
  assert.equal(blob(input), pin.blob, 'Whole crime-minigame Git blob');
}
function definition() {
  assert.equal(source.status, 'SEALED', 'Crime-minigame successor must be explicitly sealed');
  assert.equal(source.phase, 'EXACT_CRIME_MINIGAME_SOURCE_COMPARISON_ONLY');
  assert.equal(source.predecessor, CRIME_MINIGAME_PREDECESSOR);
  assert.equal(sha(JSON.stringify(source)), CRIME_MINIGAME_SOURCE_SHA256);
  assert(Object.isFrozen(source) && Object.isFrozen(source.files) && Object.isFrozen(source.additions));
}
export function crimeMinigameSourceDataBytes(value) {
  return '// Exact crime-minigame historical comparison only; no execution or deployment results transferred.\n'
    + 'const freeze = value => { if (value && typeof value === "object") { Object.values(value).forEach(freeze); Object.freeze(value); } return value; };\n'
    + `export const CRIME_MINIGAME_SOURCE = freeze(${JSON.stringify(value, null, 2)});\n`
    + `export const CRIME_MINIGAME_SOURCE_SHA256 = '${sha(JSON.stringify(value))}';\n`;
}
export function qualifyCrimeMinigameRelease() {
  definition();
  for (const [revision, tree] of [[source.revision, source.tree], [source.predecessor, source.predecessorTree]])
    assert.equal(git('rev-parse', `${revision}^{tree}`).trim(), tree);
  git('merge-base', '--is-ancestor', source.predecessor, source.revision);
  git('merge-base', '--is-ancestor', source.revision, 'HEAD');
  const excluded = new Set(CRIME_MINIGAME_GENERATED_FILES);
  const changed = (kind) => git('diff', '--no-renames', '--name-only', '--diff-filter=' + kind,
    '-z', source.predecessor, source.revision).split('\0').filter((file) => file && !excluded.has(file));
  assert.deepEqual(Object.keys(source.files), changed('M'), 'Every modified successor domain has an exact inverse');
  assert.deepEqual(Object.keys(source.additions), changed('A'), 'Every successor addition has an exact full-source pin');
  assert.deepEqual(changed('DRTCUXB'), [], 'No unreviewed deletion, rename, type change or conflict');
  const allowedRetro = new Set([
    ...Object.keys(RETRO_UI_SOURCE.files || {}),
    ...Object.keys(RETRO_UI_SOURCE.additions || {}),
    ...RETRO_UI_GENERATED_FILES,
  ]);
  assert(git('diff', '--no-renames', '--name-only', '-z', source.revision, 'HEAD').split('\0')
    .filter(Boolean).every((file) => excluded.has(file) || allowedRetro.has(file)),
    'No unreviewed authored changes may follow the fixed successor candidate');
  qualifyRetroUiRelease();
  assert.equal(fs.readFileSync('tools/crime-minigame-source-data.js', 'utf8').replaceAll('\r\n', '\n'),
    crimeMinigameSourceDataBytes(source), 'The generated self-reference is exact data only');
  return Object.freeze({ files: Object.freeze([...Object.keys(source.files), ...Object.keys(source.additions)]), ...flags });
}
export function crimeMinigameActual(file) {
  definition(); assert(owned(file), 'Only explicitly pinned crime-minigame source domains');
  const pin = source.files[file]?.current || source.additions[file];
  let actual = retroUiPredecessorActual(file);
  if (!actual) {
    const rawHead = git('ls-tree', 'HEAD', '--', file).trim(), rawIndex = git('ls-files', '--stage', '--', file).trim();
    const stat = fs.lstatSync(file);
    assert(stat.isFile() && !stat.isSymbolicLink(), 'Regular physical reviewed source required');
    const descriptor = fs.openSync(file, 'r');
    let rawPhysical;
    try { rawPhysical = readActualPhysical(descriptor); } finally { fs.closeSync(descriptor); }
    const rawCommitted = execFileSync('git', ['--no-replace-objects', 'show', 'HEAD:' + file], { windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
    const match = rawHead.match(/^(100644|100755) blob ([a-f0-9]{40})\t/);
    assert(match, 'Genuine current HEAD must equal the reviewed minigame successor');
    actual = { head: { mode: match[1], blob: match[2] }, index: rawIndex,
      committed: rawCommitted, physical: rawPhysical, regular: stat.isFile(), symbolic: stat.isSymbolicLink() };
  }
  const { index, committed, physical } = actual;
  assert.equal(entry(file, actual.head, 'tree'), entry(file, pin, 'tree'), 'Genuine current HEAD must equal the reviewed minigame successor');
  assert.equal(index, entry(file, pin, 'index'), 'Genuine stage-zero index must equal the reviewed minigame successor');
  fingerprint(committed, pin);
  const current = canonical(committed);
  assert(current && !committed.includes(13), 'Canonical committed LF UTF-8 source');
  assert(physical.equals(committed) || physical.equals(Buffer.from(current.lf.replaceAll('\n', '\r\n'))),
    'Physical source must equal whole current HEAD in LF or uniform CRLF');
  return actual;
}
function reconstructBaseline(file, input) {
  assert(known(file), 'No predecessor reconstruction for added or unknown source');
  const current = canonical(input); assert(current, 'Uniform complete LF/CRLF source required');
  const row = source.files[file]; fingerprint(current.lf, row.current);
  let baselineText = current.lf, end = baselineText.length;
  for (const inverse of row.inverses.toReversed()) {
    assert(Number.isSafeInteger(inverse.at) && inverse.at >= 0 && inverse.at + inverse.current.length <= end,
      'Exact ordered nonoverlapping successor inverse contexts');
    assert.equal(baselineText.slice(inverse.at, inverse.at + inverse.current.length), inverse.current);
    baselineText = baselineText.slice(0, inverse.at) + inverse.baseline + baselineText.slice(inverse.at + inverse.current.length);
    end = inverse.at;
  }
  fingerprint(baselineText, row.baseline);
  return { current, baselineText, row };
}
export function qualifyCrimeMinigameSource(file, input) {
  input = retroUiHistoricalInput(file, input);
  assert.equal(arguments.length, 2); definition();
  const { baselineText } = reconstructBaseline(file, input);
  crimeMinigameActual(file);
  return Object.freeze({ file, baselineText, sourceRevision: source.revision, predecessorRevision: source.predecessor, ...flags });
}
// Unknown, older and malformed inputs remain raw for the original strict readers.
export function crimeMinigameHistoricalInput(file, input) {
  input = retroUiHistoricalInput(file, input);
  if (!known(file)) return input;
  const current = canonical(input);
  if (!current || sha(current.lf) !== source.files[file].current.sha256) return input;
  definition();
  const baseline = reconstructBaseline(file, input).baselineText;
  crimeMinigameActual(file);
  return current.buffer ? Buffer.from(baseline) : baseline;
}
export function crimeMinigameHistoricalEntry(file, input, kind) {
  assert(kind === 'tree' || kind === 'index');
  input = retroUiHistoricalEntry(file, input, kind);
  if (!known(file)) return input;
  const expected = entry(file, source.files[file].current, kind);
  if (input !== expected && input !== expected + '\n') return input;
  crimeMinigameActual(file);
  return entry(file, source.files[file].baseline, kind) + (input.endsWith('\n') ? '\n' : '');
}
export function crimeMinigameHistoricalRecord(file, actual) {
  assert.equal(arguments.length, 2);
  actual = retroUiHistoricalRecord(file, actual);
  if (!known(file)) return actual;
  definition();
  const row = source.files[file], genuine = crimeMinigameActual(file);
  const baseline = Buffer.from(reconstructBaseline(file, genuine.committed).baselineText);
  const prior = { head: { mode: row.baseline.mode, blob: row.baseline.blob }, index: entry(file, row.baseline, 'index'),
    committed: baseline, physical: baseline, regular: true, symbolic: false };
  assert.deepEqual(Object.keys(actual || {}).sort(), Object.keys(genuine).sort(), 'Complete genuine source tuple only');
  if (actual?.head?.blob === row.baseline.blob) {
    const physical = canonical(actual.physical);
    assert(physical && physical.lf === baseline.toString('utf8'), 'A historical physical tuple remains whole and exact');
    assert.deepEqual({ ...actual, physical: baseline }, prior, 'A historical tuple acquires no new authority');
    return actual;
  }
  // Earlier namespaces remain the responsibility of their unchanged strict
  // qualifiers, after the actual current source has independently qualified.
  if (actual?.head?.blob !== row.current.blob) return actual;
  const physical = canonical(actual.physical);
  assert(physical && physical.lf === genuine.committed.toString('utf8'), 'Supplied physical source must equal whole current HEAD');
  assert.deepEqual({ ...actual, physical: genuine.physical }, genuine, 'Only the genuine complete current source tuple qualifies');
  return prior;
}
