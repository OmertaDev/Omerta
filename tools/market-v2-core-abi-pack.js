#!/usr/bin/env node
// Offline generation/check only for the 6 Market V2 core keeper ABIs.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { keccak256, toHex } from 'viem';
import { MARKET_V2_CORE_ABI_NAMES, MARKET_V2_CORE_ABI_DIGEST, ethAbiPackDigest } from '../src/marketv2abi.ts';

const repo = fileURLToPath(new URL('../', import.meta.url));
const root = path.join(repo, 'omerta-contracts');
const dataFile = path.join(repo, 'src/data/market-v2-core-abis.json');
const loaderFile = path.join(repo, 'src/marketv2abi.ts');
const sources = Object.fromEntries(MARKET_V2_CORE_ABI_NAMES.map(name => [name, `src/market-v2/${name}.sol`]));
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
const abiIdentity = abi => JSON.stringify(abi.map(item => JSON.stringify(canonical(item))).sort());
const within = (base, file) => {
  const rel = path.relative(base, file);
  return rel !== '' && !rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel);
};

function atomicWrite(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const prior = fs.existsSync(file) ? fs.readFileSync(file) : undefined;
  const temp = `${file}.${randomUUID()}.tmp`;
  fs.writeFileSync(temp, text, { flag: 'wx' });
  assert(prior ? fs.readFileSync(file).equals(prior) : !fs.existsSync(file), 'Concurrent ABI pack edit');
  fs.renameSync(temp, file);
}

export function buildCoreAbiPack({ contractsRoot = root } = {}) {
  const base = fs.realpathSync(contractsRoot);
  const pack = { schemaVersion: 1, kind: 'market-v2-core-keeper-abis', contracts: {}, sources: {} };
  for (const name of MARKET_V2_CORE_ABI_NAMES) {
    const artifactFile = path.join(base, `out/${name}.sol/${name}.json`);
    const bytes = fs.readFileSync(artifactFile);
    const a = JSON.parse(bytes);
    const m = typeof a.rawMetadata === 'string' ? JSON.parse(a.rawMetadata) : a.metadata;
    assert(m?.settings?.compilationTarget?.[sources[name]] === name, `${name}: wrong compilation target`);
    assert(
      m.compiler.version.startsWith('0.8.38+') && m.settings.optimizer.enabled && m.settings.optimizer.runs === 800
        && m.settings.evmVersion === 'cancun' && Boolean(m.settings.viaIR) === true,
      `${name}: compiler settings mismatch`
    );
    assert(Array.isArray(a.abi) && abiIdentity(a.abi) === abiIdentity(m.output.abi), `${name}: ABI/metadata mismatch`);
    for (const field of ['bytecode', 'deployedBytecode']) {
      assert(/^0x(?:[\da-f]{2})+$/i.test(a[field]?.object || '') && !Object.keys(a[field].linkReferences || {}).length,
        `${name}: unresolved bytecode`);
    }
    const sourcePins = {};
    for (const [file, pin] of Object.entries(m.sources)) {
      const target = path.resolve(base, file);
      const dependency = /^lib\/(openzeppelin-contracts|v4-core|v4-periphery|permit2)\//.exec(file);
      const mount = dependency ? fs.realpathSync(path.join(base, 'lib', dependency[1])) : base;
      assert(within(base, target) && within(mount, fs.realpathSync(target)), `${name}: source escaped approved mount`);
      const raw = fs.readFileSync(target);
      const lf = raw.toString('utf8').replace(/\r\n/g, '\n');
      assert([keccak256(toHex(raw)), keccak256(toHex(lf))].includes(pin.keccak256), `${name}: stale artifact for ${file}`);
      const normalized = { sha256Lf: sha(lf) };
      if (pack.sources[file]) assert.deepEqual(pack.sources[file], normalized, `${name}: conflicting source pin`);
      pack.sources[file] = normalized;
      sourcePins[file] = pin.keccak256;
    }
    pack.contracts[name] = {
      source: sources[name],
      artifactSha256: sha(bytes),
      creationBytecodeHash: keccak256(a.bytecode.object),
      runtimeTemplateHash: keccak256(a.deployedBytecode.object),
      compiler: { version: m.compiler.version, optimizer: true, runs: 800, evmVersion: 'cancun', viaIr: true },
      sourcePins,
      abi: a.abi,
    };
  }
  return canonical(pack);
}

async function main() {
  const args = process.argv.slice(2);
  assert(args.length === 1 && ['--check', '--write'].includes(args[0]), 'Usage: node tools/market-v2-core-abi-pack.js --check|--write');
  if (args[0] === '--write') {
    const pack = buildCoreAbiPack();
    const digest = ethAbiPackDigest(pack);
    const old = fs.readFileSync(loaderFile, 'utf8');
    const next = old.replace(/(export const MARKET_V2_CORE_ABI_DIGEST=')[\da-f]{64}(';)/, `$1${digest}$2`);
    assert(next !== old || MARKET_V2_CORE_ABI_DIGEST === digest, 'Core ABI integrity literal not found');
    atomicWrite(dataFile, JSON.stringify(pack, null, 2) + '\n');
    if (next !== old) atomicWrite(loaderFile, next);
    console.log(JSON.stringify({ status: 'PASS', mode: '--write', contracts: MARKET_V2_CORE_ABI_NAMES.length, semanticDigest: digest }));
  } else {
    const published = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
    const digest = ethAbiPackDigest(published);
    assert.equal(digest, MARKET_V2_CORE_ABI_DIGEST, 'Published bundled core ABI integrity mismatch');
    const current = buildCoreAbiPack();
    const contracts = { ...published.contracts };
    for (const name of MARKET_V2_CORE_ABI_NAMES) {
      contracts[name] = { ...published.contracts[name], artifactSha256: current.contracts[name].artifactSha256 };
    }
    assert.deepEqual(current, { ...published, contracts }, 'Bundled core ABI data differs from compiled source');
    console.log(JSON.stringify({ status: 'PASS', mode: '--check', contracts: MARKET_V2_CORE_ABI_NAMES.length, semanticDigest: digest }));
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
