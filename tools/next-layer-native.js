// Fresh, explicit loopback qualification databases; no production URL fallback or partial mode.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const ROOT = fileURLToPath(new URL('../', import.meta.url));

export const NEXT_LAYER_NATIVE_PROOFS = Object.freeze([
  ['multihopcourier', 'MULTI_HOP_COURIER_TEST_DATABASE_URL', 'multi_hop_courier_test_'],
  ['multihopcourier-api', 'MULTI_HOP_COURIER_TEST_DATABASE_URL', 'multi_hop_courier_test_'],
  ['multihopcourier-estate', 'MULTI_HOP_COURIER_TEST_DATABASE_URL', 'multi_hop_courier_test_'],
  ['multihopcourier-idempotency', 'MULTI_HOP_COURIER_TEST_DATABASE_URL', 'multi_hop_courier_test_'],
  ['multihopcourier-boundary', 'MULTI_HOP_COURIER_TEST_DATABASE_URL', 'multi_hop_courier_test_'],
  ['customerlayaway', 'CUSTOMER_LAYAWAY_TEST_DATABASE_URL', 'customer_layaway_test_'],
  ['customerlayaway-api', 'CUSTOMER_LAYAWAY_API_TEST_DATABASE_URL', 'customer_layaway_api_test_'],
  ['customerlayaway-integration', 'CUSTOMER_LAYAWAY_API_TEST_DATABASE_URL', 'customer_layaway_api_test_'],
  ['customervaults', 'CUSTOMER_VAULT_TEST_DATABASE_URL', 'customer_vault_test_'],
  ['customervaults-estate', 'CUSTOMER_VAULT_TEST_DATABASE_URL', 'customer_vault_test_'],
  ['customervaults-native', 'CUSTOMER_VAULT_TEST_DATABASE_URL', 'customer_vault_test_'],
  ['decisionreplay-integration', 'DECISION_REPLAY_TEST_DATABASE_URL', 'economic_intelligence_test_decision_replay_'],
  ['economicdependencymap-integration', 'ECONOMIC_DEPENDENCY_MAP_TEST_DATABASE_URL', 'economic_intelligence_test_dependency_map_'],
  ['agent-economy-next-layer-estate', 'CUSTOMER_LAYAWAY_API_TEST_DATABASE_URL', 'customer_layaway_api_test_'],
  ['multihopcourier-recovery', 'MULTI_HOP_COURIER_TEST_DATABASE_URL', 'multi_hop_courier_test_'],
  ['multihopcourier-expired-owner', 'MULTI_HOP_COURIER_TEST_DATABASE_URL', 'multi_hop_courier_test_'],
  ['depotacquisition-vaults', 'DEPOT_ACQUISITION_RUNTIME_TEST_DATABASE_URL', 'depot_acquisition_runtime_test_'],
].map(row => Object.freeze(row)));

export function nextLayerNativeEndpoint(value) {
  const u = new URL(value);
  assert(['postgres:', 'postgresql:'].includes(u.protocol));
  assert.equal(u.hostname, '127.0.0.1');
  assert.equal(u.pathname, '/postgres');
  assert(!u.search && !u.hash);
  const local = u.port === '35449' && u.username === 'pilot_runner' && !u.password;
  const ci = u.port === '5432' && u.username === 'postgres' && u.password === 'pgcheck';
  assert(local || ci, 'Only loopback 35449 pilot_runner or CI 5432 postgres/pgcheck is permitted');
  u.protocol = 'postgresql:';
  return { u, local };
}

async function run() {
  assert.equal(process.argv.length, 2, 'No partial or tail-only qualification');
  assert(!process.env.DATABASE_URL, 'No ambient database endpoint');
  const { u, local } = nextLayerNativeEndpoint(process.env.NEXT_LAYER_NATIVE_ADMIN_DATABASE_URL);
  const folder = path.join(ROOT, 'output', 'next-layer-native-' + crypto.randomBytes(6).toString('hex'));
  fs.mkdirSync(folder, { recursive: true });
  const admin = new pg.Client({ connectionString: u.href });
  await admin.connect();
  const results = [];
  try {
    const version = (await admin.query('SHOW server_version')).rows[0].server_version;
    assert.match(version, local ? /^18\.4\b/ : /^(?:16\b|18\.4\b)/);
    assert.equal((await admin.query('SELECT current_user')).rows[0].current_user, local ? 'pilot_runner' : 'postgres');
    for (const [file, key, prefix] of NEXT_LAYER_NATIVE_PROOFS) {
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
    console.log(`Next layer native: all ${NEXT_LAYER_NATIVE_PROOFS.length} fresh proofs passed.`);
  } finally {
    await admin.end();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await run();
}
