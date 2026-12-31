// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {Test} from "forge-std/Test.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC721} from "@openzeppelin/contracts/token/ERC721/IERC721.sol";
import {PoolKey} from "v4-core/types/PoolKey.sol";
import {Currency} from "v4-core/types/Currency.sol";
import {IHooks} from "v4-core/interfaces/IHooks.sol";
import {SwapParams} from "v4-core/types/PoolOperation.sol";
import {TickMath} from "v4-core/libraries/TickMath.sol";
import {DeployPermit2} from "permit2/test/utils/DeployPermit2.sol";
import {DeployWave1Mainnet} from "../../script/DeployWave1Mainnet.s.sol";
import {OmertaRestrictedOMRV2} from "../../src/market-v2/OmertaRestrictedOMRV2.sol";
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
import {DynastyNFT} from "../../src/DynastyNFT.sol";
import {StreetDeed} from "../../src/StreetDeed.sol";
import {ERC6551Registry} from "../vendor/ERC6551Registry.sol";
import {GenesisLaunchTreasuryFixture} from "./PlayerGenesisProductionStackV2.t.sol";

contract Wave1MockERC20 is ERC20 {
    uint8 private immutable _dec;

    constructor(string memory n, string memory s, uint8 dec_) ERC20(n, s) {
        _dec = dec_;
    }

    function decimals() public view override returns (uint8) {
        return _dec;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function increaseApproval(address spender, uint256 addedValue) external returns (bool) {
        _approve(msg.sender, spender, allowance(msg.sender, spender) + addedValue);
        return true;
    }

    function decreaseApproval(address spender, uint256 subtractedValue) external returns (bool) {
        uint256 cur = allowance(msg.sender, spender);
        _approve(msg.sender, spender, subtractedValue >= cur ? 0 : cur - subtractedValue);
        return true;
    }
}

contract Wave1MockArbSys {
    uint256 public currentL2Block;

    function setL2Block(uint256 b) external {
        currentL2Block = b;
    }

    function arbBlockNumber() external view returns (uint256) {
        return currentL2Block;
    }
}

contract Wave1MainnetDeployV2Test is Test, DeployPermit2 {
    uint256 private constant INK_CHAIN_ID = 57073;
    uint256 private constant ROBINHOOD_CHAIN_ID = 4663;
    address private constant ARBSYS = 0x0000000000000000000000000000000000000064;
    address private constant CANONICAL_CREATE2 = 0x4e59b44847b379578588920cA78FbF26c0B4956C;
    address private constant CANONICAL_PERMIT2 = 0x000000000022D473030F116dDEE9F6B43aC78BA3;
    address private constant INK_WETH9 = 0x4200000000000000000000000000000000000006;
    address private constant INK_USDC = 0x2D270e6886d130D724215A266106e6832161EAEd;
    address private constant ROBINHOOD_WETH9 = 0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73;
    address private constant ROBINHOOD_USDG = 0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168;
    address private constant CANONICAL_ERC6551 = 0x000000006551c19487814612e58FE06813775758;

    address private constant LIVE_GOV_SAFE = 0xBe225658718DCb3865902437887a11830E4a9b10;
    address private constant LIVE_COMMUNITY_SAFE = 0x785be68e426a382C52004e04340897F834F2FCaF;
    address private constant LIVE_DEPLOYER = 0x5aE54B5555ae5dC9F899e03cB9aaC74dCcDc4E7E;

    address private constant DEV = 0xA87b7A7eEcB6f4c771445f5cBa5bb0d4b29E5ceD;
    address private constant GUARDIAN = 0x4C2292aAD85Ba677996CDE8afae279daA7bDC9e6;
    address private constant KEEPER = 0x6744b7c6ddB4aB6838fF4BBf063522c2d19bCA0E;
    uint256 private constant SIGNER_PK = 0xA11CE001;
    address private constant BIDDER = address(0xB1D001);
    address private constant TRADER = address(0x74AD01);
    address private constant WORKER = address(0x909001);

    function _advanceClock(uint256 targetBlock) internal {
        vm.roll(targetBlock);
        if (ARBSYS.code.length > 1) {
            Wave1MockArbSys(ARBSYS).setL2Block(targetBlock);
        }
    }

    function _ensureRobinhoodInfraOrEtchLocal() internal {
        vm.chainId(ROBINHOOD_CHAIN_ID);
        // On a Robinhood Chain fork in vanilla revm, Arbitrum's ArbSys precompile (0x64) holds 1-byte 0xfe sentinel
        // bytecode which consumes 63/64 of gas in vendor BlockNumberish. Replace it with a stateful ArbSys emulator
        // initialized to the live fork block number so _USE_ARB_SYS == true is exercised faithfully on-fork.
        if (ARBSYS.code.length == 1) {
            uint256 forkBlock = block.number;
            Wave1MockArbSys mockArbSys = new Wave1MockArbSys();
            vm.etch(ARBSYS, address(mockArbSys).code);
            Wave1MockArbSys(ARBSYS).setL2Block(forkBlock);
        }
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
        if (ROBINHOOD_WETH9.code.length == 0) {
            Wave1MockERC20 weth = new Wave1MockERC20("WETH", "WETH", 18);
            vm.etch(ROBINHOOD_WETH9, address(weth).code);
        }
        if (ROBINHOOD_USDG.code.length == 0) {
            Wave1MockERC20 usdg = new Wave1MockERC20("Global Dollar", "USDG", 6);
            vm.etch(ROBINHOOD_USDG, address(usdg).code);
        }
        if (CANONICAL_ERC6551.code.length == 0) {
            ERC6551Registry reg = new ERC6551Registry();
            vm.etch(CANONICAL_ERC6551, address(reg).code);
        }
    }

    function _defaultConfig(DeployWave1Mainnet script, address safe, address communitySafe, address signer)
        internal
        view
        returns (DeployWave1Mainnet.Wave1Config memory)
    {
        return DeployWave1Mainnet.Wave1Config({
            expectedChainId: ROBINHOOD_CHAIN_ID,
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
            weth9: ROBINHOOD_WETH9,
            stablecoin: ROBINHOOD_USDG,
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
            auctionStartBlock: uint64(script.currentAuctionClock() + 20),
            auctionDurationBlocks: 3_900_000,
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
        _ensureRobinhoodInfraOrEtchLocal();
        DeployWave1Mainnet script = new DeployWave1Mainnet();
        GenesisLaunchTreasuryFixture safe = new GenesisLaunchTreasuryFixture();
        GenesisLaunchTreasuryFixture communitySafe = new GenesisLaunchTreasuryFixture();
        address signer = vm.addr(SIGNER_PK);

        DeployWave1Mainnet.Wave1Config memory cfg = _defaultConfig(script, address(safe), address(communitySafe), signer);

        // On a live Robinhood Chain fork, verify the live Safe proxies & clean deployer EOA pass validation directly.
        if (LIVE_GOV_SAFE.code.length > 0 && LIVE_COMMUNITY_SAFE.code.length > 0) {
            DeployWave1Mainnet.Wave1Config memory liveCfg = _defaultConfig(script, LIVE_GOV_SAFE, LIVE_COMMUNITY_SAFE, signer);
            script.validateWave1Config(liveCfg, LIVE_DEPLOYER);
        }

        // V1 had keeper == guardian; Wave 1 MUST reject that collision.
        cfg.guardian = cfg.keeper;
        vm.expectRevert(DeployWave1Mainnet.RoleSeparationViolation.selector);
        script.validateWave1Config(cfg, address(script));
        cfg.guardian = GUARDIAN;

        // Wrong chain (1 = Ethereum Mainnet) MUST be rejected.
        vm.chainId(1);
        vm.expectRevert(DeployWave1Mainnet.ChainIdMismatch.selector);
        script.validateWave1Config(cfg, address(script));
        vm.chainId(ROBINHOOD_CHAIN_ID);

        // Undeployed Safe (0 bytes) MUST be rejected when requireSafeContract == true.
        cfg.governanceSafe = address(0xDEADBEEF0001);
        vm.expectRevert(DeployWave1Mainnet.InvalidSafeContract.selector);
        script.validateWave1Config(cfg, address(script));
        cfg.governanceSafe = address(safe);

        // Undeployed Community Safe MUST be rejected when requireCommunitySafeContract == true.
        cfg.communityRecipient = address(0xDEADBEEF0002);
        vm.expectRevert(DeployWave1Mainnet.InvalidSafeContract.selector);
        script.validateWave1Config(cfg, address(script));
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

        // Non-canonical stablecoin or WETH9 MUST be rejected upfront (before tx #20).
        cfg.stablecoin = ROBINHOOD_WETH9;
        vm.expectRevert(DeployWave1Mainnet.InvalidAddress.selector);
        script.validateWave1Config(cfg, address(script));
        cfg.stablecoin = ROBINHOOD_USDG;

        cfg.weth9 = ROBINHOOD_USDG;
        vm.expectRevert(DeployWave1Mainnet.InvalidAddress.selector);
        script.validateWave1Config(cfg, address(script));
        cfg.weth9 = ROBINHOOD_WETH9;

        // Auction duration exceeding MPS_TOTAL (10,000,000) MUST be rejected.
        cfg.auctionDurationBlocks = 10_000_001;
        vm.expectRevert(DeployWave1Mainnet.InvalidAuctionSchedule.selector);
        script.validateWave1Config(cfg, address(script));
        cfg.auctionDurationBlocks = 3_900_000;
    }

    function testWave1RobinhoodArbSysClockDivergence() public {
        _ensureRobinhoodInfraOrEtchLocal();
        // Simulate Arbitrum Nitro where EVM block.number is Ethereum L1 (~26.68M) while ArbSys.arbBlockNumber() is L2 (~143.69M).
        vm.roll(26_682_073);
        Wave1MockArbSys mockArbSys = new Wave1MockArbSys();
        vm.etch(ARBSYS, address(mockArbSys).code);
        Wave1MockArbSys(ARBSYS).setL2Block(143_693_184);

        DeployWave1Mainnet script = new DeployWave1Mainnet();
        assertEq(script.currentAuctionClock(), 143_693_184, "currentAuctionClock tracks ArbSys L2 block");

        GenesisLaunchTreasuryFixture safe = new GenesisLaunchTreasuryFixture();
        GenesisLaunchTreasuryFixture communitySafe = new GenesisLaunchTreasuryFixture();
        address signer = vm.addr(SIGNER_PK);
        DeployWave1Mainnet.Wave1Config memory cfg = _defaultConfig(script, address(safe), address(communitySafe), signer);

        // Passing an L1-relative startBlock (26.68M + 21,600) MUST revert against the L2 ArbSys clock (143.69M).
        cfg.auctionStartBlock = uint64(block.number + 21_600);
        vm.expectRevert(DeployWave1Mainnet.InvalidAuctionSchedule.selector);
        script.validateWave1Config(cfg, address(script));

        // Passing an L2-relative startBlock (143.69M + 2,340,000) succeeds and binds cleanly to OmertaGuardedAuction.
        cfg.auctionStartBlock = uint64(143_693_184 + 2_340_000);
        DeployWave1Mainnet.Wave1Deployment memory dep = script.deployWave1(cfg, address(script));
        assertEq(OmertaGuardedAuction(dep.guardedAuction).blockNumberish(), 143_693_184, "auction uses ArbSys L2 clock");
        assertEq(
            OmertaPositionManagerV2(payable(dep.positionManager)).currentBlock(),
            143_693_184,
            "PositionManager uses ArbSys L2 clock"
        );
        // Verify encodeLiveGuardedAuctionOperatorCall matches the live ArbSys-enabled auction runtime codehash.
        (, bytes[] memory setupCalls) = script.encodeWave1SafeSetupBatch(dep, cfg);
        assertEq(
            script.encodeLiveGuardedAuctionOperatorCall(dep.guardedAuction),
            setupCalls[7],
            "live auction operator calldata matches Setup 7"
        );
    }

    function testWave1FullRobinhoodChain4663RouteBDeploymentAndLifecycle() public {
        _ensureRobinhoodInfraOrEtchLocal();
        DeployWave1Mainnet script = new DeployWave1Mainnet();
        GenesisLaunchTreasuryFixture safe = new GenesisLaunchTreasuryFixture();
        GenesisLaunchTreasuryFixture communitySafe = new GenesisLaunchTreasuryFixture();
        address signer = vm.addr(SIGNER_PK);

        DeployWave1Mainnet.Wave1Config memory cfg = _defaultConfig(script, address(safe), address(communitySafe), signer);
        DeployWave1Mainnet.Wave1Deployment memory dep = script.deployWave1(cfg, address(script));

        // 1. Verify all deployed contracts have runtime code and expected hook bits.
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

        // 2. Execute atomic pre-seal Safe setup batch (24 base + 1 CommunitySafe ContractHolder = 25 calls).
        (address[] memory setupTargets, bytes[] memory setupCalls) = script.encodeWave1SafeSetupBatch(dep, cfg);
        assertEq(setupTargets.length, 25, "24 canonical calls + CommunitySafe contractHolder");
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

        // 4. Exercise Route B public auction with 5-day 3,900,000-block Robinhood schedule: bid 25 ETH, graduate & migrate.
        OmertaGuardedAuction auction = OmertaGuardedAuction(dep.guardedAuction);
        OmertaGenesisCoordinatorV2 coordinator = OmertaGenesisCoordinatorV2(payable(dep.genesisCoordinator));
        assertTrue(coordinator.genesisBidsOpen(), "Route B bids open after funding");

        vm.prank(BIDDER, BIDDER);
        omr.registerWallet(BIDDER);

        _advanceClock(cfg.auctionStartBlock);
        vm.deal(BIDDER, 30 ether);
        (uint256 floorPrice, uint256 priceTick) =
            script.computeRouteBAuctionPricing(cfg.auctionSupply, cfg.requiredCurrencyRaised);
        uint256 bidPrice = floorPrice + priceTick * 50;
        vm.prank(BIDDER, BIDDER);
        uint256 bidId = auction.submitBid{value: 25 ether}(bidPrice, 25 ether, BIDDER, "");

        // Roll past 5-day Robinhood auction end (3,900,000 L2 blocks).
        _advanceClock(cfg.auctionStartBlock + cfg.auctionDurationBlocks + 1);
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

        // Verify OmertaPositionDescriptorV2 renders chain-4663 metadata cleanly.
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

        // Trader stakes OMR, then permissionless collectAndFund sweeps 50 bps ETH straight into ETH staking.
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

        // 8. Verify StreetDeed + OmertaWorkEscrowV2 (USDG) + TBA implementation + Settlement on chainId = 4663.
        OmertaWorkEscrowV2 escrow = OmertaWorkEscrowV2(dep.workEscrow);
        assertEq(escrow.USDC(), ROBINHOOD_USDG, "WorkEscrow bound to Robinhood Chain USDG");
        assertEq(OmertaStreetDeedAccountV2(payable(dep.streetDeedAccountImpl)).RESTRICTED_OMR(), dep.omr);
        assertEq(OmertaStreetDeedAccountV2(payable(dep.streetDeedAccountImpl)).WORK_ESCROW(), dep.workEscrow);
        assertEq(OmertaStreetDeedAccountV2(payable(dep.streetDeedAccountImpl)).USDC(), ROBINHOOD_USDG);
        assertEq(OmertaStreetDeedSettlementV2(dep.streetDeedSettlement).RESTRICTED_OMR(), dep.omr);
        assertEq(address(OmertaStreetDeedSettlementV2(dep.streetDeedSettlement).STREET_DEED()), dep.streetDeed);
        assertEq(DynastyNFT(dep.dynastyNft).signer(), signer);
        assertEq(StreetDeed(dep.streetDeed).signer(), signer);

        // Prove real USDG exact-delta transfer & settlement through OmertaWorkEscrowV2 (works on live 4663 Paxos USDG too).
        deal(ROBINHOOD_USDG, TRADER, 250e6);
        vm.startPrank(TRADER);
        IERC20(ROBINHOOD_USDG).approve(dep.workEscrow, 100e6);
        bytes32 jobId = escrow.fund(1, WORKER, ROBINHOOD_USDG, 100e6, keccak256("robinhood-4663-usdg-job"), uint64(block.timestamp + 300));
        vm.stopPrank();
        vm.prank(WORKER);
        escrow.accept(jobId);
        vm.prank(TRADER);
        escrow.allocate(jobId, keccak256("robinhood-4663-usdg-outcome"));
        uint256 workerUsdgBefore = IERC20(ROBINHOOD_USDG).balanceOf(WORKER);
        vm.prank(WORKER);
        escrow.settle(jobId);
        assertEq(IERC20(ROBINHOOD_USDG).balanceOf(WORKER) - workerUsdgBefore, 100e6, "exact USDG payout settled");
        assertEq(escrow.liability(ROBINHOOD_USDG), 0, "USDG liability cleared");

        // Prove Paxos USDG increaseApproval/decreaseApproval tracking on OmertaStreetDeedAccountV2 (closes TP-1).
        StreetDeed.DeedVoucher memory v = StreetDeed.DeedVoucher({
            to: TRADER,
            name: "Robinhood Row",
            district: "The Foundry",
            nonce: 1,
            deadline: block.timestamp + 1 hours
        });
        bytes32 deedDigest = keccak256(
            abi.encodePacked(
                "\x19\x01",
                keccak256(
                    abi.encode(
                        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                        keccak256("OmertaStreetDeed"),
                        keccak256("1"),
                        block.chainid,
                        dep.streetDeed
                    )
                ),
                keccak256(
                    abi.encode(
                        keccak256("DeedVoucher(address to,string name,string district,uint256 nonce,uint256 deadline)"),
                        v.to,
                        keccak256(bytes(v.name)),
                        keccak256(bytes(v.district)),
                        v.nonce,
                        v.deadline
                    )
                )
            )
        );
        (uint8 rv, bytes32 rr, bytes32 rs) = vm.sign(SIGNER_PK, deedDigest);
        vm.prank(TRADER);
        StreetDeed(dep.streetDeed).claim(v, abi.encodePacked(rr, rs, rv));
        uint256 deedId = uint256(keccak256(bytes(v.name)));
        address deedTba = ERC6551Registry(CANONICAL_ERC6551).createAccount(
            dep.streetDeedAccountImpl, bytes32(0), block.chainid, dep.streetDeed, deedId
        );
        vm.startPrank(TRADER);
        OmertaStreetDeedAccountV2(payable(deedTba)).execute(
            ROBINHOOD_USDG,
            0,
            abi.encodeWithSignature("increaseApproval(address,uint256)", WORKER, uint256(50e6)),
            0
        );
        assertEq(OmertaStreetDeedAccountV2(payable(deedTba)).activeTrackedApprovals(), 1, "USDG increaseApproval tracked");
        OmertaStreetDeedAccountV2(payable(deedTba)).execute(
            ROBINHOOD_USDG,
            0,
            abi.encodeWithSignature("decreaseApproval(address,uint256)", WORKER, uint256(50e6)),
            0
        );
        assertEq(OmertaStreetDeedAccountV2(payable(deedTba)).activeTrackedApprovals(), 0, "USDG decreaseApproval cleared");
        vm.stopPrank();
    }

    function _ensureInkInfraOrEtchLocal() internal {
        vm.chainId(INK_CHAIN_ID);
        // Ink is an OP Stack chain with no Arbitrum ArbSys precompile at 0x64.
        assertEq(ARBSYS.code.length, 0, "Ink OP Stack must have no ArbSys precompile");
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
        if (INK_WETH9.code.length == 0) {
            Wave1MockERC20 weth = new Wave1MockERC20("Wrapped Ether", "WETH", 18);
            vm.etch(INK_WETH9, address(weth).code);
        }
        if (INK_USDC.code.length == 0) {
            Wave1MockERC20 usdc = new Wave1MockERC20("USDC", "USDC", 6);
            vm.etch(INK_USDC, address(usdc).code);
        }
        if (CANONICAL_ERC6551.code.length == 0) {
            ERC6551Registry reg = new ERC6551Registry();
            vm.etch(CANONICAL_ERC6551, address(reg).code);
        }
    }

    function _defaultInkConfig(DeployWave1Mainnet script, address safe, address communitySafe, address signer)
        internal
        view
        returns (DeployWave1Mainnet.Wave1Config memory cfg)
    {
        cfg = _defaultConfig(script, safe, communitySafe, signer);
        cfg.expectedChainId = INK_CHAIN_ID;
        cfg.weth9 = INK_WETH9;
        cfg.stablecoin = INK_USDC;
        cfg.auctionStartBlock = uint64(script.currentAuctionClock() + 20);
        cfg.auctionDurationBlocks = 432_000; // 5 days @ 1s Ink OP Stack block
    }

    function testWave1FullInkChain57073RouteBDeploymentAndLifecycle() public {
        _ensureInkInfraOrEtchLocal();
        DeployWave1Mainnet script = new DeployWave1Mainnet();
        GenesisLaunchTreasuryFixture safe = new GenesisLaunchTreasuryFixture();
        GenesisLaunchTreasuryFixture communitySafe = new GenesisLaunchTreasuryFixture();
        address signer = vm.addr(SIGNER_PK);

        DeployWave1Mainnet.Wave1Config memory cfg = _defaultInkConfig(script, address(safe), address(communitySafe), signer);

        // Ink validation must reject Robinhood USDG/WETH addresses on chainId 57073.
        cfg.stablecoin = ROBINHOOD_USDG;
        vm.expectRevert(DeployWave1Mainnet.InvalidAddress.selector);
        script.validateWave1Config(cfg, address(script));
        cfg.stablecoin = INK_USDC;

        cfg.weth9 = ROBINHOOD_WETH9;
        vm.expectRevert(DeployWave1Mainnet.InvalidAddress.selector);
        script.validateWave1Config(cfg, address(script));
        cfg.weth9 = INK_WETH9;

        // Deploy all 22 Wave 1 instances on Ink 57073.
        assertEq(script.currentAuctionClock(), block.number, "Ink uses native OP Stack block.number");
        DeployWave1Mainnet.Wave1Deployment memory dep = script.deployWave1(cfg, address(script));
        assertEq(uint160(dep.hook) & 0x3FFF, 0x35C4, "hook permission bits");
        assertEq(OmertaGuardedAuction(dep.guardedAuction).blockNumberish(), block.number, "auction uses native block.number");

        // Execute atomic pre-seal setup + Route B funding batch in one sequence.
        (address[] memory batchTargets, bytes[] memory batchCalls) =
            script.encodeWave1AtomicSetupAndFundingBatch(dep, cfg);
        assertEq(batchTargets.length, 31, "25 setup calls + 6 funding calls");
        for (uint256 i; i < batchTargets.length; ++i) {
            safe.execute(batchTargets[i], batchCalls[i]);
        }

        OmertaRestrictedOMRV2 omr = OmertaRestrictedOMRV2(dep.omr);
        assertTrue(omr.policySealed(), "OMR policy sealed on Ink");
        assertEq(omr.balanceOf(dep.genesisCoordinator), cfg.genesisTokenReserve, "coordinator reserve funded");
        assertEq(omr.balanceOf(dep.guardedAuction), cfg.auctionSupply, "auction supply funded");

        // Exercise Route B public auction with 5-day 432,000-block Ink 1s schedule: bid 25 ETH, graduate & migrate.
        OmertaGuardedAuction auction = OmertaGuardedAuction(dep.guardedAuction);
        OmertaGenesisCoordinatorV2 coordinator = OmertaGenesisCoordinatorV2(payable(dep.genesisCoordinator));
        assertTrue(coordinator.genesisBidsOpen(), "Route B bids open after funding");

        vm.prank(BIDDER, BIDDER);
        omr.registerWallet(BIDDER);

        vm.roll(cfg.auctionStartBlock);
        vm.deal(BIDDER, 30 ether);
        (uint256 floorPrice, uint256 priceTick) =
            script.computeRouteBAuctionPricing(cfg.auctionSupply, cfg.requiredCurrencyRaised);
        uint256 bidPrice = floorPrice + priceTick * 50;
        vm.prank(BIDDER, BIDDER);
        uint256 bidId = auction.submitBid{value: 25 ether}(bidPrice, 25 ether, BIDDER, "");

        vm.roll(cfg.auctionStartBlock + cfg.auctionDurationBlocks + 1);
        coordinator.checkpointAuction();
        coordinator.migrate();
        assertTrue(coordinator.playerMigrationSucceeded(), "LP migration succeeded on Ink");
        assertTrue(coordinator.playerClaimsOpen(), "player claims open immediately after migration");

        uint256 lpTokenId = coordinator.liquidityPositionId();
        assertGt(lpTokenId, 0, "LP NFT minted");
        string memory uri = OmertaPositionDescriptorV2(dep.positionDescriptor).tokenURI(
            OmertaPositionManagerV2(payable(dep.positionManager)), lpTokenId
        );
        assertGt(bytes(uri).length, 100);

        auction.exitBid(bidId);
        auction.claimTokens(bidId);
        assertGt(omr.balanceOf(BIDDER), 0, "bidder received OMR on Ink");

        // Activate ETH staking + GameCustody.
        (address[] memory actTargets, bytes[] memory actCalls) =
            script.encodeWave1PostAuctionActivationBatch(dep, cfg.gameCustodyRequiredReserve);
        for (uint256 i; i < actTargets.length; ++i) {
            safe.execute(actTargets[i], actCalls[i]);
        }
        assertTrue(OmertaEthStakingV2(dep.ethStaking).active(), "ETH staking active on Ink");
        assertTrue(OmertaGameCustodyV2(dep.gameCustody).activated(), "GameCustody active on Ink");

        // Execute post-auction swap + ETH staking reward sweep.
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
        uint256 stakeAmt = omr.balanceOf(TRADER) / 2;
        vm.startPrank(TRADER, TRADER);
        omr.approve(dep.ethStaking, stakeAmt);
        OmertaEthStakingV2(dep.ethStaking).stake(stakeAmt);
        vm.stopPrank();

        // Exercise single-tx buyAndStake() on Ink for a brand-new unregistered EOA.
        address freshStaker = address(0x57A4E1);
        vm.deal(freshStaker, 2 ether);
        assertFalse(omr.isRecipient(freshStaker), "fresh EOA starts unregistered");
        vm.prank(freshStaker, freshStaker);
        (, uint256 autoLockId) = OmertaSwapRouterV2(payable(dep.swapRouter)).buyAndStake{value: 1 ether}(
            key,
            SwapParams({zeroForOne: true, amountSpecified: -1 ether, sqrtPriceLimitX96: TickMath.MIN_SQRT_PRICE + 1}),
            1 ether,
            1 ether,
            uint64(block.timestamp + 300)
        );
        assertEq(autoLockId, 0, "first lock created atomically");
        assertTrue(omr.isRecipient(freshStaker), "fresh EOA auto-registered by buyAndStake");
        assertGt(OmertaEthStakingV2(dep.ethStaking).stakedBalance(freshStaker), 0, "fresh EOA staked atomically");
        assertEq(omr.balanceOf(freshStaker), 0, "all bought OMR delivered directly to staking vault");

        (, uint256 fundedEth) = OmertaEthRewardsV2(payable(dep.ethRewards)).collectAndFund(0);
        assertGt(fundedEth, 0, "native ETH fees swept to staking on Ink");

        // Verify OmertaWorkEscrowV2 & StreetDeed TBA pinned to Ink Native Circle USDC (0x2D27...EAEd) with 7-day max term.
        OmertaWorkEscrowV2 escrow = OmertaWorkEscrowV2(dep.workEscrow);
        assertEq(escrow.USDC(), INK_USDC, "WorkEscrow bound to Ink Native Circle USDC");
        assertEq(escrow.MAX_TERM(), 7 days, "WorkEscrow supports multi-day game contracts");
        assertEq(OmertaStreetDeedAccountV2(payable(dep.streetDeedAccountImpl)).USDC(), INK_USDC);

        deal(INK_USDC, TRADER, 250e6);
        vm.startPrank(TRADER);
        IERC20(INK_USDC).approve(dep.workEscrow, 100e6);
        bytes32 jobId = escrow.fund(1, WORKER, INK_USDC, 100e6, keccak256("ink-57073-usdc-job"), uint64(block.timestamp + 3 days));
        vm.stopPrank();
        vm.prank(WORKER);
        escrow.accept(jobId);
        vm.prank(TRADER);
        escrow.allocate(jobId, keccak256("ink-57073-usdc-outcome"));
        uint256 workerUsdcBefore = IERC20(INK_USDC).balanceOf(WORKER);
        vm.prank(WORKER);
        escrow.settle(jobId);
        assertEq(IERC20(INK_USDC).balanceOf(WORKER) - workerUsdcBefore, 100e6, "exact Ink Native USDC payout settled");
        assertEq(escrow.liability(INK_USDC), 0, "Ink Native USDC liability cleared");

        // Verify StreetDeed + ERC-6551 TBA + approval tracking against Ink Native USDC (real Circle proxy on fork).
        StreetDeed.DeedVoucher memory v = StreetDeed.DeedVoucher({
            to: TRADER,
            name: "Ink Harbor",
            district: "The Docks",
            nonce: 1,
            deadline: block.timestamp + 1 hours
        });
        bytes32 deedDigest = keccak256(
            abi.encodePacked(
                "\x19\x01",
                keccak256(
                    abi.encode(
                        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                        keccak256("OmertaStreetDeed"),
                        keccak256("1"),
                        block.chainid,
                        dep.streetDeed
                    )
                ),
                keccak256(
                    abi.encode(
                        keccak256("DeedVoucher(address to,string name,string district,uint256 nonce,uint256 deadline)"),
                        v.to,
                        keccak256(bytes(v.name)),
                        keccak256(bytes(v.district)),
                        v.nonce,
                        v.deadline
                    )
                )
            )
        );
        (uint8 rv, bytes32 rr, bytes32 rs) = vm.sign(SIGNER_PK, deedDigest);
        vm.prank(TRADER);
        StreetDeed(dep.streetDeed).claim(v, abi.encodePacked(rr, rs, rv));
        uint256 deedId = uint256(keccak256(bytes(v.name)));
        address deedTba = ERC6551Registry(CANONICAL_ERC6551).createAccount(
            dep.streetDeedAccountImpl, bytes32(0), block.chainid, dep.streetDeed, deedId
        );
        vm.startPrank(TRADER);
        OmertaStreetDeedAccountV2(payable(deedTba)).execute(
            INK_USDC,
            0,
            abi.encodeWithSelector(IERC20.approve.selector, WORKER, uint256(50e6)),
            0
        );
        assertEq(OmertaStreetDeedAccountV2(payable(deedTba)).activeTrackedApprovals(), 1, "Ink USDC approve tracked");
        OmertaStreetDeedAccountV2(payable(deedTba)).execute(
            INK_USDC,
            0,
            abi.encodeWithSelector(IERC20.approve.selector, WORKER, uint256(0)),
            0
        );
        assertEq(OmertaStreetDeedAccountV2(payable(deedTba)).activeTrackedApprovals(), 0, "Ink USDC approve cleared");
        vm.stopPrank();
    }
}
