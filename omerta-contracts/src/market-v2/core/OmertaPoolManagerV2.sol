// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.38;

import {Hooks} from "v4-core/libraries/Hooks.sol";
import {Pool} from "v4-core/libraries/Pool.sol";
import {SafeCast} from "v4-core/libraries/SafeCast.sol";
import {Position} from "v4-core/libraries/Position.sol";
import {LPFeeLibrary} from "v4-core/libraries/LPFeeLibrary.sol";
import {Currency, CurrencyLibrary} from "v4-core/types/Currency.sol";
import {PoolKey} from "v4-core/types/PoolKey.sol";
import {TickMath} from "v4-core/libraries/TickMath.sol";
import {NoDelegateCall} from "v4-core/NoDelegateCall.sol";
import {IHooks} from "v4-core/interfaces/IHooks.sol";
import {IPoolManager} from "v4-core/interfaces/IPoolManager.sol";
import {IUnlockCallback} from "v4-core/interfaces/callback/IUnlockCallback.sol";
import {IProtocolFees} from "v4-core/interfaces/IProtocolFees.sol";
import {ProtocolFeeLibrary} from "v4-core/libraries/ProtocolFeeLibrary.sol";
import {Owned} from "solmate/src/auth/Owned.sol";
import {IOmertaRestrictedOMRV2} from "../IOmertaRestrictedOMRV2.sol";
import {ERC6909Claims} from "v4-core/ERC6909Claims.sol";
import {ERC6909} from "v4-core/ERC6909.sol";
import {IERC6909Claims} from "v4-core/interfaces/external/IERC6909Claims.sol";
import {PoolId} from "v4-core/types/PoolId.sol";
import {ModifyLiquidityParams, SwapParams} from "v4-core/types/PoolOperation.sol";
import {BalanceDelta, BalanceDeltaLibrary, toBalanceDelta} from "v4-core/types/BalanceDelta.sol";
import {Lock} from "v4-core/libraries/Lock.sol";
import {CurrencyDelta} from "v4-core/libraries/CurrencyDelta.sol";
import {NonzeroDeltaCount} from "v4-core/libraries/NonzeroDeltaCount.sol";
import {CurrencyReserves} from "v4-core/libraries/CurrencyReserves.sol";
import {Extsload} from "v4-core/Extsload.sol";
import {Exttload} from "v4-core/Exttload.sol";
import {CustomRevert} from "v4-core/libraries/CustomRevert.sol";

/// @dev Storage-identical local copy of v4 ProtocolFees. Withdrawal guards are delegated to the
/// manager so the inherited storage prefix and the StateLibrary pool slot remain unchanged.
abstract contract OmertaProtocolFeesV2 is IProtocolFees, Owned {
    using ProtocolFeeLibrary for uint24;
    using Pool for Pool.State;
    using CustomRevert for bytes4;

    mapping(Currency currency => uint256 amount) public protocolFeesAccrued;
    address public protocolFeeController;

    constructor(address initialOwner) Owned(initialOwner) {}

    function transferOwnership(address newOwner) public override {
        if (msg.sender != owner || newOwner == address(0) || newOwner == address(this)) {
            InvalidCaller.selector.revertWith();
        }
        owner = newOwner;
        emit OwnershipTransferred(msg.sender, newOwner);
    }

    function setProtocolFeeController(address controller) external onlyOwner {
        protocolFeeController = controller;
        emit ProtocolFeeControllerUpdated(controller);
    }

    function setProtocolFee(PoolKey memory key, uint24 newProtocolFee) external {
        _checkRestrictedOperator();
        _checkPoolKey(key);
        if (msg.sender != protocolFeeController) InvalidCaller.selector.revertWith();
        if (!newProtocolFee.isValidProtocolFee()) ProtocolFeeTooLarge.selector.revertWith(newProtocolFee);
        PoolId id = key.toId();
        _getPool(id).setProtocolFee(newProtocolFee);
        emit ProtocolFeeUpdated(id, newProtocolFee);
    }

    function collectProtocolFees(address recipient, Currency currency, uint256 amount)
        external
        returns (uint256 amountCollected)
    {
        _checkRestrictedOperator();
        _checkCurrency(currency);
        if (msg.sender != protocolFeeController) InvalidCaller.selector.revertWith();
        _beginWithdrawal(currency);
        amountCollected = (amount == 0) ? protocolFeesAccrued[currency] : amount;
        protocolFeesAccrued[currency] -= amountCollected;
        currency.transfer(recipient, amountCollected);
        _endWithdrawal();
    }

    function _getPool(PoolId id) internal view virtual returns (Pool.State storage);
    function _checkRestrictedOperator() internal view virtual;
    function _checkPoolKey(PoolKey memory key) internal view virtual;
    function _checkCurrency(Currency currency) internal view virtual;
    function _beginWithdrawal(Currency currency) internal virtual;
    function _endWithdrawal() internal virtual;

    function _updateProtocolFees(Currency currency, uint256 amount) internal {
        unchecked {
            protocolFeesAccrued[currency] += amount;
        }
    }
}

/// @title OMERTA restricted LP settlement manager
/// @notice Every raw ETH/OMR swap pays the immutable 3.5% base plus 0.5% staker reward allocation.
/// @dev Fork of the vendored v4 PoolManager. Core storage and settlement accounting are preserved;
/// restriction and revenue fields are appended after the pool mapping. This guarantee covers this
/// manager's swaps, not markets in independent receipts or third-party custody claims.
contract OmertaPoolManagerV2 is IPoolManager, OmertaProtocolFeesV2, NoDelegateCall, ERC6909Claims, Extsload, Exttload {
    using SafeCast for *;
    using Pool for *;
    using Hooks for IHooks;
    using CurrencyDelta for Currency;
    using LPFeeLibrary for uint24;
    using CurrencyReserves for Currency;
    using CustomRevert for bytes4;

    int24 private constant MAX_TICK_SPACING = TickMath.MAX_TICK_SPACING;

    int24 private constant MIN_TICK_SPACING = TickMath.MIN_TICK_SPACING;

    mapping(PoolId id => Pool.State) internal _pools;

    uint16 public constant TRADE_FEE_BPS = 400;
    uint16 public constant MAX_HOOK_FEE_BPS = 50;
    uint16 private constant BASE_FEE_BPS = 350;
    uint16 private constant REWARDS_BPS = 50;
    bytes32 public constant revenuePolicyId =
        keccak256("OMERTA_RESTRICTED_LP_REVENUE_V2_350_BASE_50_ETH_STAKERS_BOTH_DIRECTIONS");
    address public immutable omr;
    address public immutable developerRecipient;
    address public immutable rwaRecipient;
    address public immutable communityRecipient;
    address public immutable polRecipient;
    address public immutable rewardsRecipient;
    mapping(Currency currency => mapping(uint8 bucket => uint256 amount)) public owed;
    mapping(Currency currency => uint256 amount) public totalOwed;
    uint256 private _withdrawalGuard = 1;
    uint256 private constant OMR_NET_SLOT = 0x4f4d525f4e455401;
    uint256 private constant OMR_LIQ_SLOT = 0x4f4d525f4c495102;

    error InvalidRestrictedConfiguration();
    error RestrictedPolicyNotSealed();
    error RestrictedOperatorRequired();
    error RestrictedPoolNotAllowed();
    error RestrictedHookNotAllowed();
    error RestrictedCurrencyNotAllowed();
    error RestrictedSettlementNotAllowed();
    error ClaimsNotTransferable();
    error WithdrawalWhileUnlocked();
    error WithdrawalReentered();
    error InvalidRevenueBucket();
    error OnlyRevenueRecipient();

    event TradeRevenueAccrued(address indexed caller, PoolId indexed poolId, Currency indexed currency, uint256 amount);
    event TradeRevenueClaimed(
        Currency indexed currency, uint8 indexed bucket, address indexed recipient, uint256 amount
    );

    constructor(address omr_, address owner_, address[4] memory recipients_, address rewardsRecipient_) OmertaProtocolFeesV2(owner_) {
        if (omr_ == address(0) || omr_.code.length == 0 || owner_ == address(0)) {
            revert InvalidRestrictedConfiguration();
        }
        for (uint256 i; i < recipients_.length; ++i) {
            if (recipients_[i] == address(0) || recipients_[i] == address(this)) {
                revert InvalidRestrictedConfiguration();
            }
        }
        if (rewardsRecipient_ == address(0) || rewardsRecipient_ == address(this)) revert InvalidRestrictedConfiguration();
        omr = omr_;
        developerRecipient = recipients_[0];
        rwaRecipient = recipients_[1];
        communityRecipient = recipients_[2];
        polRecipient = recipients_[3];
        rewardsRecipient = rewardsRecipient_;
    }

    /// @inheritdoc IPoolManager
    function unlock(bytes calldata data) external override returns (bytes memory result) {
        _checkRestrictedOperator();
        if (Lock.isUnlocked()) AlreadyUnlocked.selector.revertWith();

        Lock.unlock();

        // the caller does everything in this callback, including paying what they owe via calls to settle
        result = IUnlockCallback(msg.sender).unlockCallback(data);

        if (NonzeroDeltaCount.read() != 0) CurrencyNotSettled.selector.revertWith();
        int256 netSettle;
        int256 liqNet;
        assembly ("memory-safe") {
            netSettle := tload(OMR_NET_SLOT)
            liqNet := tload(OMR_LIQ_SLOT)
            tstore(OMR_NET_SLOT, 0)
            tstore(OMR_LIQ_SLOT, 0)
        }
        unchecked {
            if (netSettle > (liqNet < 0 ? -liqNet : int256(0))) revert RestrictedSettlementNotAllowed();
        }
        Lock.lock();
    }

    /// @inheritdoc IPoolManager
    function initialize(PoolKey memory key, uint160 sqrtPriceX96)
        external
        returns (int24 tick)
    {
        _checkRestrictedOperator();
        if (IOmertaRestrictedOMRV2(omr).operatorRole(msg.sender) != IOmertaRestrictedOMRV2.OperatorRole.ProtocolCustody) {
            revert RestrictedOperatorRequired();
        }
        _checkPoolKey(key);
        // see TickBitmap.sol for overflow conditions that can arise from tick spacing being too large
        if (key.tickSpacing > MAX_TICK_SPACING) TickSpacingTooLarge.selector.revertWith(key.tickSpacing);
        if (key.tickSpacing < MIN_TICK_SPACING) TickSpacingTooSmall.selector.revertWith(key.tickSpacing);
        if (
            key.fee.isDynamicFee()
                || (key.hooks.hasPermission(Hooks.AFTER_SWAP_RETURNS_DELTA_FLAG)
                    && !key.hooks.hasPermission(Hooks.AFTER_SWAP_FLAG))
        ) Hooks.HookAddressNotValid.selector.revertWith(address(key.hooks));

        key.fee.validate();
        uint24 lpFee = key.fee;
        bool callHooks = msg.sender != address(key.hooks);

        if (callHooks && key.hooks.hasPermission(Hooks.BEFORE_INITIALIZE_FLAG)) {
            _callHook(key.hooks, abi.encodeCall(IHooks.beforeInitialize, (msg.sender, key, sqrtPriceX96)));
        }

        PoolId id = key.toId();

        tick = _pools[id].initialize(sqrtPriceX96, lpFee);

        emit Initialize(id, key.currency0, key.currency1, key.fee, key.tickSpacing, key.hooks, sqrtPriceX96, tick);

        if (callHooks && key.hooks.hasPermission(Hooks.AFTER_INITIALIZE_FLAG)) {
            _callHook(key.hooks, abi.encodeCall(IHooks.afterInitialize, (msg.sender, key, sqrtPriceX96, tick)));
        }
    }

    /// @inheritdoc IPoolManager
    function modifyLiquidity(PoolKey memory key, ModifyLiquidityParams memory params, bytes calldata hookData)
        external
        returns (BalanceDelta callerDelta, BalanceDelta feesAccrued)
    {
        _checkOperatorUnlocked();
        _checkPoolKey(key);
        PoolId id = key.toId();
        {
            Pool.State storage pool = _getPool(id);
            pool.checkPoolInitialized();

            BalanceDelta principalDelta;
            (principalDelta, feesAccrued) = pool.modifyLiquidity(
                Pool.ModifyLiquidityParams({
                    owner: msg.sender,
                    tickLower: params.tickLower,
                    tickUpper: params.tickUpper,
                    liquidityDelta: params.liquidityDelta.toInt128(),
                    tickSpacing: key.tickSpacing,
                    salt: params.salt
                })
            );

            // fee delta and principal delta are both accrued to the caller
            callerDelta = principalDelta + feesAccrued;
        }

        // event is emitted before the afterModifyLiquidity call to ensure events are always emitted in order
        emit ModifyLiquidity(id, msg.sender, params.tickLower, params.tickUpper, params.liquidityDelta, params.salt);

        if (msg.sender != address(key.hooks)) {
            bool adding = params.liquidityDelta > 0;
            if (key.hooks.hasPermission(adding ? Hooks.AFTER_ADD_LIQUIDITY_FLAG : Hooks.AFTER_REMOVE_LIQUIDITY_FLAG)) {
                _callHook(
                    key.hooks,
                    abi.encodeWithSelector(
                        adding ? IHooks.afterAddLiquidity.selector : IHooks.afterRemoveLiquidity.selector,
                        msg.sender,
                        key,
                        params,
                        callerDelta,
                        feesAccrued,
                        hookData
                    )
                );
            }
        }

        _accountPoolBalanceDelta(key, callerDelta, msg.sender);
        unchecked {
            _tadd(OMR_LIQ_SLOT, int256(callerDelta.amount1()));
        }
    }

    /// @inheritdoc IPoolManager
    function swap(PoolKey memory key, SwapParams memory params, bytes calldata hookData)
        external
        returns (BalanceDelta swapDelta)
    {
        _checkOperatorUnlocked();
        _checkPoolKey(key);
        if (params.amountSpecified == 0) SwapAmountCannotBeZero.selector.revertWith();
        (int256 poolAmountSpecified, uint256 feeBps) = _planPoolAmount(params);
        {
            PoolId id = key.toId();
            Pool.State storage pool = _getPool(id);
            pool.checkPoolInitialized();
            if (msg.sender != address(key.hooks) && key.hooks.hasPermission(Hooks.BEFORE_SWAP_FLAG)) {
                bytes memory res = _callHook(
                    key.hooks,
                    abi.encodeCall(IHooks.beforeSwap, (msg.sender, key, params, hookData))
                );
                if (res.length != 96) Hooks.InvalidHookResponse.selector.revertWith();
            }

            // execute swap, account protocol fees, and emit swap event
            // _swap is needed to avoid stack too deep error
            swapDelta = _swap(
                pool,
                id,
                Pool.SwapParams({
                    tickSpacing: key.tickSpacing,
                    zeroForOne: params.zeroForOne,
                    amountSpecified: poolAmountSpecified,
                    sqrtPriceLimitX96: params.sqrtPriceLimitX96,
                    lpFeeOverride: 0
                }),
                params.zeroForOne ? key.currency0 : key.currency1 // input token
            );
        }

        uint256 tradeFee = _accrueEthTradeRevenue(key.toId(), params, swapDelta, poolAmountSpecified, feeBps);
        BalanceDelta hookDelta;
        if (msg.sender != address(key.hooks) && key.hooks.hasPermission(Hooks.AFTER_SWAP_FLAG)) {
            bytes memory res = _callHook(
                key.hooks,
                abi.encodeCall(IHooks.afterSwap, (msg.sender, key, params, swapDelta, hookData))
            );
            int128 hookDeltaUnspecified;
            if (key.hooks.hasPermission(Hooks.AFTER_SWAP_RETURNS_DELTA_FLAG)) {
                if (res.length != 64) Hooks.InvalidHookResponse.selector.revertWith();
                int256 parsed;
                assembly ("memory-safe") {
                    parsed := mload(add(res, 0x40))
                }
                hookDeltaUnspecified = parsed.toInt128();
            }
            if (hookDeltaUnspecified != 0) {
                bool hookOn1 = params.amountSpecified < 0 == params.zeroForOne;
                unchecked {
                    int256 r = int256(hookOn1 ? swapDelta.amount1() : swapDelta.amount0());
                    if (
                        hookDeltaUnspecified < 0
                            || int256(hookDeltaUnspecified) > int256(uint256(r < 0 ? -r : r) * MAX_HOOK_FEE_BPS / 10_000)
                    ) {
                        revert RestrictedHookNotAllowed();
                    }
                }
                hookDelta = hookOn1
                    ? toBalanceDelta(0, hookDeltaUnspecified)
                    : toBalanceDelta(hookDeltaUnspecified, 0);
                swapDelta = swapDelta - hookDelta;
            }
        }

        if (hookDelta != BalanceDeltaLibrary.ZERO_DELTA) _accountPoolBalanceDelta(key, hookDelta, address(key.hooks));

        _accountPoolBalanceDelta(key, swapDelta, msg.sender);
        if (tradeFee != 0) {
            swapDelta = toBalanceDelta((int256(swapDelta.amount0()) - int256(tradeFee)).toInt128(), swapDelta.amount1());
        }
        unchecked {
            int256 omrIn = (swapDelta.amount1() < 0 ? -int256(swapDelta.amount1()) : int256(0))
                + (hookDelta.amount1() < 0 ? -int256(hookDelta.amount1()) : int256(0));
            if (omrIn != 0) _tadd(OMR_NET_SLOT, -omrIn);
        }
    }

    /// @notice Internal swap function to execute a swap, take protocol fees on input token, and emit the swap event
    function _swap(Pool.State storage pool, PoolId id, Pool.SwapParams memory params, Currency inputCurrency)
        internal
        returns (BalanceDelta)
    {
        (BalanceDelta delta, uint256 amountToProtocol, uint24 swapFee, Pool.SwapResult memory result) =
            pool.swap(params);

        // the fee is on the input currency
        if (amountToProtocol > 0) _updateProtocolFees(inputCurrency, amountToProtocol);

        // event is emitted before the afterSwap call to ensure events are always emitted in order
        emit Swap(
            id,
            msg.sender,
            delta.amount0(),
            delta.amount1(),
            result.sqrtPriceX96,
            result.liquidity,
            result.tick,
            swapFee
        );

        return delta;
    }

    /// @inheritdoc IPoolManager
    /// @dev Donations are disabled on the closed restricted settlement manager; reclaiming unused v4 surface
    /// preserves EIP-170 headroom while keeping operator-gate enforcement intact.
    function donate(PoolKey memory, uint256, uint256, bytes calldata)
        external
        view
        returns (BalanceDelta)
    {
        _checkOperatorUnlocked();
        revert RestrictedSettlementNotAllowed();
    }

    /// @inheritdoc IPoolManager
    function sync(Currency currency) external {
        _checkRestrictedOperator();
        _checkCurrency(currency);
        // address(0) is used for the native currency
        if (currency.isAddressZero()) {
            // The reserves balance is not used for native settling, so we only need to reset the currency.
            CurrencyReserves.resetCurrency();
        } else {
            uint256 balance = currency.balanceOfSelf();
            CurrencyReserves.syncCurrencyAndReserves(currency, balance);
        }
    }

    /// @inheritdoc IPoolManager
    function take(Currency currency, address to, uint256 amount) external {
        _checkOperatorUnlocked();
        _checkCurrency(currency);
        unchecked {
            // negation must be safe as amount is not negative
            _accountDelta(currency, -(amount.toInt128()), msg.sender);
            currency.transfer(to, amount);
        }
    }

    /// @inheritdoc IPoolManager
    function settle() external payable returns (uint256) {
        return _settle(msg.sender);
    }

    /// @inheritdoc IPoolManager
    function settleFor(address recipient) external payable returns (uint256) {
        return _settle(recipient);
    }

    /// @inheritdoc IPoolManager
    function clear(Currency currency, uint256 amount) external {
        _checkOperatorUnlocked();
        _checkCurrency(currency);
        int256 current = currency.getDelta(msg.sender);
        // Because input is `uint256`, only positive amounts can be cleared.
        int128 amountDelta = amount.toInt128();
        if (amountDelta != current) MustClearExactPositiveDelta.selector.revertWith();
        // negation must be safe as amountDelta is positive
        unchecked {
            _accountDelta(currency, -(amountDelta), msg.sender);
        }
    }

    /// @inheritdoc IPoolManager
    function mint(address to, uint256 id, uint256 amount) external {
        _checkOperatorUnlocked();
        unchecked {
            Currency currency = CurrencyLibrary.fromId(id);
            _checkCurrency(currency);
            if (!currency.isAddressZero() && _omrView1(IOmertaRestrictedOMRV2.isRecipient.selector, to) != 1) {
                RestrictedSettlementNotAllowed.selector.revertWith();
            }
            // negation must be safe as amount is not negative
            _accountDelta(currency, -(amount.toInt128()), msg.sender);
            _mint(to, currency.toId(), amount);
        }
    }

    /// @inheritdoc IPoolManager
    function burn(address from, uint256 id, uint256 amount) external {
        _checkOperatorUnlocked();
        Currency currency = CurrencyLibrary.fromId(id);
        _checkCurrency(currency);
        if (!currency.isAddressZero() && amount != 0) _tadd(OMR_NET_SLOT, int256(amount));
        _accountDelta(currency, amount.toInt128(), msg.sender);
        _burnFrom(from, currency.toId(), amount);
    }

    /// @inheritdoc IPoolManager
    /// @dev Market V2 uses fixed LP fees; dynamic LP fee updates are disabled.
    function updateDynamicLPFee(PoolKey memory, uint24) external view {
        _checkRestrictedOperator();
        UnauthorizedDynamicLPFeeUpdate.selector.revertWith();
    }

    // if settling native, integrators should still call `sync` first to avoid DoS attack vectors
    function _settle(address recipient) internal returns (uint256 paid) {
        _checkOperatorUnlocked();
        Currency currency = CurrencyReserves.getSyncedCurrency();
        _checkCurrency(currency);

        // if not previously synced, or the syncedCurrency slot has been reset, expects native currency to be settled
        if (currency.isAddressZero()) {
            paid = msg.value;
        } else {
            if (msg.value > 0) NonzeroNativeValue.selector.revertWith();
            // Reserves are guaranteed to be set because currency and reserves are always set together
            uint256 reservesBefore = CurrencyReserves.getSyncedReserves();
            uint256 reservesNow = currency.balanceOfSelf();
            paid = reservesNow - reservesBefore;
            CurrencyReserves.resetCurrency();
            if (paid != 0) _tadd(OMR_NET_SLOT, int256(paid));
        }

        _accountDelta(currency, paid.toInt128(), recipient);
    }

    /// @notice Adds a balance delta in a currency for a target address
    function _accountDelta(Currency currency, int128 delta, address target) internal {
        if (delta == 0) return;

        (int256 previous, int256 next) = currency.applyDelta(target, delta);

        if (next == 0) {
            NonzeroDeltaCount.decrement();
        } else if (previous == 0) {
            NonzeroDeltaCount.increment();
        }
    }

    /// @notice Accounts the deltas of 2 currencies to a target address
    function _accountPoolBalanceDelta(PoolKey memory key, BalanceDelta delta, address target) internal {
        _accountDelta(key.currency0, delta.amount0(), target);
        _accountDelta(key.currency1, delta.amount1(), target);
    }

    /// @notice Implementation of the _getPool function defined in ProtocolFees
    function _getPool(PoolId id) internal view override returns (Pool.State storage) {
        return _pools[id];
    }

    /// @dev Claims can settle approved operators' swaps but cannot become a freely transferable
    /// substitute asset on an unapproved LP. Standard claim approval/burn authorization is retained.
    function transfer(address, uint256, uint256) public pure override(ERC6909, IERC6909Claims) returns (bool) {
        revert ClaimsNotTransferable();
    }

    function transferFrom(address, address, uint256, uint256)
        public
        pure
        override(ERC6909, IERC6909Claims)
        returns (bool)
    {
        revert ClaimsNotTransferable();
    }

    /// @notice Anyone may forward a funded bucket to its immutable recipient while locked.
    function sweep(Currency currency, uint8 bucket) external returns (uint256 amount) {
        _checkRestrictedPolicy();
        return _claimRevenue(currency, bucket, _recipient(bucket));
    }

    /// @notice A fixed recipient may direct only its own bucket to a chosen receiving address.
    function claim(Currency currency, uint8 bucket, address to) external returns (uint256 amount) {
        _checkRestrictedPolicy();
        if (msg.sender != _recipient(bucket)) revert OnlyRevenueRecipient();
        if (to == address(0) || to == address(this)) revert InvalidRestrictedConfiguration();
        return _claimRevenue(currency, bucket, to);
    }

    function _claimRevenue(Currency currency, uint8 bucket, address to) private returns (uint256 amount) {
        _checkCurrency(currency);
        _beginWithdrawal(currency);
        amount = owed[currency][bucket];
        owed[currency][bucket] = 0;
        totalOwed[currency] -= amount;
        if (amount != 0) currency.transfer(to, amount);
        emit TradeRevenueClaimed(currency, bucket, to, amount);
        _endWithdrawal();
    }

    function _omrView0(bytes4 sel) private view returns (uint256 v) {
        address token = omr;
        assembly ("memory-safe") {
            mstore(0, sel)
            if staticcall(gas(), token, 0, 4, 0, 32) {
                if eq(returndatasize(), 32) { v := mload(0) }
            }
        }
    }

    function _omrView1(bytes4 sel, address arg) private view returns (uint256 v) {
        address token = omr;
        assembly ("memory-safe") {
            mstore(0, sel)
            mstore(4, and(arg, 0xffffffffffffffffffffffffffffffffffffffff))
            if staticcall(gas(), token, 0, 36, 0, 32) {
                if eq(returndatasize(), 32) { v := mload(0) }
            }
        }
    }

    function _tradeFeeBps() private view returns (uint16 feeBps) {
        feeBps = TRADE_FEE_BPS;
        uint256 v = _omrView0(bytes4(keccak256("currentTradeFeeBps()")));
        if (v >= 50 && v <= 400) feeBps = uint16(v);
    }

    function _planPoolAmount(SwapParams memory params) private view returns (int256 poolAmt, uint256 feeBps) {
        feeBps = _tradeFeeBps();
        if (!params.zeroForOne || params.amountSpecified >= 0) return (params.amountSpecified, feeBps);
        unchecked {
            uint256 gross = uint256(-params.amountSpecified);
            if (gross > type(uint128).max) return (params.amountSpecified, feeBps);
            uint256 u = gross * feeBps;
            return (-int256(gross - u * 7 / 80_000 - u / 80_000), feeBps);
        }
    }

    function _accrueEthTradeRevenue(
        PoolId id,
        SwapParams memory params,
        BalanceDelta rawDelta,
        int256 poolAmountSpecified,
        uint256 feeBps
    ) private returns (uint256 fee) {
        uint256 base;
        uint256 rewards;
        unchecked {
            int256 raw = int256(rawDelta.amount0());
            uint256 magnitude = uint256(raw < 0 ? -raw : raw);
            uint256 gross = magnitude;
            if (params.zeroForOne && magnitude != 0) {
                if (params.amountSpecified < 0) {
                    uint256 plannedGross = uint256(-params.amountSpecified);
                    gross = magnitude == uint256(-poolAmountSpecified)
                        ? plannedGross
                        : magnitude * 10_000 / (10_000 - feeBps);
                    if (gross > plannedGross) gross = plannedGross;
                } else {
                    uint256 denom = 10_000 - feeBps;
                    gross = (magnitude * 10_000 + denom - 1) / denom;
                }
            }
            uint256 u = gross * feeBps;
            base = u * 7 / 80_000;
            rewards = u / 80_000;
            fee = base + rewards;
            if (fee == 0) return 0;
        }
        Currency eth = Currency.wrap(address(0));
        uint256 developer;
        uint256 rwa;
        uint256 community;
        uint256 pol;
        unchecked {
            developer = base * 127 / BASE_FEE_BPS;
            rwa = base * 51 / BASE_FEE_BPS;
            community = base * 76 / BASE_FEE_BPS;
            pol = base - developer - rwa - community;
        }
        {
            mapping(uint8 bucket => uint256 amount) storage bucketOwed = owed[eth];
            bucketOwed[0] += developer;
            bucketOwed[1] += rwa;
            bucketOwed[2] += community;
            bucketOwed[3] += pol;
            bucketOwed[4] += rewards;
        }
        totalOwed[eth] += fee;
        _accountDelta(eth, -(int256(fee).toInt128()), msg.sender);
        emit TradeRevenueAccrued(msg.sender, id, eth, fee);
    }

    function _recipient(uint8 bucket) private view returns (address) {
        if (bucket == 0) return developerRecipient;
        if (bucket == 1) return rwaRecipient;
        if (bucket == 2) return communityRecipient;
        if (bucket == 3) return polRecipient;
        if (bucket == 4) return rewardsRecipient;
        revert InvalidRevenueBucket();
    }

    function _isOperator(address account) private view returns (bool) {
        return _omrView1(IOmertaRestrictedOMRV2.isOperator.selector, account) == 1;
    }

    function _checkRestrictedPolicy() private view {
        if (
            _omrView0(IOmertaRestrictedOMRV2.policySealed.selector) != 1
                || _omrView0(IOmertaRestrictedOMRV2.settlementManager.selector) != uint256(uint160(address(this)))
                || !_isOperator(address(this))
        ) {
            revert RestrictedPolicyNotSealed();
        }
    }

    function _checkRestrictedOperator() internal view override noDelegateCall {
        _checkRestrictedPolicy();
        if (_withdrawalGuard != 1) revert WithdrawalReentered();
        if (!_isOperator(msg.sender)) revert RestrictedOperatorRequired();
    }

    uint160 private constant FORBIDDEN_HOOK_FLAGS = Hooks.BEFORE_SWAP_RETURNS_DELTA_FLAG
        | Hooks.BEFORE_ADD_LIQUIDITY_FLAG
        | Hooks.BEFORE_REMOVE_LIQUIDITY_FLAG
        | Hooks.AFTER_ADD_LIQUIDITY_RETURNS_DELTA_FLAG
        | Hooks.AFTER_REMOVE_LIQUIDITY_RETURNS_DELTA_FLAG
        | Hooks.BEFORE_DONATE_FLAG
        | Hooks.AFTER_DONATE_FLAG;

    function _checkPoolKey(PoolKey memory key) internal view override {
        if (!key.currency0.isAddressZero() || Currency.unwrap(key.currency1) != omr) {
            revert RestrictedPoolNotAllowed();
        }
        address hook = address(key.hooks);
        if (hook == address(0)) return;
        if (!_isOperator(hook) || (uint160(hook) & FORBIDDEN_HOOK_FLAGS) != 0) {
            revert RestrictedHookNotAllowed();
        }
        bool ok;
        uint256 pm;
        assembly ("memory-safe") {
            mstore(0, shl(224, 0xdc4c90d3)) // bytes4(keccak256("poolManager()"))
            ok := staticcall(gas(), hook, 0, 4, 0, 32)
            pm := mload(0)
            if iszero(eq(returndatasize(), 32)) { ok := 0 }
        }
        if (!ok || pm != uint256(uint160(address(this)))) {
            revert RestrictedHookNotAllowed();
        }
    }

    function _checkCurrency(Currency currency) internal view override {
        if (!currency.isAddressZero() && Currency.unwrap(currency) != omr) revert RestrictedCurrencyNotAllowed();
    }

    function _beginWithdrawal(Currency currency) internal override {
        if (Lock.isUnlocked()) revert WithdrawalWhileUnlocked();
        if (_withdrawalGuard != 1) revert WithdrawalReentered();
        if (!currency.isAddressZero() && CurrencyReserves.getSyncedCurrency() == currency) {
            ProtocolFeeCurrencySynced.selector.revertWith();
        }
        _withdrawalGuard = 2;
    }

    function _endWithdrawal() internal override {
        _withdrawalGuard = 1;
    }

    function _checkOperatorUnlocked() private view {
        _checkRestrictedOperator();
        if (!Lock.isUnlocked()) ManagerLocked.selector.revertWith();
    }

    function _callHook(IHooks self, bytes memory data) private returns (bytes memory) {
        return self.callHook(data);
    }

    function _tadd(uint256 slot, int256 d) private {
        assembly ("memory-safe") {
            tstore(slot, add(tload(slot), d))
        }
    }
}
