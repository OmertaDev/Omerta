import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const paramsPath = path.join(root, 'omerta-contracts', 'config', 'market-v2-params.json');
const params = JSON.parse(fs.readFileSync(paramsPath, 'utf8'));
const limit = Number(params.eip170SafeLimitBytes || 22500);
const outDir = path.join(root, 'omerta-contracts', 'out');
const srcDir = path.join(root, 'omerta-contracts', 'src', 'market-v2');

function collectSolFiles(dir, acc = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collectSolFiles(full, acc);
    else if (entry.name.endsWith('.sol') && !entry.name.startsWith('I')) acc.push(entry.name);
  }
  return acc;
}

const files = collectSolFiles(srcDir);
const rows = [];
const failures = [];
const missing = [];

for (const fileName of files) {
  const contractName = fileName.replace(/\.sol$/, '');
  const artifactPath = path.join(outDir, fileName, `${contractName}.json`);
  if (!fs.existsSync(artifactPath)) {
    missing.push({ contract: contractName, reason: 'missing_artifact' });
    continue;
  }
  const artifact = JSON.parse(fs.readFileSync(artifactPath, 'utf8'));
  const deployedHex = String(artifact?.deployedBytecode?.object || '');
  const cleaned = deployedHex.startsWith('0x') ? deployedHex.slice(2) : deployedHex;
  if (!cleaned) {
    missing.push({ contract: contractName, reason: 'empty_deployed_bytecode' });
    continue;
  }
  const bytes = cleaned.length / 2;
  rows.push({ contract: contractName, bytes, margin: 24576 - bytes, safeMargin: limit - bytes });
  if (bytes > limit) failures.push({ contract: contractName, bytes, limit });
}

if (!rows.length) {
  console.error('[contract-sizes] No compiled Market V2 artifacts found under omerta-contracts/out/. Run forge build first.');
  process.exit(1);
}

rows.sort((a, b) => b.bytes - a.bytes);
for (const r of rows) {
  const status = r.bytes > limit ? 'FAIL' : 'OK';
  console.log(`[contract-sizes] ${status.padEnd(4)} ${r.contract.padEnd(32)} ${String(r.bytes).padStart(6)} B (EIP-170 margin: ${r.margin} B, gate <= ${limit} B)`);
}

if (missing.length) {
  console.error(`[contract-sizes] FAILED: ${missing.length} Market V2 contract(s) missing compiled deployed bytecode:`, missing);
  process.exit(1);
}

if (failures.length) {
  console.error(`[contract-sizes] FAILED: ${failures.length} Market V2 contract(s) exceed ${limit} B safe limit:`, failures);
  process.exit(1);
}
console.log(`[contract-sizes] PASSED: all ${rows.length} Market V2 production contracts <= ${limit} B`);
