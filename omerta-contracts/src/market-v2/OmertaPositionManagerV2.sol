// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolIdLibrary} from "@uniswap/v4-core/src/types/PoolId.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {IAllowanceTransfer} from "permit2/src/interfaces/IAllowanceTransfer.sol";
import {PositionManager} from "../../lib/v4-periphery/src/PositionManager.sol";
import {IPositionDescriptor} from "../../lib/v4-periphery/src/interfaces/IPositionDescriptor.sol";
import {IWETH9} from "../../lib/v4-periphery/src/interfaces/external/IWETH9.sol";
import {Actions} from "../../lib/v4-periphery/src/libraries/Actions.sol";
import {CalldataDecoder} from "../../lib/v4-periphery/src/libraries/CalldataDecoder.sol";
import {PositionInfo} from "../../lib/v4-periphery/src/libraries/PositionInfoLibrary.sol";
import {IOmertaRestrictedOMRV2} from "./IOmertaRestrictedOMRV2.sol";

interface IRestrictedPositionTokenV2 is IOmertaRestrictedOMRV2 {
    function genesisTreasury() external view returns (address);
}

/// @notice Restricted Uniswap v4 PositionManager for Market V2 OMR pools.
/// @dev Prevents using LP position mint/burn/transfer flows as a zero-fee P2P OMR transfer rail
///      or single-sided out-of-range swap bypass while preserving full functionality for protocol
///      custody modules (AuctionCoordinator, CommitmentVault, StabilityController) and genuine
///      two-sided active LPs.
contract OmertaPositionManagerV2 is PositionManager {
    using StateLibrary for IPoolManager;
    using PoolIdLibrary for PoolKey;
    using CalldataDecoder for bytes;

    uint24 public constant MIN_SIDE_TICKS = 240;
    uint24 public constant MAX_ASYMMETRY_RATIO = 3;
    uint64 public constant MIN_LP_HOLD_SECONDS = 60;

    IOmertaRestrictedOMRV2 public immutable omr;
    address public immutable genesisTreasury;
    mapping(uint256 tokenId => uint64 blockNumber) public mintedAtBlock;
    mapping(uint256 tokenId => uint64 timestamp) public mintedAtTime;

    error InvalidRestrictedConfiguration();
    error RestrictedRecipient();
    error RestrictedPositionOwner();
    error RestrictedTransfer();
    error SameBlockLiquidityExit();
    error SingleSidedPositionDisallowed();

    constructor(
        IPoolManager _poolManager,
        IAllowanceTransfer _permit2,
        uint256 _unsubscribeGasLimit,
        IPositionDescriptor _tokenDescriptor,
        IWETH9 _weth9,
        IOmertaRestrictedOMRV2 _omr
    ) PositionManager(_poolManager, _permit2, _unsubscribeGasLimit, _tokenDescriptor, _weth9) {
        if (address(_poolManager).code.length == 0 || address(_omr).code.length == 0) {
            revert InvalidRestrictedConfiguration();
        }
        (bool okOmr, bytes memory omrData) = address(_poolManager).staticcall(abi.encodeWithSignature("omr()"));
        if (okOmr && omrData.length == 32 && abi.decode(omrData, (address)) != address(_omr)) {
            revert InvalidRestrictedConfiguration();
        }
        address treasury = IRestrictedPositionTokenV2(address(_omr)).genesisTreasury();
        if (treasury == address(0)) revert InvalidRestrictedConfiguration();
        omr = _omr;
        genesisTreasury = treasury;
    }

    function currentBlock() external view returns (uint64) {
        return _blockNumber();
    }

    /// @dev User-to-user LP NFT transfers are blocked to prevent shadow OTC trading of OMR balances.
    ///      Protocol custody transfers (e.g., CommitmentVault deposit/withdraw, genesis Safe) remain permitted.
    function transferFrom(address from, address to, uint256 id) public override {
        if (!_isPrivileged(from) && !_isPrivileged(to)) revert RestrictedTransfer();
        super.transferFrom(from, to, id);
    }

    function _handleAction(uint256 action, bytes calldata params) internal override {
        address caller = msgSender();
        bool privileged = _isPrivileged(caller);

        if (action == Actions.MINT_POSITION) {
            (PoolKey calldata poolKey, int24 tickLower, int24 tickUpper,,,, address owner,) = params.decodeMintParams();
            _onMint(poolKey, tickLower, tickUpper, owner, caller, privileged);
        } else if (action == Actions.MINT_POSITION_FROM_DELTAS) {
            (PoolKey calldata poolKey, int24 tickLower, int24 tickUpper,,, address owner,) =
                params.decodeMintFromDeltasParams();
            _onMint(poolKey, tickLower, tickUpper, owner, caller, privileged);
        } else if (action == Actions.INCREASE_LIQUIDITY) {
            (uint256 tokenId,,,,) = params.decodeModifyLiquidityParams();
            _onIncrease(tokenId, caller, privileged);
        } else if (action == Actions.INCREASE_LIQUIDITY_FROM_DELTAS) {
            (uint256 tokenId,,,) = params.decodeIncreaseLiquidityFromDeltasParams();
            _onIncrease(tokenId, caller, privileged);
        } else if (action == Actions.DECREASE_LIQUIDITY) {
            (uint256 tokenId,,,,) = params.decodeModifyLiquidityParams();
            if (!privileged) _requireExitEligible(tokenId, caller);
        } else if (action == Actions.BURN_POSITION) {
            (uint256 tokenId,,,) = params.decodeBurnParams();
            if (!privileged) _requireExitEligible(tokenId, caller);
        } else if (!privileged) {
            if (action == Actions.SETTLE) {
                (Currency currency,, bool payerIsUser) = params.decodeCurrencyUint256AndBool();
                if (Currency.unwrap(currency) == address(omr) && !payerIsUser) revert RestrictedRecipient();
            } else if (action == Actions.TAKE) {
                (Currency currency, address recipient,) = params.decodeCurrencyAddressAndUint256();
                _checkOmrRecipient(currency, recipient, caller);
            } else if (action == Actions.TAKE_PAIR) {
                (Currency currency0, Currency currency1, address recipient) = params.decodeCurrencyPairAndAddress();
                _checkOmrRecipient(currency0, recipient, caller);
                _checkOmrRecipient(currency1, recipient, caller);
            } else if (action == Actions.SWEEP) {
                (Currency currency, address to) = params.decodeCurrencyAndAddress();
                _checkOmrRecipient(currency, to, caller);
            }
        }

        super._handleAction(action, params);
    }

    function _onMint(
        PoolKey calldata poolKey,
        int24 tickLower,
        int24 tickUpper,
        address owner,
        address caller,
        bool privileged
    ) private {
        if (!privileged) {
            if (_mapRecipient(owner) != caller) revert RestrictedRecipient();
            _requireEligibleLp(caller);
            _requireTwoSidedIfOmr(poolKey, tickLower, tickUpper);
        }
        uint256 id = nextTokenId;
        mintedAtBlock[id] = _blockNumber();
        mintedAtTime[id] = uint64(block.timestamp);
    }

    function _onIncrease(uint256 tokenId, address caller, bool privileged) private {
        if (!privileged) _requireIncreaseEligible(tokenId, caller);
        mintedAtBlock[tokenId] = _blockNumber();
        mintedAtTime[tokenId] = uint64(block.timestamp);
    }

    function _checkOmrRecipient(Currency currency, address recipient, address caller) private view {
        if (Currency.unwrap(currency) == address(omr) && _mapRecipient(recipient) != caller) {
            revert RestrictedRecipient();
        }
    }

    function _isPrivileged(address actor) internal view returns (bool) {
        if (actor == genesisTreasury) return true;
        return omr.isOperator(actor) && omr.operatorRole(actor) == IOmertaRestrictedOMRV2.OperatorRole.ProtocolCustody;
    }

    function _requireEligibleLp(address caller) private view {
        if (_isEip7702Delegation(caller) || !omr.isRecipient(caller) || _isRevocableSmartWallet(caller)) {
            revert RestrictedRecipient();
        }
    }

    function _requireIncreaseEligible(uint256 tokenId, address caller) private view {
        if (ownerOf(tokenId) != caller) revert RestrictedPositionOwner();
        _requireEligibleLp(caller);
        (PoolKey memory poolKey, PositionInfo info) = getPoolAndPositionInfo(tokenId);
        if (info.hasSubscriber()) revert RestrictedTransfer();
        _requireTwoSidedIfOmr(poolKey, info.tickLower(), info.tickUpper());
    }

    function _requireExitEligible(uint256 tokenId, address caller) private view {
        if (ownerOf(tokenId) != caller) revert RestrictedPositionOwner();
        (, PositionInfo info) = getPoolAndPositionInfo(tokenId);
        if (info.hasSubscriber()) revert RestrictedTransfer();
        if (
            _blockNumber() <= mintedAtBlock[tokenId]
                || block.timestamp < uint256(mintedAtTime[tokenId]) + MIN_LP_HOLD_SECONDS
        ) revert SameBlockLiquidityExit();
    }

    function _isRevocableSmartWallet(address account) private view returns (bool isRevocable) {
        if (account.code.length == 0) return false;
        address token = address(omr);
        bytes4 swSel = bytes4(keccak256("registeredSmartWallet(address)"));
        bytes4 holderSel = bytes4(keccak256("contractHolderRuntimeHash(address)"));
        assembly ("memory-safe") {
            let ptr := mload(0x40)
            mstore(ptr, swSel)
            mstore(add(ptr, 4), account)
            if and(staticcall(gas(), token, ptr, 36, 0, 32), eq(returndatasize(), 32)) {
                if iszero(iszero(mload(0))) {
                    mstore(ptr, holderSel)
                    mstore(add(ptr, 4), account)
                    let okH := and(staticcall(gas(), token, ptr, 36, 0, 32), eq(returndatasize(), 32))
                    isRevocable := or(iszero(okH), iszero(mload(0)))
                }
            }
        }
    }

    function _requireTwoSidedIfOmr(PoolKey memory poolKey, int24 tickLower, int24 tickUpper) private view {
        if (Currency.unwrap(poolKey.currency0) != address(omr) && Currency.unwrap(poolKey.currency1) != address(omr)) {
            return;
        }
        (uint160 sqrtPriceX96, int24 currentTick,,) = poolManager.getSlot0(poolKey.toId());
        if (sqrtPriceX96 == 0 || tickLower >= currentTick || tickUpper <= currentTick) {
            revert SingleSidedPositionDisallowed();
        }
        // Full-range positions are always balanced across the full curve.
        if (
            tickLower == TickMath.minUsableTick(poolKey.tickSpacing)
                && tickUpper == TickMath.maxUsableTick(poolKey.tickSpacing)
        ) {
            return;
        }
        uint256 lowerSpan = uint256(int256(currentTick) - int256(tickLower));
        uint256 upperSpan = uint256(int256(tickUpper) - int256(currentTick));
        if (
            lowerSpan < MIN_SIDE_TICKS || upperSpan < MIN_SIDE_TICKS
                || lowerSpan > upperSpan * MAX_ASYMMETRY_RATIO || upperSpan > lowerSpan * MAX_ASYMMETRY_RATIO
        ) {
            revert SingleSidedPositionDisallowed();
        }
    }

    function _isEip7702Delegation(address account) private view returns (bool) {
        if (account.code.length != 23) return false;
        bytes3 prefix;
        assembly ("memory-safe") {
            extcodecopy(account, 0, 0, 3)
            prefix := mload(0)
        }
        return prefix == 0xef0100;
    }

    function _blockNumber() internal view returns (uint64) {
        if (address(100).code.length != 0) {
            (bool ok, bytes memory data) =
                address(100).staticcall{gas: 50_000}(abi.encodeWithSignature("arbBlockNumber()"));
            if (ok && data.length == 32) return uint64(abi.decode(data, (uint256)));
        }
        return uint64(block.number);
    }
}
