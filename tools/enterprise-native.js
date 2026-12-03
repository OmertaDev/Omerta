// Fresh, explicit loopback qualification databases; no production URL fallback or partial mode.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const ROOT = fileURLToPath(new URL('../', import.meta.url));

export const ENTERPRISE_NATIVE_PROOFS = Object.freeze([
  ['workshopfloor', 'WORKSHOP_FLOOR_TEST_DATABASE_URL', 'workshop_floor_test_', 35439, 300000],
  ['workshopfloor-recipes', 'WORKSHOP_FLOOR_TEST_DATABASE_URL', 'workshop_floor_test_', 35439, 300000],
  ['workshopfloor-capacity', 'WORKSHOP_FLOOR_TEST_DATABASE_URL', 'workshop_floor_test_', 35439, 300000],
  ['workshopfloor-adversarial', 'WORKSHOP_FLOOR_TEST_DATABASE_URL', 'workshop_floor_test_', 35439, 300000],
  ['workshopfloor-expiry', 'WORKSHOP_FLOOR_TEST_DATABASE_URL', 'workshop_floor_test_', 35439, 300000],
  ['workshopfloor-estate', 'WORKSHOP_FLOOR_TEST_DATABASE_URL', 'workshop_floor_test_', 35439, 300000],
  ['workshopfloor-api', 'WORKSHOP_FLOOR_TEST_DATABASE_URL', 'workshop_floor_test_', 35439, 300000],
  ['workshopfloor-acquisition-compatibility', 'DEPOT_ACQUISITION_RUNTIME_TEST_DATABASE_URL', 'depot_acquisition_runtime_test_', 35439, 300000],
  ['businessrelocation-acquisition-negative', 'DEPOT_ACQUISITION_RUNTIME_TEST_DATABASE_URL', 'depot_acquisition_runtime_test_', 35439, 300000],
  ['mobileshops-integration', 'MOBILE_SHOP_INTEGRATION_TEST_DATABASE_URL', 'mobile_shop_integration_test_', 35449, 300000],
  ['businessrelocation-native', 'BUSINESS_RELOCATION_TEST_DATABASE_URL', 'business_relocation_test_', 35439, 300000],
  ['manufacturinglicenses-native', 'MANUFACTURING_LICENSE_NATIVE_TEST_DATABASE_URL', 'manufacturing_license_native_test_', 35439, 300000],
  ['manufacturinglicenses-native-estate', 'MANUFACTURING_LICENSE_NATIVE_TEST_DATABASE_URL', 'manufacturing_license_native_test_', 35439, 300000],
  ['manufacturinglicenses-native-acquisition', 'MANUFACTURING_LICENSE_NATIVE_TEST_DATABASE_URL', 'manufacturing_license_native_test_', 35439, 300000],
  ['equipmentrecovery-native', 'EQUIPMENT_RECOVERY_NATIVE_TEST_DATABASE_URL', 'equipment_recovery_native_test_', 35439, 300000],
].map(row => Object.freeze(row)));

const ADMINS = Object.freeze({
  35439: 'postgresql://pilot_runner@127.0.0.1:35439/postgres',
  35449: 'postgresql://pilot_runner@127.0.0.1:35449/postgres',
  5432: 'postgresql://postgres:pgcheck@127.0.0.1:5432/postgres',
});

const LEGAL = Object.freeze({
  LEGAL_OPERATOR_NAME: 'CI Test Operator',
  LEGAL_POSTAL_ADDRESS: '123 Fixture Street, Test City',
  PRIVACY_CONTACT_EMAIL: 'privacy@example.test',
  DMCA_AGENT_NAME: 'CI Test Agent',
  DMCA_AGENT_EMAIL: 'copyright@example.test',
  DMCA_AGENT_ADDRESS: '123 Fixture Street, Test City',
  DMCA_AGENT_PHONE: '+1 202 555 0100',
  DMCA_AGENT_REGISTERED: 'true',
  PAYMENT_REFUND_POLICY: 'Test fixture policy; not a production policy.',
});

export function enterpriseNativeEndpoint(value) {
  const u = new URL(value);
  assert(['postgres:', 'postgresql:'].includes(u.protocol));
  assert.equal(u.hostname, '127.0.0.1');
  assert.equal(u.pathname, '/postgres');
  assert(!u.search && !u.hash);
  const local = (u.port === '35439' || u.port === '35449') && u.username === 'pilot_runner' && !u.password;
  const ci = u.port === '5432' && u.username === 'postgres' && u.password === 'pgcheck';
  assert(local || ci, 'Only loopback 35439/35449 pilot_runner or CI 5432 postgres/pgcheck is permitted');
  u.protocol = 'postgresql:';
  return { u, local };
}

export function enterpriseChildEnv(environment, row, profile, database) {
  const [, key, prefix, localPort] = row;
  const port = profile === 'local' ? localPort : 5432;
  const endpoint = new URL(ADMINS[port]);
  endpoint.pathname = '/' + database;
  const env = { ...environment };
  for (const k of Object.keys(env)) {
    if (/DATABASE_URL$|^PG|^RC1|^ENTERPRISE_NATIVE_/i.test(k)) delete env[k];
  }
  Object.assign(env, {
    CHAIN_ENABLED: 'off',
    RESOURCE_ECONOMY: 'off',
    SOCIAL_VERIFY_MODE: 'off',
    ...LEGAL,
  });
  env[key] = endpoint.href;
  assert.match(database, new RegExp('^' + prefix + '[a-f0-9]{12}$'));
  return env;
}

export async function runEnterpriseNative() {
  assert.equal(process.argv.length, 2, 'No partial or tail-only qualification');
  assert(!process.env.DATABASE_URL, 'No ambient database endpoint');
  const profile = process.env.ENTERPRISE_NATIVE_PROFILE || (process.env.ENTERPRISE_NATIVE_ADMIN39_DATABASE_URL ? 'local' : 'ci');
  assert(profile === 'local' || profile === 'ci', 'Invalid ENTERPRISE_NATIVE_PROFILE');
  const ports = profile === 'local' ? [35439, 35449] : [5432];
  const urls = profile === 'local'
    ? {
        35439: process.env.ENTERPRISE_NATIVE_ADMIN39_DATABASE_URL || ADMINS[35439],
        35449: process.env.ENTERPRISE_NATIVE_ADMIN49_DATABASE_URL || ADMINS[35449],
      }
    : {
        5432: process.env.ENTERPRISE_NATIVE_CI_ADMIN_DATABASE_URL || process.env.ENTERPRISE_NATIVE_ADMIN_DATABASE_URL || ADMINS[5432],
      };
  for (const port of ports) enterpriseNativeEndpoint(urls[port]);

  const folder = path.join(ROOT, 'output', 'enterprise-native-' + crypto.randomBytes(6).toString('hex'));
  fs.mkdirSync(folder, { recursive: true });
  const admins = new Map();
  const results = [];
  try {
    for (const port of ports) {
      const admin = new pg.Client({ connectionString: urls[port] });
      await admin.connect();
      admins.set(port, admin);
    }
    for (const row of ENTERPRISE_NATIVE_PROOFS) {
      const [name, , prefix, localPort, timeout] = row;
      const port = profile === 'local' ? localPort : 5432;
      const admin = admins.get(port);
      const database = prefix + crypto.randomBytes(6).toString('hex');
      assert.match(database, /^[a-z0-9_]{1,63}$/);
      await admin.query(`CREATE DATABASE ${database}`);
      const env = enterpriseChildEnv(process.env, row, profile, database);
      console.log(JSON.stringify({ file: name, port, state: 'started' }));
      const logPath = path.join(folder, name + '.log');
      const log = fs.createWriteStream(logPath);
      let stderr = '';
      const status = await new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['test/' + name + '.js', '--postgres'], {
          cwd: ROOT,
          env,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout,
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
      results.push({ file: name, database, port, ...status });
      fs.writeFileSync(path.join(folder, 'results.json'), JSON.stringify({ profile, results }, null, 2) + '\n');
      if (status.code !== 0 || status.signal) {
        console.error(stderr);
        throw new Error(name + ' native qualification failed');
      }
      console.log(JSON.stringify({ file: name, state: 'passed' }));
    }
    console.log(`Enterprise native: all ${ENTERPRISE_NATIVE_PROOFS.length} fresh proofs passed.`);
  } finally {
    await Promise.allSettled([...admins.values()].map(c => c.end()));
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runEnterpriseNative();
}
