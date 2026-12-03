// Fresh, explicit loopback qualification databases; no production URL fallback or partial mode.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const ROOT = fileURLToPath(new URL('../', import.meta.url));

export const MARKET_OPERATIONS_NATIVE_PROOFS = Object.freeze([
  ['crossdocking', 'CROSS_DOCK_TEST_DATABASE_URL', 'cross_dock_test_'],
  ['crossdocking-api', 'CROSS_DOCK_TEST_DATABASE_URL', 'cross_dock_test_'],
  ['crossdocking-estate', 'CROSS_DOCK_TEST_DATABASE_URL', 'cross_dock_test_'],
  ['crossdocking-actions', 'CROSS_DOCK_TEST_DATABASE_URL', 'cross_dock_test_'],
  ['crossdocking-races', 'CROSS_DOCK_TEST_DATABASE_URL', 'cross_dock_test_'],
  ['crossdocking-lifecycle', 'CROSS_DOCK_TEST_DATABASE_URL', 'cross_dock_test_'],
  ['productionslots', 'PRODUCTION_SLOT_TEST_DATABASE_URL', 'production_slot_test_'],
  ['productionslots-api', 'PRODUCTION_SLOT_TEST_DATABASE_URL', 'production_slot_test_'],
  ['productionslots-estate', 'PRODUCTION_SLOT_TEST_DATABASE_URL', 'production_slot_test_'],
  ['productionslots-races', 'PRODUCTION_SLOT_TEST_DATABASE_URL', 'production_slot_test_'],
  ['productionslots-recovery', 'PRODUCTION_SLOT_TEST_DATABASE_URL', 'production_slot_test_'],
  ['merchantreturns', 'MERCHANT_RETURNS_TEST_DATABASE_URL', 'merchant_returns_test_'],
  ['merchantreturns-api', 'MERCHANT_RETURNS_TEST_DATABASE_URL', 'merchant_returns_test_'],
  ['depotacquisition-production-slots', 'DEPOT_ACQUISITION_RUNTIME_TEST_DATABASE_URL', 'depot_acquisition_runtime_test_'],
].map(row => Object.freeze(row)));

export function marketOperationsNativeEndpoint(value) {
  const u = new URL(value);
  assert(['postgres:', 'postgresql:'].includes(u.protocol));
  assert.equal(u.hostname, '127.0.0.1');
  assert.equal(u.pathname, '/postgres');
  assert(!u.search && !u.hash);
  const local = u.port === '35439' && u.username === 'pilot_runner' && !u.password;
  const ci = u.port === '5432' && u.username === 'postgres' && u.password === 'pgcheck';
  assert(local || ci, 'Only loopback 35439 pilot_runner or CI 5432 postgres/pgcheck is permitted');
  u.protocol = 'postgresql:';
  return { u, local };
}

async function run() {
  assert.equal(process.argv.length, 2, 'No partial or tail-only qualification');
  assert(!process.env.DATABASE_URL, 'No ambient database endpoint');
  const { u, local } = marketOperationsNativeEndpoint(process.env.MARKET_OPERATIONS_NATIVE_ADMIN_DATABASE_URL);
  const folder = path.join(ROOT, 'output', 'market-operations-native-' + crypto.randomBytes(6).toString('hex'));
  fs.mkdirSync(folder, { recursive: true });
  const admin = new pg.Client({ connectionString: u.href });
  await admin.connect();
  const results = [];
  try {
    const version = (await admin.query('SHOW server_version')).rows[0].server_version;
    assert.match(version, local ? /^18\.4\b/ : /^(?:16\b|18\.4\b)/);
    assert.equal((await admin.query('SELECT current_user')).rows[0].current_user, local ? 'pilot_runner' : 'postgres');
    for (const [file, key, prefix] of MARKET_OPERATIONS_NATIVE_PROOFS) {
      const database = prefix + crypto.randomBytes(6).toString('hex');
      assert.match(database, /^[a-z0-9_]{1,63}$/);
      await admin.query(`CREATE DATABASE ${database}`);
      const endpoint = new URL(u.href);
      endpoint.pathname = '/' + database;
      const env = { ...process.env, RESOURCE_ECONOMY: 'off', SOCIAL_VERIFY_MODE: 'off' };
      for (const k of Object.keys(env)) {
        if (k === 'DATABASE_URL' || k === 'TEST_DATABASE_URL' || k.endsWith('_DATABASE_URL')) delete env[k];
      }
      env[key] = endpoint.href;
      console.log(JSON.stringify({ file, state: 'started' }));
      const log = fs.createWriteStream(path.join(folder, file + '.log'));
      let stderr = '';
      const status = await new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['test/' + file + '.js', '--postgres'], {
          cwd: ROOT,
          env,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: 300000,
        });
        child.stdout.on('data', data => log.write(data));
        child.stderr.on('data', data => {
          log.write(data);
          stderr = (stderr + data).slice(-3000);
        });
        child.once('error', reject);
        child.once('exit', (code, signal) => resolve({ code, signal }));
      });
      await new Promise(resolve => log.end(resolve));
      results.push({ file, database, ...status });
      fs.writeFileSync(path.join(folder, 'results.json'), JSON.stringify({ version, financialActivation: 'off', results }, null, 2) + '\n');
      if (status.code !== 0 || status.signal) {
        console.error(stderr);
        throw new Error(file + ' native qualification failed');
      }
      console.log(JSON.stringify({ file, state: 'passed' }));
    }
    console.log(`Market operations native: all ${MARKET_OPERATIONS_NATIVE_PROOFS.length} fresh proofs passed.`);
  } finally {
    await admin.end();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await run();
}
