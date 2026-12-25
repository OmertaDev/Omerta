// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IPoolManager} from "v4-core/interfaces/IPoolManager.sol";
import {PoolKey} from "v4-core/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "v4-core/types/PoolId.sol";
import {IERC721} from "@openzeppelin/contracts/token/ERC721/IERC721.sol";
import {Currency} from "v4-core/types/Currency.sol";
import {IHooks} from "v4-core/interfaces/IHooks.sol";
import {TickMath} from "v4-core/libraries/TickMath.sol";
import {IAllowanceTransfer} from "permit2/src/interfaces/IAllowanceTransfer.sol";
import {IPositionManager} from "../../lib/v4-periphery/src/interfaces/IPositionManager.sol";
import {Actions} from "../../lib/v4-periphery/src/libraries/Actions.sol";
import {GenesisPlayerSale, IGenesisPlayerIntegration, IGenesisInventoryToken} from "../GenesisPlayerSale.sol";
import {IOmertaRestrictedOMRV2} from "./IOmertaRestrictedOMRV2.sol";

interface IGenesisPositionManager {
    function permit2() external view returns (IAllowanceTransfer);
}

interface IGenesisAuctionOutcome {
    function endBlock() external view returns (uint64);
    function isGraduated() external view returns (bool);
    function tokensReceived() external view returns (bool);
}

interface IGenesisGatedAuction {
    function checkpoint() external;
    function lbpInitializationParams() external view returns (uint256, uint256, uint256);
    function fundsRecipient() external view returns (address);
    function launchGate() external view returns (address);
    function token() external view returns (address);
    function currency() external view returns (address);
    function claimsReady() external view returns (bool);
    function startBlock() external view returns (uint64);
    function blockNumberish() external view returns (uint256);
    function totalSupply() external view returns (uint128);
    function floorPrice() external view returns (uint256);
    function MAX_BID_PRICE() external view returns (uint256);
    function requiredCurrencyRaised() external view returns (uint256);
    function sweepCurrency() external;
}

interface IGenesisMarketHook {
    function authorized() external view returns (address);
    function poolKey() external view returns (PoolKey memory);
}

/// @notice Atomically joins the public auction proceeds into the current market's initial liquidity.
/// @dev Requires the guarded auction, not the deployed CCA/LBP factory. No best-effort migration:
/// initialization and position minting roll back together on any failure. The optional paired-sale
/// binding remains available for existing integrations; a public-only binding never uses that sale.
contract OmertaGenesisCoordinatorV2 is IGenesisPlayerIntegration, ReentrancyGuard {
    using PoolIdLibrary for PoolKey;
    uint16 public constant INITIAL_LP_BPS = 5000;
    uint256 public constant LIQUIDITY_LOCK_SECONDS = 90 days;
    IPoolManager public immutable poolManager;
    IPositionManager public immutable positionManager;
    IAllowanceTransfer public immutable permit2;
    IERC20 public immutable omr;
    address public immutable configurator;
    address public immutable liquidityOwner;
    address public immutable treasury;
    address public immutable vig;
    address public immutable founder;
    uint128 public immutable tokenReserve;
    uint256 public immutable chainId;
    bytes32 private immutable _managerHash;
    bytes32 private immutable _positionsHash;
    bytes32 private immutable _permitHash;
    bytes32 private immutable _tokenHash;
    int24 private immutable _lowerTick;
    int24 private immutable _upperTick;
    uint160 private immutable _lowerSqrt;
    uint160 private immutable _upperSqrt;
    bytes32 public auctionCodeHash;
    bytes32 public saleCodeHash;
    bytes32 public hookCodeHash;
    PoolKey private _key;
    IGenesisGatedAuction public auction;
    GenesisPlayerSale public playerSale;
    bool public publicOnly;
    uint256 public override playerPriceX96;
    uint256 public liquidityPriceX96;
    uint256 private _auctionClearingPriceX96;
    uint256 public liquidityPositionId;
    uint256 public migrationTimestamp;
    bool public override playerMigrationSucceeded;
    bool public inventoryFunded;
    bool private _migrating;
    mapping(address => uint256) public residualCredit;
    uint256 public totalOutstandingCredit;
    event Bound(address auction, address playerSale);
    event AuctionFinalized(uint256 priceX96);
    event Migrated(uint256 positionId, uint128 liquidity, uint256 publicProceeds, uint256 playerProceeds);
    event InventoryFunded(address indexed treasury, uint256 amount);
    event LiquidityReleased(uint256 indexed positionId, address indexed owner);
    event LiquidityLocked(uint256 indexed positionId, uint256 unlockTimestamp);
    event LiquidityFeesCollected(uint256 indexed positionId, address indexed owner);
    error BadConfiguration();
    error WrongPhase();
    error SettlementMismatch();

    constructor(
        IPoolManager manager_,
        IPositionManager positions_,
        IAllowanceTransfer permit2_,
        IERC20 token_,
        IHooks hook_,
        uint24 fee_,
        int24 spacing_,
        uint128 reserve_,
        address liquidityOwner_,
        address treasury_,
        address vig_,
        address founder_
    ) {
        if (
            address(manager_).code.length == 0 || address(positions_).code.length == 0
                || address(permit2_).code.length == 0 || address(token_).code.length == 0
                || address(hook_) == address(0) || spacing_ <= 0 || reserve_ == 0
                || reserve_ > uint128(type(int128).max) || liquidityOwner_ == address(0)
                || liquidityOwner_ == address(this) || treasury_ == address(0) || treasury_ == address(this)
                || vig_ == address(0) || vig_ == address(this) || founder_ == address(0) || founder_ == address(this)
                || address(positions_.poolManager()) != address(manager_)
                || address(IGenesisPositionManager(address(positions_)).permit2()) != address(permit2_)
        ) {
            revert BadConfiguration();
        }
        poolManager = manager_;
        positionManager = positions_;
        permit2 = permit2_;
        omr = token_;
        configurator = msg.sender;
        liquidityOwner = liquidityOwner_;
        tokenReserve = reserve_;
        treasury = treasury_;
        vig = vig_;
        founder = founder_;
        chainId = block.chainid;
        _managerHash = address(manager_).codehash;
        _positionsHash = address(positions_).codehash;
        _permitHash = address(permit2_).codehash;
        _tokenHash = address(token_).codehash;
        int24 lower = TickMath.minUsableTick(spacing_);
        int24 upper = TickMath.maxUsableTick(spacing_);
        _lowerTick = lower;
        _upperTick = upper;
        _lowerSqrt = TickMath.getSqrtPriceAtTick(lower);
        _upperSqrt = TickMath.getSqrtPriceAtTick(upper);
        _key = PoolKey(Currency.wrap(address(0)), Currency.wrap(address(token_)), fee_, spacing_, hook_);
    }

    function poolKey() external view returns (PoolKey memory) {
        return _key;
    }

    /// @notice Pull the fixed matching LP reserve only after the complete sale binding and policy seal.
    function fundInventory() external nonReentrant {
        IGenesisInventoryToken policy = IGenesisInventoryToken(address(omr));
        address source = policy.genesisTreasury();
        if (
            msg.sender != source || !policy.policySealed() || inventoryFunded || address(auction) == address(0)
                || block.chainid != chainId || address(omr).codehash != _tokenHash
                || address(auction).codehash != auctionCodeHash
                || (!publicOnly && address(playerSale).codehash != saleCodeHash)
                || auction.blockNumberish() >= auction.startBlock() || tokenReserve < minimumTokenReserve()
        ) revert WrongPhase();
        inventoryFunded = true;
        uint256 beforeBalance = omr.balanceOf(address(this));
        _erc20Call(abi.encodeCall(IERC20.transferFrom, (source, address(this), tokenReserve)));
        if (omr.balanceOf(address(this)) - beforeBalance != tokenReserve) revert SettlementMismatch();
        emit InventoryFunded(source, tokenReserve);
    }

    /// @notice One-time deployment binding; addresses cannot be changed once the sale is configured.
    function bind(IGenesisGatedAuction auction_, GenesisPlayerSale sale_) external {
        _bind(auction_, sale_, false);
    }

    /// @notice Bind a single public auction with no reserved sale, eligibility root or follow-on window.
    function bindPublicAuction(IGenesisGatedAuction auction_) external {
        _bind(auction_, GenesisPlayerSale(address(0)), true);
    }

    function _bind(IGenesisGatedAuction auction_, GenesisPlayerSale sale_, bool publicOnly_) private {
        if (
            msg.sender != configurator || address(auction) != address(0) || address(auction_).code.length == 0
                || auction_.fundsRecipient() != address(this) || auction_.launchGate() != address(this)
                || auction_.currency() != address(0) || auction_.token() != address(omr)
                || auction_.blockNumberish() >= auction_.startBlock() || address(_key.hooks).code.length == 0
                || (!publicOnly_
                    && (address(sale_).code.length == 0
                        || address(sale_.integration()) != address(this)
                        || address(sale_.token()) != address(omr)))
        ) {
            revert BadConfiguration();
        }
        IGenesisMarketHook marketHook = IGenesisMarketHook(address(_key.hooks));
        if (
            marketHook.authorized() != address(this)
                || PoolId.unwrap(marketHook.poolKey().toId()) != PoolId.unwrap(_key.toId())
        ) revert BadConfiguration();
        auctionCodeHash = address(auction_).codehash;
        if (!publicOnly_) saleCodeHash = address(sale_).codehash;
        hookCodeHash = address(_key.hooks).codehash;
        publicOnly = publicOnly_;
        auction = auction_;
        playerSale = sale_;
        if (tokenReserve < minimumTokenReserve()) revert BadConfiguration();
        emit Bound(address(auction_), address(sale_));
    }

    /// @notice Public proceeds (plus paired player-sale inventory when enabled) cannot exceed supply times price.
    function minimumTokenReserve() public view returns (uint256) {
        if (address(auction) == address(0)) revert WrongPhase();
        uint256 floor = auction.floorPrice();
        uint256 maximum = auction.MAX_BID_PRICE();
        uint256 supply = uint256(auction.totalSupply()) + (publicOnly ? 0 : playerSale.inventory());
        if (
            floor < (uint256(1) << 32) + 1 || maximum < floor || maximum > type(uint160).max || supply == 0
                || supply > uint256(1) << 100
        ) revert BadConfiguration();
        uint160 upper = _upperSqrt;
        uint160 lower = _lowerSqrt;
        uint160 largestSqrt = _sqrtPrice(floor);
        uint160 smallestSqrt = _sqrtPrice(maximum);
        if (smallestSqrt <= lower || largestSqrt >= upper / 2) revert BadConfiguration();
        uint256 share = _mulDivUp(supply, INITIAL_LP_BPS, 10_000);
        // Paired-sale mode scales per-wallet ETH ceiling rounding headroom into OMR base units at floor price
        // so multi-participant floor fills never fail liq1 < liq0 on migrate().
        uint256 shareWithPad = share;
        if (!publicOnly) {
            uint256 ethRoundPad = _mulDivUp(10_000, INITIAL_LP_BPS, 10_000);
            shareWithPad += _mulDivUp(ethRoundPad, uint256(1) << 96, floor);
        }
        uint256 required = _mulDivUp(shareWithPad, upper, upper - largestSqrt) + 2;
        uint256 roundingBudget = 100 * ((((uint256(1) << 96) + smallestSqrt - 1) / smallestSqrt) + 2);
        uint256 minimumRaise = auction.requiredCurrencyRaised();
        if (
            Math.mulDiv(minimumRaise, INITIAL_LP_BPS, 10_000) < roundingBudget
                || minimumRaise < ((maximum + (uint256(1) << 96) - 1) >> 96)
        ) {
            revert BadConfiguration();
        }
        return required;
    }

    function _mulDivUp(uint256 x, uint256 y, uint256 d) private pure returns (uint256 r) {
        r = Math.mulDiv(x, y, d);
        if (mulmod(x, y, d) != 0) ++r;
    }

    /// @notice Acceptance checks remain effective even if inventory was directly donated/notified.
    function genesisBidsOpen() external view returns (bool) {
        return address(auction) != address(0) && inventoryFunded && !playerMigrationSucceeded
            && block.chainid == chainId && address(auction).codehash == auctionCodeHash
            && IOmertaRestrictedOMRV2(address(omr)).policySealed() && tokenReserve >= minimumTokenReserve()
            && omr.balanceOf(address(this)) >= tokenReserve;
    }

    function _sqrtPrice(uint256 price) private pure returns (uint160) {
        return uint160(Math.sqrt(Math.mulDiv(uint256(1) << 192, uint256(1) << 96, price)));
    }

    /// @notice Finality and graduation are enforced by the auction's initialization-parameter read.
    function checkpointAuction() external nonReentrant {
        if (address(auction) == address(0) || playerPriceX96 != 0) revert WrongPhase();
        auction.checkpoint();
        (uint256 price, uint256 sold, uint256 proceeds) = auction.lbpInitializationParams();
        if (price == 0 || sold == 0 || proceeds == 0) revert SettlementMismatch();
        // Clamp LP and paired-sale pricing to the realized sale average unconditionally so a tiny
        // terminal bid can never inflate initial LP price in either public-only or paired-sale mode.
        uint256 clampedPrice = Math.min(
            price, Math.max(auction.floorPrice(), Math.mulDiv(proceeds, uint256(1) << 96, sold, Math.Rounding.Ceil))
        );
        _auctionClearingPriceX96 = price;
        liquidityPriceX96 = clampedPrice;
        playerPriceX96 = clampedPrice;
        emit AuctionFinalized(clampedPrice);
    }

    function playerClaimsOpen() external view override returns (bool) {
        return playerMigrationSucceeded && auction.claimsReady();
    }

    function migrate() public nonReentrant {
        if (playerPriceX96 == 0 || playerMigrationSucceeded || _migrating) revert WrongPhase();
        _migrating = true;
        if (publicOnly || playerSale.cancelled()) {
            this.finalizePlayerProceeds();
        } else {
            playerSale.releaseProceeds();
        }
        _migrating = false;
        if (!playerMigrationSucceeded) revert SettlementMismatch();
    }

    /// @dev Callback intentionally has no second reentrancy guard: migrate holds the outer guard.
    function finalizePlayerProceeds() external payable override {
        if (!_migrating || playerMigrationSucceeded) revert WrongPhase();
        if (msg.sender == address(this)) {
            if ((!publicOnly && !playerSale.cancelled()) || msg.value != 0) revert WrongPhase();
        } else if (
            publicOnly || msg.sender != address(playerSale)
                || !playerSale.released() || msg.value != playerSale.totalAccepted()
        ) {
            revert WrongPhase();
        }
        _initializeLiquidity(msg.value);
    }

    /// @notice A timed-out player tranche refunds its buyers without permanently locking public buyers.
    function migratePublicAfterCancellation() external {
        if (publicOnly || !playerSale.cancelled()) revert WrongPhase();
        migrate();
    }

    function _checkCoreHashes() private view {
        if (
            block.chainid != chainId || address(_key.hooks).codehash != hookCodeHash
                || address(poolManager).codehash != _managerHash
                || address(positionManager).codehash != _positionsHash || address(omr).codehash != _tokenHash
        ) revert WrongPhase();
    }

    function _initializeLiquidity(uint256 playerProceeds) private {
        _checkCoreHashes();
        if (
            address(auction).codehash != auctionCodeHash
                || (!publicOnly && address(playerSale).codehash != saleCodeHash)
                || address(permit2).codehash != _permitHash
        ) revert WrongPhase();
        uint256 beforeSweep = address(this).balance;
        (uint256 price,, uint256 publicProceeds) = auction.lbpInitializationParams();
        if (price != _auctionClearingPriceX96) revert SettlementMismatch();
        auction.sweepCurrency();
        if (address(this).balance - beforeSweep != publicProceeds) revert SettlementMismatch();
        uint256 total = publicProceeds + playerProceeds;
        uint256 nativeBudget = Math.mulDiv(total, INITIAL_LP_BPS, 10_000);
        if (
            nativeBudget == 0 || nativeBudget > uint128(type(int128).max) || omr.balanceOf(address(this)) < tokenReserve
        ) revert SettlementMismatch();
        uint160 sqrtPrice = _sqrtPrice(liquidityPriceX96);
        if (sqrtPrice < TickMath.MIN_SQRT_PRICE || sqrtPrice >= TickMath.MAX_SQRT_PRICE) revert SettlementMismatch();
        PoolKey memory key = _key;
        if (uint160(uint256(poolManager.extsload(keccak256(abi.encode(key.toId(), bytes32(uint256(6))))))) != 0) {
            revert WrongPhase();
        }
        poolManager.initialize(key, sqrtPrice);
        int24 lower = _lowerTick;
        int24 upper = _upperTick;
        uint160 upperSqrt = _upperSqrt;
        uint256 liq0 = sqrtPrice < upperSqrt
            ? Math.mulDiv(nativeBudget, Math.mulDiv(sqrtPrice, upperSqrt, uint256(1) << 96), upperSqrt - sqrtPrice)
            : 0;
        uint256 liq1 = sqrtPrice > _lowerSqrt
            ? Math.mulDiv(tokenReserve, uint256(1) << 96, sqrtPrice - _lowerSqrt)
            : 0;
        uint256 liq = liq0 < liq1 ? liq0 : liq1;
        if (liq0 == 0 || liq1 == 0 || liq > type(uint128).max) revert SettlementMismatch();
        uint128 liquidity = uint128(liq);
        uint256 positionId = positionManager.nextTokenId();
        bytes[] memory params = new bytes[](3);
        params[0] = abi.encode(
            key, lower, upper, uint256(liquidity), uint128(nativeBudget), tokenReserve, address(this), bytes("")
        );
        params[1] = abi.encode(key.currency0, key.currency1);
        params[2] = abi.encode(key.currency0, address(this));
        _erc20Approve(address(permit2), tokenReserve);
        permit2.approve(address(omr), address(positionManager), tokenReserve, uint48(block.timestamp));
        uint256 nativeBefore = address(this).balance;
        uint256 positionManagerDust = address(positionManager).balance;
        uint256 tokenBefore = omr.balanceOf(address(this));
        positionManager.modifyLiquidities{value: nativeBudget}(
            abi.encode(
                abi.encodePacked(uint8(Actions.MINT_POSITION), uint8(Actions.SETTLE_PAIR), uint8(Actions.SWEEP)), params
            ),
            block.timestamp
        );
        permit2.approve(address(omr), address(positionManager), 0, 0);
        _erc20Approve(address(permit2), 0);
        (PoolKey memory positionKey,) = positionManager.getPoolAndPositionInfo(positionId);
        if (
            PoolId.unwrap(positionKey.toId()) != PoolId.unwrap(key.toId())
                || IERC721(address(positionManager)).ownerOf(positionId) != address(this)
        ) revert SettlementMismatch();
        if (
            positionManager.getPositionLiquidity(positionId) != liquidity
                || address(this).balance >= nativeBefore + positionManagerDust
                || omr.balanceOf(address(this)) >= tokenBefore
        ) revert SettlementMismatch();
        uint256 spent = nativeBefore + positionManagerDust - address(this).balance;
        // Full-range liquidity arithmetic leaves rounding dust; bound it to 1% of the LP budget.
        if (spent > nativeBudget || spent < Math.mulDiv(nativeBudget, 9900, 10_000)) revert SettlementMismatch();
        uint256 residual = total - spent;
        uint256 tShare = Math.mulDiv(residual, 4000, 10_000);
        uint256 vShare = Math.mulDiv(residual, 3600, 10_000);
        residualCredit[treasury] += tShare;
        residualCredit[vig] += vShare;
        residualCredit[founder] += residual - tShare - vShare;
        totalOutstandingCredit += residual;
        playerMigrationSucceeded = true;
        liquidityPositionId = positionId;
        migrationTimestamp = block.timestamp;
        emit Migrated(positionId, liquidity, publicProceeds, playerProceeds);
        emit LiquidityLocked(positionId, liquidityUnlockTimestamp());
    }

    /// @notice The time lock begins only after the complete migration succeeds.
    function liquidityUnlockTimestamp() public view returns (uint256) {
        return playerMigrationSucceeded ? migrationTimestamp + LIQUIDITY_LOCK_SECONDS : 0;
    }

    /// @notice Collect earned LP fees to the fixed owner without removing principal or releasing the NFT.
    function collectLiquidityFees() external nonReentrant {
        uint256 id = liquidityPositionId;
        _checkCoreHashes();
        if (
            !playerMigrationSucceeded || id == 0
                || IERC721(address(positionManager)).ownerOf(id) != address(this)
        ) revert WrongPhase();
        uint128 principal = positionManager.getPositionLiquidity(id);
        (PoolKey memory key,) = positionManager.getPoolAndPositionInfo(id);
        if (principal == 0 || PoolId.unwrap(key.toId()) != PoolId.unwrap(_key.toId())) revert SettlementMismatch();
        bytes[] memory params = new bytes[](2);
        // A zero-liquidity decrease credits only earned fees in the canonical PositionManager.
        params[0] = abi.encode(id, uint256(0), uint128(0), uint128(0), bytes(""));
        params[1] = abi.encode(key.currency0, key.currency1, liquidityOwner);
        positionManager.modifyLiquidities(
            abi.encode(abi.encodePacked(uint8(Actions.DECREASE_LIQUIDITY), uint8(Actions.TAKE_PAIR)), params),
            block.timestamp
        );
        if (
            IERC721(address(positionManager)).ownerOf(id) != address(this)
                || positionManager.getPositionLiquidity(id) != principal
        ) revert SettlementMismatch();
        emit LiquidityFeesCollected(id, liquidityOwner);
    }

    /// @notice Anyone can release the NFT after both the claim cliff and 90 days following migration.
    function releaseLiquidity() external nonReentrant {
        uint256 id = liquidityPositionId;
        if (
            !playerMigrationSucceeded || id == 0 || !auction.claimsReady()
                || block.timestamp < liquidityUnlockTimestamp() || block.chainid != chainId
                || address(auction).codehash != auctionCodeHash || address(positionManager).codehash != _positionsHash
        ) revert WrongPhase();
        liquidityPositionId = 0;
        IERC721(address(positionManager)).transferFrom(address(this), liquidityOwner, id);
        emit LiquidityReleased(id, liquidityOwner);
    }

    function withdrawResidual() external nonReentrant {
        _withdrawResidual(msg.sender, payable(msg.sender));
    }

    /// @notice Permissionless push to a contract beneficiary, or beneficiary-authorized redirect.
    function withdrawResidualTo(address beneficiary, address payable recipient) external nonReentrant {
        if (
            beneficiary == address(0) || recipient == address(0) || recipient == address(this)
                || (beneficiary != msg.sender && recipient != beneficiary)
        ) revert SettlementMismatch();
        _withdrawResidual(beneficiary, recipient);
    }

    function _withdrawResidual(address beneficiary, address payable recipient) private {
        uint256 amount = residualCredit[beneficiary];
        residualCredit[beneficiary] = 0;
        totalOutstandingCredit -= amount;
        (bool ok,) = recipient.call{value: amount}("");
        if (!ok) revert SettlementMismatch();
    }

    /// @notice Recover accidental ETH donations or PositionManager dust without touching any residual credit.
    function recoverEthSurplus() external nonReentrant {
        if (msg.sender != treasury) revert WrongPhase();
        uint256 balance = address(this).balance;
        if (balance <= totalOutstandingCredit) revert WrongPhase();
        (bool ok,) = treasury.call{value: balance - totalOutstandingCredit}("");
        if (!ok) revert SettlementMismatch();
    }

    function recoverTokenDust() external nonReentrant {
        if (!playerMigrationSucceeded) {
            if (
                block.chainid != chainId || address(auction) == address(0)
                    || address(auction).codehash != auctionCodeHash
                    || (!publicOnly && (address(playerSale).codehash != saleCodeHash || !playerSale.cancelled()))
                    || auction.blockNumberish() < IGenesisAuctionOutcome(address(auction)).endBlock()
            ) revert WrongPhase();
            // An unactivated auction cannot accept bids, and checkpointing it always reverts.
            if (IGenesisAuctionOutcome(address(auction)).tokensReceived()) {
                auction.checkpoint();
                if (IGenesisAuctionOutcome(address(auction)).isGraduated()) revert WrongPhase();
            }
        }
        _erc20Call(abi.encodeCall(IERC20.transfer, (treasury, omr.balanceOf(address(this)))));
    }

    function _erc20Call(bytes memory data) private {
        (bool ok, bytes memory ret) = address(omr).call(data);
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool)))) revert SettlementMismatch();
    }

    function _erc20Approve(address spender, uint256 amount) private {
        (bool ok, bytes memory ret) = address(omr).call(abi.encodeCall(IERC20.approve, (spender, amount)));
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool)))) {
            _erc20Call(abi.encodeCall(IERC20.approve, (spender, 0)));
            _erc20Call(abi.encodeCall(IERC20.approve, (spender, amount)));
        }
    }

    receive() external payable {
        if (msg.sender != address(auction) && msg.sender != address(positionManager)) revert WrongPhase();
    }
}
