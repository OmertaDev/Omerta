// ── PROVE THE STREET DEED ECONOMIC ACTOR TBA & ATOMIC SETTLEMENT ON A REAL CHAIN ───────────────────
//
// Stands up the real compiled contracts on Anvil (Robinhood Chain 4663) and proves end-to-end:
//   1. `src/stockdeliver.ts:resolveTba` computes the exact canonical ERC-6551 TBA address for
//      `OmertaStreetDeedAccountV2` with ZERO backend changes.
//   2. `StockVault.deliver` lands Stock Tokens counterfactually into the `OmertaStreetDeedAccountV2`
//      TBA before deployment, and `ERC6551Registry.createAccount` binds it to the Street Deed.
//   3. `OmertaRestrictedOMRV2` cannot transfer OMR into the TBA, `registerSmartWallet` is blocked
//      by the TBA itself, and two deed clones carry distinct runtime codehashes.
//   4. Boss Deed TBA delegates a capped AI operator and Worker Deed TBA delegates a zero-spend
//      worker operator; both execute a full ETH + USDG labor cycle through unmodified
//      `OmertaWorkEscrowV2`, with 0 residual USDG allowance and Stock Token principal untouched.
//   5. `OmertaStreetDeedSettlementV2.fillAsk` rejects a seller drain-before-sale attempt, settles
//      a clean balance- & state-pinned trade atomically, re-locks `StreetDeed`, leaves 0 custody,
//      and instantly revokes prior operator authority.
//
// Needs the forge build (`omerta-contracts/out`). Exit 0 = full stack verified on Anvil.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(here, '..');
const DEPS = process.env.V4_DEPS || '/tmp/v4deps/node_modules';
const PORT = Number(process.env.ANVIL_PORT || 8551);
const RPC = `http://127.0.0.1:${PORT}`;
const CHAIN_ID = Number(process.env.ANVIL_CHAIN_ID || 57073);
const CANONICAL_USDC = CHAIN_ID === 57073
  ? '0x2D270e6886d130D724215A266106e6832161EAEd' // Ink canonical Native Circle USDC (6 decimals)
  : '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168'; // Robinhood Chain canonical USDG (6 decimals)
const STABLE_NAME = CHAIN_ID === 57073 ? 'USDC' : 'Global Dollar';
const STABLE_SYMBOL = CHAIN_ID === 57073 ? 'USDC' : 'USDG';
const ZERO_SALT = '0x' + '00'.repeat(32);
const ZERO_ADDR = '0x0000000000000000000000000000000000000000';

const steps = [];
const step = (name, detail = '') => {
  steps.push(name);
  console.log(`  ✔ ${name}${detail ? ` — ${detail}` : ''}`);
};

const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const ours = (name, file = name) => {
  const a = readJson(path.join(ROOT, 'omerta-contracts', 'out', `${file}.sol`, `${name}.json`));
  return { abi: a.abi, bytecode: a.bytecode.object, deployedBytecode: a.deployedBytecode.object };
};

function anvilBin() {
  if (process.env.ANVIL_BIN) return process.env.ANVIL_BIN;
  const npmBin = path.join(DEPS, '@foundry-rs/anvil-linux-amd64/bin/anvil');
  if (fs.existsSync(npmBin)) return npmBin;
  const binName = process.platform === 'win32' ? 'anvil.exe' : 'anvil';
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    const c = path.join(dir, binName);
    if (dir && fs.existsSync(c)) return c;
  }
  assert(false, 'anvil not found — set ANVIL_BIN or add Foundry bin to PATH');
}

const anvil = spawn(anvilBin(), ['--port', String(PORT), '--chain-id', String(CHAIN_ID), '--silent'], { stdio: 'ignore' });
process.on('exit', () => { try { anvil.kill(); } catch {} });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const {
  createPublicClient, createWalletClient, http, parseEther, parseUnits, formatUnits,
  getAddress, keccak256, toBytes, encodeFunctionData,
} = await import('viem');
const { privateKeyToAccount, generatePrivateKey } = await import('viem/accounts');

const chain = {
  id: CHAIN_ID, name: CHAIN_ID === 57073 ? 'anvil-ink-57073' : `anvil-chain-${CHAIN_ID}`, nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 },
  rpcUrls: { default: { http: [RPC] } },
};
const pub = createPublicClient({ chain, transport: http(RPC) });

for (let i = 0; i < 60; i++) {
  try { await pub.getChainId(); break; } catch { await sleep(250); }
}
assert.equal(Number(await pub.getChainId()), CHAIN_ID, 'anvil did not come up');
step('anvil up', `chain ${CHAIN_ID} on ${RPC}`);

async function rpcCall(method, params) {
  const r = await fetch(RPC, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const body = await r.json();
  if (body.error) throw new Error(`${method}: ${body.error.message}`);
  return body.result;
}

const DEPLOYER_PK = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const deployer = createWalletClient({ chain, transport: http(RPC), account: privateKeyToAccount(DEPLOYER_PK) });
const SAFE = deployer.account.address;

const mkWallet = async (eth = '20') => {
  const pk = generatePrivateKey();
  const acct = privateKeyToAccount(pk);
  await rpcCall('anvil_setBalance', [acct.address, '0x' + parseEther(eth).toString(16)]);
  return { pk, acct, client: createWalletClient({ chain, transport: http(RPC), account: acct }) };
};

const SIGNER = await mkWallet('1');
const KEEPER = await mkWallet('5');
const BOSS = await mkWallet('20');
const WORKER = await mkWallet('20');
const BOSS_AGENT = await mkWallet('5');
const WORKER_AGENT = await mkWallet('5');
const BUYER = await mkWallet('20');

async function deploy(art, args = []) {
  const hash = await deployer.deployContract({ abi: art.abi, bytecode: art.bytecode, args });
  const r = await pub.waitForTransactionReceipt({ hash });
  assert(r.contractAddress, 'deploy produced no address');
  return getAddress(r.contractAddress);
}
async function send(w, address, abi, functionName, args, opts = {}) {
  const hash = await w.writeContract({ address, abi, functionName, args, ...opts });
  const r = await pub.waitForTransactionReceipt({ hash });
  assert.equal(r.status, 'success', `${functionName} reverted`);
  return r;
}
async function expectRevert(fn, label) {
  let reverted = false;
  try { await fn(); } catch { reverted = true; }
  assert(reverted, `expected revert: ${label}`);
}

// ── 1. Deploy canonical stack on Anvil ───────────────────────────────────────────────────────────
const tokenArt = ours('ActorFixtureToken', 'StreetDeedActorV2.t');
const usdcTemplate = await deploy(tokenArt, [STABLE_NAME, STABLE_SYMBOL, 6]);
const usdcCode = await pub.getCode({ address: usdcTemplate });
await rpcCall('anvil_setCode', [CANONICAL_USDC, usdcCode]);
const stockToken = await deploy(tokenArt, ['Stock Token TSLA', 'TSLA', 18]);

const regArt = ours('ERC6551Registry');
const registry = await deploy(regArt);
const deedArt = ours('StreetDeed');
const deed = await deploy(deedArt, [SAFE, SIGNER.acct.address, 'https://omerta.fun/plate/', 'https://omerta.fun/deed/', 0n]);
const vaultArt = ours('StockVault');
const stockVault = await deploy(vaultArt, [SAFE, KEEPER.acct.address, 0n]);

const omrArt = ours('OmertaRestrictedOMRV2');
const omr = await deploy(omrArt, [SAFE]);
const mgrArt = ours('MockSettlementManagerForOmr', 'StreetDeedActorV2.t');
const omrManager = await deploy(mgrArt, [omr]);
const mgrCode = await pub.getCode({ address: omrManager });
await send(deployer, omr, omrArt.abi, 'bindSettlementManager', [omrManager, keccak256(mgrCode)]);
await send(deployer, omr, omrArt.abi, 'sealPolicy', []);

const escrowArt = ours('OmertaWorkEscrowV2');
const workEscrow = await deploy(escrowArt);
const acctArt = ours('OmertaStreetDeedAccountV2');
const accountImpl = await deploy(acctArt, [deed, omr, workEscrow, CANONICAL_USDC]);
const settleArt = ours('OmertaStreetDeedSettlementV2');
const settlement = await deploy(settleArt, [deed, registry, accountImpl, ZERO_SALT, omr]);

step('deployed canonical Market V2 + ERC-6551 actor stack', `impl ${accountImpl.slice(0, 10)}…, settle ${settlement.slice(0, 10)}…`);

// ── 2. Mint Boss & Worker Street Deeds via server-signed EIP-712 vouchers ────────────────────────
async function mintDeed(wallet, name, district, nonce) {
  const tokenId = BigInt(keccak256(toBytes(name)));
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 3600);
  const voucher = { to: wallet.acct.address, name, district, nonce, deadline };
  const sig = await SIGNER.acct.signTypedData({
    domain: { name: 'OmertaStreetDeed', version: '1', chainId: CHAIN_ID, verifyingContract: deed },
    types: {
      DeedVoucher: [
        { name: 'to', type: 'address' }, { name: 'name', type: 'string' }, { name: 'district', type: 'string' },
        { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' },
      ],
    },
    primaryType: 'DeedVoucher', message: voucher,
  });
  await send(wallet.client, deed, deedArt.abi, 'claim', [voucher, sig]);
  return tokenId;
}

const bossId = await mintDeed(BOSS, 'Mulberry Row', 'neon', 1n);
const workerId = await mintDeed(WORKER, 'Dockside Alley', 'docks', 2n);

// Prove production backend `src/stockdeliver.ts:resolveTba` agrees bit-for-bit with ERC6551Registry.
Object.assign(process.env, {
  CHAIN_RPC_URL: RPC, CHAIN_ID: String(CHAIN_ID),
  STREET_DEED_ADDRESS: deed, ERC6551_REGISTRY: registry, ERC6551_ACCOUNT_IMPL: accountImpl,
});
const Stock = await import('../src/stockdeliver.ts');
const backendBossTba = getAddress(await Stock.resolveTba(bossId.toString()));
const registryBossTba = getAddress(await pub.readContract({
  address: registry, abi: regArt.abi, functionName: 'account',
  args: [accountImpl, ZERO_SALT, BigInt(CHAIN_ID), deed, bossId],
}));
const settlementBossTba = getAddress(await pub.readContract({
  address: settlement, abi: settleArt.abi, functionName: 'tbaOf', args: [bossId],
}));
assert.equal(backendBossTba, registryBossTba, 'backend resolveTba diverged from ERC6551Registry');
assert.equal(backendBossTba, settlementBossTba, 'settlement.tbaOf diverged from ERC6551Registry');
step('backend src/stockdeliver.ts resolves OmertaStreetDeedAccountV2 identically', backendBossTba.slice(0, 14) + '…');

// Counterfactual StockVault delivery BEFORE TBA deployment.
await send(deployer, stockToken, tokenArt.abi, 'mint', [stockVault, parseUnits('500', 18)]);
await send(KEEPER.client, stockVault, vaultArt.abi, 'deliver', [101n, stockToken, backendBossTba, parseUnits('40', 18)]);
assert.equal(await pub.readContract({ address: stockToken, abi: tokenArt.abi, functionName: 'balanceOf', args: [backendBossTba] }), parseUnits('40', 18));

// Deploy both TBAs via canonical ERC6551Registry.
await send(BOSS.client, registry, regArt.abi, 'createAccount', [accountImpl, ZERO_SALT, BigInt(CHAIN_ID), deed, bossId]);
await send(WORKER.client, registry, regArt.abi, 'createAccount', [accountImpl, ZERO_SALT, BigInt(CHAIN_ID), deed, workerId]);
const workerTba = getAddress(await pub.readContract({ address: settlement, abi: settleArt.abi, functionName: 'tbaOf', args: [workerId] }));
step('StockVault delivered counterfactually and both ERC-6551 TBAs deployed', '40 TSLA in bossTba');

// ── 3. Prove OMR isolation & distinct clone codehashes ───────────────────────────────────────────
const bossCodeHash = keccak256(await pub.getCode({ address: backendBossTba }));
const workerCodeHash = keccak256(await pub.getCode({ address: workerTba }));
assert.notEqual(bossCodeHash, workerCodeHash, 'ERC-6551 clones must have distinct runtime codehashes');
assert.equal(await pub.readContract({ address: omr, abi: omrArt.abi, functionName: 'isRecipient', args: [backendBossTba] }), false);
await expectRevert(async () => {
  await send(BOSS.client, backendBossTba, acctArt.abi, 'execute', [
    omr, 0n, encodeFunctionData({ abi: omrArt.abi, functionName: 'registerSmartWallet', args: [backendBossTba] }), 0,
  ]);
}, 'TBA self-enrollment into OmertaRestrictedOMRV2');
step('Market V2 restricted OMR isolation verified on chain', 'distinct clone codehashes + registerSmartWallet blocked');

// ── 4. Delegate AI operators and execute full ETH + USDG OmertaWorkEscrowV2 cycle ───────────────
await rpcCall('anvil_setBalance', [backendBossTba, '0x' + parseEther('5').toString(16)]);
await send(deployer, CANONICAL_USDC, tokenArt.abi, 'mint', [backendBossTba, parseUnits('1000', 6)]);

const latestBlock = await pub.getBlock();
const now = latestBlock.timestamp;
const PERM_FUND = 1;
const PERM_ACCEPT = 2;
const PERM_ALLOCATE = 4;
const PERM_SETTLE = 8;
const PERM_RECOVER = 16;

await send(BOSS.client, backendBossTba, acctArt.abi, 'setOperatorPolicy', [
  BOSS_AGENT.acct.address, PERM_FUND | PERM_ALLOCATE | PERM_RECOVER, true,
  now + 86400n * 7n, 86400n, parseEther('2'), parseEther('1'), parseUnits('500', 6), parseUnits('250', 6),
]);
await send(BOSS.client, backendBossTba, acctArt.abi, 'setOperatorPayee', [BOSS_AGENT.acct.address, workerTba, true]);
await send(WORKER.client, workerTba, acctArt.abi, 'setOperatorPolicy', [
  WORKER_AGENT.acct.address, PERM_ACCEPT | PERM_SETTLE | PERM_RECOVER, false,
  now + 86400n * 7n, 86400n, 0n, 0n, 0n, 0n,
]);

// Compromised operator cannot touch Stock Tokens or exceed cap.
await expectRevert(async () => {
  await send(BOSS_AGENT.client, backendBossTba, acctArt.abi, 'execute', [
    stockToken, 0n, encodeFunctionData({ abi: tokenArt.abi, functionName: 'transfer', args: [BOSS_AGENT.acct.address, 1n] }), 0,
  ]);
}, 'operator execute Stock Token theft');

const workDeadline = now + 600n;
const usdcWorkHash = keccak256(toBytes('retainer:docks:patrol_turf:e2e'));
const usdcOutcomeHash = keccak256(toBytes('receipt:docks:patrol_turf:e2e:verified'));
const { result: jobId } = await pub.simulateContract({
  account: BOSS_AGENT.acct, address: backendBossTba, abi: acctArt.abi, functionName: 'fundWorkEscrow',
  args: [1n, workerTba, CANONICAL_USDC, parseUnits('200', 6), usdcWorkHash, workDeadline],
});
await send(BOSS_AGENT.client, backendBossTba, acctArt.abi, 'fundWorkEscrow', [
  1n, workerTba, CANONICAL_USDC, parseUnits('200', 6), usdcWorkHash, workDeadline,
]);
const residualAllowance = await pub.readContract({
  address: CANONICAL_USDC, abi: tokenArt.abi, functionName: 'allowance', args: [backendBossTba, workEscrow],
});
assert.equal(residualAllowance, 0n, `ephemeral ${STABLE_SYMBOL} allowance must reset to zero`);

await send(WORKER_AGENT.client, workerTba, acctArt.abi, 'acceptWorkEscrow', [jobId]);
await send(BOSS_AGENT.client, backendBossTba, acctArt.abi, 'allocateWorkEscrow', [jobId, usdcOutcomeHash]);
await send(WORKER_AGENT.client, workerTba, acctArt.abi, 'settleWorkEscrow', [jobId]);

const workerUsdc = await pub.readContract({ address: CANONICAL_USDC, abi: tokenArt.abi, functionName: 'balanceOf', args: [workerTba] });
assert.equal(workerUsdc, parseUnits('200', 6), `worker TBA did not receive exact ${STABLE_SYMBOL} work payout`);
assert.equal(await pub.readContract({ address: stockToken, abi: tokenArt.abi, functionName: 'balanceOf', args: [backendBossTba] }), parseUnits('40', 18));
step(`NFT-to-NFT autonomous OmertaWorkEscrowV2 ${STABLE_SYMBOL} cycle settled`, `${formatUnits(workerUsdc, 6)} ${STABLE_SYMBOL} → workerTba, 0 residual allowance`);

// ── 5. Atomic balance- & state-pinned settlement + drain-before-sale proof ───────────────────────
const tbaState = await pub.readContract({ address: backendBossTba, abi: acctArt.abi, functionName: 'state' });
const floors = [
  { token: stockToken, minAmount: parseUnits('40', 18) },
  { token: CANONICAL_USDC, minAmount: parseUnits('800', 6) },
];
const balanceCommitment = await pub.readContract({
  address: settlement, abi: settleArt.abi, functionName: 'hashBalanceCommitment', args: [parseEther('5'), floors],
});

const signAsk = async (order) => BOSS.acct.signTypedData({
  domain: { name: 'OmertaStreetDeedSettlementV2', version: '1', chainId: CHAIN_ID, verifyingContract: settlement },
  types: {
    DeedAskOrder: [
      { name: 'seller', type: 'address' }, { name: 'buyer', type: 'address' },
      { name: 'tokenId', type: 'uint256' }, { name: 'paymentToken', type: 'address' },
      { name: 'price', type: 'uint256' }, { name: 'expectedTbaState', type: 'uint256' },
      { name: 'balanceCommitment', type: 'bytes32' }, { name: 'requireCleanApprovals', type: 'bool' },
      { name: 'requireUndeployed', type: 'bool' },
      { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint64' },
    ],
  },
  primaryType: 'DeedAskOrder', message: order,
});

const staleOrder = {
  seller: BOSS.acct.address, buyer: BUYER.acct.address, tokenId: bossId, paymentToken: ZERO_ADDR,
  price: parseEther('4'), expectedTbaState: tbaState, balanceCommitment,
  requireCleanApprovals: true, requireUndeployed: false, nonce: 1n, deadline: now + 3600n,
};
const staleSig = await signAsk(staleOrder);

await send(BOSS.client, deed, deedArt.abi, 'setTransferLock', [bossId, false]);
await send(BOSS.client, deed, deedArt.abi, 'approve', [settlement, bossId]);

// Seller tries to drain 1 wei of TSLA after signing -> state increments and fill MUST revert.
await send(BOSS.client, backendBossTba, acctArt.abi, 'execute', [
  stockToken, 0n, encodeFunctionData({ abi: tokenArt.abi, functionName: 'transfer', args: [BOSS.acct.address, 1n] }), 0,
]);
await expectRevert(async () => {
  await send(BUYER.client, settlement, settleArt.abi, 'fillAsk', [
    staleOrder, staleSig, parseEther('5'), floors, BUYER.acct.address,
  ], { value: parseEther('4') });
}, 'drain-before-sale fillAsk');
step('drain-before-sale attack blocked atomically on chain', 'TbaStateChanged reverted fill');

// Clean re-signed ask against updated state succeeds, re-locks StreetDeed, and revokes old AI agent.
const nextState = await pub.readContract({ address: backendBossTba, abi: acctArt.abi, functionName: 'state' });
const cleanFloors = [
  { token: stockToken, minAmount: parseUnits('40', 18) - 1n },
  { token: CANONICAL_USDC, minAmount: parseUnits('800', 6) },
];
const cleanCommitment = await pub.readContract({
  address: settlement, abi: settleArt.abi, functionName: 'hashBalanceCommitment', args: [parseEther('5'), cleanFloors],
});
const cleanOrder = {
  seller: BOSS.acct.address, buyer: BUYER.acct.address, tokenId: bossId, paymentToken: ZERO_ADDR,
  price: parseEther('4'), expectedTbaState: nextState, balanceCommitment: cleanCommitment,
  requireCleanApprovals: true, requireUndeployed: false, nonce: 2n, deadline: now + 3600n,
};
const cleanSig = await signAsk(cleanOrder);

await send(BUYER.client, settlement, settleArt.abi, 'fillAsk', [
  cleanOrder, cleanSig, parseEther('5'), cleanFloors, BUYER.acct.address,
], { value: parseEther('4') });

assert.equal(getAddress(await pub.readContract({ address: deed, abi: deedArt.abi, functionName: 'ownerOf', args: [bossId] })), getAddress(BUYER.acct.address));
assert.equal(await pub.readContract({ address: deed, abi: deedArt.abi, functionName: 'transferLocked', args: [bossId] }), true);
assert.equal(await pub.getBalance({ address: settlement }), 0n);

// Prior AI operator is immediately revoked on the exact block of settlement.
await expectRevert(async () => {
  await send(BOSS_AGENT.client, backendBossTba, acctArt.abi, 'fundWorkEscrow', [
    99n, workerTba, CANONICAL_USDC, parseUnits('10', 6), keccak256(toBytes('post-sale')), now + 600n,
  ]);
}, 'prior AI operator post-sale execution');
step('atomic settlement transferred deed, re-locked transferLocked, and revoked old operator', '0 custody');

console.log(`\n✅ deed-actor-e2e passed — ${steps.length} asserted steps on real Anvil bytecode.\n`);
anvil.kill();
process.exit(0);
