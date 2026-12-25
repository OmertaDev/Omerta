// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IPoolManager} from "v4-core/interfaces/IPoolManager.sol";
import {PoolKey} from "v4-core/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "v4-core/types/PoolId.sol";
import {IERC721} from "@openzeppelin/contracts/token/ERC721/IERC721.sol";
import {Currency} from "v4-core/types/Currency.sol";
import {IHooks} from "v4-core/interfaces/IHooks.sol";
import {StateLibrary} from "v4-core/libraries/StateLibrary.sol";
import {TickMath} from "v4-core/libraries/TickMath.sol";
import {IAllowanceTransfer} from "permit2/src/interfaces/IAllowanceTransfer.sol";
import {IPositionManager} from "../../lib/v4-periphery/src/interfaces/IPositionManager.sol";
import {LiquidityAmounts} from "../../lib/v4-periphery/src/libraries/LiquidityAmounts.sol";
import {Actions} from "../../lib/v4-periphery/src/libraries/Actions.sol";
import {IGenesisInventoryToken} from "../GenesisPlayerSale.sol";

interface IAuctionPositionManager {
    function permit2() external view returns (IAllowanceTransfer);
}


interface ISingleGenesisAuctionOutcome {
    function isGraduated() external view returns (bool);
    function tokensReceived() external view returns (bool);
}

interface ISingleGenesisAuction {
    function characterNft() external view returns (IERC721);
    function validationHook() external view returns (address);
    function checkpoint() external;
    function lbpInitializationParams() external view returns (uint256, uint256, uint256);
    function fundsRecipient() external view returns (address);
    function launchGate() external view returns (address);
    function token() external view returns (address);
    function currency() external view returns (address);
    function claimsReady() external view returns (bool);
    function startBlock() external view returns (uint64);
    function endBlock() external view returns (uint64);
    function claimBlock() external view returns (uint64);
    function blockNumberish() external view returns (uint256);
    function requiredCurrencyRaised() external view returns (uint256);
    function sweepCurrency() external;
}

interface ISingleGenesisMarketHook {
    function authorized() external view returns (address);
    function poolKey() external view returns (PoolKey memory);
}

interface ISingleGenesisCharacterGate {
    function characterNft() external view returns (IERC721);
    function characterNftCodeHash() external view returns (bytes32);
    function eligibilityChainId() external view returns (uint256);
    function omr() external view returns (IERC20);
    function omrCodeHash() external view returns (bytes32);
    function approvedSupply() external view returns (uint256);
}

/// @notice Atomically migrates one NFT-gated public auction into the current market.
/// @dev No player tranche, callback, secondary window or governance recovery of buyer principal.
contract OmertaAuctionCoordinatorV2 is ReentrancyGuard {
    using SafeERC20 for IERC20;
    using PoolIdLibrary for PoolKey;
    using StateLibrary for IPoolManager;
    IPoolManager public immutable poolManager;
    IPositionManager public immutable positionManager;
    IAllowanceTransfer public immutable permit2;
    IERC20 public immutable omr;
    address public immutable configurator;
    address public immutable liquidityOwner;
    address public immutable safe;
    address public immutable familyYieldTreasury;
    uint128 public immutable tokenReserve;
    uint256 public immutable chainId;
    bytes32 private immutable _managerHash;
    bytes32 private immutable _positionsHash;
    bytes32 private immutable _permitHash;
    bytes32 private immutable _tokenHash;
    bytes32 public auctionCodeHash;
    IERC721 public immutable characterNft;
    bytes32 public immutable characterNftCodeHash;
    bytes32 public validatorCodeHash;
    bytes32 public hookCodeHash;
    PoolKey private _key;
    ISingleGenesisAuction public auction;
    uint256 public auctionPriceX96;
    uint256 public poolPriceX96;
    uint256 public lpNativeBudget;
    uint256 public publicProceeds;
    bool public migrationSucceeded;
    bool public inventoryFunded;
    mapping(address => uint256) public residualCredit;
    uint256 public totalOutstandingCredit;
    event Bound(address auction);
    event InventoryFunded(address indexed treasury, uint256 amount);
    event AuctionFinalized(uint256 priceX96);
    event Migrated(uint256 positionId, uint128 liquidity, uint256 publicProceeds);
    error BadConfiguration();
    error WrongPhase();
    error SettlementMismatch();
    error InvalidInventoryFunding();

    constructor(IPoolManager manager_, IPositionManager positions_, IAllowanceTransfer permit2_,
        IERC20 token_, IHooks hook_, uint24 fee_, int24 spacing_, uint128 reserve_,
        address safe_, IERC721 characterNft_) {
        if (address(manager_).code.length == 0 || address(positions_).code.length == 0
            || address(permit2_).code.length == 0 || address(token_).code.length == 0
            || address(hook_) == address(0) || address(characterNft_).code.length == 0 || spacing_ <= 0 || reserve_ == 0
            || reserve_ > uint128(type(int128).max) || safe_ == address(0) || safe_ == address(this)
            || address(positions_.poolManager()) != address(manager_)
            || address(IAuctionPositionManager(address(positions_)).permit2()) != address(permit2_)) revert BadConfiguration();
        poolManager = manager_; positionManager = positions_; permit2 = permit2_; omr = token_;
        configurator = msg.sender; liquidityOwner = safe_; tokenReserve = reserve_;
        safe = safe_; familyYieldTreasury = safe_;
        chainId = block.chainid; characterNft = characterNft_;
        characterNftCodeHash = address(characterNft_).codehash;
        _managerHash = address(manager_).codehash; _positionsHash = address(positions_).codehash;
        _permitHash = address(permit2_).codehash; _tokenHash = address(token_).codehash;
        _key = PoolKey(Currency.wrap(address(0)), Currency.wrap(address(token_)), fee_, spacing_, hook_);
    }

    function poolKey() external view returns (PoolKey memory) { return _key; }

    /// @notice Treasury alias matching OmertaGameCustodyV2's IGameCustodyGenesisV2 interface.
    function treasury() external view returns (address) { return safe; }

    /// @notice Pull only the immutable LP reserve from the fixed genesis treasury after policy sealing.
    function fundInventory() external nonReentrant {
        IGenesisInventoryToken policy = IGenesisInventoryToken(address(omr));
        address source = policy.genesisTreasury();
        if (
            msg.sender != source || !policy.policySealed() || inventoryFunded || address(auction) == address(0)
                || block.chainid != chainId || address(auction).codehash != auctionCodeHash
                || auction.blockNumberish() >= auction.startBlock()
        ) revert InvalidInventoryFunding();
        inventoryFunded = true;
        uint256 beforeBalance = omr.balanceOf(address(this));
        omr.safeTransferFrom(source, address(this), tokenReserve);
        if (omr.balanceOf(address(this)) - beforeBalance != tokenReserve) revert InvalidInventoryFunding();
        emit InventoryFunded(source, tokenReserve);
    }

    /// @notice Fail-closed bid gate: requires bound auction, live codehash, funded LP reserve, and sealed OMR policy.
    function genesisBidsOpen() external view returns (bool) {
        if (
            address(auction) == address(0) || migrationSucceeded || block.chainid != chainId
                || address(auction).codehash != auctionCodeHash || omr.balanceOf(address(this)) < tokenReserve
        ) return false;
        (bool okSealed, bytes memory sealedData) =
            address(omr).staticcall(abi.encodeWithSignature("policySealed()"));
        if (okSealed && sealedData.length == 32 && !abi.decode(sealedData, (bool))) return false;
        return true;
    }

    /// @notice Bind the reviewed auction exactly once, before bidding starts.
    function bind(ISingleGenesisAuction auction_) external {
        if (msg.sender != configurator || address(auction) != address(0)
            || block.chainid != chainId || address(characterNft).codehash != characterNftCodeHash
            || address(auction_).code.length == 0 || auction_.fundsRecipient() != address(this)
            || auction_.launchGate() != address(this) || auction_.currency() != address(0)
            || auction_.token() != address(omr) || address(auction_.characterNft()) != address(characterNft)
            || auction_.claimBlock() != auction_.endBlock()
            || auction_.requiredCurrencyRaised() < 2
            || auction_.blockNumberish() >= auction_.startBlock() || address(_key.hooks).code.length == 0) {
            revert BadConfiguration();
        }
        address validator = auction_.validationHook();
        if (validator.code.length == 0
            || address(ISingleGenesisCharacterGate(validator).characterNft()) != address(characterNft)
            || ISingleGenesisCharacterGate(validator).characterNftCodeHash() != characterNftCodeHash
            || ISingleGenesisCharacterGate(validator).eligibilityChainId() != chainId
            || address(ISingleGenesisCharacterGate(validator).omr()) != address(omr)
            || ISingleGenesisCharacterGate(validator).omrCodeHash() != _tokenHash
            || ISingleGenesisCharacterGate(validator).approvedSupply() == 0) revert BadConfiguration();
        ISingleGenesisMarketHook marketHook = ISingleGenesisMarketHook(address(_key.hooks));
        if (marketHook.authorized() != address(this)
            || PoolId.unwrap(marketHook.poolKey().toId()) != PoolId.unwrap(_key.toId())) revert BadConfiguration();
        auctionCodeHash = address(auction_).codehash; hookCodeHash = address(_key.hooks).codehash;
        validatorCodeHash = validator.codehash;
        auction = auction_; emit Bound(address(auction_));
    }

    /// @notice Finality and graduation are enforced by the auction's initialization-parameter read.
    function checkpointAuction() external nonReentrant {
        if (address(auction) == address(0) || auctionPriceX96 != 0) revert WrongPhase();
        auction.checkpoint();
        (uint256 price,,) = auction.lbpInitializationParams();
        if (price == 0) revert SettlementMismatch();
        auctionPriceX96 = price; emit AuctionFinalized(price);
    }

    /// @notice Closure releases graduated purchases independently of liquidity migration.
    /// @dev Enforces funded graduation in addition to claim-block readiness so ungraduated auctions report closed.
    function playerClaimsOpen() external view returns (bool) {
        return address(auction) != address(0) && block.chainid == chainId
            && address(auction).codehash == auctionCodeHash && auction.claimsReady()
            && ISingleGenesisAuctionOutcome(address(auction)).tokensReceived()
            && ISingleGenesisAuctionOutcome(address(auction)).isGraduated();
    }

    function migrate() external nonReentrant {
        if (auctionPriceX96 == 0 || migrationSucceeded) revert WrongPhase();
        _initializeLiquidity();
    }

    function _initializeLiquidity() private {
        if (block.chainid != chainId || address(auction).codehash != auctionCodeHash
            || address(_key.hooks).codehash != hookCodeHash
            || address(characterNft).codehash != characterNftCodeHash
            || auction.validationHook().codehash != validatorCodeHash
            || address(poolManager).codehash != _managerHash || address(positionManager).codehash != _positionsHash
            || address(permit2).codehash != _permitHash || address(omr).codehash != _tokenHash) revert WrongPhase();
        uint256 beforeSweep = address(this).balance;
        (uint256 price,, uint256 proceeds) = auction.lbpInitializationParams();
        if (price != auctionPriceX96) revert SettlementMismatch();
        auction.sweepCurrency();
        if (address(this).balance - beforeSweep != proceeds) revert SettlementMismatch();
        uint256 nativeBudget = proceeds / 2;
        if (nativeBudget == 0 || nativeBudget > uint128(type(int128).max)
            || omr.balanceOf(address(this)) < tokenReserve) revert SettlementMismatch();
        // Funded pool ratio is independent of the CCA's temporal/final clearing price. Scaling
        // by 2^128 before sqrt, then 2^32, avoids overflowing a 256-bit squared Q96 ratio.
        uint256 scaled = Math.mulDiv(tokenReserve, uint256(1) << 128, nativeBudget);
        uint256 rooted = Math.sqrt(scaled) << 32;
        if (rooted > type(uint160).max) revert SettlementMismatch();
        uint160 sqrtPrice = uint160(rooted);
        if (sqrtPrice < TickMath.MIN_SQRT_PRICE || sqrtPrice >= TickMath.MAX_SQRT_PRICE) revert SettlementMismatch();
        PoolKey memory key = _key;
        (uint160 existing,,,) = poolManager.getSlot0(key.toId());
        if (existing != 0) revert WrongPhase();
        poolManager.initialize(key, sqrtPrice);
        int24 lower = TickMath.minUsableTick(key.tickSpacing);
        int24 upper = TickMath.maxUsableTick(key.tickSpacing);
        uint128 liquidity = LiquidityAmounts.getLiquidityForAmounts(sqrtPrice,
            TickMath.getSqrtPriceAtTick(lower), TickMath.getSqrtPriceAtTick(upper), nativeBudget, tokenReserve);
        if (liquidity == 0) revert SettlementMismatch();
        uint256 positionId = positionManager.nextTokenId();
        bytes[] memory params = new bytes[](3);
        params[0] = abi.encode(key, lower, upper, uint256(liquidity), uint128(nativeBudget), tokenReserve, liquidityOwner, bytes(""));
        params[1] = abi.encode(key.currency0, key.currency1);
        params[2] = abi.encode(key.currency0, address(this));
        omr.forceApprove(address(permit2), tokenReserve);
        permit2.approve(address(omr), address(positionManager), tokenReserve, uint48(block.timestamp));
        uint256 nativeBefore = address(this).balance;
        uint256 positionManagerDust = address(positionManager).balance;
        uint256 tokenBefore = omr.balanceOf(address(this));
        positionManager.modifyLiquidities{value: nativeBudget}(abi.encode(
            abi.encodePacked(uint8(Actions.MINT_POSITION), uint8(Actions.SETTLE_PAIR), uint8(Actions.SWEEP)), params), block.timestamp);
        permit2.approve(address(omr), address(positionManager), 0, 0);
        omr.forceApprove(address(permit2), 0);
        (PoolKey memory positionKey,) = positionManager.getPoolAndPositionInfo(positionId);
        if (PoolId.unwrap(positionKey.toId()) != PoolId.unwrap(key.toId())
            || IERC721(address(positionManager)).ownerOf(positionId) != liquidityOwner) revert SettlementMismatch();
        if (positionManager.getPositionLiquidity(positionId) != liquidity
            || address(this).balance >= nativeBefore + positionManagerDust
            || omr.balanceOf(address(this)) >= tokenBefore) revert SettlementMismatch();
        uint256 spent = nativeBefore + positionManagerDust - address(this).balance;
        uint256 tokenSpent = tokenBefore - omr.balanceOf(address(this));
        // Both reserves must be paired, not merely approved as maxima. Full-range endpoints,
        // integer sqrt and liquidity rounding allow at most one part in 10^12 (minimum 2 wei).
        uint256 nativeDust = Math.max(2, nativeBudget / 1e12);
        uint256 tokenDust = Math.max(2, uint256(tokenReserve) / 1e12);
        if (spent > nativeBudget || nativeBudget - spent > nativeDust
            || tokenSpent > tokenReserve || uint256(tokenReserve) - tokenSpent > tokenDust) revert SettlementMismatch();
        publicProceeds = proceeds; lpNativeBudget = nativeBudget;
        poolPriceX96 = Math.mulDiv(nativeBudget, uint256(1) << 96, tokenReserve);
        residualCredit[familyYieldTreasury] += proceeds - spent;
        totalOutstandingCredit += proceeds - spent;
        migrationSucceeded = true;
        emit Migrated(positionId, liquidity, proceeds);
    }

    function withdrawResidual() external nonReentrant {
        _withdrawResidual(msg.sender, payable(msg.sender));
    }

    function withdrawResidualFor(address payable beneficiary) external nonReentrant {
        if (beneficiary == address(0) || beneficiary == address(this)) revert SettlementMismatch();
        _withdrawResidual(beneficiary, beneficiary);
    }

    function withdrawResidualTo(address payable recipient) external nonReentrant {
        if (recipient == address(0) || recipient == address(this)) revert SettlementMismatch();
        _withdrawResidual(msg.sender, recipient);
    }

    function _withdrawResidual(address beneficiary, address payable recipient) private {
        uint256 amount = residualCredit[beneficiary];
        residualCredit[beneficiary] = 0;
        totalOutstandingCredit -= amount;
        (bool ok,) = recipient.call{value: amount}("");
        if (!ok) revert SettlementMismatch();
    }

    /// @notice Recover donations or PositionManager dust without spending any outstanding credit.
    function recoverEthSurplus() external nonReentrant {
        if (msg.sender != safe) revert WrongPhase();
        uint256 balance = address(this).balance;
        if (balance <= totalOutstandingCredit) revert WrongPhase();
        (bool ok,) = safe.call{value: balance - totalOutstandingCredit}("");
        if (!ok) revert SettlementMismatch();
    }

    function recoverTokenDust() external nonReentrant {
        if (!migrationSucceeded) {
            if (
                msg.sender != safe || block.chainid != chainId || address(auction) == address(0)
                    || address(auction).codehash != auctionCodeHash
                    || auction.blockNumberish() < auction.endBlock()
            ) revert WrongPhase();
            // Finalize the auction checkpoint before reading graduation. An unactivated auction
            // (tokensReceived == false) cannot accept bids or graduate, so safe may recover reserve.
            if (ISingleGenesisAuctionOutcome(address(auction)).tokensReceived()) {
                auction.checkpoint();
                if (ISingleGenesisAuctionOutcome(address(auction)).isGraduated()) revert WrongPhase();
            }
        }
        omr.safeTransfer(safe, omr.balanceOf(address(this)));
    }

    receive() external payable {
        if (msg.sender != address(auction) && msg.sender != address(positionManager)) revert WrongPhase();
    }
}
