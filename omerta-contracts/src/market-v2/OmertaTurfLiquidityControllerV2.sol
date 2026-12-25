// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IPoolManager} from "v4-core/interfaces/IPoolManager.sol";
import {IUnlockCallback} from "v4-core/interfaces/callback/IUnlockCallback.sol";
import {PoolKey} from "v4-core/types/PoolKey.sol";
import {PoolIdLibrary} from "v4-core/types/PoolId.sol";
import {Currency} from "v4-core/types/Currency.sol";
import {BalanceDelta} from "v4-core/types/BalanceDelta.sol";
import {ModifyLiquidityParams} from "v4-core/types/PoolOperation.sol";
import {OmertaTurfV2} from "./OmertaTurfV2.sol";

/// @notice Consolidated multi-slab seasonal Turf LP controller and fee forwarder.
/// @dev Replaces deploying one StabilityController + one TurfFeeBridge per slab each season.
///      Holds LP principal strictly inside this single ProtocolCustody contract across unlimited seasons
///      (up to 64 slabs per season) and forwards strictly earned LP fees to OmertaTurfV2.
contract OmertaTurfLiquidityControllerV2 is ReentrancyGuard, IUnlockCallback {
    using SafeERC20 for IERC20;
    using PoolIdLibrary for PoolKey;

    enum Op {
        Add,
        Collect,
        Exit
    }

    struct Slab {
        int24 lowerTick;
        int24 upperTick;
        uint128 liquidity;
        uint64 seasonEnd;
        uint64 nonce;
        bool closed;
    }

    struct CallbackPayload {
        Op op;
        int24 lowerTick;
        int24 upperTick;
        uint128 liquidity;
        bytes32 salt;
        uint256 maxNative;
        uint256 maxOmr;
    }

    uint128 public constant MIN_SLAB_LIQUIDITY = 1e12;

    address public immutable safe;
    IPoolManager public immutable manager;
    IERC20 public immutable omr;
    OmertaTurfV2 public immutable registry;
    address public keeper;
    bool public paused;
    PoolKey private _key;

    uint256 public idleNative;
    uint256 public idleOmr;
    mapping(uint64 => mapping(uint32 => Slab)) public slabs;

    bytes32 private _pendingCallbackHash;
    bool private _callbackPending;

    error Unauthorized();
    error InvalidConfiguration();
    error Paused();
    error SlabActive();
    error NoSlab();
    error BudgetExceeded();
    error InvalidAccounting();
    error UnauthorizedCallback();
    error NativeTransferFailed();
    error NotExpired();

    event KeeperSet(address indexed keeper);
    event PauseChanged(bool paused);
    event Funded(address indexed sender, uint256 nativeAmount, uint256 omrAmount);
    event Retired(uint256 nativeAmount, uint256 omrAmount);
    event SurplusRecovered(address indexed recipient, uint256 nativeAmount, uint256 omrAmount);
    event SlabDeployed(uint64 indexed seasonId, uint32 indexed turfId, int24 lowerTick, int24 upperTick, uint128 liquidity);
    event SlabFeesForwarded(uint64 indexed seasonId, uint32 indexed turfId, uint256 nativeFees, uint256 omrFees);
    event SlabExpired(uint64 indexed seasonId, uint32 indexed turfId, uint256 nativePrincipal, uint256 omrPrincipal);
    event SlabEmergencyExited(uint64 indexed seasonId, uint32 indexed turfId, uint256 nativePrincipal, uint256 omrPrincipal);

    constructor(address safe_, address keeper_, IPoolManager manager_, PoolKey memory key_, OmertaTurfV2 registry_) {
        if (
            safe_ == address(0) || keeper_ == address(0) || keeper_ == safe_ || address(manager_).code.length == 0
                || address(registry_).code.length == 0 || registry_.owner() != safe_
                || !key_.currency0.isAddressZero() || Currency.unwrap(key_.currency1) != address(registry_.omr())
                || key_.tickSpacing != registry_.tickSpacing()
        ) revert InvalidConfiguration();
        safe = safe_;
        keeper = keeper_;
        manager = manager_;
        omr = registry_.omr();
        registry = registry_;
        _key = key_;
    }

    function poolKey() external view returns (PoolKey memory) {
        return _key;
    }

    modifier onlySafe() {
        if (msg.sender != safe) revert Unauthorized();
        _;
    }

    modifier onlyExecutor() {
        if (msg.sender != safe && msg.sender != keeper) revert Unauthorized();
        _;
    }

    function setKeeper(address next) external onlySafe {
        if (next == address(0) || next == safe) revert InvalidConfiguration();
        keeper = next;
        emit KeeperSet(next);
    }

    function setPaused(bool next) external onlySafe {
        paused = next;
        emit PauseChanged(next);
    }

    /// @notice Deposit principal ETH/OMR for seasonal Turf LP deployment.
    function fund(uint256 omrAmount) external payable nonReentrant {
        if (msg.value == 0 && omrAmount == 0) revert InvalidConfiguration();
        if (omrAmount != 0) {
            uint256 beforeBal = omr.balanceOf(address(this));
            omr.safeTransferFrom(msg.sender, address(this), omrAmount);
            if (omr.balanceOf(address(this)) - beforeBal != omrAmount) revert InvalidAccounting();
        }
        idleNative += msg.value;
        idleOmr += omrAmount;
        emit Funded(msg.sender, msg.value, omrAmount);
    }

    /// @notice Safe-only retirement of idle principal back to Governance Safe.
    function retireIdle(uint256 nativeAmount, uint256 omrAmount) external onlySafe nonReentrant {
        if (nativeAmount > idleNative || omrAmount > idleOmr) revert BudgetExceeded();
        idleNative -= nativeAmount;
        idleOmr -= omrAmount;
        if (omrAmount != 0) omr.safeTransfer(safe, omrAmount);
        if (nativeAmount != 0) {
            (bool ok,) = payable(safe).call{value: nativeAmount}("");
            if (!ok) revert NativeTransferFailed();
        }
        emit Retired(nativeAmount, omrAmount);
    }

    /// @notice Safe-only recovery of unaccounted forced ETH or unsolicited direct OMR transfers.
    function recoverSurplus() external onlySafe nonReentrant {
        uint256 excessNative = address(this).balance > idleNative ? address(this).balance - idleNative : 0;
        uint256 omrBal = omr.balanceOf(address(this));
        uint256 excessOmr = omrBal > idleOmr ? omrBal - idleOmr : 0;
        if (excessNative == 0 && excessOmr == 0) revert BudgetExceeded();
        if (excessOmr != 0) omr.safeTransfer(safe, excessOmr);
        if (excessNative != 0) {
            (bool ok,) = payable(safe).call{value: excessNative}("");
            if (!ok) revert NativeTransferFailed();
        }
        emit SurplusRecovered(safe, excessNative, excessOmr);
    }

    /// @notice Deploy protocol LP onto one registered seasonal Turf slab during the active season window.
    function deploySlab(uint64 seasonId, uint32 turfId, uint128 liquidity, uint256 maxNative, uint256 maxOmr)
        external
        onlyExecutor
        nonReentrant
    {
        if (paused) revert Paused();
        if (liquidity < MIN_SLAB_LIQUIDITY || maxNative > idleNative || maxOmr > idleOmr) revert BudgetExceeded();
        if (registry.laneSource(seasonId, turfId) != address(this)) revert InvalidConfiguration();
        (uint64 startsAt, uint64 endsAt, uint32 turfCount) = registry.seasons(seasonId);
        if (startsAt == 0 || turfId >= turfCount || block.timestamp < startsAt || block.timestamp >= endsAt) {
            revert InvalidConfiguration();
        }

        Slab storage s = slabs[seasonId][turfId];
        if (s.liquidity != 0 || s.closed) revert SlabActive();
        OmertaTurfV2.Turf memory t = registry.turf(seasonId, turfId);
        uint64 nextNonce = s.nonce + 1;
        bytes32 salt = _salt(seasonId, turfId, nextNonce);

        (BalanceDelta callerDelta, BalanceDelta feesAccrued) = _modify(
            CallbackPayload(Op.Add, t.lowerTick, t.upperTick, liquidity, salt, maxNative, maxOmr)
        );
        BalanceDelta principalDelta = callerDelta - feesAccrued;
        if (principalDelta.amount0() > 0 || principalDelta.amount1() > 0) revert InvalidAccounting();
        uint256 spentNative = uint256(-int256(principalDelta.amount0()));
        uint256 spentOmr = uint256(-int256(principalDelta.amount1()));
        if (spentNative > maxNative || spentOmr > maxOmr) revert BudgetExceeded();
        idleNative -= spentNative;
        idleOmr -= spentOmr;

        s.lowerTick = t.lowerTick;
        s.upperTick = t.upperTick;
        s.liquidity = liquidity;
        s.seasonEnd = endsAt;
        s.nonce = nextNonce;
        emit SlabDeployed(seasonId, turfId, t.lowerTick, t.upperTick, liquidity);
    }

    /// @notice Permissionlessly collect earned LP fees (or expire an ended slab) and forward fees to OmertaTurfV2.
    function checkpointSlab(uint64 seasonId, uint32 turfId) external nonReentrant {
        _checkpointSlab(seasonId, turfId);
    }

    /// @notice Safe-only emergency exit of an active slab (e.g., compromised keeper griefing) back to idle custody.
    ///         Forwards any accrued LP fees to OmertaTurfV2 and leaves the slab eligible for clean Safe redeployment.
    function emergencyExitSlab(uint64 seasonId, uint32 turfId) external onlySafe nonReentrant {
        Slab storage s = slabs[seasonId][turfId];
        if (s.closed || s.liquidity == 0) revert NoSlab();
        bytes32 salt = _salt(seasonId, turfId, s.nonce);
        uint128 liq = s.liquidity;
        s.liquidity = 0;
        (BalanceDelta callerDelta, BalanceDelta feesAccrued) =
            _modify(CallbackPayload(Op.Exit, s.lowerTick, s.upperTick, liq, salt, 0, 0));
        if (feesAccrued.amount0() < 0 || feesAccrued.amount1() < 0) revert InvalidAccounting();
        uint256 nativeFees = uint256(int256(feesAccrued.amount0()));
        uint256 omrFees = uint256(int256(feesAccrued.amount1()));
        BalanceDelta principalDelta = callerDelta - feesAccrued;
        if (principalDelta.amount0() < 0 || principalDelta.amount1() < 0) revert InvalidAccounting();
        uint256 returnedNative = uint256(int256(principalDelta.amount0()));
        uint256 returnedOmr = uint256(int256(principalDelta.amount1()));
        idleNative += returnedNative;
        idleOmr += returnedOmr;
        emit SlabEmergencyExited(seasonId, turfId, returnedNative, returnedOmr);
        if (nativeFees != 0 || omrFees != 0) {
            if (omrFees != 0) omr.forceApprove(address(registry), omrFees);
            registry.depositFees{value: nativeFees}(seasonId, turfId, omrFees);
            if (omrFees != 0) omr.forceApprove(address(registry), 0);
            emit SlabFeesForwarded(seasonId, turfId, nativeFees, omrFees);
        }
    }

    /// @notice Expire and close a slab after its season ends, returning LP principal to idle accounting.
    function closeSlab(uint64 seasonId, uint32 turfId) external nonReentrant {
        (, uint64 endsAt,) = registry.seasons(seasonId);
        if (endsAt == 0 || block.timestamp < endsAt) revert NotExpired();
        _checkpointSlab(seasonId, turfId);
        slabs[seasonId][turfId].closed = true;
    }

    function _checkpointSlab(uint64 seasonId, uint32 turfId) private {
        Slab storage s = slabs[seasonId][turfId];
        if (s.closed || s.liquidity == 0) return;
        bool expired = block.timestamp >= s.seasonEnd;
        bytes32 salt = _salt(seasonId, turfId, s.nonce);
        uint128 liq = s.liquidity;
        if (expired) s.liquidity = 0;

        (BalanceDelta callerDelta, BalanceDelta feesAccrued) = _modify(
            CallbackPayload(expired ? Op.Exit : Op.Collect, s.lowerTick, s.upperTick, expired ? liq : 0, salt, 0, 0)
        );
        if (feesAccrued.amount0() < 0 || feesAccrued.amount1() < 0) revert InvalidAccounting();
        uint256 nativeFees = uint256(int256(feesAccrued.amount0()));
        uint256 omrFees = uint256(int256(feesAccrued.amount1()));
        if (expired) {
            BalanceDelta principalDelta = callerDelta - feesAccrued;
            if (principalDelta.amount0() < 0 || principalDelta.amount1() < 0) revert InvalidAccounting();
            uint256 returnedNative = uint256(int256(principalDelta.amount0()));
            uint256 returnedOmr = uint256(int256(principalDelta.amount1()));
            idleNative += returnedNative;
            idleOmr += returnedOmr;
            emit SlabExpired(seasonId, turfId, returnedNative, returnedOmr);
        }
        if (nativeFees != 0 || omrFees != 0) {
            if (omrFees != 0) omr.forceApprove(address(registry), omrFees);
            registry.depositFees{value: nativeFees}(seasonId, turfId, omrFees);
            if (omrFees != 0) omr.forceApprove(address(registry), 0);
            emit SlabFeesForwarded(seasonId, turfId, nativeFees, omrFees);
        }
    }

    function _modify(CallbackPayload memory payload) private returns (BalanceDelta callerDelta, BalanceDelta feesAccrued) {
        bytes memory data = abi.encode(payload);
        _pendingCallbackHash = keccak256(data);
        _callbackPending = true;
        bytes memory res = manager.unlock(data);
        if (_callbackPending) revert UnauthorizedCallback();
        _pendingCallbackHash = bytes32(0);
        return abi.decode(res, (BalanceDelta, BalanceDelta));
    }

    function unlockCallback(bytes calldata data) external override returns (bytes memory) {
        if (msg.sender != address(manager) || !_callbackPending || keccak256(data) != _pendingCallbackHash) {
            revert UnauthorizedCallback();
        }
        _callbackPending = false;
        CallbackPayload memory p = abi.decode(data, (CallbackPayload));
        int256 liqDelta = p.op == Op.Add ? int256(uint256(p.liquidity)) : (p.op == Op.Exit ? -int256(uint256(p.liquidity)) : int256(0));
        (BalanceDelta callerDelta, BalanceDelta feesAccrued) = manager.modifyLiquidity(
            _key, ModifyLiquidityParams(p.lowerTick, p.upperTick, liqDelta, p.salt), ""
        );
        int128 d0 = callerDelta.amount0();
        int128 d1 = callerDelta.amount1();
        if (d0 < 0) {
            uint256 pay0 = uint256(-int256(d0));
            if (pay0 > p.maxNative) revert BudgetExceeded();
            manager.sync(_key.currency0);
            if (manager.settle{value: pay0}() != pay0) revert InvalidAccounting();
        }
        if (d1 < 0) {
            uint256 pay1 = uint256(-int256(d1));
            if (pay1 > p.maxOmr) revert BudgetExceeded();
            manager.sync(_key.currency1);
            omr.safeTransfer(address(manager), pay1);
            if (manager.settle() != pay1) revert InvalidAccounting();
        }
        if (d0 > 0) manager.take(_key.currency0, address(this), uint256(int256(d0)));
        if (d1 > 0) manager.take(_key.currency1, address(this), uint256(int256(d1)));
        return abi.encode(callerDelta, feesAccrued);
    }

    function _salt(uint64 seasonId, uint32 turfId, uint64 nonce) private pure returns (bytes32) {
        return keccak256(abi.encode("OMERTA_TURF_SLAB_V2", seasonId, turfId, nonce));
    }

    receive() external payable {
        if (msg.sender != address(manager)) revert Unauthorized();
    }
}
