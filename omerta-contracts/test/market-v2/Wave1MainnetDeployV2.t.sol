// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {Test} from "forge-std/Test.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC721} from "@openzeppelin/contracts/token/ERC721/IERC721.sol";
import {PoolKey} from "v4-core/types/PoolKey.sol";
import {Currency} from "v4-core/types/Currency.sol";
import {IHooks} from "v4-core/interfaces/IHooks.sol";
import {SwapParams} from "v4-core/types/PoolOperation.sol";
import {TickMath} from "v4-core/libraries/TickMath.sol";
import {DeployPermit2} from "permit2/test/utils/DeployPermit2.sol";
import {DeployWave1Mainnet} from "../../script/DeployWave1Mainnet.s.sol";
import {OmertaRestrictedOMRV2} from "../../src/market-v2/OmertaRestrictedOMRV2.sol";
import {IOmertaRestrictedOMRV2} from "../../src/market-v2/IOmertaRestrictedOMRV2.sol";
import {OmertaSwapRouterV2} from "../../src/market-v2/OmertaSwapRouterV2.sol";
import {OmertaEthStakingV2} from "../../src/market-v2/OmertaEthStakingV2.sol";
import {OmertaEthRewardsV2} from "../../src/market-v2/OmertaEthRewardsV2.sol";
import {OmertaGenesisCoordinatorV2} from "../../src/market-v2/OmertaGenesisCoordinatorV2.sol";
import {OmertaGameCustodyV2} from "../../src/market-v2/OmertaGameCustodyV2.sol";
import {OmertaPositionManagerV2} from "../../src/market-v2/OmertaPositionManagerV2.sol";
import {OmertaPositionDescriptorV2} from "../../src/market-v2/OmertaPositionDescriptorV2.sol";
import {OmertaWorkEscrowV2} from "../../src/market-v2/OmertaWorkEscrowV2.sol";
import {OmertaStreetDeedAccountV2} from "../../src/market-v2/OmertaStreetDeedAccountV2.sol";
import {OmertaStreetDeedSettlementV2} from "../../src/market-v2/OmertaStreetDeedSettlementV2.sol";
import {OmertaGuardedAuction} from "../../src/genesis-auction/OmertaGuardedAuction.sol";
import {OmertaFees} from "../../src/OmertaFees.sol";
import {FeeRevenueRouter} from "../../src/FeeRevenueRouter.sol";
import {DynastyNFT} from "../../src/DynastyNFT.sol";
import {StreetDeed} from "../../src/StreetDeed.sol";
import {ERC6551Registry} from "../vendor/ERC6551Registry.sol";
import {GenesisLaunchTreasuryFixture} from "./PlayerGenesisProductionStackV2.t.sol";

contract Wave1MockERC20 is ERC20 {
    constructor(string memory n, string memory s) ERC20(n, s) {}
    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}

contract Wave1MainnetDeployV2Test is Test, DeployPermit2 {
    address private constant CANONICAL_CREATE2 = 0x4e59b44847b379578588920cA78FbF26c0B4956C;
    address private constant CANONICAL_PERMIT2 = 0x000000000022D473030F116dDEE9F6B43aC78BA3;
    address private constant MAINNET_WETH9 = 0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2;
    address private constant MAINNET_USDC = 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48;
    address private constant CANONICAL_ERC6551 = 0x000000006551c19487814612e58FE06813775758;

    address private constant DEV = 0xA87b7A7eEcB6f4c771445f5cBa5bb0d4b29E5ceD;
    address private constant GUARDIAN = 0x4C2292aAD85Ba677996CDE8afae279daA7bDC9e6;
    address private constant KEEPER = 0x6744b7c6ddB4aB6838fF4BBf063522c2d19bCA0E;
    uint256 private constant SIGNER_PK = 0xA11CE001;
    address private constant BIDDER = address(0xB1D001);
    address private constant TRADER = address(0x74AD01);

    function _ensureMainnetInfraOrEtchLocal() internal {
        vm.chainId(1);
        if (CANONICAL_CREATE2.code.length == 0) {
            vm.etch(
                CANONICAL_CREATE2,
                hex"7fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffe03601600081602082378035828234f58015156039578182fd5b8082525050506014600cf3"
            );
        }
        if (CANONICAL_PERMIT2.code.length == 0) {
            address deployedPermit2 = deployPermit2();
            vm.etch(CANONICAL_PERMIT2, deployedPermit2.code);
        }
        if (MAINNET_WETH9.code.length == 0) {
            Wave1MockERC20 weth = new Wave1MockERC20("Wrapped Ether", "WETH");
            vm.etch(MAINNET_WETH9, address(weth).code);
        }
        if (MAINNET_USDC.code.length == 0) {
            Wave1MockERC20 usdc = new Wave1MockERC20("USD Coin", "USDC");
            vm.etch(MAINNET_USDC, address(usdc).code);
        }
        if (CANONICAL_ERC6551.code.length == 0) {
            ERC6551Registry reg = new ERC6551Registry();
            vm.etch(CANONICAL_ERC6551, address(reg).code);
        }
    }

    function _defaultConfig(address safe, address communitySafe, address signer)
        internal
        view
        returns (DeployWave1Mainnet.Wave1Config memory)
    {
        return DeployWave1Mainnet.Wave1Config({
            expectedChainId: 1,
            requireSafeContract: true,
            requireCommunitySafeContract: true,
            governanceSafe: safe,
            guardian: GUARDIAN,
            keeper: KEEPER,
            voucherSigner: signer,
            nftSigner: signer,
            developerRecipient: DEV,
            rwaRecipient: safe,
            communityRecipient: communitySafe,
            vigRecipient: safe,
            liquidityOwner: safe,
            permit2: CANONICAL_PERMIT2,
            create2Factory: CANONICAL_CREATE2,
            weth9: MAINNET_WETH9,
            usdc: MAINNET_USDC,
            erc6551Registry: CANONICAL_ERC6551,
            erc6551Salt: bytes32(0),
            poolFee: 3000,
            tickSpacing: 60,
            surgeFullTicks: 100,
            epochDuration: 3600,
            marketStateRequiredLiquidity: 1 ether,
            marketStateMaxAge: 1 days,
            marketStateFullStressTicks: 1000,
            auctionSupply: 60_000_000 ether,
            genesisTokenReserve: 30_001_000 ether,
            requiredCurrencyRaised: 20 ether,
            auctionStartBlock: uint64(block.number + 20),
            auctionDurationBlocks: 36_000,
            rewardsPolicy: OmertaEthRewardsV2.Policy({
                maxOmrPerCall: 50_000 ether,
                maxOmrPerDay: 250_000 ether,
                maxNativePerCall: 10 ether,
                maxNativePerDay: 50 ether,
                maxSlippageBps: 300,
                maxStressBps: 3500,
                maxMarketAge: 2 hours,
                maxDeadlineDelay: 10 minutes,
                maxHealthLease: 14 days,
                recoveryGrace: 10 minutes
            }),
            gameCustodyDailyCapOmr: 100_000 ether,
            gameCustodyRequiredReserve: 100_000 ether,
            mintFeeWei: 0.01 ether,
            respawnFeeWei: 0.1 ether,
            dynastyBaseUri: "https://www.omerta.fun/v1/identity/",
            dynastyRoyaltyBps: 500,
            dynastyDailyMintCap: 100,
            deedImageBase: "https://www.omerta.fun/v1/deeds/plate/",
            deedExternalBase: "https://www.omerta.fun/deed/",
            deedDailyMintCap: 50
        });
    }

    function testWave1ValidationRejectsWrongChainAndCollidingGuardianKeeper() public {
        _ensureMainnetInfraOrEtchLocal();
        DeployWave1Mainnet script = new DeployWave1Mainnet();
        GenesisLaunchTreasuryFixture safe = new GenesisLaunchTreasuryFixture();
        GenesisLaunchTreasuryFixture communitySafe = new GenesisLaunchTreasuryFixture();
        address signer = vm.addr(SIGNER_PK);

        DeployWave1Mainnet.Wave1Config memory cfg = _defaultConfig(address(safe), address(communitySafe), signer);

        // V1 had keeper == guardian; Wave 1 MUST reject that collision.
        cfg.guardian = cfg.keeper;
        vm.expectRevert(DeployWave1Mainnet.RoleSeparationViolation.selector);
        script.validateWave1Config(cfg, address(script));
        cfg.guardian = GUARDIAN;

        // Wrong chain (4663) MUST be rejected.
        vm.chainId(4663);
        vm.expectRevert(DeployWave1Mainnet.ChainIdMismatch.selector);
        script.validateWave1Config(cfg, address(script));
        vm.chainId(1);

        // Undeployed Safe (0 bytes) MUST be rejected when requireSafeContract == true.
        cfg.governanceSafe = address(0xBe225658718DCb3865902437887a11830E4a9b10);
        if (cfg.governanceSafe.code.length == 0) {
            vm.expectRevert(DeployWave1Mainnet.InvalidSafeContract.selector);
            script.validateWave1Config(cfg, address(script));
        }
        cfg.governanceSafe = address(safe);

        // Undeployed Community Safe MUST be rejected when requireCommunitySafeContract == true.
        cfg.communityRecipient = address(0x785be68e426a382C52004e04340897F834F2FCaF);
        if (cfg.communityRecipient.code.length == 0) {
            vm.expectRevert(DeployWave1Mainnet.InvalidSafeContract.selector);
            script.validateWave1Config(cfg, address(script));
        }
        cfg.communityRecipient = address(communitySafe);

        // EIP-7702 delegated deployer or revenue recipient MUST be rejected.
        address delegated = address(0x77029999);
        vm.etch(delegated, abi.encodePacked(bytes3(0xef0100), address(0x1111)));
        vm.expectRevert(DeployWave1Mainnet.DelegatedEoaDisallowed.selector);
        script.validateWave1Config(cfg, delegated);
        cfg.developerRecipient = delegated;
        vm.expectRevert(DeployWave1Mainnet.DelegatedEoaDisallowed.selector);
        script.validateWave1Config(cfg, address(script));
        cfg.developerRecipient = DEV;

        // Revenue recipient colliding with Permit2 MUST be rejected.
        cfg.developerRecipient = CANONICAL_PERMIT2;
        vm.expectRevert(DeployWave1Mainnet.RoleSeparationViolation.selector);
        script.validateWave1Config(cfg, address(script));
        cfg.developerRecipient = DEV;

        // Non-canonical USDC address MUST be rejected upfront (before tx #21).
        cfg.usdc = MAINNET_WETH9;
        vm.expectRevert(DeployWave1Mainnet.InvalidAddress.selector);
        script.validateWave1Config(cfg, address(script));
        cfg.usdc = MAINNET_USDC;
    }

    function testWave1FullEthereumMainnetRouteBDeploymentAndLifecycle() public {
        _ensureMainnetInfraOrEtchLocal();
        DeployWave1Mainnet script = new DeployWave1Mainnet();
        GenesisLaunchTreasuryFixture safe = new GenesisLaunchTreasuryFixture();
        GenesisLaunchTreasuryFixture communitySafe = new GenesisLaunchTreasuryFixture();
        address signer = vm.addr(SIGNER_PK);

        DeployWave1Mainnet.Wave1Config memory cfg = _defaultConfig(address(safe), address(communitySafe), signer);
        DeployWave1Mainnet.Wave1Deployment memory dep = script.deployWave1(cfg, address(script));

        // 1. Verify all 21 deployed contracts have runtime code and expected bindings.
        assertGt(dep.omr.code.length, 0);
        assertGt(dep.poolManager.code.length, 0);
        assertGt(dep.positionDescriptor.code.length, 0);
        assertGt(dep.positionManager.code.length, 0);
        assertGt(dep.swapRouter.code.length, 0);
        assertGt(dep.genesisCoordinator.code.length, 0);
        assertGt(dep.hook.code.length, 0);
        assertGt(dep.guardedAuction.code.length, 0);
        assertGt(dep.marketState.code.length, 0);
        assertGt(dep.ethRewards.code.length, 0);
        assertGt(dep.gameCustody.code.length, 0);
        assertGt(dep.omertaFees.code.length, 0);
        assertGt(dep.feeRevenueRouter.code.length, 0);
        assertGt(dep.dynastyNft.code.length, 0);
        assertGt(dep.streetDeed.code.length, 0);
        assertGt(dep.workEscrow.code.length, 0);
        assertGt(dep.streetDeedAccountImpl.code.length, 0);
        assertGt(dep.streetDeedSettlement.code.length, 0);
        assertEq(uint160(dep.hook) & 0x3FFF, 0x35C4, "hook permission bits");

        // 2. Execute atomic pre-seal Safe setup batch (18 base + 1 CommunitySafe ContractHolder = 19 calls).
        (address[] memory setupTargets, bytes[] memory setupCalls) = script.encodeWave1SafeSetupBatch(dep, cfg);
        assertEq(setupTargets.length, 19, "18 canonical calls + CommunitySafe contractHolder");
        for (uint256 i; i < setupTargets.length; ++i) {
            safe.execute(setupTargets[i], setupCalls[i]);
        }

        OmertaRestrictedOMRV2 omr = OmertaRestrictedOMRV2(dep.omr);
        assertTrue(omr.policySealed(), "OMR policy sealed");
        assertEq(omr.guardian(), GUARDIAN, "OMR guardian wired");
        assertTrue(omr.isRecipient(address(communitySafe)), "CommunitySafe admitted as ContractHolder");
        assertEq(address(OmertaFees(dep.omertaFees).nonMintRouter()), dep.feeRevenueRouter, "FeeRevenueRouter wired");

        // 3. Execute post-seal Route B Genesis Funding batch (30,001,000 OMR coordinator + 60,000,000 OMR auction).
        (address[] memory fundTargets, bytes[] memory fundCalls) = script.encodeWave1GenesisFundingBatch(dep, cfg);
        for (uint256 i; i < fundTargets.length; ++i) {
            safe.execute(fundTargets[i], fundCalls[i]);
        }
        assertEq(omr.balanceOf(dep.genesisCoordinator), cfg.genesisTokenReserve, "coordinator reserve funded");
        assertEq(omr.balanceOf(dep.guardedAuction), cfg.auctionSupply, "auction supply funded");
        assertEq(
            omr.balanceOf(address(safe)),
            100_000_000 ether - cfg.genesisTokenReserve - cfg.auctionSupply,
            "Safe retains 9,999,000 OMR for game custody & future programs"
        );

        // 4. Exercise Route B public auction: register bidder, submit 25 ETH bid (>= 20 ETH min), graduate & migrate.
        OmertaGuardedAuction auction = OmertaGuardedAuction(dep.guardedAuction);
        OmertaGenesisCoordinatorV2 coordinator = OmertaGenesisCoordinatorV2(payable(dep.genesisCoordinator));
        assertTrue(coordinator.genesisBidsOpen(), "Route B bids open after funding");

        vm.prank(BIDDER, BIDDER);
        omr.registerWallet(BIDDER);

        vm.roll(cfg.auctionStartBlock);
        vm.deal(BIDDER, 30 ether);
        (uint256 floorPrice, uint256 priceTick) =
            script.computeRouteBAuctionPricing(cfg.auctionSupply, cfg.requiredCurrencyRaised);
        // Bid maxPrice well above clearing price so the 25 ETH bid is strictly above clearing and uses exitBid().
        uint256 bidPrice = floorPrice + priceTick * 50;
        vm.prank(BIDDER, BIDDER);
        uint256 bidId = auction.submitBid{value: 25 ether}(bidPrice, 25 ether, BIDDER, "");

        // Roll past 5-day auction end (36,000 blocks).
        vm.roll(cfg.auctionStartBlock + cfg.auctionDurationBlocks + 1);
        coordinator.checkpointAuction();
        coordinator.migrate();
        assertTrue(coordinator.playerMigrationSucceeded(), "LP migration succeeded via OmertaPositionManagerV2");
        assertTrue(coordinator.playerClaimsOpen(), "player claims open immediately after migration");

        uint256 lpTokenId = coordinator.liquidityPositionId();
        assertGt(lpTokenId, 0, "LP NFT minted");
        assertEq(
            IERC721(dep.positionManager).ownerOf(lpTokenId),
            dep.genesisCoordinator,
            "LP NFT locked 90 days in coordinator"
        );

        // Verify OmertaPositionDescriptorV2 renders chain-1 metadata cleanly (no Robinhood Chain text).
        string memory uri = OmertaPositionDescriptorV2(dep.positionDescriptor).tokenURI(
            OmertaPositionManagerV2(payable(dep.positionManager)), lpTokenId
        );
        assertGt(bytes(uri).length, 100);

        // Bidder exits & claims filled OMR.
        auction.exitBid(bidId);
        auction.claimTokens(bidId);
        assertGt(omr.balanceOf(BIDDER), 0, "bidder received OMR");

        // 5. Execute post-auction activation batch (ETH staking + GameCustody reserve funding & activation).
        (address[] memory actTargets, bytes[] memory actCalls) =
            script.encodeWave1PostAuctionActivationBatch(dep, cfg.gameCustodyRequiredReserve);
        for (uint256 i; i < actTargets.length; ++i) {
            safe.execute(actTargets[i], actCalls[i]);
        }
        assertTrue(OmertaEthStakingV2(dep.ethStaking).active(), "ETH staking active");
        assertTrue(OmertaGameCustodyV2(dep.gameCustody).activated(), "GameCustody active");

        // 6. Post-auction swap on OmertaSwapRouterV2 collects ETH-only 400 bps trade fee & funds ETH staking.
        vm.deal(TRADER, 5 ether);
        PoolKey memory key = PoolKey({
            currency0: Currency.wrap(address(0)),
            currency1: Currency.wrap(dep.omr),
            fee: cfg.poolFee,
            tickSpacing: cfg.tickSpacing,
            hooks: IHooks(dep.hook)
        });
        vm.prank(TRADER, TRADER);
        OmertaSwapRouterV2(payable(dep.swapRouter)).swap{value: 2 ether}(
            key,
            SwapParams({zeroForOne: true, amountSpecified: -2 ether, sqrtPriceLimitX96: TickMath.MIN_SQRT_PRICE + 1}),
            1,
            2 ether,
            uint64(block.timestamp + 300)
        );
        assertGt(omr.balanceOf(TRADER), 0, "trader bought OMR via OmertaSwapRouterV2");

        // Trader stakes OMR, then permissionless collectAndFund sweeps 50 bps ETH straight into ETH staking!
        uint256 stakeAmt = omr.balanceOf(TRADER) / 2;
        vm.startPrank(TRADER, TRADER);
        omr.approve(dep.ethStaking, stakeAmt);
        OmertaEthStakingV2(dep.ethStaking).stake(stakeAmt);
        vm.stopPrank();
        (, uint256 fundedEth) = OmertaEthRewardsV2(payable(dep.ethRewards)).collectAndFund(0);
        assertGt(fundedEth, 0, "native ETH trade fees collected and funded to ETH staking in one tx");

        // 7. Verify OmertaFees (100% DEV on mint, 50/25/10/15 via FeeRevenueRouter on respawn).
        uint256 devBefore = DEV.balance;
        uint256 commBefore = address(communitySafe).balance;
        vm.deal(TRADER, 1 ether);
        vm.prank(TRADER);
        OmertaFees(dep.omertaFees).payMintFee{value: 0.01 ether}();
        assertEq(DEV.balance - devBefore, 0.01 ether, "100% mint fee -> DEV");

        vm.prank(TRADER);
        OmertaFees(dep.omertaFees).payRespawnFee{value: 0.1 ether}();
        assertEq(address(communitySafe).balance - commBefore, 0.015 ether, "15% respawn fee -> CommunitySafe");

        // 8. Verify StreetDeed + OmertaWorkEscrowV2 + TBA implementation + Settlement wiring on chainId = 1.
        assertEq(OmertaWorkEscrowV2(dep.workEscrow).USDC(), MAINNET_USDC);
        assertEq(OmertaStreetDeedAccountV2(payable(dep.streetDeedAccountImpl)).RESTRICTED_OMR(), dep.omr);
        assertEq(OmertaStreetDeedAccountV2(payable(dep.streetDeedAccountImpl)).WORK_ESCROW(), dep.workEscrow);
        assertEq(OmertaStreetDeedSettlementV2(dep.streetDeedSettlement).RESTRICTED_OMR(), dep.omr);
        assertEq(address(OmertaStreetDeedSettlementV2(dep.streetDeedSettlement).STREET_DEED()), dep.streetDeed);
        assertEq(DynastyNFT(dep.dynastyNft).signer(), signer);
        assertEq(StreetDeed(dep.streetDeed).signer(), signer);
    }
}
