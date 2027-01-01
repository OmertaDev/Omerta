import type { DomainRow, DomainValue } from './types.ts';
import { encodeFunctionData, getAddress, isAddress, keccak256, parseAbi } from 'viem';

const SUPPORTED_CHAIN_IDS = new Set([4663, 57073]);
const ZERO = '0x0000000000000000000000000000000000000000';
const U64 = (1n << 64n) - 1n, U128 = (1n << 128n) - 1n, U256 = (1n << 256n) - 1n;
const HASH = /^0x[0-9a-fA-F]{64}$/;
const ABI = parseAbi([
  'function characterNft() view returns (address)',
  'function characterNftCodeHash() view returns (bytes32)',
  'function validatorCodeHash() view returns (bytes32)',
  'function hookCodeHash() view returns (bytes32)',
  'function poolManager() view returns (address)',
  'function positionManager() view returns (address)',
  'function permit2() view returns (address)',
  'function poolKey() view returns (address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks)',
  'function BASE_SELL_BPS() view returns (uint16)',
  'function MAX_SURGE_BPS() view returns (uint16)',
  'function managerCollectsRevenue() view returns (bool)',
  'function recipients(uint256) view returns (address)',
  'function revenuePolicyId() view returns (bytes32)',
  'function REWARDS_BPS() view returns (uint16)', 'function rewardsRecipient() view returns (address)', 'function safe() view returns (address)',
  'function owner() view returns (address)', 'function governanceSafe() view returns (address)',
  'function rewardVault() view returns (address)', 'function distributor() view returns (address)',
  'function distributorRuntimeHash() view returns (bytes32)', 'function rewardVaultRuntimeHash() view returns (bytes32)',
  'function omrRuntimeHash() view returns (bytes32)', 'function managerRuntimeHash() view returns (bytes32)',
  'function canonicalHookRuntimeHash() view returns (bytes32)', 'function manager() view returns (address)', 'function EPOCH_DURATION() view returns (uint256)', 'function LOCK_DURATION() view returns (uint256)',
  'function TRADE_FEE_BPS() view returns (uint16)',
  'function developerRecipient() view returns (address)',
  'function rwaRecipient() view returns (address)',
  'function communityRecipient() view returns (address)',
  'function polRecipient() view returns (address)',
  'function eligibilityChainId() view returns (uint256)',
  'function launchGate() view returns (address)',
  'function launchGateCodeHash() view returns (bytes32)',
  'function launchChainId() view returns (uint256)',
  'function token() view returns (address)',
  'function currency() view returns (address)',
  'function fundsRecipient() view returns (address)',
  'function validationHook() view returns (address)',
  'function chainId() view returns (uint256)',
  'function auction() view returns (address)',
  'function omr() view returns (address)',
  'function omrCodeHash() view returns (bytes32)',
  'function approvedSupply() view returns (uint256)',
  'function auctionCodeHash() view returns (bytes32)',
  'function migrationSucceeded() view returns (bool)',
  'function playerClaimsOpen() view returns (bool)',
  'function auctionPriceX96() view returns (uint256)',
  'function poolPriceX96() view returns (uint256)',
  'function lpNativeBudget() view returns (uint256)',
  'function publicProceeds() view returns (uint256)',
  'function safe() view returns (address)',
  'function familyYieldTreasury() view returns (address)',
  'function liquidityOwner() view returns (address)',
  'function tokenReserve() view returns (uint128)',
  'function totalSupply() view returns (uint256)',
  'function decimals() view returns (uint8)',
  'function tokensRecipient() view returns (address)',
  'function minimumRaiseWei() view returns (uint256)',
  'function requiredCurrencyRaised() view returns (uint256)',
  'function currencyRaised() view returns (uint256)',
  'function clearingPrice() view returns (uint256)',
  'function blockNumberish() view returns (uint256)',
  'function startBlock() view returns (uint64)',
  'function endBlock() view returns (uint64)',
  'function claimBlock() view returns (uint64)',
  'function floorPrice() view returns (uint256)',
  'function MAX_BID_PRICE() view returns (uint256)',
  'function tickSpacing() view returns (uint256)',
  'function isGraduated() view returns (bool)',
  'function nextBidId() view returns (uint256)',
  'function balanceOf(address) view returns (uint256)',
  'function isRecipient(address) view returns (bool)',
  'function isOperator(address) view returns (bool)',
  'function settlementManager() view returns (address)',
  'function registerWallet(address)',
  'function publicOnly() view returns (bool)',
  'function treasury() view returns (address)',
  'function vig() view returns (address)',
  'function founder() view returns (address)',
  'function genesisBidsOpen() view returns (bool)',
  'function playerMigrationSucceeded() view returns (bool)',
  'function playerPriceX96() view returns (uint256)',
  'function liquidityPriceX96() view returns (uint256)',
  'function bids(uint256) view returns (uint64 startBlock, uint24 startCumulativeMps, uint64 exitedBlock, uint256 maxPrice, address owner, uint256 amountQ96, uint256 tokensFilled)',
  'function submitBid(uint256 maxPrice, uint128 amount, address owner, bytes hookData) payable returns (uint256)',
  'function exitBid(uint256 bidId)',
  'function claimTokens(uint256 bidId)',
  'function exitPartiallyFilledBid(uint256 bidId, uint64 lastFullyFilledCheckpointBlock, uint64 outbidBlock)',
  'function checkpoints(uint64) view returns (uint256 clearingPrice, uint256 currencyRaisedAtClearingPriceQ96X7, uint256 cumulativeMpsPerPrice, uint24 cumulativeMps, uint64 prev, uint64 next)',
]);

export class GenesisAuctionError extends Error {
  code: string;
  constructor(code: string, message?: string) { super(message); this.name = 'GenesisAuctionError'; this.code = code; }
}
const fail = (code: DomainValue, message: DomainValue) => { throw new GenesisAuctionError(code, message); };
const same = (a: DomainValue, b: DomainValue) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();
function uint(value: DomainValue, max = U256) {
  if (typeof value !== 'string' || value.length > 78 || !/^(0|[1-9][0-9]*)$/.test(value)) fail('invalid_input', 'Enter an unsigned integer as text.');
  const n = BigInt(value);
  if (n > max) fail('invalid_input', 'The value exceeds the contract limit.');
  return n;
}
function amountWei(value: DomainValue, max = U256) {
  if (typeof value !== 'string' || value.length > 98 || !/^(0|[1-9][0-9]*)(\.[0-9]{1,18})?$/.test(value))
    fail('invalid_input', 'Enter an exact ETH amount with at most 18 decimal places.');
  const [whole, fraction = ''] = value.split('.');
  const amount = BigInt(whole) * 10n ** 18n + BigInt(fraction.padEnd(18, '0'));
  if (amount === 0n || amount > max) fail('invalid_input', 'The ETH amount is outside the contract limit.');
  return amount;
}
const ROUTE_B_REQUIRED = ['auction', 'coordinator', 'omr', 'ethRewards', 'ethStaking'];
const ROUTE_A_REQUIRED = ['auction', 'coordinator', 'characterNft', 'omr', 'validator', 'ethRewards', 'ethStaking'];
const ROUTE_B_MIN_LP_RESERVE_WEI = 30_001_000n * 10n ** 18n;
function configuration(manifest: DomainValue, account: DomainValue) {
  if (!SUPPORTED_CHAIN_IDS.has(manifest?.chainId) || !isAddress(account || '') || same(account, ZERO))
    fail('invalid_configuration', 'A supported mainnet chain (Ink or Robinhood Chain) and a valid wallet are required.');
  const contracts: DomainRow = {};
  const contractKeys = manifest.contracts && typeof manifest.contracts === 'object' ? Object.keys(manifest.contracts) : [];
  const isRouteB = manifest.route === 'route-b'
    || (manifest.route === undefined && contractKeys.length === ROUTE_B_REQUIRED.length
      && ROUTE_B_REQUIRED.every((name) => contractKeys.includes(name)));
  const required = isRouteB ? ROUTE_B_REQUIRED : ROUTE_A_REQUIRED;
  if (!manifest.contracts || contractKeys.length !== required.length
    || contractKeys.some((name: DomainValue) => !required.includes(name)))
    fail('invalid_configuration', isRouteB
      ? 'The Route B public auction requires exactly five reviewed contract pins.'
      : 'The public auction requires exactly seven reviewed contract pins.');
  for (const name of required) {
    const pin = manifest.contracts?.[name];
    if (!isAddress(pin?.address || '') || same(pin.address, ZERO) || !HASH.test(pin?.runtimeCodeHash || ''))
      fail('invalid_configuration', 'The reviewed deployment manifest is incomplete.');
    contracts[name] = { address: getAddress(pin.address), runtimeCodeHash: pin.runtimeCodeHash.toLowerCase() };
  }
  if (new Set(Object.values(contracts).map((p: DomainValue) => p.address.toLowerCase())).size !== required.length)
    fail('invalid_configuration', 'Deployment addresses must be distinct.');
  const dependencyNames = ['poolManager', 'positionManager', 'permit2', 'hook'];
  if (!manifest.dependencies || Object.keys(manifest.dependencies).length !== 4
    || Object.keys(manifest.dependencies).some((name: DomainValue) => !dependencyNames.includes(name)))
    fail('invalid_configuration', 'Four reviewed production dependency pins are required.');
  const addresses = new Set(Object.values(contracts).map((p: DomainValue) => p.address.toLowerCase()));
  for (const name of dependencyNames) {
    const pin = manifest.dependencies[name];
    if (!isAddress(pin?.address || '') || same(pin.address, ZERO) || !HASH.test(pin?.runtimeCodeHash || '')
      || addresses.has(pin.address.toLowerCase()))
      fail('invalid_configuration', 'Production dependency pins must be complete and distinct.');
    addresses.add(pin.address.toLowerCase());
  }
  const policy = manifest.policy;
  if (isRouteB) {
    const approved = { totalSupplyWei: '100000000000000000000000000', decimals: 18,
      saleTokenAmountWei: '60000000000000000000000000', minimumRaiseWei: '20000000000000000000',
      lpProceedsBps: 5000, claimsAtAuctionEnd: true };
    const allowedExtra = ['lpTokenAmountWei', 'familySafe', 'liquidityOwner', 'unsoldRecipient', 'vigRecipient', 'founderRecipient'];
    if (!policy || Object.entries(approved).some(([key, value]: DomainValue) => policy[key] !== value)
      || Object.keys(policy).some((key: DomainValue) => !Object.hasOwn(approved, key) && !allowedExtra.includes(key))
      || !['familySafe', 'liquidityOwner', 'unsoldRecipient'].every((key) => isAddress(policy[key] || '') && !same(policy[key], ZERO))
      || !same(policy.unsoldRecipient, policy.familySafe)
      || (policy.vigRecipient !== undefined && (!isAddress(policy.vigRecipient) || same(policy.vigRecipient, ZERO)))
      || (policy.founderRecipient !== undefined && (!isAddress(policy.founderRecipient) || same(policy.founderRecipient, ZERO))))
      fail('invalid_configuration', 'The Route B founder allocation and Safe custody policy is incomplete or differs.');
    if (typeof policy.lpTokenAmountWei !== 'string' || policy.lpTokenAmountWei.length > 78
      || !/^(0|[1-9][0-9]*)$/.test(policy.lpTokenAmountWei))
      fail('invalid_configuration', 'The Route B LP token reserve must be an unsigned integer string.');
    const lpReserve = BigInt(policy.lpTokenAmountWei);
    if (lpReserve > U256 || lpReserve < ROUTE_B_MIN_LP_RESERVE_WEI || lpReserve + BigInt(approved.saleTokenAmountWei) > BigInt(approved.totalSupplyWei))
      fail('invalid_configuration', 'The Route B LP token reserve is outside the approved supply bounds.');
  } else {
    const approved = { totalSupplyWei: '100000000000000000000000000', decimals: 18,
      saleTokenAmountWei: '40000000000000000000000000', lpTokenAmountWei: '20000000000000000000000000',
      bondTokenAmountWei: '40000000000000000000000000', minimumRaiseWei: '10000000000000000000',
      lpProceedsBps: 5000, claimsAtAuctionEnd: true };
    const custody = ['familySafe', 'liquidityOwner', 'unsoldRecipient', 'bondReserveCustodian'];
    if (!policy || Object.keys(policy).length !== Object.keys(approved).length + custody.length
      || Object.entries(approved).some(([key, value]: DomainValue) => policy[key] !== value)
      || Object.keys(policy).some((key: DomainValue) => !Object.hasOwn(approved, key) && !custody.includes(key))
      || custody.some((key: DomainValue) => !isAddress(policy[key] || '') || same(policy[key], ZERO)
        || !same(policy[key], policy.familySafe)))
      fail('invalid_configuration', 'The reviewed founder allocation and Safe custody policy is incomplete or differs.');
  }
  const hookPolicy = manifest.hookPolicy;
  const fixed = { baseTradeBps: 350, rewardsTradeBps: 50, totalTradeBps: 400, maxSurgeBps: 50, developerBps: 127, rwaBps: 51, communityBps: 76, polBps: 96 };
  if (!hookPolicy || Object.keys(hookPolicy).length !== Object.keys(fixed).length + 2
    || Object.entries(fixed).some(([key, value]: DomainValue) => hookPolicy[key] !== value)
    || !Array.isArray(hookPolicy.recipients) || hookPolicy.recipients.length !== 5
    || hookPolicy.recipients.some((recipient: DomainValue) => !isAddress(recipient || '') || same(recipient, ZERO))
    || !same(hookPolicy.rewardsRecipient, contracts.ethRewards.address)
    || !same(hookPolicy.recipients[0], '0xA87b7A7eEcB6f4c771445f5cBa5bb0d4b29E5ceD'))
    fail('invalid_configuration', 'The reviewed 3.5% base plus 0.5% native ETH staking rewards, 0.5% surge cap or recipients differ.');
  const maxAge = manifest.maxSnapshotAgeSeconds ?? 120;
  if (!Number.isSafeInteger(maxAge) || maxAge < 1 || maxAge > 120)
    fail('invalid_configuration', 'The snapshot freshness limit is invalid.');
  return { chainId: manifest.chainId, route: isRouteB ? 'route-b' : 'route-a', contracts, account: getAddress(account), maxAge };
}
async function context({ manifest, account, client, bidId, nowMs = Date.now() }: DomainValue, recovery = false) {
  const config = configuration(manifest, account), { contracts: c, chainId } = config;
  if (!client) fail('invalid_configuration', 'A bounded public RPC client is required.');
  if (Number(await client.getChainId()) !== chainId) fail('deployment_mismatch', 'The RPC chain does not match the manifest chain.');
  const block = await client.getBlock({ blockTag: 'latest' });
  if (typeof block.number !== 'bigint' || typeof block.timestamp !== 'bigint' || !HASH.test(block.hash || ''))
    fail('state_unavailable', 'The chain snapshot is incomplete.');
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) fail('invalid_configuration', 'The observation clock is invalid.');
  const age = nowMs / 1000 - Number(block.timestamp);
  if (!Number.isFinite(age) || age < -30 || age > config.maxAge) fail('state_unavailable', 'The chain snapshot is stale.');
  const read = (name: DomainValue, functionName: DomainValue, args: DomainValue = []) => client.readContract({ address: c[name]?.address || name,
    abi: ABI, functionName, args, blockNumber: block.number });
  await Promise.all(Object.values(c).map(async (pin: DomainValue) => {
    const code = await client.getCode({ address: pin.address, blockNumber: block.number });
    if (!code || code === '0x' || !same(keccak256(code), pin.runtimeCodeHash))
      fail('deployment_mismatch', 'A deployed contract differs from the reviewed manifest.');
  }));
  const isRouteB = config.route === 'route-b';
  const bindings = isRouteB
    ? [
        ['auction', 'token', c.omr.address], ['auction', 'currency', ZERO], ['auction', 'validationHook', ZERO],
        ['auction', 'launchGate', c.coordinator.address], ['auction', 'fundsRecipient', c.coordinator.address],
        ['auction', 'launchGateCodeHash', c.coordinator.runtimeCodeHash],
        ['coordinator', 'auction', c.auction.address], ['coordinator', 'omr', c.omr.address],
        ['coordinator', 'auctionCodeHash', c.auction.runtimeCodeHash],
      ]
    : [
        ['auction', 'characterNft', c.characterNft.address], ['auction', 'validationHook', c.validator.address], ['auction', 'token', c.omr.address],
        ['auction', 'currency', ZERO], ['auction', 'launchGate', c.coordinator.address],
        ['auction', 'fundsRecipient', c.coordinator.address], ['auction', 'launchGateCodeHash', c.coordinator.runtimeCodeHash],
        ['coordinator', 'auction', c.auction.address], ['coordinator', 'omr', c.omr.address],
        ['coordinator', 'auctionCodeHash', c.auction.runtimeCodeHash],
        ['coordinator', 'characterNft', c.characterNft.address], ['coordinator', 'characterNftCodeHash', c.characterNft.runtimeCodeHash],
        ['coordinator', 'validatorCodeHash', c.validator.runtimeCodeHash],
      ];
  await Promise.all(bindings.map(async ([name, fn, expected]: DomainValue) => {
    if (!same(await read(name, fn), expected)) fail('deployment_mismatch', 'Genesis immutable bindings do not match the manifest.');
  }));
  const policy = manifest.policy;
  const custodyChecks = isRouteB
    ? [
        ['coordinator', 'treasury', policy.familySafe], ['coordinator', 'liquidityOwner', policy.liquidityOwner],
        ['coordinator', 'vig', policy.vigRecipient ?? policy.familySafe],
        ['coordinator', 'founder', policy.founderRecipient ?? manifest.hookPolicy.recipients[0]],
        ['auction', 'tokensRecipient', policy.unsoldRecipient],
      ]
    : [
        ['coordinator', 'safe', policy.familySafe], ['coordinator', 'familyYieldTreasury', policy.familySafe],
        ['coordinator', 'liquidityOwner', policy.liquidityOwner], ['auction', 'tokensRecipient', policy.unsoldRecipient],
      ];
  for (const [name, fn, expected] of custodyChecks) if (!same(await read(name, fn), expected))
    fail('deployment_mismatch', 'The founder-approved Safe custody binding differs.');
  if (isRouteB && !(await read('coordinator', 'publicOnly')))
    fail('deployment_mismatch', 'Route B coordinator must be bound in publicOnly mode.');
  for (const [name, fn, expected] of [
    ['omr', 'totalSupply', policy.totalSupplyWei], ['omr', 'decimals', policy.decimals],
    ['auction', 'totalSupply', policy.saleTokenAmountWei], ['coordinator', 'tokenReserve', policy.lpTokenAmountWei],
    ['auction', isRouteB ? 'requiredCurrencyRaised' : 'minimumRaiseWei', policy.minimumRaiseWei],
  ]) {
    // Mutable supply is a launch/admission prerequisite; earned exits and claims retain their
    // immutable accounting if later issuance changes it. Runtime/decimals/allocation pins remain.
    if (recovery && name === 'omr' && fn === 'totalSupply') continue;
    if (BigInt(await read(name, fn)) !== BigInt(expected))
      fail('deployment_mismatch', 'The founder-approved token allocation or minimum raise differs.');
  }
  {
    const deps = manifest.dependencies;
    for (const name of ['poolManager', 'positionManager', 'permit2', 'hook']) {
      const pin = deps?.[name];
      if (!isAddress(pin?.address || '') || same(pin.address, ZERO) || !HASH.test(pin?.runtimeCodeHash || ''))
        fail('invalid_configuration', 'The dependency runtime pins are incomplete.');
      const code = await client.getCode({ address: pin.address, blockNumber: block.number });
      if (!code || code === '0x' || !same(keccak256(code), pin.runtimeCodeHash))
        fail('deployment_mismatch', 'A production dependency differs from its reviewed runtime.');
      if (name !== 'hook' && !same(await read('coordinator', name), pin.address))
        fail('deployment_mismatch', 'A production dependency binding differs from the manifest.');
    }
    const key = await read('coordinator', 'poolKey');
    if (!same(key[0], ZERO) || !same(key[1], c.omr.address) || !same(key[4], deps.hook.address)
      || !same(await read('coordinator', 'hookCodeHash'), deps.hook.runtimeCodeHash)
      || !same(await client.readContract({ address: deps.positionManager.address, abi: ABI,
        functionName: 'poolManager', blockNumber: block.number }), deps.poolManager.address))
      fail('deployment_mismatch', 'The production pool and position-manager bindings differ.');
  }
  const hook = manifest.dependencies.hook.address, manager = manifest.dependencies.poolManager.address;
  const hookPolicy = manifest.hookPolicy;
  const [base, surge, rewardsFee, hookRewards, managerRewards, vaultSafe, vaultOmr, managerCollectsRevenue, revenuePolicy, managerFee, managerOmr, ...recipients] = await Promise.all([
    read(hook, 'BASE_SELL_BPS'), read(hook, 'MAX_SURGE_BPS'), read(hook, 'REWARDS_BPS'), read(hook, 'rewardsRecipient'), read(manager, 'rewardsRecipient'), read('ethRewards', 'safe'), read('ethRewards', 'omr'), read(hook, 'managerCollectsRevenue'),
    read(manager, 'revenuePolicyId'), read(manager, 'TRADE_FEE_BPS'), read(manager, 'omr'),
    ...Array.from({ length: 5 }, (_: DomainValue, i: DomainValue) => read(hook, 'recipients', [BigInt(i)])),
    ...['developerRecipient', 'rwaRecipient', 'communityRecipient', 'polRecipient'].map((fn: DomainValue) => read(manager, fn)),
  ]);
  const expectedRevenuePolicy = keccak256(new TextEncoder().encode('OMERTA_RESTRICTED_LP_REVENUE_V2_350_BASE_50_ETH_STAKERS_BOTH_DIRECTIONS'));
  if (BigInt(base) !== 350n || BigInt(surge) !== 50n || managerCollectsRevenue !== true
    || BigInt(rewardsFee) !== 50n || !same(hookRewards, c.ethRewards.address) || !same(managerRewards, c.ethRewards.address)
    || !same(vaultSafe, manifest.policy.familySafe) || !same(vaultOmr, c.omr.address)
    || !same(revenuePolicy, expectedRevenuePolicy) || BigInt(managerFee) !== 400n || !same(managerOmr, c.omr.address)
    || recipients.slice(0, 5).some((recipient: DomainValue, i: DomainValue) => !same(recipient, hookPolicy.recipients[i]))
    || recipients.slice(5).some((recipient: DomainValue, i: DomainValue) => !same(recipient, hookPolicy.recipients[i])))
    fail('deployment_mismatch', 'The fixed trade revenue policy requires a reviewed restricted manager, exact fee caps and recipients.');
  const nativeBindings = [
    ['ethRewards', 'rewardVault', c.ethStaking.address], ['ethRewards', 'rewardVaultRuntimeHash', c.ethStaking.runtimeCodeHash],
    ['ethRewards', 'omrRuntimeHash', c.omr.runtimeCodeHash], ['ethRewards', 'manager', manager],
    ['ethRewards', 'managerRuntimeHash', manifest.dependencies.poolManager.runtimeCodeHash],
    ['ethRewards', 'canonicalHookRuntimeHash', manifest.dependencies.hook.runtimeCodeHash],
    ['ethStaking', 'omr', c.omr.address], ['ethStaking', 'owner', manifest.policy.familySafe],
    ['ethStaking', 'governanceSafe', manifest.policy.familySafe], ['ethStaking', 'distributor', c.ethRewards.address],
    ['ethStaking', 'distributorRuntimeHash', c.ethRewards.runtimeCodeHash],
  ];
  for (const [name, fn, expected] of nativeBindings) if (!same(await read(name, fn), expected))
    fail('deployment_mismatch', 'The native ETH collector and staking vault bindings differ.');
  if (BigInt(await read('ethStaking', 'EPOCH_DURATION')) !== 2592000n || BigInt(await read('ethStaking', 'LOCK_DURATION')) !== 2592000n)
    fail('deployment_mismatch', 'The native ETH reward periods and minimum deposit lock must be 30 days.');
  const rewardsKey = await read('ethRewards', 'poolKey');
  if (!same(rewardsKey[0], ZERO) || !same(rewardsKey[1], c.omr.address) || !same(rewardsKey[4], manifest.dependencies.hook.address)
    || BigInt(rewardsKey[2]) !== 3000n || BigInt(rewardsKey[3]) !== 60n)
    fail('deployment_mismatch', 'The native ETH collector must use the reviewed canonical pool.');
  const hookTax = { ...hookPolicy, managerCollectsRevenue: true, managerRevenuePolicy: revenuePolicy };
  if (isRouteB) {
    for (const [name, fn] of [['auction', 'launchChainId'], ['coordinator', 'chainId']]) {
      if (BigInt(await read(name, fn)) !== BigInt(chainId)) fail('deployment_mismatch', 'A genesis chain binding is incorrect.');
    }
    if (!recovery) {
      const [boundMgr, coordOp, auctionOp] = await Promise.all([
        read('omr', 'settlementManager'),
        read('omr', 'isOperator', [c.coordinator.address]),
        read('omr', 'isOperator', [c.auction.address]),
      ]);
      if (!same(boundMgr, manager) || !coordOp || !auctionOp) {
        fail('deployment_mismatch', 'Route B OMR settlementManager binding or active operator status failed verification.');
      }
    }
  } else {
    const validator = await read('auction', 'validationHook');
    if (!isAddress(validator || '') || same(validator, ZERO)) fail('deployment_mismatch', 'The auction ownership validator is missing.');
    const validatorCode = await client.getCode({ address: validator, blockNumber: block.number });
    if (!validatorCode || validatorCode === '0x'
      || !same(await read(validator, 'characterNft'), c.characterNft.address)
      || !same(await read(validator, 'characterNftCodeHash'), c.characterNft.runtimeCodeHash)
      || !same(await read(validator, 'omr'), c.omr.address)
      || !same(await read(validator, 'omrCodeHash'), c.omr.runtimeCodeHash)
      || BigInt(await read(validator, 'approvedSupply')) !== BigInt(policy.totalSupplyWei))
      fail('deployment_mismatch', 'The auction admission validator does not match the reviewed NFT, OMR and supply snapshot.');
    for (const [name, fn] of [['auction', 'launchChainId'], ['coordinator', 'chainId'], [validator, 'eligibilityChainId']]) {
      if (BigInt(await read(name, fn)) !== BigInt(chainId)) fail('deployment_mismatch', 'A genesis chain binding is incorrect.');
    }
  }
  const coordinatorFields = isRouteB
    ? ['playerMigrationSucceeded', 'playerClaimsOpen', 'playerPriceX96', 'liquidityPriceX96', 'genesisBidsOpen']
    : ['migrationSucceeded', 'playerClaimsOpen', 'auctionPriceX96', 'poolPriceX96', 'lpNativeBudget', 'publicProceeds'];
  const requests = [...['blockNumberish', 'startBlock', 'endBlock', 'claimBlock', 'floorPrice', 'MAX_BID_PRICE', 'tickSpacing', 'isGraduated'].map((fn: DomainValue) => ['auction', fn]),
    ...['currencyRaised', 'clearingPrice'].map((fn: DomainValue) => ['auction', fn]),
    ...coordinatorFields.map((fn: DomainValue) => ['coordinator', fn])];
  const state: DomainRow = {};
  await Promise.all(requests.map(async ([name, fn, args = []]: DomainValue) => { state[fn] = await read(name, fn, args); }));
  if (isRouteB) {
    state.migrationSucceeded = Boolean(state.playerMigrationSucceeded);
    state.auctionPriceX96 = state.playerPriceX96;
    state.poolPriceX96 = state.liquidityPriceX96;
    state.publicProceeds = state.currencyRaised;
    state.lpNativeBudget = BigInt(state.currencyRaised) / 2n;
  }
  if (BigInt(state.claimBlock) !== BigInt(state.endBlock))
    fail('deployment_mismatch', 'Auction claims must open at auction closure.');
  const tick = BigInt(state.tickSpacing);
  const saleAmount = BigInt(policy.saleTokenAmountWei);
  const ceilFloor = ((BigInt(policy.minimumRaiseWei) << 96n) + saleAmount - 1n) / saleAmount;
  const expectedTick = (ceilFloor + 99n) / 100n;
  if (tick < 2n || tick !== expectedTick || BigInt(state.floorPrice) !== expectedTick * 100n)
    fail('deployment_mismatch', 'The auction floor differs from the approved full-inventory floor.');
  if (!isRouteB && state.migrationSucceeded && (BigInt(state.lpNativeBudget) !== BigInt(state.publicProceeds) / 2n
    || BigInt(state.poolPriceX96) !== (BigInt(state.lpNativeBudget) << 96n) / BigInt(policy.lpTokenAmountWei)))
    fail('deployment_mismatch', 'The funded LP budget and price differ from the approved funded ratio.');
  // Admission checks: Route A requires DynastyNFT balance; Route B is ungated public CCA requiring OMR wallet registration.
  if (recovery) {
    state.balanceOf = null;
    state.walletRegistered = null;
  } else if (isRouteB) {
    state.balanceOf = null;
    state.walletRegistered = Boolean(await read('omr', 'isRecipient', [config.account]));
  } else {
    state.balanceOf = await read('characterNft', 'balanceOf', [config.account]);
    state.walletRegistered = null;
  }
  let bid: DomainValue = null;
  if (bidId !== undefined) {
    const id = uint(bidId);
    if (id >= BigInt(await read('auction', 'nextBidId'))) fail('invalid_input', 'The public bid does not exist.');
    const b = await read('auction', 'bids', [id]);
    // viem decodes these named scalar outputs as an array.
    bid = { id: id.toString(), startBlock: b[0].toString(), exitedBlock: b[2].toString(), maxPriceX96: b[3].toString(),
      owner: getAddress(b[4]), amountQ96: b[5].toString(), tokensFilled: b[6].toString(), ownedByAccount: same(b[4], config.account) };
  }
  const native = BigInt(state.blockNumberish), start = BigInt(state.startBlock), end = BigInt(state.endBlock);
  const phase = state.migrationSucceeded ? 'migrated' : native < start ? 'prepare' : native < end ? 'auction' : 'auction_closed';
  return { config, state, bid, block, phase, client, manifest, hookTax };
}
async function unchanged(ctx: DomainValue) {
  const block = await ctx.client.getBlock({ blockNumber: ctx.block.number });
  if (!same(block.hash, ctx.block.hash) || Number(await ctx.client.getChainId()) !== ctx.config.chainId)
    fail('state_unavailable', 'The chain snapshot changed during preparation.');
}
async function partialExitHints(ctx: DomainValue, options: DomainValue) {
  const supplied = options.lastFullyFilledCheckpointBlock !== undefined || options.outbidBlock !== undefined;
  if (supplied) {
    // Explicit hints are never trusted for execution: the same-block simulation below validates them.
    return [uint(options.lastFullyFilledCheckpointBlock, U64), uint(options.outbidBlock, U64)];
  }
  const end = BigInt(ctx.state.endBlock), maxPrice = BigInt(ctx.bid.maxPriceX96);
  let cursor = BigInt(ctx.bid.startBlock), previousBlock: DomainValue = null, previousPrice: DomainValue = null;
  let lastFull: DomainValue = null, outbid = 0n, crossed = false;
  const seen = new Set<DomainValue>();
  const hintsNeeded = (message: DomainValue) => fail('exit_hints_required', `${message} Supply both checkpoint hints to simulate the exit safely.`);
  for (let reads = 0; reads < 256; reads++) {
    if (cursor > end || cursor === U64 || seen.has(cursor.toString())) hintsNeeded('The checkpoint links cannot be followed.');
    seen.add(cursor.toString());
    const checkpoint = await ctx.client.readContract({ address: ctx.config.contracts.auction.address,
      abi: ABI, functionName: 'checkpoints', args: [cursor], blockNumber: ctx.block.number });
    const price = BigInt(checkpoint[0]), prev = BigInt(checkpoint[4]), next = BigInt(checkpoint[5]);
    if ((previousBlock !== null && (prev !== previousBlock || price < previousPrice))
      || (price === 0n && prev === 0n && next === 0n)) hintsNeeded('The checkpoint history is unavailable or inconsistent.');
    if (price < maxPrice && !crossed) lastFull = cursor;
    if (price >= maxPrice) crossed = true;
    if (price > maxPrice && outbid === 0n) outbid = cursor;
    if (cursor === end) {
      if (next !== U64 || lastFull === null || !crossed) hintsNeeded('The final checkpoint cannot establish a partial exit.');
      return [lastFull, outbid];
    }
    if (next <= cursor || next > end || next === U64) hintsNeeded('The final checkpoint is missing or its links are invalid.');
    previousBlock = cursor; previousPrice = price; cursor = next;
  }
  hintsNeeded('Automatic recovery exceeded the 256-checkpoint limit.');
}
function projection(ctx: DomainValue) {
  const { config, state: s, block, bid, phase } = ctx;
  return { chainId: config.chainId, route: config.route, account: config.account, snapshot: { blockNumber: block.number.toString(),
    blockHash: block.hash, timestamp: block.timestamp.toString() }, phase,
  auction: { nativeClock: s.blockNumberish.toString(), start: s.startBlock.toString(), end: s.endBlock.toString(),
    claim: s.claimBlock.toString(), floorPriceX96: s.floorPrice.toString(), maxBidPriceX96: s.MAX_BID_PRICE.toString(), tickSpacingQ96: s.tickSpacing.toString(), graduated: s.isGraduated,
    clearingPriceX96: s.clearingPrice.toString(), finalClearingPriceX96: s.auctionPriceX96.toString(), acceptedEthWei: s.currencyRaised.toString() },
  nftOwned: s.balanceOf === null ? null : BigInt(s.balanceOf) > 0n,
  ...(config.route === 'route-b' ? { walletRegistered: s.walletRegistered, bidsOpen: Boolean(s.genesisBidsOpen) } : {}),
  bid,
  policy: { ...ctx.manifest.policy },
  hookTax: ctx.hookTax,
  migration: { succeeded: s.migrationSucceeded, claimsOpen: s.playerClaimsOpen && s.isGraduated,
    fundedPoolPriceX96: s.poolPriceX96.toString(), lpNativeBudgetWei: s.lpNativeBudget.toString(),
    publicProceedsWei: s.publicProceeds.toString(), lpTokenAmountWei: ctx.manifest.policy.lpTokenAmountWei } };
}
async function safe(work: DomainValue) {
  try { return await work(); }
  catch (error: DomainValue) { if (error instanceof GenesisAuctionError) throw error;
    fail('state_unavailable', 'Verified genesis chain state is unavailable.'); }
}
export async function readGenesisAuction(options: DomainValue, { recovery = false }: DomainValue = {}) {
  return safe(async () => { const ctx = await context(options, recovery === true); await unchanged(ctx); return projection(ctx); });
}
export async function prepareGenesisAuctionTransaction(options: DomainValue) {
  return safe(async () => {
    if (!['registerWallet', 'bid', 'exitBid', 'claimBid'].includes(options?.action))
      fail('invalid_input', 'This genesis action is unavailable.');
    const ctx = await context(options, options.action !== 'bid' && options.action !== 'registerWallet'), { state: s, config, block } = ctx;
    let name = 'auction', fn: DomainValue, args: DomainValue[] = [], value = 0n;
    if (options.action === 'registerWallet') {
      if (config.route !== 'route-b') fail('invalid_input', 'Wallet registration is only prepared for Route B public auctions.');
      if (s.walletRegistered) fail('invalid_input', 'This wallet is already registered for OMR.');
      const code = await ctx.client.getCode({ address: config.account, blockNumber: block.number });
      if (code && code !== '0x') fail('ineligible', 'Only undelegated EOAs can self-register for OMR.');
      name = 'omr'; fn = 'registerWallet'; args = [config.account];
    } else if (options.action === 'bid') {
      if (config.route === 'route-b') {
        if (!s.walletRegistered) fail('wallet_not_registered', 'Register your wallet with OmertaRestrictedOMRV2 before bidding.');
        if (!s.genesisBidsOpen) fail('wrong_phase', 'Public bidding is not open yet.');
      } else if (BigInt(s.balanceOf) === 0n) {
        fail('nft_required', 'The receiving wallet must hold a character NFT.');
      }
      if (BigInt(s.blockNumberish) < BigInt(s.startBlock) || BigInt(s.blockNumberish) >= BigInt(s.endBlock))
        fail('wrong_phase', 'Public bidding is closed.');
      value = amountWei(options.amountEth, U128);
      const price = uint(options.maxPriceX96);
      if (price <= BigInt(s.floorPrice) || price > BigInt(s.MAX_BID_PRICE)) fail('invalid_input', 'The bid price is outside the auction bounds.');
      const spacing = BigInt(s.tickSpacing);
      if (spacing === 0n || price % spacing !== 0n) fail('invalid_input', 'The bid price must match the auction tick spacing.');
      name = 'auction'; fn = 'submitBid'; args = [price, value, config.account, '0x'];
    } else if (options.action === 'exitBid' || options.action === 'claimBid') {
      if (!ctx.bid || !ctx.bid.ownedByAccount) fail('bid_owner', 'Select a bid owned by this wallet.');
      name = 'auction'; fn = options.action === 'exitBid' ? 'exitBid' : 'claimTokens'; args = [BigInt(ctx.bid.id)];
      if (options.action === 'claimBid' && BigInt(s.blockNumberish) < BigInt(s.endBlock))
        fail('wrong_phase', 'Auction token claims open at auction closure.');
      if (options.action === 'claimBid' && !s.isGraduated)
        fail('wrong_phase', 'This auction has not graduated. Exit the bid to recover its refundable ETH.');
    }
    const to = config.contracts[name].address;
    const simulate = (functionName: DomainValue, callArgs: DomainValue) => ctx.client.simulateContract({ account: config.account, address: to,
      abi: ABI, functionName, args: callArgs, value, chain: { id: config.chainId }, blockNumber: block.number });
    if (options.action === 'exitBid') {
      if (BigInt(s.blockNumberish) < BigInt(s.endBlock)) fail('wrong_phase', 'Bid recovery opens after the auction ends.');
      try { await simulate(fn, args); }
      catch {
        const hints: DomainValue = await partialExitHints(ctx, options);
        fn = 'exitPartiallyFilledBid'; args = [BigInt(ctx.bid.id), ...hints];
        try { await simulate(fn, args); }
        catch { fail('simulation_failed', 'The bid exit and checkpoint hints could not be validated at the snapshot.'); }
      }
    } else {
      try { await simulate(fn, args); }
      catch { fail('simulation_failed', 'The selected genesis transaction would revert at the verified snapshot.'); }
    }
    const data = encodeFunctionData({ abi: ABI, functionName: fn, args: args as DomainValue });
    await unchanged(ctx);
    return { chainId: config.chainId, chainIdHex: `0x${config.chainId.toString(16)}`, from: config.account, to, data, value: `0x${value.toString(16)}`,
      valueWei: value.toString(), action: options.action, snapshot: projection(ctx).snapshot,
      validUntil: new Date((Number(block.timestamp) + config.maxAge) * 1000).toISOString() };
  });
}
