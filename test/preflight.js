// PREFLIGHT test (the 48th suite) — the deploy perimeter.
//
// The point of this file is the FIRST assertion: every `process.env.X` read anywhere in src/ must be
// classified in src/preflight.js. That is the durable fix for the thing this pass was written to
// find — the guards were fine, but the LIST of test-only knobs was a literal that drops kept
// forgetting to update. The pacing pass shipped TRAIN_CD_MS and MISSION_CD_MS (the two knobs that
// collapse the timers that stopped "level 240 in two hours") and neither was guarded; SOV_SIEGE_P,
// SOV_WINDOW_OPEN, SOLDIER_DEATH_P, BUSINESS_TAKEOVER_P, PEN_SHANK_CD_MS and SOCIAL_MATURE_MS had
// the same gap. Now a new knob cannot be forgotten — only classified.
//
// This is the test/migrate.js DISPOSITION guard applied to config instead of tables.
import assert from 'node:assert';
import fs from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { parse as acornParse } from 'acorn';
import * as Preflight from '../src/preflight.ts';
import { walkSrc } from './lib/srcfiles.js';

const parse = (src, opts) => acornParse(stripTypeScriptTypes(src), opts);

const { preflight, isHardened, CLASSIFIED, TEST_ONLY_ENV, REQUIRED_ENV, EXPLICIT_ENV } = Preflight;
assert.equal(typeof Preflight.normalizeRwaReviewerConfig, 'function',
  'runtime and preflight share one exported pure reviewer-config normalizer');
for (const [label, env] of [
  ['whitespace key', { RWA_REVIEWER_KEY: '   ', RWA_REVIEWER_ID: 'public-reviewer' }],
  ['padded secret core', { RWA_REVIEWER_KEY: '  shared-core  ', RWA_REVIEWER_ID: 'shared-core' }],
  ['padded public collision', { RWA_REVIEWER_KEY: 'shared-core', RWA_REVIEWER_ID: '  shared-core  ' }],
  ['control ID', { RWA_REVIEWER_KEY: 'distinct-secret', RWA_REVIEWER_ID: 'bad\u0007id' }],
  ['format ID', { RWA_REVIEWER_KEY: 'distinct-secret', RWA_REVIEWER_ID: 'bad\u200did' }],
  ['line separator ID', { RWA_REVIEWER_KEY: 'distinct-secret', RWA_REVIEWER_ID: 'bad\u2028id' }],
  ['canonical moderator ID', {
    RWA_REVIEWER_KEY: 'distinct-secret', RWA_REVIEWER_ID: '  moderator-core  ', MOD_KEY: ' moderator-core ',
  }],
  ['canonical secret collision', {
    RWA_REVIEWER_KEY: ' reviewer-secret ', RWA_REVIEWER_ID: 'public-reviewer', MOD_KEY: 'reviewer-secret',
  }],
]) {
  const snapshot = { ...env };
  const normalized = Preflight.normalizeRwaReviewerConfig(env);
  assert.equal(normalized.enabled, false, `${label} fails closed`);
  assert.equal(normalized.key, null, `${label} never returns a rejected secret`);
  assert.deepEqual(env, snapshot, `${label} normalization is pure`);
}
assert.deepEqual(Preflight.normalizeRwaReviewerConfig({
  RWA_REVIEWER_KEY: 'valid-reviewer-secret', RWA_REVIEWER_ID: '  valid-public-reviewer  ',
  MOD_KEY: 'distinct-moderator-secret',
}), {
  enabled: true, key: 'valid-reviewer-secret', id: 'valid-public-reviewer', errors: [],
}, 'valid configuration returns one canonical public identity without mutating the secret');

// ════════════ THE DRIFT DETECTOR ════════════
// These two production consumers deliberately accept an injected environment for deterministic
// tests. Admit their reads only after proving the binding and a real default-using caller. This
// is a bounded supplement to the existing direct-read inventory, not a scan of arbitrary env.X.
function walkEnvAst(node, visit, parent = null) {
  if (!node || typeof node.type !== 'string') return;
  visit(node, parent);
  for (const child of Object.values(node)) {
    if (Array.isArray(child)) for (const value of child) walkEnvAst(value, visit, node);
    else if (child && typeof child === 'object') walkEnvAst(child, visit, node);
  }
}
function envBindingNames(pattern) {
  if (!pattern) return [];
  if (pattern.type === 'Identifier') return [pattern.name];
  if (pattern.type === 'AssignmentPattern') return envBindingNames(pattern.left);
  if (pattern.type === 'RestElement') return envBindingNames(pattern.argument);
  if (pattern.type === 'ObjectPattern') return pattern.properties.flatMap(p => envBindingNames(p.value ?? p.argument));
  if (pattern.type === 'ArrayPattern') return pattern.elements.flatMap(envBindingNames);
  return [];
}
function assertEnvNamesUnchanged(tree, names, label, admittedDeclarations = new Set()) {
  walkEnvAst(tree, (node) => {
    const declared = node.type === 'VariableDeclarator' ? envBindingNames(node.id)
      : /^(?:FunctionDeclaration|FunctionExpression|ArrowFunctionExpression)$/.test(node.type)
        ? [...envBindingNames(node.id), ...node.params.flatMap(envBindingNames)]
        : /^(?:ClassDeclaration|ClassExpression)$/.test(node.type) ? envBindingNames(node.id)
          : node.type === 'CatchClause' ? envBindingNames(node.param) : [];
    assert(admittedDeclarations.has(node) || !declared.some(name => names.has(name)), `${label}: admitted binding is shadowed or redeclared`);
    const target = node.type === 'AssignmentExpression' ? node.left
      : node.type === 'UpdateExpression' || node.type === 'UnaryExpression' && node.operator === 'delete' ? node.argument : null;
    let root = target;
    while (root?.type === 'MemberExpression') root = root.object;
    const assigned = root?.type === 'Identifier' ? [root.name] : envBindingNames(target);
    assert(!assigned.some(name => names.has(name)), `${label}: admitted binding is reassigned or mutated`);
  });
}
function injectedLiquidityEnvReads(consumerText, callerText) {
  const options = { ecmaVersion: 'latest', sourceType: 'module' };
  const consumer = parse(consumerText, options), caller = parse(callerText, options);
  const exported = (ast, name) => ast.body.find(n => n.type === 'ExportNamedDeclaration'
    && n.declaration?.type === 'FunctionDeclaration' && n.declaration.id.name === name)?.declaration;
  const isProcessEnv = node => node?.type === 'MemberExpression' && !node.computed
    && node.object.type === 'Identifier' && node.object.name === 'process'
    && node.property.type === 'Identifier' && node.property.name === 'env';
  const isDefaultEnv = node => node?.type === 'AssignmentPattern'
    && node.left.type === 'Identifier' && node.left.name === 'env' && isProcessEnv(node.right);
  const names = ['liquidityKeeperConfig', 'makeLiquidityKeeperClients'];
  const functions = names.map(name => {
    const fn = exported(consumer, name);
    assert(fn, `missing admitted environment consumer ${name}`);
    return fn;
  });
  assert(functions[0].params.length === 1 && isDefaultEnv(functions[0].params[0]),
    'liquidityKeeperConfig must bind its environment parameter to process.env');
  const clientOptions = functions[1].params[1];
  assert(functions[1].params.length === 2 && clientOptions?.type === 'AssignmentPattern'
    && clientOptions.left.type === 'ObjectPattern' && clientOptions.right.type === 'ObjectExpression'
    && clientOptions.right.properties.length === 0
    && clientOptions.left.properties.some(p => p.type === 'Property' && !p.computed
      && p.key.name === 'env' && isDefaultEnv(p.value)),
  'makeLiquidityKeeperClients must default its options and env property to process.env');
  // A module-local process object would invalidate both default proofs.
  assertEnvNamesUnchanged(consumer, new Set(['process']), 'consumer process');
  for (const node of consumer.body.filter(n => n.type === 'ImportDeclaration'))
    assert(!node.specifiers.some(s => s.local.name === 'process'), 'consumer process must be the global process');

  const production = exported(caller, 'runLiquidityAutomationCycle');
  assert(production, 'missing production liquidity automation caller');
  const imported = new Map(caller.body.filter(n => n.type === 'ImportDeclaration'
    && n.source.value === './liquiditykeeper.ts').flatMap(n => n.specifiers
    .filter(s => s.type === 'ImportSpecifier').map(s => [s.imported.name, s.local.name])));
  assert(names.every(name => imported.has(name)), 'production caller must import both admitted consumers');
  const importedNames = new Set(names.map(name => imported.get(name)));
  assert(!production.params.flatMap(envBindingNames).some(name => importedNames.has(name)),
    'production parameters cannot shadow admitted imports');
  assertEnvNamesUnchanged(production.body, importedNames, 'production consumer imports');
  const defaultCalls = new Set();
  walkEnvAst(production.body, node => {
    if (node.type !== 'CallExpression' || node.callee.type !== 'Identifier') return;
    if (node.callee.name === imported.get(names[0]) && node.arguments.length === 0) defaultCalls.add(names[0]);
    if (node.callee.name !== imported.get(names[1])) return;
    const supplied = node.arguments[1];
    if (node.arguments.length === 1 || node.arguments.length === 2 && supplied.type === 'ObjectExpression'
      && supplied.properties.every(p => p.type === 'Property' && !p.computed
        && (p.key.name ?? p.key.value) !== 'env')) defaultCalls.add(names[1]);
  });
  assert(names.every(name => defaultCalls.has(name)), 'production caller must invoke both consumers using the environment defaults');

  const reads = new Set();
  for (const fn of functions) {
    assertEnvNamesUnchanged(fn.body, new Set(['env']), fn.id.name);
    walkEnvAst(fn.body, (node, parent) => {
      if (node.type !== 'Identifier' || node.name !== 'env') return;
      assert(parent?.type === 'MemberExpression' && parent.object === node,
        `${fn.id.name}: environment aliases or escapes need an explicit inventory rule`);
      const key = parent.computed ? parent.property.type === 'Literal' ? parent.property.value : null : parent.property.name;
      assert(typeof key === 'string' && /^[A-Z_0-9]+$/.test(key), `${fn.id.name}: environment key must be a literal`);
      reads.add(key);
    });
  }
  return reads;
}

// Scanner regressions use source strings only: no environment mutation, filesystem fixture or key.
{
  const consumer = `
    export function liquidityKeeperConfig(env = process.env) {
      // env.COMMENT_ONLY is not a read.
      const prose = 'env.STRING_ONLY';
      return (() => env.CONFIG_READ)();
    }
    export function makeLiquidityKeeperClients(config, { env = process.env, signing = false } = {}) {
      return env['KEY_READ'];
    }
    function unrelated(env = {}) { return env.UNRELATED_READ; }
    const env = { OBJECT_ONLY: true }; env.OBJECT_ONLY;
  `;
  const caller = `
    import { liquidityKeeperConfig, makeLiquidityKeeperClients } from './liquiditykeeper.ts';
    export function runLiquidityAutomationCycle() {
      const config = liquidityKeeperConfig();
      return makeLiquidityKeeperClients(config, { signing: true });
    }
  `;
  const expected = new Set(['CONFIG_READ', 'KEY_READ']);
  assert.deepEqual(injectedLiquidityEnvReads(consumer, caller), expected,
    'only proven environment bindings count, including a captured read and a literal bracket key');
  const deleted = injectedLiquidityEnvReads(consumer.replace('env.CONFIG_READ', 'null'), caller);
  assert.deepEqual([...expected].filter(key => !deleted.has(key)), ['CONFIG_READ'],
    'deleting an injected read remains visible to the stale-classification comparison');
  const added = injectedLiquidityEnvReads(consumer.replace('return env[', 'void env.NEW_UNCLASSIFIED; return env['), caller);
  assert.deepEqual([...added].filter(key => !expected.has(key)), ['NEW_UNCLASSIFIED'],
    'a new injected read remains visible to the missing-classification comparison');
  for (const [label, changedConsumer, changedCaller] of [
    ['non-process default', consumer.replace('env = process.env', 'env = {}'), caller],
    ['shadowed closure', consumer.replace('() => env.CONFIG_READ', '(env) => env.CONFIG_READ'), caller],
    ['reassigned environment', consumer.replace('return (()', 'env = {}; return (()'), caller],
    ['escaped alias', consumer.replace('return (()', 'const alias = env; return (()'), caller],
    ['overridden caller', consumer, caller.replace('signing: true', 'signing: true, env: {}')],
    ['caller spread', consumer, caller.replace('signing: true', '...overrides, signing: true')],
    ['wrong import', consumer, caller.replace('./liquiditykeeper.ts', './fake.ts')],
    ['call removed', consumer, caller.replace('const config = liquidityKeeperConfig();', 'const config = {}; // liquidityKeeperConfig();')],
  ]) assert.throws(() => injectedLiquidityEnvReads(changedConsumer, changedCaller), undefined, label);
}

// The wallet staking rail has two real default-environment callers and one closed config reader.
function injectedEthStakingEnvReads(text) {
  const tree = parse(text, { ecmaVersion: 'latest', sourceType: 'module' });
  const config = tree.body.find(n => n.type === 'FunctionDeclaration' && n.id.name === 'config');
  assert(config && config.params[0].name === 'env', 'staking config environment binding must remain explicit');
  assertEnvNamesUnchanged(config.body, new Set(['env']), 'staking config environment');
  const reads = new Set();
  walkEnvAst(config.body, (node, parent) => {
    if (node.type !== 'Identifier' || node.name !== 'env') return;
    assert(parent?.type === 'MemberExpression' && parent.object === node && !parent.computed
      && /^[A-Z][A-Z0-9_]*$/.test(parent.property.name), 'staking environment reads must use literal property names');
    reads.add(parent.property.name);
  });
  for (const name of ['ethStakingBoard', 'prepareEthStakingTransaction']) {
    const fn = tree.body.find(n => n.type === 'ExportNamedDeclaration' && n.declaration?.id?.name === name)?.declaration;
    assert(fn, 'both public staking consumers must remain present');
    let environment = false, configured = false, declaration;
    walkEnvAst(fn.body, node => {
      if (node.type !== 'VariableDeclarator') return;
      const value = node.init;
      if (node.id.name === 'env' && value?.type === 'LogicalExpression' && value.operator === '??') {
        declaration = node;
        environment = value.left.type === 'MemberExpression' && !value.left.computed
          && value.left.object.name === 'options' && value.left.property.name === 'env'
          && value.right.type === 'MemberExpression' && !value.right.computed
          && value.right.object.name === 'process' && value.right.property.name === 'env';
      }
      if (node.id.name === 'cfg' && value?.type === 'CallExpression' && value.callee.name === 'config')
        configured = value.arguments[0]?.name === 'env';
    });
    assert(environment && configured, 'staking production caller must use the real default environment');
    assertEnvNamesUnchanged(fn.body, new Set(['env']), name+' environment', new Set([declaration]));
  }
  return [...reads];
}
const used = new Set();
// preflight.js is the classifier, not a consumer — it only ever reads the `env` object it is
// handed, and its prose mentions `process.env.X` generically, which the scanner would take literally
// Walked RECURSIVELY via the shared helper — a flat listing of src/ stops seeing a file the moment
// it moves into a subdirectory, which is the exact drift this detector exists to catch.
for (const f of walkSrc('src', { exclude: ['src/preflight.ts'] }))
  for (const m of fs.readFileSync(f, 'utf8').matchAll(/process\.env\.([A-Z_0-9]+)/g)) used.add(m[1]);
for (const key of injectedLiquidityEnvReads(fs.readFileSync('src/liquiditykeeper.ts', 'utf8'),
  fs.readFileSync('src/liquidityautomation.ts', 'utf8'))) used.add(key);
const stakingEnvSource = fs.readFileSync('src/ethstaking.ts', 'utf8');
for (const key of injectedEthStakingEnvReads(stakingEnvSource)) used.add(key);
assert(injectedEthStakingEnvReads(stakingEnvSource.replace('env.ETH_STAKING_UI_ENABLED', 'env.NEW_UNCLASSIFIED_STAKING')).includes('NEW_UNCLASSIFIED_STAKING'));
assert.throws(() => injectedEthStakingEnvReads(stakingEnvSource.replace('env.ETH_STAKING_UI_ENABLED', 'env[dynamicKey]')), /literal property/);

// This one switch is consumed by the classifier itself. Admit only a real read
// from its unmodified process.env default, never the required-field declarations.
const preflightTree = parse(fs.readFileSync('src/preflight.ts', 'utf8'), { ecmaVersion: 'latest', sourceType: 'module' });
const preflightFunction = preflightTree.body.find(n => n.type === 'ExportNamedDeclaration' && n.declaration?.id?.name === 'preflight').declaration;
const defaultEnv = preflightFunction.params[0];
assert.equal(defaultEnv.type, 'AssignmentPattern');
assert.equal(defaultEnv.left.name, 'env');
assert.equal(defaultEnv.right.object?.name, 'process');
assert.equal(defaultEnv.right.property?.name, 'env');
assertEnvNamesUnchanged(preflightFunction.body, new Set(['env']), 'preflight environment');
let readsLegalDefer = false;
walkEnvAst(preflightFunction.body, node => {
  if (node.type === 'MemberExpression' && !node.computed && node.object.name === 'env' && node.property.name === 'LEGAL_PROFILE_DEFER') readsLegalDefer = true;
});
assert(readsLegalDefer, 'the classified legal deferral switch has a real production preflight consumer');
used.add('LEGAL_PROFILE_DEFER');

const unclassified = [...used].filter((v) => !CLASSIFIED.has(v)).sort();
assert.deepEqual(unclassified, [],
  `unclassified environment variable(s): ${unclassified.join(', ')}. Add each to src/preflight.js — ` +
  'TEST_ONLY_ENV if it pins a roll or collapses a timer (it will then refuse to boot in production), ' +
  'REQUIRED_ENV / EXPLICIT_ENV if a live server needs it, else OPERATIONAL_ENV. This guard exists ' +
  'because the pacing-pass knobs shipped unguarded — a knob must not be able to reach production by ' +
  'being forgotten.');

// and the reverse: a classification for a variable nobody reads is dead weight that reads as coverage
const stale = [...CLASSIFIED].filter((v) => !used.has(v)).sort();
assert.deepEqual(stale, [], `classified but never read in src/ — stale entries: ${stale.join(', ')}`);

// the specific regression: the pacing knobs ARE guarded now
for (const k of ['TRAIN_CD_MS', 'MISSION_CD_MS'])
  assert(TEST_ONLY_ENV.includes(k), `${k} collapses a pacing timer — it must be blocked in production`);

// ════════════ DEV IS UNTOUCHED ════════════
// pg-mem/CI sets neither NODE_ENV nor DATABASE_URL, so nothing below may fire there.
assert.equal(isHardened({}), false, 'a bare dev environment is not "hardened"');
assert.deepEqual(preflight({}), { errors: [], warnings: [] }, 'dev keeps every convenient fallback');
assert.equal(isHardened({ DATABASE_URL: 'postgres://x' }), true,
  'a real Postgres hardens the server even without NODE_ENV — `npm start` never sets it');

// ════════════ PRODUCTION ════════════
const GOOD = {
  LEGAL_OPERATOR_NAME: 'Test Operator', LEGAL_POSTAL_ADDRESS: '123 Test Street, Test City',
  PRIVACY_CONTACT_EMAIL: 'privacy@example.test', DMCA_AGENT_NAME: 'Test Agent',
  DMCA_AGENT_EMAIL: 'copyright@example.test', DMCA_AGENT_ADDRESS: '123 Test Street, Test City',
  DMCA_AGENT_PHONE: '+1 202 555 0100', DMCA_AGENT_REGISTERED: 'true', PAYMENT_REFUND_POLICY: 'Test refund policy',
  NODE_ENV: 'production',
  JWT_SECRET: 'a-real-jwt-secret-value-long-enough',   // ≥24 chars, ≥8 distinct (blue-team H1 floor)
  MARKET_SEED: 'YqB7#tR2vLx9Kp4Wm6Zn8Cf3Hj5Ds1Ge',
  MOD_KEY: 'another-real-secret-value-here',
  SOCIAL_VERIFY_MODE: 'live',
  RENDER: 'true',
  TRUST_PROXY: 'on',
};
assert.deepEqual(preflight(GOOD).errors, [], 'a correctly configured production server boots clean');

// required secrets fail CLOSED
for (const key of Object.keys(REQUIRED_ENV)) {
  const { [key]: _drop, ...missing } = GOOD;
  assert(preflight(missing).errors.some((e) => e.startsWith(`${key} must be set`)),
    `${key} missing must refuse the boot`);
}

// the dev fallbacks are worse than absent — they LOOK configured
const legalKeys = ['LEGAL_OPERATOR_NAME', 'LEGAL_POSTAL_ADDRESS', 'PRIVACY_CONTACT_EMAIL',
  'DMCA_AGENT_NAME', 'DMCA_AGENT_EMAIL', 'DMCA_AGENT_ADDRESS', 'DMCA_AGENT_PHONE',
  'DMCA_AGENT_REGISTERED', 'PAYMENT_REFUND_POLICY'];
const deferred = { ...GOOD, LEGAL_PROFILE_DEFER: 'on' };
for (const key of legalKeys) delete deferred[key];
assert.deepEqual(preflight(deferred).errors, [], 'explicit deferral admits an absent legal profile');
assert.equal(preflight(deferred).warnings.filter(w => /LEGAL_PROFILE_DEFER=on/.test(w)).length, 9);
for (const key of legalKeys) {
  const missing = { ...GOOD, LEGAL_PROFILE_DEFER: 'on' }; delete missing[key];
  assert.deepEqual(preflight(missing).errors, [], `${key} alone can be deferred`);
  assert(preflight(missing).warnings.some(w => w.startsWith(`${key} is absent`)));
  for (const invalid of key === 'DMCA_AGENT_REGISTERED' ? ['', 'false', 'TRUE', false, 1] : ['', '   ', false, 1])
    assert(preflight({ ...deferred, [key]: invalid }).errors.some(e => e.includes(key)), `${key} supplied invalid value is never deferred`);
}
for (const key of ['PRIVACY_CONTACT_EMAIL', 'DMCA_AGENT_EMAIL'])
  assert(preflight({ ...deferred, [key]: 'invalid' }).errors.some(e => e.includes(key)), `${key} must still be a valid email`);
for (const key of ['JWT_SECRET', 'MARKET_SEED', 'MOD_KEY']) {
  const missing = { ...deferred }; delete missing[key];
  assert(preflight(missing).errors.some(e => e.startsWith(`${key} must be set`)), `${key} cannot be deferred`);
}
for (const key of ['JWT_SECRET', 'MARKET_SEED'])
  assert(preflight({ ...deferred, [key]: 'short' }).errors.some(e => e.startsWith(`${key} is too weak`)), `${key} entropy guard survives deferral`);
for (const key of TEST_ONLY_ENV)
  assert(preflight({ ...deferred, [key]: '1' }).errors.some(e => /Test-only/.test(e)), `${key} stays forbidden under legal deferral`);
for (const invalid of ['', 'true', 'ON', ' on ', false, 1])
  assert(preflight({ ...GOOD, LEGAL_PROFILE_DEFER: invalid }).errors.some(e => e.startsWith('LEGAL_PROFILE_DEFER must')), 'invalid deferral setting fails closed');
for (const value of [undefined, 'off']) {
  const strict = { ...deferred, LEGAL_PROFILE_DEFER: value };
  for (const key of legalKeys)
    assert(preflight(strict).errors.some(e => e.startsWith(`${key} must be set`)), 'removing or disabling deferral restores every required legal field');
}

assert(preflight({ ...GOOD, JWT_SECRET: 'dev-secret-change-me' }).errors.some((e) => /forge a token/.test(e)),
  'the public dev JWT secret is refused');
assert(preflight({ ...GOOD, MARKET_SEED: 'omerta-server-seed' }).errors.some((e) => /predictable/.test(e)),
  'the public default MARKET_SEED is refused');
assert(preflight({ ...GOOD, MARKET_SEED: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaa' }).errors.some((e) => /too weak/.test(e)),
  'a long but low-entropy seed is refused — it is offline-recoverable from the public prices board');
assert(preflight({ ...GOOD, MARKET_SEED: 'short' }).errors.some((e) => /too weak/.test(e)),
  'a short seed is refused');

assert(preflight({ ...GOOD, RWA_REVIEWER_KEY: 'reviewer-secret' }).errors.some((e) => /configured together/.test(e)),
  'a reviewer key without its public reviewer identity fails closed in production');
assert(preflight({ ...GOOD, RWA_REVIEWER_ID: 'reviewer-public-id' }).errors.some((e) => /configured together/.test(e)),
  'a reviewer identity without its key fails closed in production');
assert(preflight({
  ...GOOD, RWA_REVIEWER_KEY: GOOD.MOD_KEY, RWA_REVIEWER_ID: 'reviewer-public-id',
}).errors.some((e) => /distinct from MOD_KEY/.test(e)),
  'reviewer and moderator authority cannot share one production secret');
assert(preflight({
  ...GOOD, RWA_REVIEWER_KEY: 'same-reviewer-secret', RWA_REVIEWER_ID: 'same-reviewer-secret',
}).errors.some((e) => /public reviewer identity.*distinct from.*secret/i.test(e)),
  'the public reviewer identity cannot publish the reviewer credential');
assert(preflight({
  ...GOOD, RWA_REVIEWER_KEY: 'distinct-reviewer-secret', RWA_REVIEWER_ID: `  ${GOOD.MOD_KEY}  `,
}).errors.some((e) => /public reviewer identity.*distinct from MOD_KEY/i.test(e)),
  'the canonical public reviewer identity cannot publish the moderator credential');
for (const badId of ['   ', 'x'.repeat(201)]) {
  assert(preflight({
    ...GOOD, RWA_REVIEWER_KEY: 'distinct-reviewer-secret', RWA_REVIEWER_ID: badId,
  }).errors.some((e) => /RWA_REVIEWER_ID.*1 through 200/i.test(e)),
  'the canonical public reviewer identity is bounded to 1 through 200 characters');
}
assert.equal(preflight({
  ...GOOD, RWA_REVIEWER_KEY: 'distinct-reviewer-secret', RWA_REVIEWER_ID: '  reviewer-public-id  ',
}).errors.length, 0, 'a complete reviewer pair with a distinct secret is accepted');

// BLUE-TEAM H1: the same floor on JWT_SECRET — the ONE secret that authenticates every session and
// had no entropy check. HS256 over a weak-but-non-default secret is offline-forgeable → any account.
assert(preflight({ ...GOOD, JWT_SECRET: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaa' }).errors.some((e) => /JWT_SECRET is too weak/.test(e)),
  'a long but low-entropy JWT secret is refused — HS256 over it is offline-forgeable (H1)');
assert(preflight({ ...GOOD, JWT_SECRET: 'short' }).errors.some((e) => /JWT_SECRET is too weak/.test(e)),
  'a short JWT secret is refused (H1)');

// BLUE-TEAM H5: the money-drift alarm channel, unset, is called out (not fatal — it must never take a
// live server down, matching SOCIAL_VERIFY_MODE); set, it is silent.
assert(preflight(GOOD).warnings.some((w) => /INVARIANT_WEBHOOK_URL is not set/.test(w)),
  'an unset money-drift alarm channel is called out (H5)');
assert.deepEqual(
  preflight({ ...GOOD, INVARIANT_WEBHOOK_URL: 'https://hook' }).warnings.filter((w) => /INVARIANT_WEBHOOK_URL is not set/.test(w)),
  [], '…and once set, the webhook warning is silent (H5)');

// …and the warning must send them to the RIGHT service. It used to end "it must be on the WORKER
// process, which is where the alarms fire" — true until `startWorkerWatch` shipped, and then false in
// the direction that leaves an outage undetected: preflight runs on BOTH processes, so on the API it
// pointed the operator at the OTHER service while THIS one's alarm was the missing one. The API is
// the only process that can page when the worker is GONE (a process cannot alarm on being dead), so
// worker-only leaves exactly that alarm mute while every other alarm works — the shape that hid a 17h
// outage. Two-sided, like DEPLOY.md's own guard in test/docs.js: it must say BOTH, and must not go
// back to saying worker-only. If the watchdog ever moves OFF the API, rewrite this note rather than
// widening the check — that move is separately caught by test/gates.js, which fails if
// `startWorkerWatch` is defined in src/server.js and never called.
{
  const w = preflight(GOOD).warnings.find((x) => /INVARIANT_WEBHOOK_URL is not set/.test(x));
  assert(/BOTH processes/.test(w),
    'the unset-webhook warning must tell the operator to set it on BOTH processes — the worker fires '
    + `most alarms, the API is the only one that can page when the worker is dead. Got: ${w}`);
  assert(!/must be on the WORKER process/.test(w),
    'the unset-webhook warning must not send the operator to the worker alone — that leaves the '
    + `worker-dark alarm mute while every other alarm works. Got: ${w}`);
}

// BLUE-TEAM M8: the private ops alarm and the public city-wire must be DISTINCT channels, or drama
// buries a drift line. Fatal only on the exact misconfiguration (both set AND equal).
assert(preflight({ ...GOOD, INVARIANT_WEBHOOK_URL: 'https://h', CITY_WIRE_WEBHOOK_URL: 'https://h' }).errors.some((e) => /same channel/i.test(e)),
  'the ops alarm and the public city-wire pointing at one channel is refused (M8)');
assert.deepEqual(
  preflight({ ...GOOD, INVARIANT_WEBHOOK_URL: 'https://a', CITY_WIRE_WEBHOOK_URL: 'https://b' }).errors.filter((e) => /same channel/i.test(e)),
  [], '…distinct channels boot clean (M8)');

// EVERY test-only knob individually refuses the boot
for (const knob of TEST_ONLY_ENV) {
  const errs = preflight({ ...GOOD, [knob]: '1' }).errors;
  assert(errs.some((e) => e.includes(knob)), `${knob} must refuse the boot in production`);
}
// including the two that would reinstate the speedrun
const speedrun = preflight({ ...GOOD, TRAIN_CD_MS: '0', MISSION_CD_MS: '0' }).errors.join(' ');
assert(/TRAIN_CD_MS/.test(speedrun) && /MISSION_CD_MS/.test(speedrun),
  'the pacing knobs are named in the refusal, together');

// the silent-failure class: a default that is right for dev and wrong for production must be STATED
const [explicitKey, explicitSpec] = Object.entries(EXPLICIT_ENV)[0];
const { [explicitKey]: _omit, ...unstated } = GOOD;
assert(preflight(unstated).errors.some((e) => e.includes(`${explicitKey} must be set explicitly`)),
  `${explicitKey} must be stated in production — this is the class that let Spread-the-Word pay nobody on a live server`);
assert(preflight({ ...GOOD, SOCIAL_VERIFY_MODE: 'nonsense' }).errors.some((e) => /is not valid/.test(e)),
  'an invalid value is refused, not silently treated as off');
assert.deepEqual(preflight({ ...GOOD, SOCIAL_VERIFY_MODE: 'off' }).errors, [],
  "…but 'off' stays a legitimate CHOICE — the requirement is that a human made it");
assert(preflight({ ...GOOD, GENESIS_LAUNCH_PHASE: 'typo' }).errors.some((e) => /GENESIS_LAUNCH_PHASE is invalid/.test(e)),
  'an invalid genesis phase is refused instead of silently reopening a launch rail');
assert.deepEqual(
  preflight({ ...GOOD, GENESIS_LAUNCH_PHASE: 'auction' }).errors,
  [],
  'a valid genesis lifecycle phase boots clean',
);

// warnings inform without blocking
const warn = preflight({ ...GOOD, SOCIAL_VERIFY_MODE: 'trust', WS_ALLOW_QUERY_TOKEN: 'on', MOD_KEY: 'short' });
assert.deepEqual(warn.errors, [], 'warnings never block a boot');
assert(warn.warnings.some((w) => /trust/.test(w)), 'trust mode is called out');
assert(warn.warnings.some((w) => /URLs/.test(w)), 'tokens-in-URLs is called out');
assert(warn.warnings.some((w) => /MOD_KEY is short/.test(w)), 'a weak mod key is called out');
assert(preflight({ ...GOOD, TRUST_PROXY: undefined }).errors.some((e) => /RENDER=true requires/.test(e)),
  'Render refuses to boot without protected client-address trust');
assert(preflight({ ...GOOD, TRUST_PROXY: 'off' }).errors.some((e) => /RENDER=true requires/.test(e)),
  "Render refuses to boot when protected client-address trust is explicitly off");
assert(preflight({ ...GOOD, TRUST_PROXY: '2' }).errors.some((e) => /numeric hop counts/.test(e)),
  'obsolete numeric proxy trust is rejected instead of silently falling back to the shared socket bucket');
assert(preflight({ ...GOOD, RENDER: undefined, TRUST_PROXY: 'on' }).errors.some((e) => /requires RENDER=true/.test(e)),
  'protected Render headers cannot be trusted on a caller-facing self-hosted server');
assert(preflight({ ...GOOD, RENDER: undefined, TRUST_PROXY: 'off' }).warnings.some((w) => /shared bucket/.test(w)),
  'a direct self-hosted deployment may disable proxy trust and retains the operational warning');

// THE TWO-RAILS GUARD, and the asymmetry that IS the rule. A fee payable two ways is always priced
// by the CHEAPER rail, so two rails must agree or the cheap one simply is the price. The MINT has
// ONE rail (it is the Sybil bound and the extraction gate) — so `PLEX_MINT_OMR` must not exist at
// all, DELETED rather than zeroed, because a rail that merely sleeps is one env var from live. The
// RESPAWN is a repeatable consumable, so it keeps its $OMR rail — and therefore keeps the guard,
// because its price is env-settable and can silently drift off the ETH fee it is meant to mirror.
{
  const vig = await import('../src/vig.ts');
  assert.equal(vig.PLEX_MINT_OMR, undefined,
    'PLEX_MINT_OMR is DELETED, not zeroed — a rail that merely sleeps is one env var from being live again');
  assert(!/PLEX_MINT_OMR/.test(fs.readFileSync('src/preflight.ts', 'utf8')),
    '…and preflight has nothing to compare for the mint, because the mint has no second rail');
  assert(typeof vig.PLEX_RESPAWN_OMR === 'number' && vig.PLEX_RESPAWN_OMR > 0,
    'the respawn DOES have a $OMR rail — a consumable is not the bound, so "pay your rent in ISK" applies');

  // NOT the bare-defaults case: preflight derives its own expected $OMR price from its own restated
  // rate, so with nothing set it agrees with itself whatever the rate is — silent, and vacuous as a
  // rot check. The rot check is feeding it vig.js's REAL default and requiring silence, which is the
  // only comparison that crosses the restatement. Premium-agnostic on purpose: the literal 1.2 that
  // used to sit here would have made moving the lever fail this test for no reason.
  assert.deepEqual(preflight({ ...GOOD, PLEX_RESPAWN_OMR: String(vig.PLEX_RESPAWN_OMR) })
    .warnings.filter((w) => /rails disagree/.test(w)), [],
    "preflight's restated genesis rate must equal vig.js's, or the guard checks a price nobody charges");
  // Raising ONE rail is exactly the divergence this exists to catch.
  assert(preflight({ ...GOOD, RESPAWN_FEE_ETH: '0.30' }).warnings.some((w) => /rails disagree/.test(w)),
    'raise the ETH fee alone and the $OMR rail becomes the cheap price — that must be called out');
  // 0.30 is 3× the shipped fee, so 3× the shipped $OMR price is the SAME ratio — stated as a multiple
  // rather than recomputed, so it holds at any premium and any genesis rate.
  assert.deepEqual(preflight({ ...GOOD, RESPAWN_FEE_ETH: '0.30', PLEX_RESPAWN_OMR: String(vig.PLEX_RESPAWN_OMR * 3) })
    .warnings.filter((w) => /rails disagree/.test(w)), [],
    '…and moving both together is silent, so the guard checks the RATIO rather than a fixed price');
}

// THE TRANCHE SCHEDULE (Shape D, five waves capped at 0.05): the mint FEE must sit ON a published
// wave, not merely agree on a rate — 0.015 is rate-clean and still a price the published table never
// promised. Distinct message from the rate check, so the two guards stay independently testable.
// The $OMR side needs no separate schedule check now that it DERIVES from the fee.
// Driven off the REAL table rather than three literal fees: a literal probe fails when the SCHEDULE
// changes as well as when the guard breaks, which makes it a brittle test rather than a guard — and
// it would then be demanding a table the founder has deliberately replaced.
{
  const { MINT_TRANCHES } = await import('../src/rules.ts');
  const waves = MINT_TRANCHES.map((t) => t.eth);
  for (const w of waves)
    assert.deepEqual(preflight({ ...GOOD, MINT_FEE_ETH: String(w) }).warnings.filter((x) => /OFF the published tranche/.test(x)), [],
      `${w} ETH is a published wave — a boundary execution must be clean`);
  const off = (waves[0] + waves[1]) / 2; // between two waves, so on neither
  assert(!waves.some((w) => Math.abs(w - off) < 1e-9), 'the off-schedule probe must genuinely be off schedule');
  assert(preflight({ ...GOOD, MINT_FEE_ETH: String(off) }).warnings.some((w) => /OFF the published tranche/.test(w)),
    'a fee the table never promised is caught — the schedule is a commitment, not a ratio');
}
// ── THE RESTATEMENT LEDGER ──────────────────────────────────────────────────────────────────────
// preflight cannot import rules.js or vig.js (the one-way rule), so every default it names is a
// COPY — and a copy is only safe while something compares it to the ORIGINAL.
//
// What used to sit here did not. It asserted `MINT_TRANCHES.map(t=>t.eth) === [0.01, …]` and
// `BONDS.DISCOUNT_BPS === 800`: the SOURCE against a literal in this file. That detects a lever
// MOVING — which is levers.js's job and it already does it — and cannot detect the COPY going
// stale, which is the only reason these pins exist. Edit preflight's own `?? 800` and every one of
// them passed.
//
// So: extract each literal from preflight's OWN source and cross it against the value it stands in
// for. This is the check that would have caught PLEX_PREMIUM_BPS being baked in at 1.2, where the
// symptom was the guard firing on a legitimate lever move and the reflex fix was to widen it.
{
  const { MINT_TRANCHES, BONDS, SELL_TAX, STORE, PLEX_GENESIS_OMR_PER_ETH } = await import('../src/rules.ts');
  const vig = await import('../src/vig.ts');
  const pre = fs.readFileSync('src/preflight.ts', 'utf8');
  const vsrc = fs.readFileSync('src/vig.ts', 'utf8');
  // preflight's restated default for an env var, read out of its source.
  const restated = (k) => Number((pre.match(new RegExp(`env\\.${k} \\?\\? ([0-9.]+)`)) || [])[1]);
  // vig.js keeps several of these module-private, so its own defaults come from source too.
  const vigDef = (k) => Number((vsrc.match(new RegExp(`${k} \\|\\| ([0-9.]+)`)) || [])[1]);

  const LEDGER = [
    ['PLEX_PREMIUM_BPS', () => vigDef('PLEX_PREMIUM_BPS'), 'the premium is the deliberate wedge the rails guard measures against, so baking it in makes a lever move look like a fault'],
    ['PLEX_GENESIS_OMR_PER_ETH', () => PLEX_GENESIS_OMR_PER_ETH, 'the one conversion every $OMR rail uses pre-market'],
    ['RESPAWN_FEE_ETH', () => vigDef('RESPAWN_FEE_ETH'), 'the ETH side of the pair the rails guard compares'],
    ['MINT_FEE_ETH', () => MINT_TRANCHES[0].eth, 'the founding wave — the live fee is checked against the schedule, so the default must BE a wave'],
    ['BOND_DISCOUNT_BPS', () => BONDS.DISCOUNT_BPS, 'half of the relation that keeps a bond a hold rather than a subsidy on selling'],
    ['SELL_TAX_BPS', () => SELL_TAX.BPS, '…and the other half'],
  ];
  for (const [k, real, why] of LEDGER) {
    const copy = restated(k);
    assert(Number.isFinite(copy), `preflight no longer restates ${k} in the \`env.${k} ?? N\` shape the ledger reads — re-point the extraction or drop the row`);
    assert.equal(copy, real(), `preflight's restated ${k} default (${copy}) has drifted from the real ${real()} — ${why}`);
  }

  // COMPLETENESS: a restatement added later must be pinned or waived WITH a reason, or this ledger
  // silently stops covering the file it is about (the catalog-or-declare discipline).
  const WAIVED = {
    // Derived from two rows already in the ledger, so it cannot drift independently of them.
    PLEX_RESPAWN_OMR: 'computed from the genesis rate and the ETH fee above, not restated',
  };
  const found = [...pre.matchAll(/env\.([A-Z_]+) \?\? /g)].map((m) => m[1]);
  const unpinned = [...new Set(found)].filter((k) => !LEDGER.some(([n]) => n === k) && !WAIVED[k]);
  assert.deepEqual(unpinned, [],
    `preflight restates ${unpinned.join(', ')} with nothing checking the copy against the original. `
    + 'Add a ledger row, or waive it with the reason it cannot drift.');

  // The WAVES array is a restatement too, and an array needs its own comparison.
  const waves = JSON.parse((pre.match(/const WAVES = (\[[^\]]*\])/) || [])[1] || 'null');
  assert.deepEqual(waves, MINT_TRANCHES.map((t) => t.eth),
    "preflight's restated tranche waves have drifted from MINT_TRANCHES — the guard would then warn on a "
    + 'legitimate wave, and the reflex fix for a guard that cries wolf is to delete it');
  assert(MINT_TRANCHES.every((t) => t.omr === undefined),
    '…and no row carries a $OMR price — the mint is ETH only, so there is one rail to check');

  // The two premiums price the same thing on two surfaces, so a split between them is a price
  // difference nobody decided on. Asserted rather than merely commented.
  assert.equal(vigDef('PLEX_PREMIUM_BPS'), STORE.PLEX_PREMIUM_BPS,
    'the respawn and Store PLEX premiums must move in lockstep');
  assert.equal(typeof vig.payPlex, 'function', 'the payer is still exported — as a tombstone that refuses');
}

// ── A BOND MUST STAY A HOLD, NOT AN ARBITRAGE ───────────────────────────────────────────────────
// The bond discount and the DEX sell tax are set independently, in different layers, and their
// RELATION is what makes a bond capital formation instead of a subsidy on selling: at 800 vs 900 an
// immediate flip returns 1.08 x 0.91 = 0.983 and loses money. A bonder holds known size on a known
// schedule, so if that inverts they are the most motivated bypass-seeker on the chain.
assert.deepEqual(preflight(GOOD).warnings.filter((w) => /subsidy on selling/.test(w)), [],
  'the shipped 800 / 900 is a losing flip, so a bond is a hold');
assert(preflight({ ...GOOD, SELL_TAX_BPS: '700', SELL_TAX_DEV_BPS: '200', SELL_TAX_RWA_BPS: '300', SELL_TAX_LP_BPS: '200' })
  .warnings.some((w) => /subsidy on selling/.test(w)),
  'lowering the sell tax under the discount is caught — the relation is the invariant, not either number');
assert(preflight({ ...GOOD, BOND_DISCOUNT_BPS: '900' }).warnings.some((w) => /subsidy on selling/.test(w)),
  'and equality is not good enough — a break-even flip still has the vest as a free option');
{
  const { BONDS, SELL_TAX } = await import('../src/rules.ts');
  assert.equal(BONDS.DISCOUNT_BPS, 800, "preflight's restated BOND_DISCOUNT_BPS default still matches the rules tail");
  assert.equal(SELL_TAX.BPS, 900, '…and SELL_TAX.BPS');
}

console.log('✅ PREFLIGHT passed — every env var in src/ is classified (the drift that shipped the pacing knobs unguarded is now caught by a test), the required secrets and the public dev fallbacks fail closed, every test-only roll/timer knob refuses a production boot, and a dev-safe default that is wrong in production must be stated rather than inherited');
assert(preflight({ ...GOOD, RESOURCE_ECONOMY: 'on' }).errors.some(error => error.includes('RESOURCE_PAYMENTS_MODE')));
const resourceConfig = { ...GOOD, RESOURCE_ECONOMY: 'on', RESOURCE_PAYMENTS_MODE: 'test',
  RESOURCE_STRIPE_SECRET_KEY: 'fixture-test-key', RESOURCE_STRIPE_WEBHOOK_SECRET: 'fixture-signing-key', PUBLIC_URL: 'https://omerta.test' };
assert.deepEqual(preflight(resourceConfig).errors, []);
assert(preflight({ ...resourceConfig, RESOURCE_COMPUTE_ENABLED: 'on' }).errors.some(error => error.includes('live payment mode')));
assert.deepEqual(preflight({ ...resourceConfig, RESOURCE_PAYMENTS_MODE: 'live', RESOURCE_COMPUTE_ENABLED: 'on',
  RESOURCE_OPENAI_API_KEY: 'fixture-provider-key', RESOURCE_COMPUTE_CATALOG: '[{"id":"configured"}]' }).errors, []);

// Ink (57073) / Market V2 legacy-V1 isolation guard
assert.deepEqual(preflight({ ...GOOD, CHAIN_ID: '57073', OMR_CUSTODY_ADDRESS: '0x1111111111111111111111111111111111111111', OMR_GAME_TOKEN_ADDRESS: '0x2222222222222222222222222222222222222222' }).errors, []);
for (const legacyOverride of [
  { ALCHEMIST_ADDRESS: '0x3333333333333333333333333333333333333333' },
  { VOUCHER_CLAIM_ADDRESS: '0x3333333333333333333333333333333333333333' },
  { OMERTA_BOND_ADDRESS: '0x3333333333333333333333333333333333333333' },
  { OMR_V4_ORACLE_ADDRESS: '0x3333333333333333333333333333333333333333' },
  { DEX_BOT_ENABLED: 'on' },
  { LIQUIDITY_AUTOMATION_ENABLED: 'on' },
]) {
  const res = preflight({ ...GOOD, CHAIN_ID: '57073', ...legacyOverride });
  assert(res.errors.some(e => /Retired V1 legacy chain variables/.test(e)),
    `Ink 57073 must reject legacy V1 env ${Object.keys(legacyOverride).join(',')}`);
  assert(Preflight.legacyV1EnvConflicts({ NODE_ENV: 'production', ETH_REWARDS_MANIFEST_PATH: 'eth.json', ...legacyOverride }).length > 0,
    `worker legacyV1EnvConflicts catches ${Object.keys(legacyOverride).join(',')} under ETH_REWARDS_MANIFEST_PATH`);
}
