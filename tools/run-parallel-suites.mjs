#!/usr/bin/env node
// Parallel multi-core runner for Omerta's pg-mem test suites (pretest + test).
// Preserves package.json as the single source-of-truth suite manifest, supports
// deterministic CI sharding (--shard=K/N or OMERTA_SUITE_SHARD=K/N), overlaps
// wall-clock expiry sleepers, pre-warms the SQL AST & V8 compile caches, and runs
// timing-sensitive / repository-wide static gates in quiescent final waves.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const COMPILE_CACHE_DIR = path.join(os.tmpdir(), 'omerta-v8-compile-cache');
const RUNNER_PREFIX = /^node\s+tools\/run-parallel-suites\.mjs\s+\S+\s*&&\s*exit\s+0\s*\|\|\s*exit\s+1\s*&&\s*/;

const META_SUITE_RE = /^node\s+test\/(?:preflight|routes|client)\.js(?:\s|$)/;
const SERIAL_ISOLATED_RE = /test\/vig\.js(?:\s|$)/;
const HEAVY_CPU_RE = /(?:growth|client|economy|social)\.js(?:\s|$)/;
const SLEEPER_SUITE_RE = /(?:-expiry|convoy|watcher)\.js(?:\s|$)/;
function parsePositiveNumberEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const val = Number(raw);
  if (!Number.isFinite(val) || val <= 0) {
    throw new Error(`Invalid ${name}="${raw}" (expected a finite positive number)`);
  }
  return val;
}

function parsePositiveIntEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const val = Number(raw);
  if (!Number.isInteger(val) || val < 1) {
    throw new Error(`Invalid ${name}="${raw}" (expected a positive integer)`);
  }
  return val;
}

const PER_SUITE_TIMEOUT_MS = parsePositiveNumberEnv('OMERTA_SUITE_TIMEOUT_MS', 25 * 60 * 1000);

function parseArgs(argv) {
  let phase = 'all';
  let shardSpec = process.env.OMERTA_SUITE_SHARD || '1/1';
  let standalone = false;
  let listOnly = false;
  for (const arg of argv) {
    if (arg === 'pretest' || arg === 'test' || arg === 'all') phase = arg;
    else if (arg.startsWith('--shard=')) shardSpec = arg.slice('--shard='.length);
    else if (arg === '--standalone') standalone = true;
    else if (arg === '--list') listOnly = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  const match = /^(\d+)\/(\d+)$/.exec(shardSpec.trim());
  if (!match) throw new Error(`Invalid shard specification "${shardSpec}" (expected K/N, e.g. 1/6)`);
  const shardIndex = Number(match[1]);
  const totalShards = Number(match[2]);
  if (shardIndex < 1 || totalShards < 1 || shardIndex > totalShards) {
    throw new Error(`Shard index out of range: ${shardSpec}`);
  }
  return { phase, shardIndex, totalShards, standalone, listOnly };
}

function expandScript(scripts, scriptName, visiting = new Set()) {
  if (visiting.has(scriptName)) throw new Error(`Cyclic npm script reference: ${scriptName}`);
  const raw = scripts[scriptName];
  if (!raw) throw new Error(`Unknown npm script: ${scriptName}`);
  const cleaned = raw.replace(RUNNER_PREFIX, '').trim();
  if (!cleaned) return [];
  visiting.add(scriptName);
  const out = [];
  for (const part of cleaned.split(/\s+&&\s+/)) {
    const cmd = part.trim();
    if (!cmd) continue;
    const nested = /^npm\s+run\s+([A-Za-z0-9:_-]+)$/.exec(cmd);
    if (nested) {
      out.push(...expandScript(scripts, nested[1], visiting));
    } else {
      out.push(cmd);
    }
  }
  visiting.delete(scriptName);
  return out;
}

function expandManifestEntries(entries, scripts) {
  const out = [];
  for (const raw of entries) {
    const cmd = String(raw || '').trim();
    if (!cmd) continue;
    const nested = /^npm\s+run\s+([A-Za-z0-9:_-]+)$/.exec(cmd);
    if (nested) out.push(...expandScript(scripts, nested[1]));
    else out.push(cmd);
  }
  return out;
}

function uniqueCommands(commands, exclude = new Set()) {
  const seen = new Set(exclude);
  const out = [];
  for (const cmd of commands) {
    if (seen.has(cmd)) continue;
    seen.add(cmd);
    out.push(cmd);
  }
  return out;
}

function scriptByteWeight(cmd) {
  const match = /^node\s+([^\s"']+)/.exec(cmd);
  if (!match) return 0;
  let size = 0;
  try {
    size = fs.statSync(path.join(ROOT, match[1])).size;
  } catch {
    size = 0;
  }
  return HEAVY_CPU_RE.test(cmd) ? 50_000_000 + size : size;
}

function tokenizeNodeArgs(cmd) {
  const tokens = [];
  let current = '';
  let quote = null;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = '';
      }
    } else {
      current += ch;
    }
  }
  if (current) tokens.push(current);
  return tokens;
}

async function runLeafCommand(cmd, env) {
  const t0 = performance.now();
  const tokens = tokenizeNodeArgs(cmd);
  let child;
  if (tokens[0] === 'node') {
    child = spawn(process.execPath, tokens.slice(1), {
      cwd: ROOT,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
  } else {
    child = spawn(cmd, {
      cwd: ROOT,
      env,
      shell: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
  }
  const chunks = [];
  let capturedBytes = 0;
  const MAX_CAPTURE = 512 * 1024;
  const onData = (chunk) => {
    if (capturedBytes < MAX_CAPTURE) {
      chunks.push(chunk);
      capturedBytes += chunk.length;
    }
  };
  const closed = new Promise((resolve) => {
    let settled = false;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      resolve(res);
    };
    child.once('error', (err) => {
      onData(Buffer.from(`spawn error: ${err?.message || String(err)}\n`));
      finish({ code: 1, signal: null });
    });
    child.once('close', (code, signal) => finish({ code, signal }));
  });
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try { child.kill('SIGTERM'); } catch {}
    setTimeout(() => { try { child.kill('SIGKILL'); } catch {}; }, 5000).unref();
  }, PER_SUITE_TIMEOUT_MS);
  timer.unref();
  const { code, signal } = await closed;
  clearTimeout(timer);
  const elapsedSec = ((performance.now() - t0) / 1000).toFixed(1);
  const ok = !timedOut && code === 0 && !signal;
  return {
    cmd,
    ok,
    code,
    signal,
    timedOut,
    elapsedSec,
    output: Buffer.concat(chunks).toString('utf8'),
  };
}

async function runPool(commands, concurrency, env, state) {
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, commands.length) }, async () => {
    while (!state.aborted) {
      const idx = cursor++;
      if (idx >= commands.length) break;
      const cmd = commands[idx];
      const result = await runLeafCommand(cmd, env);
      state.completed += 1;
      if (result.ok) {
        console.log(`[${state.completed}/${state.total}] ✓ (${result.elapsedSec}s) ${cmd}`);
      } else {
        state.failures.push(result);
        console.error(`[${state.completed}/${state.total}] ✗ (${result.elapsedSec}s) ${cmd}`);
        if (process.env.OMERTA_KEEP_GOING !== '1') state.aborted = true;
      }
    }
  });
  await Promise.all(workers);
}

async function main() {
  const { phase, shardIndex, totalShards, standalone, listOnly } = parseArgs(process.argv.slice(2));
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const scripts = pkg.scripts || {};

  const suitesManifestPath = path.join(ROOT, 'test', 'suites.json');
  const suitesManifest = fs.existsSync(suitesManifestPath)
    ? JSON.parse(fs.readFileSync(suitesManifestPath, 'utf8'))
    : null;
  const pretestList = uniqueCommands(
    suitesManifest?.pretest
      ? expandManifestEntries(suitesManifest.pretest, scripts)
      : expandScript(scripts, 'pretest'),
  );
  const testList = uniqueCommands(
    suitesManifest?.test
      ? expandManifestEntries(suitesManifest.test, scripts)
      : expandScript(scripts, 'test'),
    standalone ? new Set() : new Set(pretestList),
  );

  const rawList = phase === 'pretest'
    ? pretestList
    : phase === 'test'
      ? testList
      : [...pretestList, ...testList];

  const sharded = rawList.filter((_, index) => (index % totalShards) === (shardIndex - 1));
  if (listOnly) {
    for (const cmd of sharded) console.log(cmd);
    return;
  }
  if (!sharded.length) {
    console.log(`[suites] ${phase} shard ${shardIndex}/${totalShards}: 0 commands assigned.`);
    return;
  }

  fs.mkdirSync(COMPILE_CACHE_DIR, { recursive: true });
  const env = {
    ...process.env,
    NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE || COMPILE_CACHE_DIR,
  };

  const metaSuites = [];
  const serialSuites = [];
  const sleeperSuites = [];
  const cpuSuites = [];
  for (const cmd of sharded) {
    if (META_SUITE_RE.test(cmd)) metaSuites.push(cmd);
    else if (SERIAL_ISOLATED_RE.test(cmd)) serialSuites.push(cmd);
    else if (SLEEPER_SUITE_RE.test(cmd)) sleeperSuites.push(cmd);
    else cpuSuites.push(cmd);
  }
  cpuSuites.sort((a, b) => scriptByteWeight(b) - scriptByteWeight(a));

  const cpuConcurrency = parsePositiveIntEnv(
    'OMERTA_TEST_JOBS',
    Math.max(2, Math.min(os.availableParallelism() - 1, 6)),
  );
  const sleeperConcurrency = parsePositiveIntEnv('OMERTA_SLEEPER_JOBS', 3);

  console.log(
    `[suites] phase=${phase} shard=${shardIndex}/${totalShards} total=${sharded.length} `
    + `(cpu=${cpuSuites.length} @ ${cpuConcurrency}x, sleepers=${sleeperSuites.length} @ ${sleeperConcurrency}x, `
    + `serial=${serialSuites.length}, meta=${metaSuites.length})`,
  );

  const startedAt = performance.now();
  const state = { total: sharded.length, completed: 0, aborted: false, failures: [] };

  await Promise.all([
    runPool(sleeperSuites, sleeperConcurrency, env, state),
    runPool(cpuSuites, cpuConcurrency, env, state),
  ]);

  if (!state.aborted && serialSuites.length) {
    await runPool(serialSuites, 1, env, state);
  }

  if (!state.aborted && metaSuites.length) {
    await runPool(metaSuites, Math.min(cpuConcurrency, metaSuites.length), env, state);
  }

  const totalSec = ((performance.now() - startedAt) / 1000).toFixed(1);
  if (state.failures.length) {
    console.error(`\n[suites] FAILED ${state.failures.length} command(s) in ${totalSec}s:`);
    for (const fail of state.failures) {
      console.error(`\n━━━ FAIL: ${fail.cmd} (code=${fail.code}, signal=${fail.signal}, timedOut=${fail.timedOut}) ━━━`);
      if (fail.output) console.error(fail.output.trimEnd());
    }
    process.exit(1);
  }
  console.log(`[suites] ✓ all ${sharded.length} command(s) passed in ${totalSec}s`);
}

await main();
