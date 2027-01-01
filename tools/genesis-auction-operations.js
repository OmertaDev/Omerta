import { encodeFunctionData, getAddress, parseAbi } from 'viem';
import { readGenesisAuction, GenesisAuctionError } from '../src/genesisauction.ts';

const ABI = parseAbi(['function checkpointAuction()', 'function migrate()', 'function recoverTokenDust()',
  'function recoverEthSurplus()', 'function totalOutstandingCredit() view returns(uint256)',
  'function balanceOf(address) view returns(uint256)']);
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
const fail = (code, message) => { throw new GenesisAuctionError(code, message); };

// A single unsigned dependency stage, bound to one canonical verified snapshot. No signing/broadcast.
export async function prepareGenesisAuctionOperations(options) {
  const { manifest, account, client } = options || {};
  const state = await readGenesisAuction(options, { recovery: true });
  const blockNumber = BigInt(state.snapshot.blockNumber), c = manifest.contracts;
  const planned = [], gates = [];
  const preSimulated = new Set();
  const chainId = state.chainId;
  const chainIdHex = `0x${chainId.toString(16)}`;
  if (options.recoverEthSurplus !== undefined && typeof options.recoverEthSurplus !== 'boolean')
    fail('invalid_input', 'ETH surplus recovery must be explicitly true or false.');
  if (options.recoverEthSurplus === true && !same(getAddress(account), state.policy.familySafe))
    fail('safe_required', 'Only the reviewed Safe can recover uncredited ETH surplus.');
  const readCoordinatorDust = async () => {
    try {
      return BigInt(await client.readContract({
        address: c.omr.address, abi: ABI, functionName: 'balanceOf', args: [c.coordinator.address], blockNumber,
      }));
    } catch {
      fail('state_unavailable', 'Migration dust balance is unavailable; no operation is released.');
    }
  };
  let phase = state.phase;
  const isRouteB = state.route === 'route-b';
  const isSafeCaller = same(getAddress(account), state.policy.familySafe);
  const planNonGraduatedDust = async () => {
    const dust = await readCoordinatorDust();
    if (dust > 0n) {
      // Route A (OmertaAuctionCoordinatorV2.recoverTokenDust) requires msg.sender == safe when
      // !migrationSucceeded; Route B (OmertaGenesisCoordinatorV2.recoverTokenDust) is permissionless.
      if (isRouteB || isSafeCaller) planned.push('recoverTokenDust');
      else gates.push('safe_required');
    }
  };
  if (state.migration.succeeded) {
    phase = 'migration_complete';
    const dust = await readCoordinatorDust();
    if (dust > 0n) planned.push('recoverTokenDust');
    if (!state.migration.claimsOpen) gates.push('native_claim_cliff');
  } else if (BigInt(state.auction.nativeClock) < BigInt(state.auction.end)) gates.push('auction_end');
  else if (BigInt(state.auction.finalClearingPriceX96) === 0n) {
    if (!state.auction.graduated) {
      let canCheckpoint = false;
      try {
        await client.simulateContract({
          account: getAddress(account), address: c.coordinator.address, abi: ABI,
          functionName: 'checkpointAuction', args: [], value: 0n, chain: { id: chainId }, blockNumber,
        });
        canCheckpoint = true;
      } catch {
        canCheckpoint = false;
      }
      if (canCheckpoint) {
        phase = 'auction_checkpoint_ready';
        planned.push('checkpointAuction');
        preSimulated.add('checkpointAuction');
      } else {
        phase = 'auction_not_graduated';
        gates.push('auction_graduation');
        await planNonGraduatedDust();
      }
    } else {
      phase = 'auction_checkpoint_ready';
      planned.push('checkpointAuction');
    }
  } else if (!state.auction.graduated) {
    phase = 'auction_not_graduated';
    gates.push('auction_graduation');
    await planNonGraduatedDust();
  } else { phase = 'migration_ready'; planned.push('migrate'); }
  let ethSurplus = null;
  if (options.recoverEthSurplus === true) {
    let balance, credit;
    try { [balance, credit] = await Promise.all([client.getBalance({ address: c.coordinator.address, blockNumber }),
      client.readContract({ address: c.coordinator.address, abi: ABI, functionName: 'totalOutstandingCredit', blockNumber })]);
      balance = BigInt(balance); credit = BigInt(credit); }
    catch { fail('state_unavailable', 'The outstanding Safe credit and native balance are unavailable.'); }
    if (credit < 0n || balance < credit) fail('deployment_mismatch', 'Outstanding Safe credit is not fully collateralized.');
    ethSurplus = { balanceWei: String(balance), outstandingCreditWei: String(credit), uncreditedSurplusWei: String(balance - credit),
      acceptedAuctionProceedsWei: state.migration.publicProceedsWei,
      accounting: 'Surplus is separate from accepted auction proceeds, the 50% LP budget and outstanding Family Yield credit.' };
    if (balance > credit) planned.push('recoverEthSurplus');
  }
  // The native claim cliff gates user token claims, never pool migration or dust recovery.
  const transactions = [];
  for (const functionName of planned) {
    if (!preSimulated.has(functionName)) {
      try { await client.simulateContract({ account: getAddress(account), address: c.coordinator.address, abi: ABI,
        functionName, args: [], value: 0n, chain: { id: chainId }, blockNumber }); }
      catch { fail('simulation_failed', 'An operation did not simulate; no calls are released.'); }
    }
    transactions.push({ chainId, chainIdHex, from: getAddress(account), to: getAddress(c.coordinator.address),
      value: '0x0', valueWei: '0', functionName, data: encodeFunctionData({ abi: ABI, functionName, args: [] }) });
  }
  let final, chain;
  try { [final, chain] = await Promise.all([client.getBlock({ blockNumber }), client.getChainId()]); }
  catch { fail('state_unavailable', 'The operation snapshot could not be rechecked; no calls are released.'); }
  if (!same(final?.hash, state.snapshot.blockHash) || Number(chain) !== chainId)
    fail('state_unavailable', 'The operation snapshot changed; no calls are released.');
  const maxAge = manifest.maxSnapshotAgeSeconds ?? 120;
  const nowMs = options.nowMs ?? Date.now();
  const age = nowMs / 1000 - Number(state.snapshot.timestamp);
  if (!Number.isFinite(age) || age < -30 || age > maxAge)
    fail('state_unavailable', 'The operation snapshot is stale; no calls are released.');
  return { sourceOnly: true, execution: 'unsigned-human-operator', phase, snapshot: state.snapshot,
    policy: state.policy, auction: state.auction, migration: state.migration, ethSurplus,
    gates, transactions, nextInvocationRequired: transactions.length > 0 };
}
