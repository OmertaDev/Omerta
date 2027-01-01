import type { DbPool, DomainValue, PoolClientLike, DomainRow } from './types.ts';
// Closed V2 upkeep jobs. State is read at one block; each proposed call is simulated again before signing.
// On-chain contracts own all capital/fee accounting. No game cash or legacy liquidity ledger is credited here.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPublicClient, createWalletClient, defineChain, encodeAbiParameters, encodePacked, encodeFunctionData, getAddress, http, isAddress, keccak256, toHex, zeroAddress } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { keeperTransactionStatus, reconcileKeeperTransactions, runKeeperTransaction } from './keepertransactions.ts';
import { loadBundledMarketV2Abi, loadBundledMarketV2CoreAbi } from './marketv2abi.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fail = (code: DomainValue) => Object.assign(new Error(code), { keeperCode: code });
const kinds: DomainValue = {
  refresh: ['OmertaMarketStateV2', 'refresh'],
  eth_collect: ['OmertaEthRewardsV2', 'collectTax'],
  eth_convert: ['OmertaEthRewardsV2', 'convertOmr'],
  eth_fund: ['OmertaEthRewardsV2', 'fundRewards'],
  eth_finalize: ['OmertaEthStakingV2', 'finalizeEpoch'],
  eth_refresh: ['OmertaMarketStateV2', 'refresh'],
  manager_claim: ['OmertaPoolManagerV2', 'sweep'],
  hook_claim: ['OmertaHookV2', 'sweep'],
  funding_flush: ['OmertaReserveFundingV2', 'flush'],
  lp_collect: ['OmertaStabilityControllerV2', 'collect'],
  lp_claim: ['OmertaStabilityControllerV2', 'claimFees'],
  lp_finalize: ['OmertaStabilityControllerV2', 'finalize'],
  turf_expire: ['OmertaStabilityControllerV2', 'expireTurf'],
  lp_deploy: ['OmertaStabilityControllerV2', 'deploy'],
  lp_recover: ['OmertaStabilityControllerV2', 'observeRecovery'],
  lp_regenerate: ['OmertaStabilityControllerV2', 'regenerate'],
  turf_checkpoint: ['OmertaTurfFeeBridgeV2', 'checkpointFees'],
  turf_slab_checkpoint: ['OmertaTurfLiquidityControllerV2', 'checkpointSlab'],
  turf_slab_close: ['OmertaTurfLiquidityControllerV2', 'closeSlab'],
  commitment_checkpoint: ['OmertaCommitmentVaultV2', 'checkpoint'],
  commitment_finalize: ['OmertaCommitmentVaultV2', 'finalizeCampaign'],
  commitment_settle: ['OmertaCommitmentVaultV2', 'settleReward'],
  bond_proceeds: ['OmertaInventoryBondV2', 'claimProceeds'],
  arb_claim: ['OmertaArbitrageV2', 'claimFor'],
};
// Reviewed Market V2 & Wave 1 artifacts permitted inside a unified manifest (including read-only/UI contracts
// like OmertaSwapRouterV2 and OmertaRestrictedOMRV2 that have no keeper jobs, while rejecting unreviewed artifacts).
const KEEPER_ARTIFACTS = new Set(Object.values(kinds).map(([a]: DomainValue) => String(a)));
const ALLOWED_MANIFEST_ARTIFACTS = new Set([
  ...KEEPER_ARTIFACTS,
  'OmertaRestrictedOMRV2',
  'OmertaSwapRouterV2',
  'OmertaPositionManagerV2',
  'OmertaPositionDescriptorV2',
  'OmertaGenesisCoordinatorV2',
  'OmertaGuardedAuction',
  'OmertaGameCustodyV2',
  'OmertaTurfV2',
  'OmertaGameSettlementV2',
  'OmertaFamilyDistributorV2',
  'OmertaCreate1AnchorV2',
  'OmertaWorkEscrowV2',
  'OmertaStreetDeedAccountV2',
  'OmertaStreetDeedSettlementV2',
]);
const exact = (o: DomainValue, keys: DomainValue) => {
  if (!o || typeof o !== 'object' || Array.isArray(o) || Object.keys(o).some((k: DomainValue) => !keys.includes(k))) throw fail('invalid_manifest_fields');
};
const addr = (x: DomainValue) => {
  if (!isAddress(x, { strict: true }) || x.toLowerCase() === zeroAddress) throw fail('invalid_address');
  return getAddress(x).toLowerCase();
};
const integer = (x: DomainValue, min: DomainValue, max: DomainValue) => {
  if (!Number.isSafeInteger(x) || x < min || x > max) throw fail('invalid_integer'); return x;
};
const uint = (x: DomainValue, zero = false) => {
  if (!/^(0|[1-9][0-9]*)$/.test(String(x ?? ''))) throw fail('invalid_amount');
  const n = BigInt(x); if ((!zero && n === 0n) || n >= 1n << 256n) throw fail('invalid_amount'); return n;
};

export function validateMarketV2Manifest(input: DomainValue) {
  const m = JSON.parse(JSON.stringify(input));
  exact(m, ['schemaVersion', 'chainId', 'keeper', 'governanceSafe', 'contracts', 'jobs', 'gas', 'ethAutomation']);
  if (m.ethAutomation !== undefined) {
    exact(m.ethAutomation, ['enabled', 'productionEnabled']);
    if (typeof m.ethAutomation.enabled !== 'boolean' || typeof m.ethAutomation.productionEnabled !== 'boolean') throw fail('invalid_eth_flags');
  }
  if (m.schemaVersion !== 2) throw fail('invalid_version');
  integer(m.chainId, 1, Number.MAX_SAFE_INTEGER);
  m.keeper = addr(m.keeper); m.governanceSafe = addr(m.governanceSafe);
  if (m.keeper === m.governanceSafe) throw fail('keeper_is_governance');
  if (!m.contracts || typeof m.contracts !== 'object' || Array.isArray(m.contracts)) throw fail('invalid_pins');
  const seen = new Set<DomainValue>();
  for (const [name, c] of Object.entries(m.contracts as DomainRow)) {
    exact(c, ['address', 'runtimeHash', 'artifact']);
    if (!/^[a-zA-Z][a-zA-Z0-9]{0,40}$/.test(name) || !/^0x[0-9a-f]{64}$/i.test(c.runtimeHash)
        || !ALLOWED_MANIFEST_ARTIFACTS.has(String(c.artifact))) throw fail('invalid_pins');
    c.address = addr(c.address); c.runtimeHash = c.runtimeHash.toLowerCase();
    if (seen.has(c.address)) throw fail('duplicate_target'); seen.add(c.address);
  }
  exact(m.gas, ['maxGas', 'maxFeePerGas', 'maxPriorityFeePerGas', 'dailyBudget', 'confirmations', 'maxSnapshotAgeSeconds']);
  for (const k of ['maxGas', 'maxFeePerGas', 'dailyBudget']) m.gas[k] = String(uint(m.gas[k]));
  m.gas.maxPriorityFeePerGas = String(uint(m.gas.maxPriorityFeePerGas, true));
  if (BigInt(m.gas.maxPriorityFeePerGas) > BigInt(m.gas.maxFeePerGas)
      || BigInt(m.gas.maxGas) * BigInt(m.gas.maxFeePerGas) > BigInt(m.gas.dailyBudget)) throw fail('invalid_gas_policy');
  integer(m.gas.confirmations, 1, 100); integer(m.gas.maxSnapshotAgeSeconds, 1, 300);
  if (!Array.isArray(m.jobs) || m.jobs.length > 32) throw fail('invalid_jobs');
  const ids = new Set<DomainValue>();
  for (const j of m.jobs) {
    exact(j, ['id', 'kind', 'target', 'intervalSeconds', 'tranche', 'bucket', 'currency', 'tokenId', 'campaignId', 'beneficiary', 'minimumAmount', 'epochId', 'deadlineSeconds', 'seasonId', 'turfId']);
    if (typeof j.id !== 'string' || !/^[a-zA-Z][a-zA-Z0-9_-]{0,40}$/.test(j.id) || ids.has(j.id) || !Object.hasOwn(kinds, j.kind)
        || m.contracts[j.target]?.artifact !== kinds[j.kind][0]) throw fail('invalid_job');
    ids.add(j.id); integer(j.intervalSeconds, 60, 86400);
    if (['lp_collect', 'lp_claim', 'lp_finalize', 'lp_deploy', 'lp_recover', 'lp_regenerate'].includes(j.kind)) integer(j.tranche, 0, 6);
    else if (j.tranche !== undefined) throw fail('unexpected_tranche');
    if (['lp_collect', 'lp_claim', 'lp_finalize', 'lp_deploy', 'lp_recover', 'lp_regenerate'].includes(j.kind) && j.tranche === 5) throw fail('reserve_is_idle');
    if (['lp_finalize', 'lp_recover', 'lp_regenerate'].includes(j.kind) && ![1, 2, 3, 4].includes(j.tranche)) throw fail('not_directional_tranche');
    if (j.kind === 'hook_claim' || j.kind === 'manager_claim') {
      integer(j.bucket, 0, j.kind === 'manager_claim' ? 4 : 5);
      if (!isAddress(j.currency, { strict: true })) throw fail('invalid_currency');
      j.currency = getAddress(j.currency).toLowerCase();
    } else if (j.bucket !== undefined || j.currency !== undefined) throw fail('unexpected_fee_argument');
    if (j.kind === 'commitment_checkpoint' || j.kind === 'commitment_settle') j.tokenId = String(uint(j.tokenId));
    else if (j.tokenId !== undefined) throw fail('unexpected_token');
    if (j.kind === 'commitment_finalize') {
      const campaignId = uint(j.campaignId);
      if (campaignId >= 1n << 64n) throw fail('invalid_amount');
      j.campaignId = String(campaignId);
    } else if (j.campaignId !== undefined) throw fail('unexpected_campaign');
    if (j.kind === 'turf_slab_checkpoint' || j.kind === 'turf_slab_close') {
      const seasonId = uint(j.seasonId);
      if (seasonId >= 1n << 64n) throw fail('invalid_amount');
      j.seasonId = String(seasonId);
      integer(j.turfId, 0, 0xffffffff);
    } else {
      if (j.seasonId !== undefined) throw fail('unexpected_season');
      if (j.turfId !== undefined) throw fail('unexpected_turf');
    }
    if (j.kind === 'arb_claim') j.beneficiary = addr(j.beneficiary);
    else if (j.beneficiary !== undefined) throw fail('unexpected_recipient');
    if (j.kind === 'eth_finalize') {
      if (j.epochId !== undefined) {
        const epoch = uint(j.epochId, true); if (epoch >= 1n << 64n) throw fail('invalid_epoch'); j.epochId = String(epoch);
      }
    } else if (j.epochId !== undefined) throw fail('unexpected_epoch');
    if (j.kind === 'eth_convert') {
      if (j.deadlineSeconds !== undefined) integer(j.deadlineSeconds, 1, 3600);
    } else if (j.deadlineSeconds !== undefined) throw fail('unexpected_deadline');
    j.minimumAmount = String(uint(j.minimumAmount ?? '1'));
  }
  return m;
}

export function marketV2Abi(name: DomainValue) {
  if (!Object.values(kinds).some(([a]: DomainValue) => a === name)) throw fail('invalid_artifact');
  return loadBundledMarketV2Abi(name)
    ?? loadBundledMarketV2CoreAbi(name)
    ?? JSON.parse(fs.readFileSync(path.join(root, 'omerta-contracts', 'out', `${name}.sol`, `${name}.json`), 'utf8')).abi;
}

export function makeMarketV2Clients(manifest: DomainValue, { rpcUrl, signing = false, privateKey }: DomainValue = {}) {
  let parsedRpc: URL;
  try { parsedRpc = new URL(String(rpcUrl || '')); } catch { throw fail('rpc_required'); }
  if (parsedRpc.protocol !== 'https:' && !(process.env.NODE_ENV !== 'production' && parsedRpc.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(parsedRpc.hostname))) {
    throw fail('rpc_required');
  }
  const safeRpcUrl = parsedRpc.href;
  const chain = defineChain({ id: manifest.chainId, name: 'Omerta market deployment', nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [safeRpcUrl] } } });
  const publicClient = createPublicClient({ chain, transport: http(safeRpcUrl, { timeout: 15000, retryCount: 1 }) });
  if (!signing) return { publicClient };
  if (!/^0x[0-9a-f]{64}$/i.test(privateKey || '')) throw fail('keeper_key_required');
  const account = privateKeyToAccount(privateKey);
  if (account.address.toLowerCase() !== manifest.keeper) throw fail('signer_mismatch');
  return { publicClient, account, walletClient: createWalletClient({ chain, account, transport: http(safeRpcUrl, { timeout: 15000, retryCount: 1 }) }) };
}

// Exact Uniswap v4 TickMath.getSqrtPriceAtTick(int24) in BigInt (no 53-bit float truncation).
const MAX_TICK = 887272;
export function getSqrtPriceAtTick(tick: number): bigint {
  if (!Number.isInteger(tick) || Math.abs(tick) > MAX_TICK) throw fail('invalid_tick');
  const absTick = Math.abs(tick);
  let ratio = (absTick & 0x1) !== 0
    ? 0xfffcb933bd6fad37aa2d162d1a594001n
    : 0x100000000000000000000000000000000n;
  if ((absTick & 0x2) !== 0) ratio = (ratio * 0xfff97272373d413259a46990580e213an) >> 128n;
  if ((absTick & 0x4) !== 0) ratio = (ratio * 0xfff2e50f5f656932ef12357cf3c7fdccn) >> 128n;
  if ((absTick & 0x8) !== 0) ratio = (ratio * 0xffe5caca7e10e4e61c3624eaa0941cd0n) >> 128n;
  if ((absTick & 0x10) !== 0) ratio = (ratio * 0xffcb9843d60f6159c9db58835c926644n) >> 128n;
  if ((absTick & 0x20) !== 0) ratio = (ratio * 0xff973b41fa98c081472e6896dfb254c0n) >> 128n;
  if ((absTick & 0x40) !== 0) ratio = (ratio * 0xff2ea16466c96a3843ec78b326b52861n) >> 128n;
  if ((absTick & 0x80) !== 0) ratio = (ratio * 0xfe5dee046a99a2a811c461f1969c3053n) >> 128n;
  if ((absTick & 0x100) !== 0) ratio = (ratio * 0xfcbe86c7900a88aedcffc83b479aa3a4n) >> 128n;
  if ((absTick & 0x200) !== 0) ratio = (ratio * 0xf987a7253ac413176f2b074cf7815e54n) >> 128n;
  if ((absTick & 0x400) !== 0) ratio = (ratio * 0xf3392b0822b70005940c7a398e4b70f3n) >> 128n;
  if ((absTick & 0x800) !== 0) ratio = (ratio * 0xe7159475a2c29b7443b29c7fa6e889d9n) >> 128n;
  if ((absTick & 0x1000) !== 0) ratio = (ratio * 0xd097f3bdfd2022b8845ad8f792aa5825n) >> 128n;
  if ((absTick & 0x2000) !== 0) ratio = (ratio * 0xa9f746462d870fdf8a65dc1f90e061e5n) >> 128n;
  if ((absTick & 0x4000) !== 0) ratio = (ratio * 0x70d869a156d2a1b890bb3df62baf32f7n) >> 128n;
  if ((absTick & 0x8000) !== 0) ratio = (ratio * 0x31be135f97d08fd981231505542fcfa6n) >> 128n;
  if ((absTick & 0x10000) !== 0) ratio = (ratio * 0x9aa508b5b7a84e1c677de54f3e99bc9n) >> 128n;
  if ((absTick & 0x20000) !== 0) ratio = (ratio * 0x5d6af8dedb81196699c329225ee604n) >> 128n;
  if ((absTick & 0x40000) !== 0) ratio = (ratio * 0x2216e584f5fa1ea926041bedfe98n) >> 128n;
  if ((absTick & 0x80000) !== 0) ratio = (ratio * 0x48a170391f7dc42444e8fa2n) >> 128n;
  if (tick > 0) ratio = ((1n << 256n) - 1n) / ratio;
  return (ratio >> 32n) + (ratio % (1n << 32n) === 0n ? 0n : 1n);
}

const modulus = 1n << 256n;
const word = (n: DomainValue) => toHex((BigInt(n) % modulus + modulus) % modulus, { size: 32 });
const slotAdd = (slot: DomainValue, offset: DomainValue) => word(BigInt(slot) + BigInt(offset));
const hashWords = (a: DomainValue, b: DomainValue) => keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'bytes32' }], [a, b]));
const storageAbi = [{ type: 'function', name: 'extsload', stateMutability: 'view', inputs: [{ type: 'bytes32[]' }], outputs: [{ type: 'bytes32[]' }] }];

// Read-only projection of the pinned v4-core StateLibrary (POOLS_SLOT=6, TICKS=4,
// POSITIONS=6) and Position.update. Currency growth subtraction deliberately wraps
// uint256. This never authorizes a call: real contract simulation remains mandatory.
export function marketV2PendingFees(words: DomainValue, liquidity: DomainValue, lower: DomainValue, upper: DomainValue) {
  if (!Array.isArray(words) || words.length !== 10 || words.some((w: DomainValue) => !/^0x[0-9a-f]{64}$/i.test(w))) throw fail('invalid_pool_storage');
  const w = words.map(BigInt);
  if ((w[3] & ((1n << 128n) - 1n)) !== liquidity) throw fail('position_custody_mismatch');
  const rawTick = Number((w[0] >> 160n) & ((1n << 24n) - 1n));
  const tick = rawTick >= 1 << 23 ? rawTick - (1 << 24) : rawTick;
  const sub = (x: DomainValue) => (x % modulus + modulus) % modulus;
  const inside = (side: DomainValue) => tick < lower ? sub(w[6 + side] - w[8 + side])
    : tick >= upper ? sub(w[8 + side] - w[6 + side]) : sub(w[1 + side] - w[6 + side] - w[8 + side]);
  return { native: sub(inside(0) - w[4]) * liquidity / (1n << 128n), omr: sub(inside(1) - w[5]) * liquidity / (1n << 128n), tick };
}

async function pendingFees(client: DomainValue, block: DomainValue, controller: DomainValue, tranche: DomainValue, position: DomainValue) {
  const abi = marketV2Abi('OmertaStabilityControllerV2');
  const read = (functionName: DomainValue, args: DomainValue = []) => client.readContract({ address: controller, abi, functionName, args, blockNumber: block.number });
  const [manager, poolId] = await Promise.all([read('manager'), read('poolId')]);
  const base = hashWords(poolId, word(6));
  const salt = keccak256(encodeAbiParameters([{ type: 'uint8' }, { type: 'uint64' }], [tranche, position.nonce]));
  const positionKey = keccak256(encodePacked(['address', 'int24', 'int24', 'bytes32'], [controller, position.lower, position.upper, salt]));
  const owned = hashWords(positionKey, slotAdd(base, 6));
  const lower = hashWords(word(position.lower), slotAdd(base, 4));
  const upper = hashWords(word(position.upper), slotAdd(base, 4));
  const slots = [base, slotAdd(base, 1), slotAdd(base, 2), owned, slotAdd(owned, 1), slotAdd(owned, 2),
    slotAdd(lower, 1), slotAdd(lower, 2), slotAdd(upper, 1), slotAdd(upper, 2)];
  const words = await client.readContract({ address: manager, abi: storageAbi, functionName: 'extsload', args: [slots], blockNumber: block.number });
  const fees = marketV2PendingFees(words, position.liquidity, position.lower, position.upper);
  const sqrtPriceX96 = BigInt(words[0]) & ((1n << 160n) - 1n);
  return { ...fees, sqrtPriceX96 };
}

async function jobArgs(j: DomainValue, target: DomainValue, block: DomainValue, client: DomainValue, abi: DomainValue, manifest: DomainValue) {
  const read = (functionName: DomainValue, args: DomainValue = [], address = target.address, readAbi = abi) => client.readContract({ address, abi: readAbi, functionName, args, blockNumber: block.number });
  const min = BigInt(j.minimumAmount);
  const pinned = (address: DomainValue, artifact: DomainValue) => {
    const found = Object.values(manifest.contracts).find((c: DomainValue) => c.address === String(address).toLowerCase() && c.artifact === artifact);
    if (!found) throw fail('unreviewed_eth_dependency'); return found;
  };
  switch (j.kind) {
    case 'eth_refresh': {
      const distributors = Object.values(manifest.contracts).filter((c: DomainValue) => c.artifact === 'OmertaEthRewardsV2');
      if (distributors.length !== 1) throw fail('unreviewed_eth_dependency');
      const distributor: DomainValue = distributors[0], distributorAbi = marketV2Abi('OmertaEthRewardsV2');
      if (String(await read('marketState', [], distributor.address, distributorAbi)).toLowerCase() !== target.address
          || String(await read('safe', [], distributor.address, distributorAbi)).toLowerCase() !== manifest.governanceSafe
          || String(await read('keeper', [], distributor.address, distributorAbi)).toLowerCase() !== manifest.keeper) throw fail('eth_market_binding_mismatch');
      const snapshot = await read('snapshot'), source: DomainValue = pinned(await read('source'), 'OmertaHookV2');
      const duration = BigInt(await read('epochDuration', [], source.address, marketV2Abi('OmertaHookV2')));
      const policy = await read('policy', [], distributor.address, distributorAbi), maxAge = BigInt(policy.maxMarketAge);
      if (duration <= 0n || maxAge <= 0n) throw fail('invalid_eth_market_policy');
      const observed = BigInt(snapshot.observedAt), margin = BigInt(j.intervalSeconds);
      // OmertaEthRewardsV2._checkHealthAndMarket() reverts MarketUnavailable() as soon as a newer
      // finalized hook epoch exists (`block.timestamp / duration > snapshot.epoch + 1`), so a live
      // snapshot's usable lifetime never exceeds `duration` even when `policy.maxMarketAge` is larger.
      const effectiveMaxAge = maxAge < duration ? maxAge : duration;
      const threshold = effectiveMaxAge > margin ? effectiveMaxAge - margin : 0n;
      const needed = !snapshot.valid || observed === 0n || observed > block.timestamp || block.timestamp - observed >= threshold;
      return needed && block.timestamp / duration > BigInt(snapshot.epoch) + 1n ? [] : null;
    }
    case 'eth_finalize': {
      if (String(await read('owner')).toLowerCase() !== manifest.governanceSafe
          || String(await read('governanceSafe')).toLowerCase() !== manifest.governanceSafe) throw fail('eth_governance_mismatch');
      if (!await read('active')) return null;
      const currentEpoch = BigInt(await read('currentEpoch'));
      if (currentEpoch === 0n) return null;
      const epoch = j.epochId === undefined ? currentEpoch - 1n : BigInt(j.epochId);
      if (epoch >= currentEpoch || (await read('epoch', [epoch])).finalized) return null;
      return [epoch];
    }
    case 'eth_collect': case 'eth_convert': case 'eth_fund': {
      if (String(await read('safe')).toLowerCase() !== manifest.governanceSafe
          || String(await read('keeper')).toLowerCase() !== manifest.keeper) throw fail('eth_keeper_mismatch');
      const manager: DomainValue = pinned(await read('manager'), 'OmertaPoolManagerV2');
      const vault: DomainValue = pinned(await read('rewardVault'), 'OmertaEthStakingV2');
      const vaultAbi = marketV2Abi('OmertaEthStakingV2'), managerAbi = marketV2Abi('OmertaPoolManagerV2');
      if (String(await read('distributor', [], vault.address, vaultAbi)).toLowerCase() !== target.address
          || String(await read('distributorRuntimeHash', [], vault.address, vaultAbi)).toLowerCase() !== target.runtimeHash) throw fail('eth_distributor_binding_mismatch');
      if (String(await read('rewardsRecipient', [], manager.address, managerAbi)).toLowerCase() !== target.address) throw fail('eth_revenue_recipient_mismatch');
      if (j.kind === 'eth_collect') {
        const token = await read('omr');
        const native = BigInt(await read('owed', [zeroAddress, 4], manager.address, managerAbi));
        const omr = BigInt(await read('owed', [token, 4], manager.address, managerAbi));
        return native >= min || omr >= min ? [] : null;
      }
      if (!await read('active', [], vault.address, vaultAbi)) return null;
      const policy = await read('policy'), isOmr = j.kind === 'eth_convert';
      if (isOmr) {
        if (!await read('active') || await read('paused') || !await read('healthReady')) return null;
        pinned(await read('marketState'), 'OmertaMarketStateV2');
      }
      const perCall = BigInt(isOmr ? policy.maxOmrPerCall : policy.maxNativePerCall);
      const perDay = BigInt(isOmr ? policy.maxOmrPerDay : policy.maxNativePerDay);
      const spent = BigInt(await read(isOmr ? 'omrConvertedOnDay' : 'nativeFundedOnDay', [block.timestamp / 86400n]));
      if (spent >= perDay || perCall === 0n) return null;
      const tokenAbi = [{ type:'function',name:'balanceOf',stateMutability:'view',inputs:[{type:'address'}],outputs:[{type:'uint256'}] }];
      const available = BigInt(isOmr ? await read('balanceOf', [target.address], await read('omr'), tokenAbi)
        : await client.getBalance({address:target.address,blockNumber:block.number}));
      const amount = [available,perCall,perDay-spent].reduce((x: DomainValue,y: DomainValue)=>x<y?x:y);
      if (amount < min || amount === 0n) return null;
      if (!isOmr) return [amount];
      const minimum = BigInt(await read('minimumNativeFor', [amount]));
      if (minimum === 0n) return null;
      const maxDelay = BigInt(policy.maxDeadlineDelay), requested = BigInt(j.deadlineSeconds ?? 300);
      const delay = j.deadlineSeconds === undefined && requested > maxDelay ? maxDelay : requested;
      if (delay <= 0n || delay > maxDelay || block.timestamp + delay >= 1n << 64n) return null;
      return [amount,minimum,block.timestamp+delay];
    }
    case 'refresh': {
      const s = await read('snapshot'); const source = await read('source');
      const duration = BigInt(await read('epochDuration', [], source, marketV2Abi('OmertaHookV2')));
      return block.timestamp / duration > s.epoch + 1n ? [] : null;
    }
    case 'manager_claim': case 'hook_claim': return await read('owed', [j.currency, j.bucket]) >= min ? [j.currency, j.bucket] : null;
    case 'funding_flush': {
      const token = await read('omr');
      const tokenAbi = [{ type: 'function', name: 'balanceOf', stateMutability: 'view', inputs: [{ type: 'address' }], outputs: [{ type: 'uint256' }] }];
      const [native, omr] = await Promise.all([client.getBalance({ address: target.address, blockNumber: block.number }), read('balanceOf', [target.address], token, tokenAbi)]);
      return native >= min || omr >= min ? [] : null;
    }
    case 'lp_collect': {
      const p = await read('position', [j.tranche]); if (p.liquidity === 0n) return null;
      const fees = await pendingFees(client, block, target.address, j.tranche, p);
      return fees.native >= min || fees.omr >= min ? [j.tranche] : null;
    }
    case 'lp_claim': {
      const a = await read('account', [j.tranche]); return a.nativeFees >= min || a.omrFees >= min ? [j.tranche] : null;
    }
    case 'lp_finalize': {
      if (await read('paused')) return null;
      const p = await read('position', [j.tranche]);
      let nowBlock = block.number;
      try {
        const onchainBlock = await read('currentBlock', [], target.address, [
          { type: 'function', name: 'currentBlock', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint64' }] },
        ]);
        if (onchainBlock != null) nowBlock = BigInt(onchainBlock);
      } catch {
        // Keep L2 block.number — ArbSys.arbBlockNumber() tracks L2 blocks, never L1 block numbers.
      }
      if (p.liquidity === 0n || nowBlock <= BigInt(p.deployedBlock)) return null;
      const { tick, sqrtPriceX96 } = await pendingFees(client, block, target.address, j.tranche, p);
      if (j.tranche <= 2) return tick >= p.upper ? [j.tranche] : null;
      // For upside tranches, Solidity checks `spot <= getSqrtPriceAtTick(p.lower)`.
      // Whenever `tick < p.lower`, `spot < getSqrtPriceAtTick(p.lower)` always holds;
      // when `tick === p.lower`, compare against exact BigInt TickMath.getSqrtPriceAtTick(p.lower).
      if (tick < p.lower) return [j.tranche];
      if (tick === p.lower && sqrtPriceX96 > 0n) {
        const exactLower = getSqrtPriceAtTick(Number(p.lower));
        if (sqrtPriceX96 <= exactLower) return [j.tranche];
      }
      return null;
    }
    case 'turf_expire': return block.timestamp >= await read('turfSeasonEnd') && (await read('position', [6])).liquidity > 0n ? [] : null;
    case 'lp_deploy': case 'lp_recover': case 'lp_regenerate': {
      if (await read('paused')) return null;
      const source = await read('marketState'); const s = await read('snapshot', [], source, marketV2Abi('OmertaMarketStateV2'));
      if (!s.valid || s.epoch === 0n || s.observedAt === 0n || s.observedAt > block.timestamp) return null;
      const a = await read('account', [j.tranche]);
      if (j.kind === 'lp_deploy') {
        let deployCooldown = 0n;
        try { deployCooldown = BigInt(await read('cooldown')); } catch { deployCooldown = 0n; }
        if ((await read('position', [j.tranche])).liquidity !== 0n || s.epoch <= a.lastDeploymentEpoch
            || (a.lastDeploymentAt != null && block.timestamp < BigInt(a.lastDeploymentAt) + deployCooldown)) return null;
      }
      if (j.kind === 'lp_recover') {
        let recoveryInterval = 0n;
        try { recoveryInterval = BigInt(await read('recoveryInterval')); } catch { recoveryInterval = 0n; }
        if (s.epoch <= a.lastRecoveryEpoch || s.observedAt <= a.lastRecoveryAt
            || BigInt(s.observedAt) < BigInt(a.lastRecoveryAt) + recoveryInterval) return null;
      }
      if (j.kind === 'lp_regenerate' && (s.epoch !== a.lastRecoveryEpoch || a.recoverySamples < Number(await read('recoveryY'))
          || (await read('position', [j.tranche])).liquidity !== 0n)) return null;
      return [j.tranche, s.epoch];
    }
    case 'turf_checkpoint': {
      if (await read('closed')) return null;
      const source = await read('source'); if (source === zeroAddress) return null;
      const sourceAbi = marketV2Abi('OmertaStabilityControllerV2');
      const p = await read('position', [6], source, sourceAbi);
      if (p.liquidity > 0n && block.timestamp >= await read('turfSeasonEnd', [], source, sourceAbi)) return [];
      const a = await read('account', [6], source, sourceAbi);
      if (a.nativeFees >= min || a.omrFees >= min) return [];
      if (await read('claimedNativeFees', [6], source, sourceAbi) - await read('forwardedNative') >= min
          || await read('claimedOmrFees', [6], source, sourceAbi) - await read('forwardedOmr') >= min) return [];
      if (p.liquidity === 0n) return null;
      const fees = await pendingFees(client, block, source, 6, p);
      return fees.native >= min || fees.omr >= min ? [] : null;
    }
    case 'turf_slab_checkpoint': {
      const seasonId = BigInt(j.seasonId), turfId = Number(j.turfId);
      const rawSlab = await read('slabs', [seasonId, turfId]);
      const lowerTick = Number(rawSlab.lowerTick ?? rawSlab[0]);
      const upperTick = Number(rawSlab.upperTick ?? rawSlab[1]);
      const liquidity = BigInt(rawSlab.liquidity ?? rawSlab[2] ?? 0n);
      const seasonEnd = BigInt(rawSlab.seasonEnd ?? rawSlab[3] ?? 0n);
      const nonce = BigInt(rawSlab.nonce ?? rawSlab[4] ?? 0n);
      const closed = Boolean(rawSlab.closed ?? rawSlab[5]);
      if (closed || liquidity === 0n) return null;
      if (block.timestamp >= seasonEnd) return [seasonId, turfId];
      const [manager, pk] = await Promise.all([read('manager'), read('poolKey')]);
      const poolId = keccak256(encodeAbiParameters(
        [{ type: 'address' }, { type: 'address' }, { type: 'uint24' }, { type: 'int24' }, { type: 'address' }],
        [pk.currency0 ?? pk[0], pk.currency1 ?? pk[1], Number(pk.fee ?? pk[2]), Number(pk.tickSpacing ?? pk[3]), pk.hooks ?? pk[4]],
      ));
      const base = hashWords(poolId, word(6));
      const salt = keccak256(encodeAbiParameters(
        [{ type: 'string' }, { type: 'uint64' }, { type: 'uint32' }, { type: 'uint64' }],
        ['OMERTA_TURF_SLAB_V2', seasonId, turfId, nonce],
      ));
      const positionKey = keccak256(encodePacked(['address', 'int24', 'int24', 'bytes32'], [target.address, lowerTick, upperTick, salt]));
      const owned = hashWords(positionKey, slotAdd(base, 6));
      const lowerSlot = hashWords(word(lowerTick), slotAdd(base, 4));
      const upperSlot = hashWords(word(upperTick), slotAdd(base, 4));
      const slots = [base, slotAdd(base, 1), slotAdd(base, 2), owned, slotAdd(owned, 1), slotAdd(owned, 2),
        slotAdd(lowerSlot, 1), slotAdd(lowerSlot, 2), slotAdd(upperSlot, 1), slotAdd(upperSlot, 2)];
      const words = await client.readContract({ address: manager, abi: storageAbi, functionName: 'extsload', args: [slots], blockNumber: block.number });
      const fees = marketV2PendingFees(words, liquidity, lowerTick, upperTick);
      return fees.native >= min || fees.omr >= min ? [seasonId, turfId] : null;
    }
    case 'turf_slab_close': {
      const seasonId = BigInt(j.seasonId), turfId = Number(j.turfId);
      const rawSlab = await read('slabs', [seasonId, turfId]);
      if (rawSlab.closed ?? rawSlab[5]) return null;
      const registry = await read('registry');
      const seasonsAbi = [{ type: 'function', name: 'seasons', stateMutability: 'view', inputs: [{ type: 'uint64' }], outputs: [{ type: 'uint64' }, { type: 'uint64' }, { type: 'uint32' }] }];
      const seasonRow = await read('seasons', [seasonId], registry, seasonsAbi);
      const endsAt = BigInt(seasonRow[1] ?? seasonRow.endsAt ?? 0n);
      if (endsAt === 0n || block.timestamp < endsAt) return null;
      return [seasonId, turfId];
    }
    case 'commitment_checkpoint': {
      const p = await read('commitment', [BigInt(j.tokenId)]);
      if (p.withdrawn || p.depositor === zeroAddress || await read('paused')) return null;
      const c = await read('campaign', [p.campaignId]);
      if (c.finalized || block.timestamp > await read('settlementClosesAt', [p.campaignId])) return null;
      const source = await read('marketState'); const s = await read('snapshot', [], source, marketV2Abi('OmertaMarketStateV2'));
      // Invalid readings intentionally reset the anchor on chain; repeatedly paying for the
      // same already-broken anchor does no useful work. Never credit intervals off chain.
      if (!s.valid || s.epoch === 0n || s.omrPerEth === 0n || s.minLiquidity < await read('minimumMarketLiquidity')
          || s.observedAt > block.timestamp || s.observedAt < p.depositedAt
          || block.timestamp - s.observedAt > BigInt(await read('maxObservationAge'))) return p.lastObservedAt > 0n ? [BigInt(j.tokenId)] : null;
      return s.epoch > p.lastEpoch && s.observedAt > p.lastObservedAt && p.lastObservedAt < p.maturesAt ? [BigInt(j.tokenId)] : null;
    }
    case 'commitment_finalize': {
      const id = BigInt(j.campaignId); const c = await read('campaign', [id]);
      return !c.finalized && block.timestamp > await read('settlementClosesAt', [id]) ? [id] : null;
    }
    case 'commitment_settle': {
      const id = BigInt(j.tokenId); const p = await read('commitment', [id]);
      if (p.depositor === zeroAddress || p.rewardSettled) return null;
      const c = await read('campaign', [p.campaignId]);
      if (!c.finalized || c.totalDepthSeconds === 0n) return null;
      return c.settlementBudget * p.usefulDepthSeconds / c.totalDepthSeconds >= min ? [id] : null;
    }
    case 'bond_proceeds': return await read('proceedsOwed') >= min ? [] : null;
    case 'arb_claim': return await read('claimable', [j.beneficiary]) >= min ? [j.beneficiary] : null;
    default: throw fail('invalid_job');
  }
}

export async function planMarketV2(input: DomainValue, clients: DomainValue, { completedJobKeys = [], now }: DomainValue = {}) {
  const m = validateMarketV2Manifest(input); const pub = clients.publicClient;
  const currentTime = typeof now === 'function' ? now : () => now ?? Math.floor(Date.now() / 1000);
  const fresh = (b: DomainValue) => Boolean(b && b.hash && b.number !== null && b.number !== undefined
    && typeof b.timestamp === 'bigint'
    && b.timestamp <= BigInt(currentTime()) + 5n && BigInt(currentTime()) - b.timestamp <= BigInt(m.gas.maxSnapshotAgeSeconds));
  if (Number(await pub.getChainId()) !== m.chainId) throw fail('wrong_chain');
  const block = await pub.getBlock({ blockTag: 'latest' });
  if (!fresh(block)) throw fail('stale_block');
  // Runtime hashes bind executable code and embedded immutables. The deployment plan
  // requires separate live verification of constructor storage and one-time bindings before activation.
  await Promise.all(Object.values(m.contracts).map(async (c: DomainValue) => {
    const code = await pub.getCode({ address: c.address, blockNumber: block.number });
    if (!code || code === '0x' || keccak256(code).toLowerCase() !== c.runtimeHash) throw fail('runtime_mismatch');
  }));
  const actions: DomainValue[] = []; const blocked: DomainValue[] = [];
  for (const j of m.jobs) {
    const target = m.contracts[j.target];
    const jobKey = `marketv2:${j.id}:${block.timestamp / BigInt(j.intervalSeconds)}`;
    if (completedJobKeys.includes(jobKey)) { blocked.push({ jobId: j.id, reason: 'interval_already_attempted' }); continue; }
    if (j.kind.startsWith('eth_') && (!m.ethAutomation?.enabled || (m.chainId !== 31337 && !m.ethAutomation?.productionEnabled))) {
      blocked.push({jobId:j.id,reason:'eth_automation_disabled'});continue;
    }
    try {
      const abi = marketV2Abi(target.artifact);
      const args = await jobArgs(j, target, block, pub, abi, m);
      if (args === null) { blocked.push({ jobId: j.id, reason: 'not_ready' }); continue; }
      const functionName = kinds[j.kind][1];
      await pub.simulateContract({ address: target.address, abi, functionName, args, account: m.keeper, blockNumber: block.number });
      const gasBudgetKey = j.kind.startsWith('eth_') ? 'market-v2-eth-gas' : 'market-v2-core-gas';
      actions.push({ jobKey, target: target.address, targetCodeHash: target.runtimeHash, functionName, args,
        request: { data: encodeFunctionData({ abi, functionName, args }), value: '0' },
        gasBudget: { key: gasBudgetKey, period: `day:${block.timestamp / 86400n}`, limit: m.gas.dailyBudget },
        accountingRequired: false, metadata: { jobId: j.id, kind: j.kind, sourceBlock: String(block.number), sourceHash: block.hash } });
    } catch { blocked.push({ jobId: j.id, reason: 'read_or_simulation_rejected' }); }
  }
  const same = await pub.getBlock({ blockNumber: block.number });
  if (!same || same.hash !== block.hash) throw fail('snapshot_reorg');
  if (!fresh(block)) throw fail('stale_block');
  return { chainId: m.chainId, blockNumber: String(block.number), blockHash: block.hash, actions, blocked };
}

// Dedicated ETH upkeep uses the existing transaction journal for fair service across restarts.
// Generic actions retain their exact relative positions. A fresh manifest starts with bounded
// finalization/funding priority; continuously available fee collection cannot monopolize a worker.
export function prioritizeEthUpkeepActions(actions: DomainValue, history: DomainValue = []) {
  const priority: DomainValue = { eth_finalize: 0, eth_fund: 1, eth_refresh: 2, eth_convert: 3, eth_collect: 4 };
  const key = (row: DomainValue) => `${String(row.target).toLowerCase()}:${row.metadata?.kind}:${row.metadata?.jobId}`;
  const serviced = new Map<DomainValue, DomainValue>();
  for (const row of history) {
    if (!Object.hasOwn(priority, row.metadata?.kind)) continue;
    if (!Number.isSafeInteger(row.nonce) || row.nonce < 0) throw fail('invalid_upkeep_history');
    const id = key(row), nonce = BigInt(row.nonce);
    if (!serviced.has(id) || nonce > serviced.get(id)) serviced.set(id, nonce);
  }
  const eth = actions.filter((a: DomainValue) => Object.hasOwn(priority, a.metadata?.kind)).sort((a: DomainValue, b: DomainValue) => {
    const an = serviced.get(key(a)) ?? -1n, bn = serviced.get(key(b)) ?? -1n;
    return an < bn ? -1 : an > bn ? 1 : priority[a.metadata.kind] - priority[b.metadata.kind];
  });
  let index = 0;
  return actions.map((a: DomainValue) => Object.hasOwn(priority, a.metadata?.kind) ? eth[index++] : a);
}

export function approvedManifestTargets(input: unknown): Record<string, string> {
  const m = validateMarketV2Manifest(input);
  const onlyEthJobs = m.jobs.length > 0 && m.jobs.every((j: { kind: string }) => j.kind.startsWith('eth_'));
  const ethEnabled = Boolean(m.ethAutomation?.enabled && (m.chainId === 31337 || m.ethAutomation?.productionEnabled));
  return Object.fromEntries(
    Object.entries(m.contracts as Record<string, { address: string; runtimeHash: string; artifact: string }>)
      .filter(([name, c]) => KEEPER_ARTIFACTS.has(c.artifact) && (onlyEthJobs
        ? ethEnabled && m.jobs.some((j: { target: string }) => j.target === name)
        : !['OmertaEthRewardsV2', 'OmertaEthStakingV2'].includes(c.artifact) || ethEnabled))
      .map(([, c]) => [c.address, c.runtimeHash]),
  );
}

export async function runMarketV2(pool: DbPool, input: DomainValue, clients: DomainValue, { dryRun = true, extraAllowedTargets }: DomainValue = {}) {
  const m = validateMarketV2Manifest(input);
  if (!dryRun && !process.env.DATABASE_URL) throw fail('postgres_required');
  if (!dryRun) {
    const allowedTargets = approvedManifestTargets(m);
    if (extraAllowedTargets && typeof extraAllowedTargets === 'object') {
      for (const [targetAddr, runtimeHash] of Object.entries(extraAllowedTargets as Record<string, unknown>)) {
        const normAddr = String(targetAddr || '').toLowerCase();
        const normHash = String(runtimeHash || '').toLowerCase();
        if (!/^0x[0-9a-f]{40}$/.test(normAddr) || !/^0x[0-9a-f]{64}$/.test(normHash)) continue;
        if (Object.hasOwn(allowedTargets, normAddr) && allowedTargets[normAddr] !== normHash) continue;
        allowedTargets[normAddr] = normHash;
      }
    }
    const pending = await reconcileKeeperTransactions(pool, { chainId: m.chainId, wallet: m.keeper, clients, allowedTargets });
    if (pending.state !== 'idle') return pending;
  }
  const initial = await planMarketV2(m, clients);
  const hasEthJobs = m.jobs.some((j: DomainValue) => j.kind.startsWith('eth_'));
  const rows = pool ? await keeperTransactionStatus(pool,
    { chainId: m.chainId, wallet: m.keeper, jobKeys: initial.actions.map((a: DomainValue) => a.jobKey) }) : [];
  const history = pool && hasEthJobs ? await keeperTransactionStatus(pool,
    { chainId: m.chainId, wallet: m.keeper }) : [];
  const available = initial.actions.filter((a: DomainValue) => !rows.some((r: DomainValue) => r.jobKey === a.jobKey));
  const plan = { ...initial, actions: prioritizeEthUpkeepActions(available, history),
    ...(hasEthJobs ? { ethScheduling: { mode: 'least-recently-serviced', journalHistoryAvailable: Boolean(pool), boundedHistoryRows: history.length } } : {}) };
  if (dryRun) return { state: 'planned', plan };
  if (!plan.actions.length) return { state: 'idle', plan };
  return runKeeperTransaction(pool, { ...plan.actions[0], chainId: m.chainId, wallet: m.keeper, clients,
    maxGas: m.gas.maxGas, maxFeePerGas: m.gas.maxFeePerGas, maxPriorityFeePerGas: m.gas.maxPriorityFeePerGas, confirmations: m.gas.confirmations });
}
