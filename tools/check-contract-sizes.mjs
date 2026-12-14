import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const paramsPath = path.join(root, 'omerta-contracts', 'config', 'market-v2-params.json');
const params = JSON.parse(fs.readFileSync(paramsPath, 'utf8'));
const limit = Number(params.eip170SafeLimitBytes || 22500);
const outDir = path.join(root, 'omerta-contracts', 'out');
const srcDir = path.join(root, 'omerta-contracts', 'src', 'market-v2');
const genesisDir = path.join(root, 'omerta-contracts', 'src', 'genesis-auction');

function collectSolFiles(dir, acc = [], { includeSubdirs = true } = {}) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (includeSubdirs && entry.name !== 'vendor') collectSolFiles(full, acc, { includeSubdirs });
    } else if (entry.name.endsWith('.sol') && !entry.name.startsWith('I')) {
      acc.push(entry.name);
    }
  }
  return acc;
}

const files = collectSolFiles(srcDir);
const genesisFiles = fs.existsSync(genesisDir) ? collectSolFiles(genesisDir, [], { includeSubdirs: false }) : [];
const rows = [];
const failures = [];
const missing = [];

for (const [fileName, gateLimit, group] of [
  ...files.map(f => [f, limit, 'market-v2']),
  ...genesisFiles.map(f => [f, 24576, 'genesis-auction']),
]) {
  const contractName = fileName.replace(/\.sol$/, '');
  const artifactPath = path.join(outDir, fileName, `${contractName}.json`);
  if (!fs.existsSync(artifactPath)) {
    // Files containing multiple or helper contracts (e.g. GenesisCharacterEligibility.sol) are skipped if not 1:1 named.
    if (group === 'genesis-auction') continue;
    missing.push({ contract: contractName, reason: 'missing_artifact' });
    continue;
  }
  const artifact = JSON.parse(fs.readFileSync(artifactPath, 'utf8'));
  const deployedHex = String(artifact?.deployedBytecode?.object || '');
  const cleaned = deployedHex.startsWith('0x') ? deployedHex.slice(2) : deployedHex;
  if (!cleaned) {
    if (group === 'genesis-auction') continue;
    missing.push({ contract: contractName, reason: 'empty_deployed_bytecode' });
    continue;
  }
  const bytes = cleaned.length / 2;
  rows.push({ contract: contractName, bytes, margin: 24576 - bytes, safeMargin: gateLimit - bytes, gateLimit, group });
  if (bytes > gateLimit) failures.push({ contract: contractName, bytes, limit: gateLimit, group });
}

if (!rows.length) {
  console.error('[contract-sizes] No compiled Market V2 artifacts found under omerta-contracts/out/. Run forge build first.');
  process.exit(1);
}

rows.sort((a, b) => b.bytes - a.bytes);
for (const r of rows) {
  const status = r.bytes > r.gateLimit ? 'FAIL' : 'OK';
  console.log(`[contract-sizes] ${status.padEnd(4)} ${r.contract.padEnd(32)} ${String(r.bytes).padStart(6)} B (EIP-170 margin: ${r.margin} B, gate <= ${r.gateLimit} B)`);
}

if (missing.length) {
  console.error(`[contract-sizes] FAILED: ${missing.length} Market V2 contract(s) missing compiled deployed bytecode:`, missing);
  process.exit(1);
}

if (failures.length) {
  console.error(`[contract-sizes] FAILED: ${failures.length} contract(s) exceed bytecode limit:`, failures);
  process.exit(1);
}
console.log(`[contract-sizes] PASSED: all ${rows.length} production contracts within size limits`);
