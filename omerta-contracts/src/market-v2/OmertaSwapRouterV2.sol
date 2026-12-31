// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IPoolManager} from "v4-core/interfaces/IPoolManager.sol";
import {IUnlockCallback} from "v4-core/interfaces/callback/IUnlockCallback.sol";
import {PoolKey} from "v4-core/types/PoolKey.sol";
import {SwapParams} from "v4-core/types/PoolOperation.sol";
import {Currency} from "v4-core/types/Currency.sol";
import {BalanceDelta} from "v4-core/types/BalanceDelta.sol";
import {IOmertaRestrictedOMRV2} from "./IOmertaRestrictedOMRV2.sol";

interface IRestrictedOmrRouterPolicyV2 {
    function genesisTreasury() external view returns (address);
    function contractHolderRuntimeHash(address account) external view returns (bytes32);
    function approvedSmartWalletCodehash(bytes32 codehash) external view returns (bool);
    function registerSmartWallet(address wallet) external;
}

interface IStakingHoldingsV2 {
    function omr() external view returns (address);
    function stakedBalance(address account) external view returns (uint256);
    function stakeFor(address account, uint256 amount) external returns (uint256 lockId);
}

/// @notice Single ETH/OMR swap entry point that settles the manager's fee-adjusted deltas for its caller.
/// @dev Enforces a 33%/24h anti-dump sell quota on retail OMR->ETH sells (wallet + staked total holdings,
///      with dust exit exemption <= 100 OMR and Safe-only 7-day timelocked relaxation within [33%, 100%]).
contract OmertaSwapRouterV2 is IUnlockCallback, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint16 public constant DEFAULT_SELL_LIMIT_BPS = 3300;
    uint16 public constant MIN_SELL_LIMIT_BPS = 3300;
    uint16 public constant MAX_SELL_LIMIT_BPS = 10_000;
    uint64 public constant SELL_WINDOW = 24 hours;
    uint64 public constant SELL_POLICY_DELAY = 7 days;
    uint64 public constant PROPOSAL_GRACE_PERIOD = 14 days;
    uint256 public constant FULL_EXIT_DUST_THRESHOLD = 100 ether;

    struct SwapRequest {
        address payer;
        address omrRecipient;
        PoolKey key;
        SwapParams params;
        uint256 minOut;
        uint256 maxInput;
        uint256 fundedNative;
    }

    struct SellWindow {
        uint64 windowStart;
        uint256 windowBase;
        uint256 sold;
    }

    error InvalidConfiguration();
    error InvalidPool();
    error PolicyUnavailable();
    error DeadlineExpired();
    error UnauthorizedCallback();
    error InvalidSwapDelta();
    error OutputBelowMinimum();
    error InputAboveMaximum();
    error InsufficientNativeFunding();
    error SettlementMismatch();
    error NativeTransferFailed();
    error Unauthorized();
    error SellLimitExceeded(uint256 attempted, uint256 remaining, uint64 resetsAt);
    error SellPolicyNotReady();
    error SellPolicyExpired();

    event StakingVaultBound(address indexed stakingVault);
    event SellLimitProposed(uint16 nextSellLimitBps, uint64 executableAt);
    event SellLimitProposalCancelled(uint16 cancelledBps);
    event SellLimitUpdated(uint16 previousBps, uint16 currentBps);
    event SellQuotaConsumed(address indexed account, uint256 amount, uint256 totalSold, uint256 maxAllowed, uint64 resetsAt);
    event BoughtAndStaked(address indexed account, uint256 omrStaked, uint256 indexed lockId);

    IPoolManager public immutable manager;
    IOmertaRestrictedOMRV2 public immutable omr;
    address public immutable governanceSafe;
    address public stakingVault;
    uint16 public sellLimitBps = DEFAULT_SELL_LIMIT_BPS;
    uint16 public pendingSellLimitBps;
    uint64 public sellLimitExecutableAt;
    mapping(address => SellWindow) public sellWindows;
    bytes32 private _activePayloadHash;
    bool private _callbackPending;
    uint256 private _nativeSpent;
    uint256 private _nativeOut;

    constructor(IPoolManager manager_, IOmertaRestrictedOMRV2 token_) {
        if (address(manager_).code.length == 0 || address(token_).code.length == 0) revert InvalidConfiguration();
        manager = manager_;
        omr = token_;
        address safe;
        try IRestrictedOmrRouterPolicyV2(address(token_)).genesisTreasury() returns (address treasury) {
            safe = treasury;
        } catch {}
        governanceSafe = safe;
    }

    /// @notice One-time Safe binding of OmertaEthStakingV2 so staked OMR counts toward total holdings.
    function bindStakingVault(address vault) external {
        if (governanceSafe == address(0) || msg.sender != governanceSafe) revert Unauthorized();
        if (stakingVault != address(0) || vault == address(this) || vault.code.length == 0) {
            revert InvalidConfiguration();
        }
        try IStakingHoldingsV2(vault).omr() returns (address vaultOmr) {
            if (vaultOmr != address(omr)) revert InvalidConfiguration();
        } catch {
            revert InvalidConfiguration();
        }
        try IStakingHoldingsV2(vault).stakedBalance(address(this)) returns (uint256) {}
        catch {
            revert InvalidConfiguration();
        }
        stakingVault = vault;
        emit StakingVaultBound(vault);
    }

    /// @notice Propose relaxing/adjusting the 24h anti-dump sell cap strictly within [33%, 100%] (7-day timelock).
    function proposeSellLimit(uint16 nextSellLimitBps) external {
        if (governanceSafe == address(0) || msg.sender != governanceSafe) revert Unauthorized();
        if (
            nextSellLimitBps < MIN_SELL_LIMIT_BPS || nextSellLimitBps > MAX_SELL_LIMIT_BPS
                || nextSellLimitBps == sellLimitBps
        ) revert InvalidConfiguration();
        uint64 executableAt = uint64(block.timestamp + SELL_POLICY_DELAY);
        pendingSellLimitBps = nextSellLimitBps;
        sellLimitExecutableAt = executableAt;
        emit SellLimitProposed(nextSellLimitBps, executableAt);
    }

    function cancelSellLimitProposal() external {
        if (governanceSafe == address(0) || msg.sender != governanceSafe) revert Unauthorized();
        if (sellLimitExecutableAt == 0) revert SellPolicyNotReady();
        uint16 cancelled = pendingSellLimitBps;
        pendingSellLimitBps = 0;
        sellLimitExecutableAt = 0;
        emit SellLimitProposalCancelled(cancelled);
    }

    function executeSellLimitProposal() external {
        if (governanceSafe == address(0) || msg.sender != governanceSafe) revert Unauthorized();
        uint64 executableAt = sellLimitExecutableAt;
        if (executableAt == 0 || block.timestamp < executableAt) revert SellPolicyNotReady();
        if (block.timestamp > uint256(executableAt) + PROPOSAL_GRACE_PERIOD) revert SellPolicyExpired();
        uint16 prev = sellLimitBps;
        uint16 next = pendingSellLimitBps;
        sellLimitBps = next;
        pendingSellLimitBps = 0;
        sellLimitExecutableAt = 0;
        emit SellLimitUpdated(prev, next);
    }

    /// @notice Total OMR holdings counted for the 24h sell limit (wallet balance + bound staking balance).
    function totalHoldings(address account) public view returns (uint256 total) {
        total = omr.balanceOf(account);
        address vault = stakingVault;
        if (vault != address(0)) {
            total += IStakingHoldingsV2(vault).stakedBalance(account);
        }
    }

    function _isSellLimitExempt(address account) private view returns (bool) {
        if (omr.isOperator(account) || account == governanceSafe) return true;
        if (account.code.length != 0) {
            try IRestrictedOmrRouterPolicyV2(address(omr)).contractHolderRuntimeHash(account) returns (bytes32 h) {
                if (h != bytes32(0) && account.codehash == h) return true;
            } catch {}
        }
        return false;
    }

    /// @notice Read current 24h anti-dump quota for a wallet (for UI and pre-swap quoting).
    function sellQuota(address account)
        external
        view
        returns (
            uint256 holdingsNow,
            uint256 windowBase,
            uint256 maxSellable,
            uint256 soldInWindow,
            uint256 remainingSellable,
            uint64 windowResetsAt,
            uint16 limitBps
        )
    {
        holdingsNow = totalHoldings(account);
        limitBps = sellLimitBps;
        if (limitBps == MAX_SELL_LIMIT_BPS || _isSellLimitExempt(account)) {
            return (holdingsNow, holdingsNow, omr.balanceOf(account), 0, omr.balanceOf(account), 0, MAX_SELL_LIMIT_BPS);
        }
        SellWindow memory w = sellWindows[account];
        bool activeWindow = w.windowStart != 0 && block.timestamp < uint256(w.windowStart) + SELL_WINDOW;
        windowBase = activeWindow ? w.windowBase : holdingsNow;
        soldInWindow = activeWindow ? w.sold : 0;
        windowResetsAt = activeWindow ? uint64(uint256(w.windowStart) + SELL_WINDOW) : 0;
        maxSellable = _maxSellable(windowBase, limitBps);
        uint256 quotaRem = maxSellable > soldInWindow ? maxSellable - soldInWindow : 0;
        uint256 liquid = omr.balanceOf(account);
        remainingSellable = quotaRem < liquid ? quotaRem : liquid;
    }

    /// @dev Partial fills are accepted when their actual fee-adjusted input and output satisfy the caller's limits.
    ///      OMR inputs go directly from the caller to the manager; the router never takes custody of OMR.
    function swap(PoolKey calldata key, SwapParams calldata params, uint256 minOut, uint256 maxInput, uint64 deadline)
        external
        payable
        nonReentrant
        returns (BalanceDelta delta)
    {
        if (block.timestamp > deadline) revert DeadlineExpired();
        if (
            Currency.unwrap(key.currency0) != address(0) || Currency.unwrap(key.currency1) != address(omr)
                || address(key.hooks) == address(0)
        ) {
            revert InvalidPool();
        }
        if (
            !omr.policySealed() || omr.settlementManager() != address(manager) || !omr.isOperator(address(this))
                || !omr.isOperator(address(manager))
        ) {
            revert PolicyUnavailable();
        }
        // Buying OMR (zeroForOne) delivers OMR to msg.sender: auto-register clean EOAs or reviewed smart-wallet
        // proxy codehashes, reject EIP-7702 delegated buy wrappers, and enforce recipient policy. Selling OMR -> ETH
        // (!zeroForOne) sends OMR into the settlement manager and delivers native ETH to msg.sender, keeping sell exits
        // open for EIP-7702 and contract holders subject to the 33%/24h retail anti-dump quota.
        if (params.zeroForOne) {
            if (msg.sender == tx.origin && msg.sender.code.length == 0) {
                omr.registerWallet(msg.sender);
            } else if (msg.sender.code.length != 0 && !_isEip7702Delegation(msg.sender) && !omr.isRecipient(msg.sender)) {
                try IRestrictedOmrRouterPolicyV2(address(omr)).approvedSmartWalletCodehash(msg.sender.codehash) returns (
                    bool allowed
                ) {
                    if (allowed) IRestrictedOmrRouterPolicyV2(address(omr)).registerSmartWallet(msg.sender);
                } catch {}
            }
            if (_isEip7702Delegation(msg.sender) || !omr.isRecipient(msg.sender)) revert PolicyUnavailable();
        }
        uint256 preSellHoldings = !params.zeroForOne ? totalHoldings(msg.sender) : 0;
        bytes memory payload = abi.encode(SwapRequest(msg.sender, msg.sender, key, params, minOut, maxInput, msg.value));
        _activePayloadHash = keccak256(payload);
        _callbackPending = true;
        bytes memory result = manager.unlock(payload);
        if (_callbackPending) revert UnauthorizedCallback();
        delta = abi.decode(result, (BalanceDelta));
        if (!params.zeroForOne && delta.amount1() < 0) {
            _enforceSellLimit(msg.sender, preSellHoldings, uint256(-int256(delta.amount1())));
        }
        uint256 payout = (msg.value - _nativeSpent) + _nativeOut;
        _nativeSpent = 0;
        _nativeOut = 0;
        _activePayloadHash = bytes32(0);
        if (payout != 0) {
            (bool ok,) = msg.sender.call{value: payout}("");
            if (!ok) revert NativeTransferFailed();
        }
    }

    /// @notice Single-transaction ETH -> OMR buy + 30-day native-ETH staking entry for clean EOAs.
    /// @dev Auto-registers the EOA, settles canonical 4.00% ETH fees in PoolManager, delivers OMR directly
    ///      to the bound OmertaEthStakingV2 vault, and opens a 30-day lock for msg.sender atomically.
    function buyAndStake(
        PoolKey calldata key,
        SwapParams calldata params,
        uint256 minOut,
        uint256 maxInput,
        uint64 deadline
    ) external payable nonReentrant returns (BalanceDelta delta, uint256 lockId) {
        if (block.timestamp > deadline) revert DeadlineExpired();
        if (
            !params.zeroForOne || Currency.unwrap(key.currency0) != address(0)
                || Currency.unwrap(key.currency1) != address(omr) || address(key.hooks) == address(0)
        ) {
            revert InvalidPool();
        }
        address vault = stakingVault;
        if (
            vault == address(0) || !omr.policySealed() || omr.settlementManager() != address(manager)
                || !omr.isOperator(address(this)) || !omr.isOperator(address(manager))
                || msg.sender != tx.origin || msg.sender.code.length != 0
        ) {
            revert PolicyUnavailable();
        }
        omr.registerWallet(msg.sender);
        if (!omr.isRecipient(msg.sender)) revert PolicyUnavailable();

        uint256 vaultBefore = omr.balanceOf(vault);
        bytes memory payload = abi.encode(SwapRequest(msg.sender, vault, key, params, minOut, maxInput, msg.value));
        _activePayloadHash = keccak256(payload);
        _callbackPending = true;
        bytes memory result = manager.unlock(payload);
        if (_callbackPending) revert UnauthorizedCallback();
        delta = abi.decode(result, (BalanceDelta));
        if (delta.amount1() <= 0) revert InvalidSwapDelta();
        uint256 omrOut = uint256(int256(delta.amount1()));
        if (omr.balanceOf(vault) - vaultBefore != omrOut) revert SettlementMismatch();

        uint256 refund = (msg.value - _nativeSpent) + _nativeOut;
        _nativeSpent = 0;
        _nativeOut = 0;
        _activePayloadHash = bytes32(0);

        lockId = IStakingHoldingsV2(vault).stakeFor(msg.sender, omrOut);
        emit BoughtAndStaked(msg.sender, omrOut, lockId);

        if (refund != 0) {
            (bool ok,) = msg.sender.call{value: refund}("");
            if (!ok) revert NativeTransferFailed();
        }
    }

    function _enforceSellLimit(address account, uint256 preHoldings, uint256 omrSold) private {
        uint16 limitBps = sellLimitBps;
        if (limitBps == MAX_SELL_LIMIT_BPS || _isSellLimitExempt(account)) return;
        SellWindow storage w = sellWindows[account];
        if (w.windowStart == 0 || block.timestamp >= uint256(w.windowStart) + SELL_WINDOW) {
            w.windowStart = uint64(block.timestamp);
            w.windowBase = preHoldings;
            w.sold = 0;
        }
        uint256 base = w.windowBase;
        uint256 maxAllowed = _maxSellable(base, limitBps);
        uint256 nextSold = w.sold + omrSold;
        uint64 resetsAt = uint64(uint256(w.windowStart) + SELL_WINDOW);
        if (nextSold > maxAllowed) {
            uint256 remaining = maxAllowed > w.sold ? maxAllowed - w.sold : 0;
            revert SellLimitExceeded(omrSold, remaining, resetsAt);
        }
        w.sold = nextSold;
        emit SellQuotaConsumed(account, omrSold, nextSold, maxAllowed, resetsAt);
    }

    function unlockCallback(bytes calldata data) external override returns (bytes memory) {
        if (msg.sender != address(manager) || !_callbackPending || keccak256(data) != _activePayloadHash) {
            revert UnauthorizedCallback();
        }
        _callbackPending = false;
        SwapRequest memory request = abi.decode(data, (SwapRequest));
        BalanceDelta delta = manager.swap(request.key, request.params, "");
        int128 input = request.params.zeroForOne ? delta.amount0() : delta.amount1();
        int128 output = request.params.zeroForOne ? delta.amount1() : delta.amount0();
        if (input > 0 || output < 0) revert InvalidSwapDelta();
        if (uint256(-int256(input)) > request.maxInput) revert InputAboveMaximum();
        if (uint256(int256(output)) < request.minOut) revert OutputBelowMinimum();

        int128 nativeDelta = delta.amount0();
        int128 omrDelta = delta.amount1();
        if (nativeDelta < 0) {
            uint256 amount = uint256(-int256(nativeDelta));
            if (amount > request.fundedNative) revert InsufficientNativeFunding();
            _nativeSpent = amount;
            manager.sync(request.key.currency0);
            if (manager.settle{value: amount}() != amount) revert SettlementMismatch();
        }
        if (omrDelta < 0) {
            uint256 amount = uint256(-int256(omrDelta));
            manager.sync(request.key.currency1);
            uint256 balanceBefore = omr.balanceOf(address(manager));
            IERC20(address(omr)).safeTransferFrom(request.payer, address(manager), amount);
            if (omr.balanceOf(address(manager)) - balanceBefore != amount || manager.settle() != amount) {
                revert SettlementMismatch();
            }
        }
        if (nativeDelta > 0) {
            uint256 nativeAmount = uint256(int256(nativeDelta));
            _nativeOut = nativeAmount;
            manager.take(request.key.currency0, address(this), nativeAmount);
        }
        if (omrDelta > 0) manager.take(request.key.currency1, request.omrRecipient, uint256(int256(omrDelta)));
        return abi.encode(delta);
    }

    function _maxSellable(uint256 base, uint16 limitBps) private pure returns (uint256) {
        uint256 pct = base * limitBps / MAX_SELL_LIMIT_BPS;
        uint256 floorCap = base < FULL_EXIT_DUST_THRESHOLD ? base : FULL_EXIT_DUST_THRESHOLD;
        return pct > floorCap ? pct : floorCap;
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

    receive() external payable {
        if (msg.sender != address(manager)) revert NativeTransferFailed();
    }
}
