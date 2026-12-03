// Fresh, explicit loopback qualification databases; no production URL fallback or partial mode.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import {
  COMMERCE_CURRENT_CI_CASES,
  COMMERCE_CURRENT_LEGAL,
  COMMERCE_CURRENT_LOCAL_CASES,
} from './commerce-current-native-data.js';

const ROOT = fileURLToPath(new URL('../', import.meta.url));

const ADMINS = Object.freeze({
  35439: 'postgresql://pilot_runner@127.0.0.1:35439/postgres',
  35449: 'postgresql://pilot_runner@127.0.0.1:35449/postgres',
  5432: 'postgresql://postgres:pgcheck@127.0.0.1:5432/postgres',
});

function validateEndpoint(value) {
  const u = new URL(value);
  assert(['postgres:', 'postgresql:'].includes(u.protocol));
  assert.equal(u.hostname, '127.0.0.1');
  assert.equal(u.pathname, '/postgres');
  assert(!u.search && !u.hash);
  const local = (u.port === '35439' || u.port === '35449') && u.username === 'pilot_runner' && !u.password;
  const ci = u.port === '5432' && u.username === 'postgres' && u.password === 'pgcheck';
  assert(local || ci, 'Only loopback 35439/35449 pilot_runner or CI 5432 postgres/pgcheck is permitted');
  u.protocol = 'postgresql:';
  return u;
}

export async function runCommerceNative() {
  const args = process.argv.slice(2);
  assert.equal(args.length, 1, 'Expected --ci or --local');
  const mode = args[0];
  assert(mode === '--ci' || mode === '--local', 'Mode must be --ci or --local');
  assert(!process.env.DATABASE_URL, 'No ambient DATABASE_URL');
  const profile = mode.slice(2);
  const cases = profile === 'ci' ? COMMERCE_CURRENT_CI_CASES : COMMERCE_CURRENT_LOCAL_CASES;

  const urls = profile === 'ci'
    ? { ci: validateEndpoint(process.env.COMMERCE_CURRENT_NATIVE_CI_ADMIN_DATABASE_URL || ADMINS[5432]) }
    : {
        35439: validateEndpoint(process.env.COMMERCE_CURRENT_NATIVE_39_ADMIN_DATABASE_URL || ADMINS[35439]),
        35449: validateEndpoint(process.env.COMMERCE_CURRENT_NATIVE_49_ADMIN_DATABASE_URL || ADMINS[35449]),
      };

  const folder = path.join(ROOT, 'output', 'commerce-native-' + crypto.randomBytes(6).toString('hex'));
  fs.mkdirSync(folder, { recursive: true });
  const admins = new Map();
  const results = [];
  try {
    for (const [key, u] of Object.entries(urls)) {
      const admin = new pg.Client({ connectionString: u.href });
      await admin.connect();
      admins.set(key, admin);
    }
    for (let i = 0; i < cases.length; i++) {
      const item = cases[i];
      const adminKey = profile === 'ci' ? 'ci' : String(item.preferredLocalPort);
      const admin = admins.get(adminKey);
      const baseUrl = urls[adminKey];
      const database = item.prefix + crypto.randomBytes(6).toString('hex');
      assert.match(database, /^[a-z0-9_]{1,63}$/);
      await admin.query(`CREATE DATABASE "${database}"`);

      const dbUrl = new URL('/' + database, baseUrl);
      const caseDir = path.join(folder, String(i + 1).padStart(2, '0') + '-' + path.basename(item.file, '.js'));
      const proofDir = path.join(caseDir, 'proofs');
      fs.mkdirSync(proofDir, { recursive: true });

      const env = { ...process.env };
      for (const k of Object.keys(env)) {
        if (/DATABASE_URL$|^PG|^RC1|^P2_TEST|^COMMERCE_CURRENT_NATIVE_/i.test(k)) delete env[k];
      }
      Object.assign(env, COMMERCE_CURRENT_LEGAL, {
        CHAIN_ENABLED: 'off',
        RESOURCE_ECONOMY: 'off',
        SOCIAL_VERIFY_MODE: 'off',
        COMMERCIAL_CAMPAIGN_PROOF_DIRECTORY: proofDir,
        [item.databaseEnv]: dbUrl.href,
      });

      console.log(JSON.stringify({ file: item.file, state: 'started' }));
      const logPath = path.join(caseDir, 'native.log');
      const log = fs.createWriteStream(logPath);
      let stderr = '';
      const status = await new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [item.file, '--postgres'], {
          cwd: ROOT,
          env,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: item.timeoutMs,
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
      results.push({ file: item.file, database, ...status });
      fs.writeFileSync(path.join(folder, 'results.json'), JSON.stringify({ profile, results }, null, 2) + '\n');
      if (status.code !== 0 || status.signal) {
        console.error(stderr);
        throw new Error(item.file + ' native qualification failed');
      }
      console.log(JSON.stringify({ file: item.file, state: 'passed' }));
    }
    console.log(`Commerce native (${profile}): all ${cases.length} fresh proofs passed.`);
  } finally {
    await Promise.allSettled([...admins.values()].map(c => c.end()));
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runCommerceNative();
}
