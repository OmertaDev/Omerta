// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {Script, console2} from "forge-std/Script.sol";
import {stdJson} from "forge-std/StdJson.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IPoolManager} from "v4-core/interfaces/IPoolManager.sol";
import {IHooks} from "v4-core/interfaces/IHooks.sol";
import {Hooks} from "v4-core/libraries/Hooks.sol";
import {PoolKey} from "v4-core/types/PoolKey.sol";
import {Currency} from "v4-core/types/Currency.sol";
import {IAllowanceTransfer} from "permit2/src/interfaces/IAllowanceTransfer.sol";
import {IPositionManager} from "../lib/v4-periphery/src/interfaces/IPositionManager.sol";
import {IPositionDescriptor} from "../lib/v4-periphery/src/interfaces/IPositionDescriptor.sol";
import {IWETH9} from "../lib/v4-periphery/src/interfaces/external/IWETH9.sol";
import {IOmertaRestrictedOMRV2} from "../src/market-v2/IOmertaRestrictedOMRV2.sol";
import {OmertaHookV2} from "../src/market-v2/OmertaHookV2.sol";
import {OmertaEthRewardsV2} from "../src/market-v2/OmertaEthRewardsV2.sol";
import {AuctionParameters} from "../src/genesis-auction/vendor/cca/interfaces/IContinuousClearingAuction.sol";
import {IFeeRevenueRouter} from "../src/FeeRevenueRouter.sol";

interface IWave1PoolPolicyCheck {
    function TRADE_FEE_BPS() external view returns (uint16);
    function MAX_HOOK_FEE_BPS() external view returns (uint16);
    function rewardsRecipient() external view returns (address);
}

interface IWave1RestrictedOmrSetup {
    function bindSettlementManager(address manager, bytes32 expectedRuntimeHash) external;
    function setOperator(address operator, IOmertaRestrictedOMRV2.OperatorRole role, bytes32 expectedRuntimeHash)
        external;
    function setGuardianProtected(address operator, bool protected) external;
    function setContractHolder(address holder, bytes32 expectedRuntimeHash) external;
    function setGuardian(address next) external;
    function sealPolicy() external;
    function approve(address spender, uint256 amount) external returns (bool);
}

interface IWave1SwapRouterSetup {
    function bindStakingVault(address vault) external;
}

interface IWave1Create1Anchor {
    function deploy(bytes memory creationCode) external returns (address);
}

interface IWave1EthStakingSetup {
    function setDistributor(address distributor_, bytes32 runtimeHash) external;
    function setSwapRouter(address router_, bytes32 runtimeHash) external;
    function activate() external;
}

interface IWave1EthRewardsSetup {
    function setGuardian(address next) external;
}

interface IWave1GenesisCoordinatorSetup {
    function bindPublicAuction(address auction_) external;
    function minimumTokenReserve() external view returns (uint256);
    function fundInventory() external;
}

interface IWave1GuardedAuctionSetup {
    function fundInventory() external;
}

interface IWave1GameCustodySetup {
    function setGuardian(address next) external;
    function setRequiredReserve(uint256 amount) external;
    function fundReserve(uint256 amount) external;
    function activate() external;
}

interface IWave1FeesSetup {
    function setNonMintRouter(IFeeRevenueRouter router_) external;
}

/// @notice Canonical Wave 1 + Route B Public Genesis deployment script for Ink (chainId = 57073) & Robinhood Chain (chainId = 4663).
/// @dev Deploys all 22 Wave 1 Tier 1 contract instances (21 unique artifacts) in exact dependency order:
///      - Market V2 Core (12): OmertaRestrictedOMRV2, 2x OmertaReserveFundingV2, OmertaEthStakingV2,
///        OmertaCreate1AnchorV2 (isolates OmertaEthRewardsV2 from EOA nonce drift), OmertaPoolManagerV2,
///        OmertaPositionDescriptorV2, OmertaPositionManagerV2, OmertaSwapRouterV2, OmertaHookV2 (CREATE2),
///        OmertaMarketStateV2, OmertaEthRewardsV2 (nonce-1 anchor)
///      - Route B Ungated Public Genesis (2): OmertaGenesisCoordinatorV2 (deployed directly from a clean,
///        undelegated deployer EOA at contiguous nonce #10 so configurator == deployer, referencing
///        CREATE2-predicted hook), OmertaGuardedAuction (60M OMR, 20 ETH, native OP Stack block.number on Ink
///        or Arbitrum Orbit ArbSys L2 clock on 4663)
///      - Game OMR Custody (1): OmertaGameCustodyV2 (bound to OmertaGenesisCoordinatorV2)
///      - Non-OMR Tier 1 Economic & Identity Rails (7): OmertaFees, FeeRevenueRouter, DynastyNFT, StreetDeed,
///        OmertaWorkEscrowV2 (Native Circle USDC on Ink 57073; USDG on 4663), OmertaStreetDeedAccountV2, OmertaStreetDeedSettlementV2
///      Explicitly defers GearVault, StockVault, StabilityController, InventoryBond, Turf*, CommitmentVault,
///      and ArbitrageV2 to Wave 2/3. Dry-run by default; on Ink (57073) standard `--broadcast --slow` matches
///      local simulation 1:1 (no ArbSys precompile). For Robinhood Chain (4663) pass `--broadcast --slow --skip-simulation`
///      and refresh Safe Setup call #7 via `encodeLiveGuardedAuctionOperatorCall(guardedAuction)`.
contract DeployWave1Mainnet is Script {
    using stdJson for string;

    uint256 internal constant INK_MAINNET_CHAIN_ID = 57073;
    uint256 internal constant ROBINHOOD_MAINNET_CHAIN_ID = 4663;
    address internal constant ARBSYS = 0x0000000000000000000000000000000000000064;
    address internal constant CANONICAL_CREATE2_FACTORY = 0x4e59b44847b379578588920cA78FbF26c0B4956C;
    address internal constant CANONICAL_PERMIT2 = 0x000000000022D473030F116dDEE9F6B43aC78BA3;
    address internal constant INK_MAINNET_WETH9 = 0x4200000000000000000000000000000000000006;
    address internal constant INK_MAINNET_USDC = 0x2D270e6886d130D724215A266106e6832161EAEd;
    address internal constant ROBINHOOD_MAINNET_WETH9 = 0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73;
    address internal constant ROBINHOOD_MAINNET_USDG = 0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168;
    address internal constant CANONICAL_ERC6551_REGISTRY = 0x000000006551c19487814612e58FE06813775758;

    uint128 internal constant ROUTE_B_PUBLIC_SUPPLY = 60_000_000 ether;
    uint128 internal constant ROUTE_B_MIN_RAISE_WEI = 20 ether;
    uint128 internal constant DEFAULT_GENESIS_TOKEN_RESERVE = 30_001_000 ether;
    uint256 internal constant FIXED_OMR_SUPPLY = 100_000_000 ether;
    uint64 internal constant DEFAULT_INK_3D_BLOCKS = 259_200; // 3 days @ 1s Ink OP Stack block
    uint64 internal constant DEFAULT_INK_5D_BLOCKS = 432_000; // 5 days @ 1s Ink OP Stack block
    uint64 internal constant DEFAULT_ROBINHOOD_3D_BLOCKS = 2_340_000; // ~3 days @ ~111ms Robinhood Chain L2 block
    uint64 internal constant DEFAULT_ROBINHOOD_5D_BLOCKS = 3_900_000; // ~5 days @ ~111ms Robinhood Chain L2 block
    uint256 internal constant MPS_TOTAL = 10_000_000;

    uint160 internal constant HOOK_FLAGS = uint160(
        Hooks.BEFORE_INITIALIZE_FLAG | Hooks.AFTER_INITIALIZE_FLAG | Hooks.AFTER_ADD_LIQUIDITY_FLAG
            | Hooks.AFTER_REMOVE_LIQUIDITY_FLAG | Hooks.BEFORE_SWAP_FLAG | Hooks.AFTER_SWAP_FLAG
            | Hooks.AFTER_SWAP_RETURNS_DELTA_FLAG
    );
    uint160 internal constant LABS_REVIEW_PREFIX = 0x91;
    uint256 internal constant MAX_SALT_ATTEMPTS = 250_000;

    error ChainIdMismatch();
    error FeePolicyDrift();
    error InvalidAddress();
    error InvalidSafeContract();
    error DelegatedEoaDisallowed();
    error RoleSeparationViolation();
    error InvalidAuctionSchedule();
    error InvalidGenesisInventory();
    error HookMiningFailed();
    error CounterfactualAddressMismatch();

    struct Wave1Config {
        uint256 expectedChainId;
        bool requireSafeContract;
        bool requireCommunitySafeContract;
        // Core governance & operational roles (strictly distinct where enforced)
        address governanceSafe;
        address guardian;
        address keeper;
        address voucherSigner;
        address nftSigner;
        // Immutable Market V2 & FeeRevenueRouter recipients
        address developerRecipient;
        address rwaRecipient;
        address communityRecipient;
        address vigRecipient;
        address liquidityOwner;
        // Canonical Ink (57073) / Robinhood Chain (4663) external infrastructure
        address permit2;
        address create2Factory;
        address weth9;
        address stablecoin;
        address erc6551Registry;
        bytes32 erc6551Salt;
        // Pool & MarketState calibration
        uint24 poolFee;
        int24 tickSpacing;
        uint24 surgeFullTicks;
        uint32 epochDuration;
        uint128 marketStateRequiredLiquidity;
        uint64 marketStateMaxAge;
        uint24 marketStateFullStressTicks;
        // Route B Public Genesis Auction parameters
        uint128 auctionSupply;
        uint128 genesisTokenReserve;
        uint128 requiredCurrencyRaised;
        uint64 auctionStartBlock;
        uint64 auctionDurationBlocks;
        // ETH rewards policy
        OmertaEthRewardsV2.Policy rewardsPolicy;
        // Game Custody, Fees & NFT parameters
        uint256 gameCustodyDailyCapOmr;
        uint256 gameCustodyRequiredReserve;
        uint256 mintFeeWei;
        uint256 respawnFeeWei;
        string dynastyBaseUri;
        uint96 dynastyRoyaltyBps;
        uint256 dynastyDailyMintCap;
        string deedImageBase;
        string deedExternalBase;
        uint256 deedDailyMintCap;
    }

    struct Wave1Deployment {
        // Market V2 Core + Route B Genesis + Custody (15 contracts)
        address omr;
        address polFunding;
        address reserveFunding;
        address ethStaking;
        address rewardsAnchor;
        address poolManager;
        address positionDescriptor;
        address positionManager;
        address swapRouter;
        address genesisCoordinator;
        address hook;
        bytes32 hookSalt;
        address guardedAuction;
        address marketState;
        address ethRewards;
        address gameCustody;
        // Non-OMR Tier 1 Economic & Identity Rails (7 contracts)
        address omertaFees;
        address feeRevenueRouter;
        address dynastyNft;
        address streetDeed;
        address workEscrow;
        address streetDeedAccountImpl;
        address streetDeedSettlement;
    }

    function verifyCanonicalParams() public view {
        string memory raw = vm.readFile("config/market-v2-params.json");
        if (
            raw.readUint(".tradeFeeBps") != 400 || raw.readUint(".minTradeFeeBps") != 50
                || raw.readUint(".baseFeeBps") != 350 || raw.readUint(".stakingRewardsBps") != 50
                || raw.readUint(".maxHookSurchargeBps") != 50 || raw.readUint(".maxProtocolChargeBps") != 450
                || raw.readUint(".lpFeeBps") != 30 || raw.readUint(".splits.developerBps") != 127
                || raw.readUint(".splits.rwaBps") != 51 || raw.readUint(".splits.communityBps") != 76
                || raw.readUint(".splits.polBps") != 96 || raw.readUint(".splits.stakingEthRewardsBps") != 50
                || raw.readUint(".router.sellLimitBps") != 3300 || raw.readUint(".router.sellWindowHours") != 24
        ) revert FeePolicyDrift();
    }

    /// @notice Returns the active auction block clock matching `BlockNumberish`:
    ///         `ArbSys.arbBlockNumber()` on Arbitrum Orbit (Robinhood Chain 4663), `block.number` fallback in local EVM.
    function currentAuctionClock() public view returns (uint256) {
        if (ARBSYS.code.length != 0) {
            (bool ok, bytes memory data) = ARBSYS.staticcall{gas: 50_000}(abi.encodeWithSignature("arbBlockNumber()"));
            if (ok && data.length == 32) return abi.decode(data, (uint256));
        }
        return block.number;
    }

    function validateWave1Config(Wave1Config memory cfg, address deployer) public view {
        verifyCanonicalParams();
        bool isInk = cfg.expectedChainId == INK_MAINNET_CHAIN_ID;
        bool isRobinhood = cfg.expectedChainId == ROBINHOOD_MAINNET_CHAIN_ID;
        if (block.chainid != cfg.expectedChainId || (!isInk && !isRobinhood)) {
            revert ChainIdMismatch();
        }
        if (
            deployer == address(0) || cfg.governanceSafe == address(0) || cfg.guardian == address(0)
                || cfg.keeper == address(0) || cfg.voucherSigner == address(0) || cfg.nftSigner == address(0)
                || cfg.developerRecipient == address(0) || cfg.rwaRecipient == address(0)
                || cfg.communityRecipient == address(0) || cfg.vigRecipient == address(0)
                || cfg.liquidityOwner == address(0) || cfg.permit2 == address(0) || cfg.create2Factory == address(0)
                || cfg.weth9 == address(0) || cfg.stablecoin == address(0) || cfg.erc6551Registry == address(0)
        ) revert InvalidAddress();
        if (
            cfg.guardian == cfg.keeper || cfg.guardian == cfg.governanceSafe || cfg.keeper == cfg.governanceSafe
                || deployer == cfg.governanceSafe || cfg.voucherSigner == cfg.governanceSafe
                || cfg.nftSigner == cfg.governanceSafe || cfg.guardian == cfg.voucherSigner
                || cfg.guardian == cfg.nftSigner
        ) revert RoleSeparationViolation();
        if (_isEip7702Delegation(deployer)) revert DelegatedEoaDisallowed();
        if (cfg.requireSafeContract && (cfg.governanceSafe.code.length == 0 || _isEip7702Delegation(cfg.governanceSafe))) {
            revert InvalidSafeContract();
        }
        if (
            cfg.requireCommunitySafeContract && cfg.communityRecipient != cfg.governanceSafe
                && (cfg.communityRecipient.code.length == 0 || _isEip7702Delegation(cfg.communityRecipient))
        ) revert InvalidSafeContract();
        address expectedWeth9 = isInk ? INK_MAINNET_WETH9 : ROBINHOOD_MAINNET_WETH9;
        address expectedStablecoin = isInk ? INK_MAINNET_USDC : ROBINHOOD_MAINNET_USDG;
        if (
            cfg.permit2 != CANONICAL_PERMIT2 || cfg.permit2.code.length == 0 || cfg.create2Factory.code.length == 0
                || cfg.weth9 != expectedWeth9 || cfg.weth9.code.length == 0
                || cfg.stablecoin != expectedStablecoin || cfg.stablecoin.code.length == 0
                || cfg.erc6551Registry != CANONICAL_ERC6551_REGISTRY || cfg.erc6551Registry.code.length == 0
        ) revert InvalidAddress();
        address[5] memory recipients = [
            cfg.developerRecipient,
            cfg.rwaRecipient,
            cfg.communityRecipient,
            cfg.vigRecipient,
            cfg.liquidityOwner
        ];
        for (uint256 i; i < recipients.length; ++i) {
            address r = recipients[i];
            if (_isEip7702Delegation(r)) revert DelegatedEoaDisallowed();
            if (
                r == cfg.permit2 || r == cfg.create2Factory || r == cfg.weth9 || r == cfg.stablecoin
                    || r == cfg.erc6551Registry || r == cfg.guardian || r == cfg.keeper
                    || r == cfg.voucherSigner || r == cfg.nftSigner
            ) revert RoleSeparationViolation();
        }
        if (cfg.poolFee != 3000 || cfg.tickSpacing != 60) revert FeePolicyDrift();
        if (
            cfg.auctionSupply != ROUTE_B_PUBLIC_SUPPLY || cfg.requiredCurrencyRaised != ROUTE_B_MIN_RAISE_WEI
                || cfg.genesisTokenReserve == 0
                || uint256(cfg.auctionSupply) + uint256(cfg.genesisTokenReserve) + cfg.gameCustodyRequiredReserve
                    > FIXED_OMR_SUPPLY
        ) revert InvalidGenesisInventory();
        if (
            cfg.auctionStartBlock <= currentAuctionClock() || cfg.auctionDurationBlocks == 0
                || cfg.auctionDurationBlocks > MPS_TOTAL
        ) {
            revert InvalidAuctionSchedule();
        }
        if (
            cfg.gameCustodyDailyCapOmr == 0 || cfg.gameCustodyDailyCapOmr % 1e12 != 0
                || (cfg.gameCustodyRequiredReserve != 0 && cfg.gameCustodyRequiredReserve % 1e12 != 0)
        ) revert InvalidGenesisInventory();
        if (
            cfg.mintFeeWei == 0 || cfg.respawnFeeWei == 0 || cfg.dynastyRoyaltyBps > 10_000
                || cfg.dynastyDailyMintCap == 0 || cfg.deedDailyMintCap == 0
        ) revert FeePolicyDrift();
    }

    /// @notice Computes minimally UP-aligned Q96 floor price and 1% price tick spacing for Route B.
    function computeRouteBAuctionPricing(uint128 supply, uint128 minRaiseWei)
        public
        pure
        returns (uint256 floorPrice, uint256 tickSpacing)
    {
        uint256 q96 = uint256(1) << 96;
        uint256 rawFloorCeil = (uint256(minRaiseWei) * q96 + uint256(supply) - 1) / uint256(supply);
        tickSpacing = (rawFloorCeil + 99) / 100;
        floorPrice = tickSpacing * 100;
    }

    /// @notice Encodes a bounded 128-segment uniform CCA issuance schedule totaling exactly 10,000,000 MPS.
    function encodeUniformAuctionSteps(uint64 durationBlocks) public pure returns (bytes memory stepsData) {
        if (durationBlocks == 0 || durationBlocks > MPS_TOTAL) revert InvalidAuctionSchedule();
        uint256 blocks = uint256(durationBlocks);
        uint256 segments = blocks < 128 ? blocks : 128;
        uint256 priorBlock;
        uint256 priorMps;
        uint24 lastRate;
        uint40 lastDelta;
        bool hasLast;

        for (uint256 i = 1; i <= segments; ++i) {
            uint256 boundary = (blocks * i) / segments;
            uint256 cumulative = (MPS_TOTAL * boundary) / blocks;
            uint256 delta = boundary - priorBlock;
            uint256 issued = cumulative - priorMps;
            uint256 rate = issued / delta;
            uint256 remainder = issued % delta;
            if (remainder != 0) {
                uint24 hiRate = uint24(rate + 1);
                uint40 hiDelta = uint40(remainder);
                if (hasLast && lastRate == hiRate) {
                    lastDelta += hiDelta;
                } else {
                    if (hasLast) stepsData = abi.encodePacked(stepsData, lastRate, lastDelta);
                    lastRate = hiRate;
                    lastDelta = hiDelta;
                    hasLast = true;
                }
            }
            uint256 loDeltaNum = delta - remainder;
            if (loDeltaNum != 0) {
                uint24 loRate = uint24(rate);
                uint40 loDelta = uint40(loDeltaNum);
                if (hasLast && lastRate == loRate) {
                    lastDelta += loDelta;
                } else {
                    if (hasLast) stepsData = abi.encodePacked(stepsData, lastRate, lastDelta);
                    lastRate = loRate;
                    lastDelta = loDelta;
                    hasLast = true;
                }
            }
            priorBlock = boundary;
            priorMps = cumulative;
        }
        if (hasLast) stepsData = abi.encodePacked(stepsData, lastRate, lastDelta);
    }

    /// @notice Deploys the complete 22-instance (21-artifact) Wave 1 + Route B stack (Ink 57073 primary; Robinhood 4663 supported).
    /// @param deployer The address whose CREATE nonce owns the deployments (`vm.readCallers()` in broadcast, `address(this)` in tests).
    function deployWave1(Wave1Config memory cfg, address deployer) public returns (Wave1Deployment memory out) {
        validateWave1Config(cfg, deployer);
        _deployMarketCoreAndGenesis(cfg, deployer, out);
        _deployNonOmrTier1Rails(cfg, out);
    }

    function _deployMarketCoreAndGenesis(Wave1Config memory cfg, address deployer, Wave1Deployment memory out)
        private
    {
        // 1-5: OMR, reserve funding lanes, ETH staking vault, and nonce-1 CREATE anchor for OmertaEthRewardsV2.
        out.omr = deployCode("OmertaRestrictedOMRV2.sol:OmertaRestrictedOMRV2", abi.encode(cfg.governanceSafe));
        out.polFunding = deployCode(
            "OmertaReserveFundingV2.sol:OmertaReserveFundingV2", abi.encode(cfg.governanceSafe, out.omr, uint8(0))
        );
        out.reserveFunding = deployCode(
            "OmertaReserveFundingV2.sol:OmertaReserveFundingV2", abi.encode(cfg.governanceSafe, out.omr, uint8(5))
        );
        out.ethStaking = deployCode(
            "OmertaEthStakingV2.sol:OmertaEthStakingV2", abi.encode(IOmertaRestrictedOMRV2(out.omr), cfg.governanceSafe)
        );
        out.rewardsAnchor = deployCode("OmertaCreate1AnchorV2.sol:OmertaCreate1AnchorV2", abi.encode(deployer));
        address predictedEthRewards = vm.computeCreateAddress(out.rewardsAnchor, 1);

        // 6-9: PoolManager, PositionDescriptor, PositionManager, and SwapRouter.
        address[4] memory managerRecipients = [
            cfg.developerRecipient,
            cfg.rwaRecipient,
            cfg.communityRecipient,
            out.polFunding
        ];
        out.poolManager = deployCode(
            "OmertaPoolManagerV2.sol:OmertaPoolManagerV2",
            abi.encode(out.omr, cfg.governanceSafe, managerRecipients, predictedEthRewards)
        );
        if (
            IWave1PoolPolicyCheck(out.poolManager).TRADE_FEE_BPS() != 400
                || IWave1PoolPolicyCheck(out.poolManager).MAX_HOOK_FEE_BPS() != 50
                || IWave1PoolPolicyCheck(out.poolManager).rewardsRecipient() != predictedEthRewards
        ) revert FeePolicyDrift();

        out.positionDescriptor = deployCode(
            "OmertaPositionDescriptorV2.sol:OmertaPositionDescriptorV2",
            abi.encode(IPoolManager(out.poolManager), cfg.weth9)
        );
        out.positionManager = deployCode(
            "OmertaPositionManagerV2.sol:OmertaPositionManagerV2",
            abi.encode(
                IPoolManager(out.poolManager),
                IAllowanceTransfer(cfg.permit2),
                uint256(100_000),
                IPositionDescriptor(out.positionDescriptor),
                IWETH9(cfg.weth9),
                IOmertaRestrictedOMRV2(out.omr)
            )
        );
        out.swapRouter = deployCode(
            "OmertaSwapRouterV2.sol:OmertaSwapRouterV2",
            abi.encode(IPoolManager(out.poolManager), IOmertaRestrictedOMRV2(out.omr))
        );

        // 10-11: Break the Coordinator <-> Hook constructor cycle cleanly with zero EOA nonce drift:
        // Predict Coordinator at deployer's immediate next nonce -> mine CREATE2 Hook using predictedCoordinator ->
        // deploy Coordinator directly (so configurator == deployer) -> deploy CREATE2 Hook (nonce-independent).
        address predictedCoordinator = vm.computeCreateAddress(deployer, vm.getNonce(deployer));
        address[5] memory hookRecipients = [
            cfg.developerRecipient,
            cfg.rwaRecipient,
            cfg.communityRecipient,
            out.polFunding,
            out.reserveFunding
        ];
        bytes memory hookInit = abi.encodePacked(
            vm.getCode("OmertaHookV2.sol:OmertaHookV2"),
            abi.encode(
                IPoolManager(out.poolManager),
                out.omr,
                predictedCoordinator,
                cfg.poolFee,
                cfg.tickSpacing,
                hookRecipients,
                OmertaHookV2.OpeningConfig(0, 0, 0),
                cfg.surgeFullTicks,
                cfg.epochDuration,
                predictedEthRewards
            )
        );
        (address predictedHook, bytes32 hookSalt) = _mineHookSalt(cfg.create2Factory, keccak256(hookInit));

        out.genesisCoordinator = deployCode(
            "OmertaGenesisCoordinatorV2.sol:OmertaGenesisCoordinatorV2",
            abi.encode(
                IPoolManager(out.poolManager),
                IPositionManager(out.positionManager),
                IAllowanceTransfer(cfg.permit2),
                IERC20(out.omr),
                IHooks(predictedHook),
                cfg.poolFee,
                cfg.tickSpacing,
                cfg.genesisTokenReserve,
                cfg.liquidityOwner,
                cfg.governanceSafe,
                cfg.vigRecipient,
                cfg.developerRecipient
            )
        );
        if (out.genesisCoordinator != predictedCoordinator) revert CounterfactualAddressMismatch();

        if (predictedHook.code.length == 0) {
            (bool okHook,) = cfg.create2Factory.call(abi.encodePacked(hookSalt, hookInit));
            if (!okHook || predictedHook.code.length == 0) revert HookMiningFailed();
        }
        out.hook = predictedHook;
        out.hookSalt = hookSalt;

        // 12: Deploy Route B OmertaGuardedAuction and bind it one-time to OmertaGenesisCoordinatorV2.
        (uint256 floorPrice, uint256 priceTickSpacing) =
            computeRouteBAuctionPricing(cfg.auctionSupply, cfg.requiredCurrencyRaised);
        uint64 endBlock = cfg.auctionStartBlock + cfg.auctionDurationBlocks;
        AuctionParameters memory auctionParams = AuctionParameters({
            currency: address(0),
            tokensRecipient: cfg.governanceSafe,
            fundsRecipient: out.genesisCoordinator,
            startBlock: cfg.auctionStartBlock,
            endBlock: endBlock,
            claimBlock: endBlock,
            tickSpacing: priceTickSpacing,
            validationHook: address(0),
            floorPrice: floorPrice,
            requiredCurrencyRaised: cfg.requiredCurrencyRaised,
            auctionStepsData: encodeUniformAuctionSteps(cfg.auctionDurationBlocks)
        });
        out.guardedAuction = deployCode(
            "OmertaGuardedAuction.sol:OmertaGuardedAuction",
            abi.encode(out.omr, cfg.auctionSupply, auctionParams, out.genesisCoordinator)
        );
        IWave1GenesisCoordinatorSetup(out.genesisCoordinator).bindPublicAuction(out.guardedAuction);
        if (cfg.genesisTokenReserve < IWave1GenesisCoordinatorSetup(out.genesisCoordinator).minimumTokenReserve()) {
            revert InvalidGenesisInventory();
        }

        // 13-15: MarketState, EthRewards (via nonce-1 anchor), and GameCustody.
        out.marketState = deployCode(
            "OmertaMarketStateV2.sol:OmertaMarketStateV2",
            abi.encode(
                out.hook, cfg.marketStateRequiredLiquidity, cfg.marketStateMaxAge, cfg.marketStateFullStressTicks
            )
        );
        PoolKey memory canonicalKey = PoolKey({
            currency0: Currency.wrap(address(0)),
            currency1: Currency.wrap(out.omr),
            fee: cfg.poolFee,
            tickSpacing: cfg.tickSpacing,
            hooks: IHooks(out.hook)
        });
        bytes memory ethRewardsInit = abi.encodePacked(
            vm.getCode("OmertaEthRewardsV2.sol:OmertaEthRewardsV2"),
            abi.encode(
                IOmertaRestrictedOMRV2(out.omr),
                cfg.governanceSafe,
                cfg.keeper,
                out.ethStaking,
                out.poolManager,
                out.swapRouter,
                out.marketState,
                canonicalKey,
                cfg.rewardsPolicy
            )
        );
        out.ethRewards = IWave1Create1Anchor(out.rewardsAnchor).deploy(ethRewardsInit);
        if (out.ethRewards != predictedEthRewards) revert CounterfactualAddressMismatch();

        out.gameCustody = deployCode(
            "OmertaGameCustodyV2.sol:OmertaGameCustodyV2",
            abi.encode(
                cfg.governanceSafe,
                cfg.voucherSigner,
                out.omr,
                out.genesisCoordinator,
                cfg.gameCustodyDailyCapOmr
            )
        );
    }

    function _deployNonOmrTier1Rails(Wave1Config memory cfg, Wave1Deployment memory out) private {
        // 16-17: OmertaFees + immutable 4-way FeeRevenueRouter (50% DEV / 25% Vig / 10% Treasury / 15% Community).
        out.omertaFees = deployCode(
            "OmertaFees.sol:OmertaFees",
            abi.encode(
                cfg.governanceSafe,
                payable(cfg.developerRecipient),
                payable(cfg.vigRecipient),
                uint256(2500),
                cfg.mintFeeWei,
                cfg.respawnFeeWei
            )
        );
        out.feeRevenueRouter = deployCode(
            "FeeRevenueRouter.sol:FeeRevenueRouter",
            abi.encode(
                out.omertaFees,
                payable(cfg.developerRecipient),
                payable(cfg.vigRecipient),
                payable(cfg.governanceSafe),
                payable(cfg.communityRecipient)
            )
        );

        // 18-19: DynastyNFT (soulbound ERC-5192) & StreetDeed (ERC-721).
        out.dynastyNft = deployCode(
            "DynastyNFT.sol:DynastyNFT",
            abi.encode(
                cfg.governanceSafe,
                cfg.nftSigner,
                cfg.dynastyBaseUri,
                cfg.developerRecipient,
                cfg.dynastyRoyaltyBps,
                cfg.dynastyDailyMintCap
            )
        );
        out.streetDeed = deployCode(
            "StreetDeed.sol:StreetDeed",
            abi.encode(
                cfg.governanceSafe,
                cfg.nftSigner,
                cfg.deedImageBase,
                cfg.deedExternalBase,
                cfg.deedDailyMintCap
            )
        );

        // 20-22: OmertaWorkEscrowV2 (Ink 57073 Native USDC; 4663 USDG), OmertaStreetDeedAccountV2, OmertaStreetDeedSettlementV2.
        out.workEscrow = deployCode("OmertaWorkEscrowV2.sol:OmertaWorkEscrowV2");
        out.streetDeedAccountImpl = deployCode(
            "OmertaStreetDeedAccountV2.sol:OmertaStreetDeedAccountV2",
            abi.encode(out.streetDeed, out.omr, out.workEscrow, cfg.stablecoin)
        );
        out.streetDeedSettlement = deployCode(
            "OmertaStreetDeedSettlementV2.sol:OmertaStreetDeedSettlementV2",
            abi.encode(
                out.streetDeed,
                cfg.erc6551Registry,
                out.streetDeedAccountImpl,
                cfg.erc6551Salt,
                out.omr
            )
        );
    }

    /// @notice Builds the complete pre-seal atomic Safe setup batch for Wave 1 + Route B.
    /// @dev Automatically includes `setContractHolder` for any non-Safe revenue recipient with deployed code
    ///      (e.g., CommunitySafe) so OMR-side deliveries cannot revert post-seal.
    function encodeWave1SafeSetupBatch(Wave1Deployment memory dep, Wave1Config memory cfg)
        public
        view
        returns (address[] memory targets, bytes[] memory calldatas)
    {
        address[4] memory extraHolders;
        uint256 extraCount;
        address[4] memory candidates = [
            cfg.developerRecipient,
            cfg.rwaRecipient,
            cfg.communityRecipient,
            cfg.liquidityOwner
        ];
        for (uint256 i; i < candidates.length; ++i) {
            address c = candidates[i];
            if (c == cfg.governanceSafe || c.code.length == 0 || _isEip7702Delegation(c)) continue;
            bool seen;
            for (uint256 j; j < extraCount; ++j) {
                if (extraHolders[j] == c) {
                    seen = true;
                    break;
                }
            }
            if (!seen) extraHolders[extraCount++] = c;
        }

        uint256 totalCalls = 24 + extraCount;
        targets = new address[](totalCalls);
        calldatas = new bytes[](totalCalls);
        uint256 idx;

        // 1: Bind settlement manager
        targets[idx] = dep.omr;
        calldatas[idx++] = abi.encodeCall(
            IWave1RestrictedOmrSetup.bindSettlementManager, (dep.poolManager, dep.poolManager.codehash)
        );
        // 2-4: SettlementInput operators
        targets[idx] = dep.omr;
        calldatas[idx++] = abi.encodeCall(
            IWave1RestrictedOmrSetup.setOperator,
            (dep.swapRouter, IOmertaRestrictedOMRV2.OperatorRole.SettlementInput, dep.swapRouter.codehash)
        );
        targets[idx] = dep.omr;
        calldatas[idx++] = abi.encodeCall(
            IWave1RestrictedOmrSetup.setOperator,
            (dep.positionManager, IOmertaRestrictedOMRV2.OperatorRole.SettlementInput, dep.positionManager.codehash)
        );
        targets[idx] = dep.omr;
        calldatas[idx++] = abi.encodeCall(
            IWave1RestrictedOmrSetup.setOperator,
            (cfg.permit2, IOmertaRestrictedOMRV2.OperatorRole.SettlementInput, cfg.permit2.codehash)
        );
        // 5-9: ProtocolCustody operators (Staking, Hook, Route B Coordinator, Route B Auction, GameCustody)
        targets[idx] = dep.omr;
        calldatas[idx++] = abi.encodeCall(
            IWave1RestrictedOmrSetup.setOperator,
            (dep.ethStaking, IOmertaRestrictedOMRV2.OperatorRole.ProtocolCustody, dep.ethStaking.codehash)
        );
        targets[idx] = dep.omr;
        calldatas[idx++] = abi.encodeCall(
            IWave1RestrictedOmrSetup.setOperator,
            (dep.hook, IOmertaRestrictedOMRV2.OperatorRole.ProtocolCustody, dep.hook.codehash)
        );
        targets[idx] = dep.omr;
        calldatas[idx++] = abi.encodeCall(
            IWave1RestrictedOmrSetup.setOperator,
            (
                dep.genesisCoordinator,
                IOmertaRestrictedOMRV2.OperatorRole.ProtocolCustody,
                dep.genesisCoordinator.codehash
            )
        );
        targets[idx] = dep.omr;
        calldatas[idx++] = abi.encodeCall(
            IWave1RestrictedOmrSetup.setOperator,
            (dep.guardedAuction, IOmertaRestrictedOMRV2.OperatorRole.ProtocolCustody, dep.guardedAuction.codehash)
        );
        targets[idx] = dep.omr;
        calldatas[idx++] = abi.encodeCall(
            IWave1RestrictedOmrSetup.setOperator,
            (dep.gameCustody, IOmertaRestrictedOMRV2.OperatorRole.ProtocolCustody, dep.gameCustody.codehash)
        );
        // 10-12: Mandatory receiving-only ContractHolders
        targets[idx] = dep.omr;
        calldatas[idx++] = abi.encodeCall(
            IWave1RestrictedOmrSetup.setContractHolder, (dep.polFunding, dep.polFunding.codehash)
        );
        targets[idx] = dep.omr;
        calldatas[idx++] = abi.encodeCall(
            IWave1RestrictedOmrSetup.setContractHolder, (dep.reserveFunding, dep.reserveFunding.codehash)
        );
        targets[idx] = dep.omr;
        calldatas[idx++] = abi.encodeCall(
            IWave1RestrictedOmrSetup.setContractHolder, (dep.ethRewards, dep.ethRewards.codehash)
        );
        // Optional deployed-contract revenue recipients (e.g. CommunitySafe)
        for (uint256 i; i < extraCount; ++i) {
            targets[idx] = dep.omr;
            calldatas[idx++] = abi.encodeCall(
                IWave1RestrictedOmrSetup.setContractHolder, (extraHolders[i], extraHolders[i].codehash)
            );
        }
        // 13-18: Wire Guardian, Router<->StakingVault, EthStaking Distributor, and OmertaFees NonMintRouter
        targets[idx] = dep.omr;
        calldatas[idx++] = abi.encodeCall(IWave1RestrictedOmrSetup.setGuardian, (cfg.guardian));
        targets[idx] = dep.swapRouter;
        calldatas[idx++] = abi.encodeCall(IWave1SwapRouterSetup.bindStakingVault, (dep.ethStaking));
        targets[idx] = dep.ethStaking;
        calldatas[idx++] = abi.encodeCall(
            IWave1EthStakingSetup.setSwapRouter, (dep.swapRouter, dep.swapRouter.codehash)
        );
        targets[idx] = dep.ethRewards;
        calldatas[idx++] = abi.encodeCall(IWave1EthRewardsSetup.setGuardian, (cfg.guardian));
        targets[idx] = dep.ethStaking;
        calldatas[idx++] = abi.encodeCall(
            IWave1EthStakingSetup.setDistributor, (dep.ethRewards, dep.ethRewards.codehash)
        );
        targets[idx] = dep.omertaFees;
        calldatas[idx++] = abi.encodeCall(
            IWave1FeesSetup.setNonMintRouter, (IFeeRevenueRouter(dep.feeRevenueRouter))
        );
        // 19-23: Shield immutable core liveness rails from Guardian freeze & arm GameCustody Guardian pause
        targets[idx] = dep.omr;
        calldatas[idx++] = abi.encodeCall(IWave1RestrictedOmrSetup.setGuardianProtected, (dep.ethStaking, true));
        targets[idx] = dep.omr;
        calldatas[idx++] = abi.encodeCall(IWave1RestrictedOmrSetup.setGuardianProtected, (dep.hook, true));
        targets[idx] = dep.omr;
        calldatas[idx++] = abi.encodeCall(IWave1RestrictedOmrSetup.setGuardianProtected, (dep.positionManager, true));
        targets[idx] = dep.omr;
        calldatas[idx++] = abi.encodeCall(IWave1RestrictedOmrSetup.setGuardianProtected, (cfg.permit2, true));
        targets[idx] = dep.gameCustody;
        calldatas[idx++] = abi.encodeCall(IWave1GameCustodySetup.setGuardian, (cfg.guardian));
        // 23: Irrevocably seal restricted transfer policy (must execute while 100% OMR is still at Safe)
        targets[idx] = dep.omr;
        calldatas[idx++] = abi.encodeCall(IWave1RestrictedOmrSetup.sealPolicy, ());
    }

    /// @notice Re-encodes Safe Setup call #7 (`setOperator(guardedAuction, ProtocolCustody, liveCodehash)`)
    ///         from live on-chain Robinhood Chain (4663) bytecode where `BlockNumberish._USE_ARB_SYS == true`.
    function encodeLiveGuardedAuctionOperatorCall(address guardedAuction) external view returns (bytes memory) {
        if (guardedAuction == address(0) || guardedAuction.code.length == 0) revert InvalidAddress();
        return abi.encodeCall(
            IWave1RestrictedOmrSetup.setOperator,
            (guardedAuction, IOmertaRestrictedOMRV2.OperatorRole.ProtocolCustody, guardedAuction.codehash)
        );
    }

    /// @notice Builds the post-seal Safe batch funding Route B Coordinator LP reserve and 60M OMR public auction.
    function encodeWave1GenesisFundingBatch(Wave1Deployment memory dep, Wave1Config memory cfg)
        public
        pure
        returns (address[] memory targets, bytes[] memory calldatas)
    {
        targets = new address[](6);
        calldatas = new bytes[](6);
        targets[0] = dep.omr;
        calldatas[0] = abi.encodeCall(IWave1RestrictedOmrSetup.approve, (dep.genesisCoordinator, cfg.genesisTokenReserve));
        targets[1] = dep.genesisCoordinator;
        calldatas[1] = abi.encodeCall(IWave1GenesisCoordinatorSetup.fundInventory, ());
        targets[2] = dep.omr;
        calldatas[2] = abi.encodeCall(IWave1RestrictedOmrSetup.approve, (dep.genesisCoordinator, 0));
        targets[3] = dep.omr;
        calldatas[3] = abi.encodeCall(IWave1RestrictedOmrSetup.approve, (dep.guardedAuction, cfg.auctionSupply));
        targets[4] = dep.guardedAuction;
        calldatas[4] = abi.encodeCall(IWave1GuardedAuctionSetup.fundInventory, ());
        targets[5] = dep.omr;
        calldatas[5] = abi.encodeCall(IWave1RestrictedOmrSetup.approve, (dep.guardedAuction, 0));
    }

    /// @notice Recommended atomic launch batch: combines pre-seal setup, sealPolicy(), and Route B genesis funding
    ///         in ONE Safe MultiSend so sealPolicy() can never commit if auctionStartBlock has already passed.
    function encodeWave1AtomicSetupAndFundingBatch(Wave1Deployment memory dep, Wave1Config memory cfg)
        public
        view
        returns (address[] memory targets, bytes[] memory calldatas)
    {
        (address[] memory sTargets, bytes[] memory sCalls) = encodeWave1SafeSetupBatch(dep, cfg);
        (address[] memory fTargets, bytes[] memory fCalls) = encodeWave1GenesisFundingBatch(dep, cfg);
        uint256 sLen = sTargets.length;
        uint256 fLen = fTargets.length;
        targets = new address[](sLen + fLen);
        calldatas = new bytes[](sLen + fLen);
        for (uint256 i; i < sLen; ++i) {
            targets[i] = sTargets[i];
            calldatas[i] = sCalls[i];
        }
        for (uint256 i; i < fLen; ++i) {
            targets[sLen + i] = fTargets[i];
            calldatas[sLen + i] = fCalls[i];
        }
    }

    /// @notice Builds the post-auction Safe batch activating ETH staking and (optionally) OMR game custody.
    function encodeWave1PostAuctionActivationBatch(Wave1Deployment memory dep, uint256 requiredReserve)
        public
        pure
        returns (address[] memory targets, bytes[] memory calldatas)
    {
        if (requiredReserve == 0) {
            targets = new address[](1);
            calldatas = new bytes[](1);
            targets[0] = dep.ethStaking;
            calldatas[0] = abi.encodeCall(IWave1EthStakingSetup.activate, ());
            return (targets, calldatas);
        }
        targets = new address[](6);
        calldatas = new bytes[](6);
        targets[0] = dep.ethStaking;
        calldatas[0] = abi.encodeCall(IWave1EthStakingSetup.activate, ());
        targets[1] = dep.gameCustody;
        calldatas[1] = abi.encodeCall(IWave1GameCustodySetup.setRequiredReserve, (requiredReserve));
        targets[2] = dep.omr;
        calldatas[2] = abi.encodeCall(IWave1RestrictedOmrSetup.approve, (dep.gameCustody, requiredReserve));
        targets[3] = dep.gameCustody;
        calldatas[3] = abi.encodeCall(IWave1GameCustodySetup.fundReserve, (requiredReserve));
        targets[4] = dep.omr;
        calldatas[4] = abi.encodeCall(IWave1RestrictedOmrSetup.approve, (dep.gameCustody, 0));
        targets[5] = dep.gameCustody;
        calldatas[5] = abi.encodeCall(IWave1GameCustodySetup.activate, ());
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

    function _mineHookSalt(address factory, bytes32 initCodeHash)
        private
        view
        returns (address predicted, bytes32 salt)
    {
        for (uint256 i; i < MAX_SALT_ATTEMPTS; ++i) {
            salt = bytes32(i);
            predicted = address(
                uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), factory, salt, initCodeHash))))
            );
            if (
                (uint160(predicted) & Hooks.ALL_HOOK_MASK) == HOOK_FLAGS
                    && (uint160(predicted) >> 152) != LABS_REVIEW_PREFIX
                    && predicted.code.length == 0
            ) {
                return (predicted, salt);
            }
        }
        revert HookMiningFailed();
    }

    function run() external returns (Wave1Deployment memory dep) {
        address safe = vm.envAddress("MARKET_V2_SAFE");
        uint256 expectedChainId = vm.envOr("EXPECTED_CHAIN_ID", INK_MAINNET_CHAIN_ID);
        bool isInk = expectedChainId == INK_MAINNET_CHAIN_ID;
        uint256 defaultDelayBlocks = isInk ? uint256(DEFAULT_INK_3D_BLOCKS) : uint256(DEFAULT_ROBINHOOD_3D_BLOCKS);
        uint256 defaultDurationBlocks = isInk ? uint256(DEFAULT_INK_5D_BLOCKS) : uint256(DEFAULT_ROBINHOOD_5D_BLOCKS);
        address defaultWeth9 = isInk ? INK_MAINNET_WETH9 : ROBINHOOD_MAINNET_WETH9;
        address defaultStablecoin = isInk ? INK_MAINNET_USDC : ROBINHOOD_MAINNET_USDG;
        uint64 defaultStart = uint64(
            currentAuctionClock() + vm.envOr("WAVE1_AUCTION_START_DELAY_BLOCKS", defaultDelayBlocks)
        );
        Wave1Config memory cfg = Wave1Config({
            expectedChainId: expectedChainId,
            requireSafeContract: vm.envOr("MARKET_V2_REQUIRE_SAFE_CONTRACT", true),
            requireCommunitySafeContract: vm.envOr("WAVE1_REQUIRE_COMMUNITY_SAFE_CONTRACT", true),
            governanceSafe: safe,
            guardian: vm.envAddress("MARKET_V2_GUARDIAN"),
            keeper: vm.envAddress("MARKET_V2_KEEPER"),
            voucherSigner: vm.envAddress("WAVE1_VOUCHER_SIGNER"),
            nftSigner: vm.envOr("WAVE1_NFT_SIGNER", vm.envAddress("WAVE1_VOUCHER_SIGNER")),
            developerRecipient: vm.envAddress("MARKET_V2_DEV_RECIPIENT"),
            rwaRecipient: vm.envOr("MARKET_V2_RWA_RECIPIENT", safe),
            communityRecipient: vm.envAddress("MARKET_V2_COMMUNITY_RECIPIENT"),
            vigRecipient: vm.envOr("WAVE1_VIG_RECIPIENT", safe),
            liquidityOwner: vm.envOr("WAVE1_LIQUIDITY_OWNER", safe),
            permit2: vm.envOr("MARKET_V2_PERMIT2", CANONICAL_PERMIT2),
            create2Factory: vm.envOr("MARKET_V2_CREATE2_FACTORY", CANONICAL_CREATE2_FACTORY),
            weth9: vm.envOr("MARKET_V2_WETH9", defaultWeth9),
            stablecoin: vm.envOr("WAVE1_STABLECOIN", defaultStablecoin),
            erc6551Registry: vm.envOr("WAVE1_ERC6551_REGISTRY", CANONICAL_ERC6551_REGISTRY),
            erc6551Salt: vm.envOr("WAVE1_ERC6551_SALT", bytes32(0)),
            poolFee: 3000,
            tickSpacing: 60,
            surgeFullTicks: uint24(vm.envOr("MARKET_V2_SURGE_FULL_TICKS", uint256(100))),
            epochDuration: uint32(vm.envOr("MARKET_V2_EPOCH_DURATION", uint256(3600))),
            marketStateRequiredLiquidity: uint128(vm.envOr("MARKET_V2_MIN_LIQUIDITY", uint256(1 ether))),
            marketStateMaxAge: uint64(vm.envOr("MARKET_V2_MARKET_MAX_AGE", uint256(1 days))),
            marketStateFullStressTicks: uint24(vm.envOr("MARKET_V2_STRESS_FULL_TICKS", uint256(1000))),
            auctionSupply: ROUTE_B_PUBLIC_SUPPLY,
            genesisTokenReserve: uint128(vm.envOr("WAVE1_GENESIS_TOKEN_RESERVE", uint256(DEFAULT_GENESIS_TOKEN_RESERVE))),
            requiredCurrencyRaised: ROUTE_B_MIN_RAISE_WEI,
            auctionStartBlock: uint64(vm.envOr("WAVE1_AUCTION_START_BLOCK", uint256(defaultStart))),
            auctionDurationBlocks: uint64(
                vm.envOr("WAVE1_AUCTION_DURATION_BLOCKS", defaultDurationBlocks)
            ),
            rewardsPolicy: OmertaEthRewardsV2.Policy({
                maxOmrPerCall: vm.envOr("MARKET_V2_MAX_OMR_PER_CALL", uint256(50_000 ether)),
                maxOmrPerDay: vm.envOr("MARKET_V2_MAX_OMR_PER_DAY", uint256(250_000 ether)),
                maxNativePerCall: vm.envOr("MARKET_V2_MAX_NATIVE_PER_CALL", uint256(10 ether)),
                maxNativePerDay: vm.envOr("MARKET_V2_MAX_NATIVE_PER_DAY", uint256(50 ether)),
                maxSlippageBps: uint16(vm.envOr("MARKET_V2_MAX_SLIPPAGE_BPS", uint256(300))),
                maxStressBps: uint16(vm.envOr("MARKET_V2_MAX_STRESS_BPS", uint256(3500))),
                maxMarketAge: uint64(vm.envOr("MARKET_V2_REWARDS_MAX_MARKET_AGE", uint256(2 hours))),
                maxDeadlineDelay: uint64(vm.envOr("MARKET_V2_MAX_DEADLINE_DELAY", uint256(10 minutes))),
                maxHealthLease: uint64(vm.envOr("MARKET_V2_MAX_HEALTH_LEASE", uint256(14 days))),
                recoveryGrace: uint64(vm.envOr("MARKET_V2_RECOVERY_GRACE", uint256(10 minutes)))
            }),
            gameCustodyDailyCapOmr: vm.envOr("WAVE1_CUSTODY_DAILY_CAP_OMR", uint256(100_000 ether)),
            gameCustodyRequiredReserve: vm.envOr("WAVE1_CUSTODY_REQUIRED_RESERVE", uint256(0)),
            mintFeeWei: vm.envOr("MINT_FEE_WEI", uint256(0.01 ether)),
            respawnFeeWei: vm.envOr("RESPAWN_FEE_WEI", uint256(0.1 ether)),
            dynastyBaseUri: vm.envOr("DYNASTY_BASE_URI", string("https://www.omerta.fun/v1/identity/")),
            dynastyRoyaltyBps: uint96(vm.envOr("DYNASTY_ROYALTY_BPS", uint256(500))),
            dynastyDailyMintCap: vm.envOr("DYNASTY_DAILY_MINT_CAP", uint256(100)),
            deedImageBase: vm.envOr("DEED_IMAGE_BASE", string("https://www.omerta.fun/v1/deeds/plate/")),
            deedExternalBase: vm.envOr("DEED_EXTERNAL_BASE", string("https://www.omerta.fun/deed/")),
            deedDailyMintCap: vm.envOr("DEED_DAILY_MINT_CAP", uint256(50))
        });

        vm.startBroadcast();
        (, address broadcaster,) = vm.readCallers();
        dep = deployWave1(cfg, broadcaster);
        vm.stopBroadcast();

        (address[] memory setupTargets, bytes[] memory setupCalls) = encodeWave1SafeSetupBatch(dep, cfg);
        (address[] memory fundTargets, bytes[] memory fundCalls) = encodeWave1GenesisFundingBatch(dep, cfg);

        console2.log("=== Wave 1 + Route B Mainnet Deployment ===");
        console2.log("Chain ID:                      ", cfg.expectedChainId);
        console2.log("OmertaRestrictedOMRV2:         ", dep.omr);
        console2.log("OmertaReserveFundingV2 (POL):  ", dep.polFunding);
        console2.log("OmertaReserveFundingV2 (Res):  ", dep.reserveFunding);
        console2.log("OmertaEthStakingV2:            ", dep.ethStaking);
        console2.log("OmertaCreate1AnchorV2:         ", dep.rewardsAnchor);
        console2.log("OmertaPoolManagerV2:           ", dep.poolManager);
        console2.log("OmertaPositionDescriptorV2:    ", dep.positionDescriptor);
        console2.log("OmertaPositionManagerV2:       ", dep.positionManager);
        console2.log("OmertaSwapRouterV2:            ", dep.swapRouter);
        console2.log("OmertaGenesisCoordinatorV2:    ", dep.genesisCoordinator);
        console2.log("OmertaHookV2:                  ", dep.hook);
        console2.logBytes32(dep.hookSalt);
        console2.log("OmertaGuardedAuction (RouteB): ", dep.guardedAuction);
        console2.log("OmertaMarketStateV2:           ", dep.marketState);
        console2.log("OmertaEthRewardsV2:            ", dep.ethRewards);
        console2.log("OmertaGameCustodyV2:           ", dep.gameCustody);
        console2.log("OmertaFees:                    ", dep.omertaFees);
        console2.log("FeeRevenueRouter:              ", dep.feeRevenueRouter);
        console2.log("DynastyNFT:                    ", dep.dynastyNft);
        console2.log("StreetDeed:                    ", dep.streetDeed);
        console2.log("OmertaWorkEscrowV2:            ", dep.workEscrow);
        console2.log("OmertaStreetDeedAccountV2:     ", dep.streetDeedAccountImpl);
        console2.log("OmertaStreetDeedSettlementV2:  ", dep.streetDeedSettlement);
        bool unemulatedArbSys = false;
        if (ARBSYS.code.length == 1) {
            (bool okArb, bytes memory arbData) = ARBSYS.staticcall{gas: 50_000}(
                abi.encodeWithSignature("arbBlockNumber()")
            );
            unemulatedArbSys = !(okArb && arbData.length == 32);
        }
        console2.log("Safe Setup Batch calls:        ", setupTargets.length);
        if (unemulatedArbSys) {
            console2.log("NOTE (Robinhood 4663 Nitro): Setup 7 calldata OMITTED during local revm simulation because");
            console2.log("  OmertaGuardedAuction embeds BlockNumberish._USE_ARB_SYS=true on live 4663.");
            console2.log("  After `--broadcast --slow --skip-simulation`, generate Setup 7 from live RPC via:");
            console2.log("  encodeLiveGuardedAuctionOperatorCall(guardedAuction).");
        }
        for (uint256 i; i < setupTargets.length; ++i) {
            console2.log("  Setup", i, "target:", setupTargets[i]);
            if (unemulatedArbSys && i == 7) {
                console2.log("  [OMITTED: refresh Setup 7 via encodeLiveGuardedAuctionOperatorCall(guardedAuction) after broadcast]");
            } else {
                console2.logBytes(setupCalls[i]);
            }
        }
        console2.log("Safe Genesis Funding calls:    ", fundTargets.length);
        for (uint256 i; i < fundTargets.length; ++i) {
            console2.log("  Fund", i, "target:", fundTargets[i]);
            console2.logBytes(fundCalls[i]);
        }
    }
}
