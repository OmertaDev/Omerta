// Runs a deterministic interleaved shard of package.json's `test:retro:browser` suite.
// Usage: node tools/run-retro-browser-shard.mjs --shard=1/2
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const arg = process.argv.find((a) => a.startsWith('--shard='));
const match = arg ? /^--shard=(\d+)\/(\d+)$/.exec(arg) : null;
const shardIndex = match ? Number(match[1]) : 1;
const shardTotal = match ? Number(match[2]) : 1;
if (!Number.isInteger(shardIndex) || !Number.isInteger(shardTotal) || shardIndex < 1 || shardIndex > shardTotal) {
  console.error(`Invalid --shard argument: ${arg || '(missing)'}. Expected --shard=<i>/<n>.`);
  process.exit(1);
}

const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
const rawCmd = String(pkg?.scripts?.['test:retro:browser'] || '');
const allCmds = rawCmd
  .split('&&')
  .map((s) => s.trim())
  .filter(Boolean);

if (!allCmds.length) {
  console.error('No commands found in package.json scripts["test:retro:browser"].');
  process.exit(1);
}

// Interleave commands across shards (i % shardTotal) so runtime balances cleanly.
const selected = allCmds.filter((_, idx) => (idx % shardTotal) === (shardIndex - 1));
console.log(`[retro-browser shard ${shardIndex}/${shardTotal}] Running ${selected.length} of ${allCmds.length} suites`);

const startedAll = Date.now();
for (let i = 0; i < selected.length; i++) {
  const cmd = selected[i];
  const parts = cmd.split(/\s+/);
  const bin = parts[0] === 'node' ? process.execPath : parts[0];
  const args = parts.slice(1);
  const t0 = Date.now();
  console.log(`[retro-browser ${shardIndex}/${shardTotal}] (${i + 1}/${selected.length}) ${cmd}`);
  const res = spawnSync(bin, args, { cwd: root, env: process.env, stdio: 'inherit' });
  const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
  if (res.error) {
    console.error(`[retro-browser ${shardIndex}/${shardTotal}] ERROR running ${cmd}: ${res.error.message}`);
    process.exit(1);
  }
  if (res.status !== 0) {
    console.error(`[retro-browser ${shardIndex}/${shardTotal}] FAILED (${elapsed}s): ${cmd} (exit ${res.status})`);
    process.exit(res.status || 1);
  }
  console.log(`[retro-browser ${shardIndex}/${shardTotal}] PASS (${elapsed}s): ${cmd}`);
}

console.log(`[retro-browser shard ${shardIndex}/${shardTotal}] All ${selected.length} suites passed in ${((Date.now() - startedAll) / 1000).toFixed(1)}s`);
