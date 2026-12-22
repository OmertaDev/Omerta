// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IPoolManager} from "v4-core/interfaces/IPoolManager.sol";
import {IHooks} from "v4-core/interfaces/IHooks.sol";
import {Hooks} from "v4-core/libraries/Hooks.sol";
import {Currency} from "v4-core/types/Currency.sol";
import {PoolKey} from "v4-core/types/PoolKey.sol";
import {BalanceDelta} from "v4-core/types/BalanceDelta.sol";
import {ModifyLiquidityParams, SwapParams} from "v4-core/types/PoolOperation.sol";
import {PoolModifyLiquidityTest} from "v4-core/test/PoolModifyLiquidityTest.sol";
import {IOmertaRestrictedOMRV2} from "../../src/market-v2/IOmertaRestrictedOMRV2.sol";
import {IOmertaMarketStateV2} from "../../src/market-v2/IOmertaMarketStateV2.sol";
import {OmertaRestrictedOMRV2} from "../../src/market-v2/OmertaRestrictedOMRV2.sol";
import {OmertaHookV2} from "../../src/market-v2/OmertaHookV2.sol";
import {OmertaSwapRouterV2} from "../../src/market-v2/OmertaSwapRouterV2.sol";
import {OmertaMarketStateV2} from "../../src/market-v2/OmertaMarketStateV2.sol";
import {OmertaEthStakingV2} from "../../src/market-v2/OmertaEthStakingV2.sol";
import {OmertaEthRewardsV2} from "../../src/market-v2/OmertaEthRewardsV2.sol";
import {OmertaCreate1AnchorV2} from "../../src/market-v2/OmertaCreate1AnchorV2.sol";
import {OmertaTurfV2} from "../../src/market-v2/OmertaTurfV2.sol";
import {OmertaGameSettlementV2} from "../../src/market-v2/OmertaGameSettlementV2.sol";
import {OmertaTurfLiquidityControllerV2} from "../../src/market-v2/OmertaTurfLiquidityControllerV2.sol";
import {RestrictedSeedCustodyV2} from "../helpers/RestrictedSeedCustodyV2.sol";

interface IArchRevenueManagerV2 {
    function owed(Currency currency, uint8 bucket) external view returns (uint256);
    function totalOwed(Currency currency) external view returns (uint256);
    function sweep(Currency currency, uint8 bucket) external returns (uint256);
}

/// @dev Minimal ERC-4337 / Safe-style smart wallet proxy fixture for testing reviewed codehash admission.
contract ReviewedSmartWalletFixtureV2 {
    function approveOmr(IERC20 token, address spender, uint256 amount) external {
        token.approve(spender, amount);
    }

    function executeSwap(
        OmertaSwapRouterV2 router,
        PoolKey calldata key,
        SwapParams calldata params,
        uint256 minOut,
        uint256 maxInput,
        uint64 deadline
    ) external payable returns (BalanceDelta) {
        return router.swap{value: msg.value}(key, params, minOut, maxInput, deadline);
    }

    receive() external payable {}
}

contract DummyNonceBumperV2 {}

/// @dev End-to-end verification of all 8 pre-launch architectural upgrades and the 33%/24h anti-dump sell quota.
contract ArchUpgradesAndAntiDumpV2Test is Test {
    uint160 private constant Q96 = 79228162514264337593543950336;
    address private constant ALICE = address(0xA11CE);
    address private constant BOB = address(0xB0B);
    address private constant GUARDIAN = address(0x60A2D);
    address private constant KEEPER = address(0xFEE1);
    address private constant ADJUDICATOR = address(0xAD10);
    address private constant FAM1_OLD = address(0xF101);
    address private constant FAM1_NEW = address(0xF102);
    address private constant FAM2_TREASURY = address(0xF201);

    OmertaRestrictedOMRV2 private omr;
    IPoolManager private manager;
    IArchRevenueManagerV2 private revenue;
    OmertaHookV2 private hook;
    OmertaSwapRouterV2 private router;
    OmertaMarketStateV2 private marketState;
    OmertaEthStakingV2 private staking;
    OmertaEthRewardsV2 private rewards;
    RestrictedSeedCustodyV2 private seeder;
    PoolModifyLiquidityTest private lpRouter;
    PoolKey private key;
    Currency private eth = Currency.wrap(address(0));
    Currency private token;
    address[4] private recipients = [address(0xD1), address(0xE1), address(0xF1), address(0x101)];

    function setUp() public {
        vm.roll(100);
        vm.warp(10_000);
        vm.deal(address(this), 1_000_000 ether);

        omr = new OmertaRestrictedOMRV2(address(this));
        OmertaCreate1AnchorV2 anchor = new OmertaCreate1AnchorV2(address(this));
        address predictedRewards = vm.computeCreateAddress(address(anchor), 1);

        manager = IPoolManager(
            deployCode(
                "OmertaPoolManagerV2.sol:OmertaPoolManagerV2",
                abi.encode(address(omr), address(this), recipients, predictedRewards)
            )
        );
        revenue = IArchRevenueManagerV2(address(manager));
        token = Currency.wrap(address(omr));
        router = new OmertaSwapRouterV2(manager, omr);
        lpRouter = new PoolModifyLiquidityTest(manager);
        staking = new OmertaEthStakingV2(omr, address(this));
        seeder = new RestrictedSeedCustodyV2(IERC20(address(omr)));

        uint160 flags = uint160(
            Hooks.BEFORE_INITIALIZE_FLAG | Hooks.AFTER_INITIALIZE_FLAG | Hooks.AFTER_ADD_LIQUIDITY_FLAG
                | Hooks.AFTER_REMOVE_LIQUIDITY_FLAG | Hooks.BEFORE_SWAP_FLAG | Hooks.AFTER_SWAP_FLAG
                | Hooks.AFTER_SWAP_RETURNS_DELTA_FLAG
        );
        address hookTarget = address(uint160((uint256(0xAC01) << 144) | flags));
        address[5] memory hookRecipients = [recipients[0], recipients[1], recipients[2], recipients[3], address(0x111)];
        deployCodeTo(
            "OmertaHookV2.sol:OmertaHookV2",
            abi.encode(
                manager,
                address(omr),
                address(seeder),
                uint24(3000),
                int24(60),
                hookRecipients,
                OmertaHookV2.OpeningConfig(200, 50, 10 ether),
                uint24(100),
                uint32(60),
                predictedRewards
            ),
            hookTarget
        );
        hook = OmertaHookV2(payable(hookTarget));
        key = hook.poolKey();
        marketState = new OmertaMarketStateV2(hook, 1, 1 days, 1000);

        // Shift deployer's EOA nonce before anchoring OmertaEthRewardsV2 to prove Create1Anchor immunity!
        new DummyNonceBumperV2();
        new DummyNonceBumperV2();
        new DummyNonceBumperV2();
        bytes memory rewardsInit = abi.encodePacked(
            type(OmertaEthRewardsV2).creationCode,
            abi.encode(omr, address(this), KEEPER, address(staking), address(manager), router, marketState, key, _policy(30 days))
        );
        address deployedRewards = anchor.deploy(rewardsInit);
        assertEq(deployedRewards, predictedRewards, "Create1Anchor must be immune to deployer EOA nonce shifts");
        rewards = OmertaEthRewardsV2(payable(deployedRewards));

        rewards.setGuardian(GUARDIAN);
        staking.setDistributor(address(rewards), address(rewards).codehash);
        router.bindStakingVault(address(staking));
        omr.setGuardian(GUARDIAN);
        omr.setOperator(address(seeder), IOmertaRestrictedOMRV2.OperatorRole.ProtocolCustody, address(seeder).codehash);
        omr.setOperator(address(hook), IOmertaRestrictedOMRV2.OperatorRole.ProtocolCustody, address(hook).codehash);
        omr.setOperator(address(staking), IOmertaRestrictedOMRV2.OperatorRole.ProtocolCustody, address(staking).codehash);
        omr.setContractHolder(address(rewards), address(rewards).codehash);
        omr.setOperator(address(router), IOmertaRestrictedOMRV2.OperatorRole.SettlementInput, address(router).codehash);
        omr.setOperator(address(lpRouter), IOmertaRestrictedOMRV2.OperatorRole.SettlementInput, address(lpRouter).codehash);
        omr.bindSettlementManager(address(manager), address(manager).codehash);
        omr.sealPolicy();

        omr.approve(address(seeder), type(uint256).max);
        omr.approve(address(lpRouter), type(uint256).max);
        vm.prank(address(seeder));
        manager.initialize(key, Q96);
        lpRouter.modifyLiquidity{value: 5_000 ether}(
            key, ModifyLiquidityParams(-887220, 887220, 5_000e18, bytes32(0)), ""
        );
        staking.activate();
        vm.roll(350); // past opening window

        _seedTrader(ALICE, 10_000 ether);
        _seedTrader(BOB, 100 ether);
    }

    function _policy(uint64 maxLease) private pure returns (OmertaEthRewardsV2.Policy memory) {
        return OmertaEthRewardsV2.Policy({
            maxOmrPerCall: 50_000 ether,
            maxOmrPerDay: 250_000 ether,
            maxNativePerCall: 100 ether,
            maxNativePerDay: 500 ether,
            maxSlippageBps: 500,
            maxStressBps: 5000,
            maxMarketAge: 1 days,
            maxDeadlineDelay: 1 hours,
            maxHealthLease: maxLease,
            recoveryGrace: 10 minutes
        });
    }

    function _seedTrader(address who, uint256 omrAmount) private {
        vm.deal(who, 500 ether);
        vm.prank(who, who);
        omr.registerWallet(who);
        seeder.distribute(address(this), who, omrAmount);
        vm.prank(who, who);
        omr.approve(address(router), type(uint256).max);
        vm.prank(who, who);
        omr.approve(address(staking), type(uint256).max);
    }

    function testTimelockedTradeFeeTuningWithin50To400BpsCeiling() public {
        assertEq(omr.currentTradeFeeBps(), 400);

        // Bounds strictly enforced: <50 or >400 or identical value rejected.
        vm.expectRevert(OmertaRestrictedOMRV2.InvalidPolicyUpdate.selector);
        omr.proposeTradeFee(49);
        vm.expectRevert(OmertaRestrictedOMRV2.InvalidPolicyUpdate.selector);
        omr.proposeTradeFee(401);
        vm.expectRevert(OmertaRestrictedOMRV2.InvalidPolicyUpdate.selector);
        omr.proposeTradeFee(400);

        // Propose lowering trade fee to 200 bps (2.0%).
        omr.proposeTradeFee(200);
        assertEq(omr.pendingTradeFeeBps(), 200);
        vm.expectRevert(OmertaRestrictedOMRV2.PolicyUpdateNotReady.selector);
        omr.executeTradeFeeProposal();

        // Cancel and re-propose 200 bps.
        omr.cancelTradeFeeProposal();
        assertEq(omr.pendingTradeFeeBps(), 0);
        omr.proposeTradeFee(200);

        vm.warp(vm.getBlockTimestamp() + 7 days);
        omr.executeTradeFeeProposal();
        assertEq(omr.currentTradeFeeBps(), 200);

        // Execute 10 ETH exact-in buy -> must charge exactly 2.0% = 0.20 ETH (0.175 base + 0.025 rewards) in ETH only!
        vm.prank(ALICE, ALICE);
        router.swap{value: 10 ether}(key, SwapParams(true, -10 ether, Q96 / 2), 1, 10 ether, uint64(vm.getBlockTimestamp()));
        assertEq(revenue.totalOwed(eth), 0.2 ether, "200 bps fee on 10 ETH buy");
        assertEq(revenue.owed(eth, 4), 0.025 ether, "proportional 1/8th ETH rewards at 200 bps");
        assertEq(revenue.totalOwed(token), 0, "ETH-only trade fees never accrue OMR");

        // Lower all the way to 50 bps floor (0.5%).
        omr.proposeTradeFee(50);
        vm.warp(vm.getBlockTimestamp() + 7 days);
        omr.executeTradeFeeProposal();
        assertEq(omr.currentTradeFeeBps(), 50);

        uint256 ethBefore = revenue.totalOwed(eth);
        vm.prank(ALICE, ALICE);
        router.swap{value: 10 ether}(key, SwapParams(true, -10 ether, Q96 / 2), 1, 10 ether, uint64(vm.getBlockTimestamp()));
        assertEq(revenue.totalOwed(eth) - ethBefore, 0.05 ether, "50 bps floor fee on 10 ETH buy");
    }

    function testAntiDump33PercentPer24hQuotaFullLifecycle() public {
        // Alice starts with 10,000 OMR -> max sellable in 24h is exactly 3,300 OMR.
        (
            uint256 holdingsNow,
            uint256 windowBase,
            uint256 maxSellable,
            uint256 soldInWindow,
            uint256 remaining,
            uint64 resetsAt,
            uint16 limitBps
        ) = router.sellQuota(ALICE);
        assertEq(holdingsNow, 10_000 ether);
        assertEq(windowBase, 10_000 ether);
        assertEq(maxSellable, 3_300 ether);
        assertEq(soldInWindow, 0);
        assertEq(remaining, 3_300 ether);
        assertEq(resetsAt, 0);
        assertEq(limitBps, 3300);

        // Attempting 3,301 OMR (>33%) reverts with SellLimitExceeded.
        vm.prank(ALICE, ALICE);
        vm.expectRevert(
            abi.encodeWithSelector(
                OmertaSwapRouterV2.SellLimitExceeded.selector,
                3_301 ether,
                3_300 ether,
                uint64(block.timestamp + 24 hours)
            )
        );
        router.swap(key, SwapParams(false, -3_301 ether, Q96 * 2), 1, 3_301 ether, uint64(block.timestamp));

        // Selling 2,000 OMR succeeds and opens the 24h window.
        uint64 expectedReset = uint64(block.timestamp + 24 hours);
        vm.prank(ALICE, ALICE);
        router.swap(key, SwapParams(false, -2_000 ether, Q96 * 2), 1, 2_000 ether, uint64(block.timestamp));
        (,, maxSellable, soldInWindow, remaining, resetsAt,) = router.sellQuota(ALICE);
        assertEq(maxSellable, 3_300 ether);
        assertEq(soldInWindow, 2_000 ether);
        assertEq(remaining, 1_300 ether);
        assertEq(resetsAt, expectedReset);

        // Buying more OMR mid-window does NOT inflate the locked windowBase for this 24h window.
        vm.prank(ALICE, ALICE);
        router.swap{value: 5 ether}(key, SwapParams(true, -5 ether, Q96 / 2), 1, 5 ether, uint64(block.timestamp));
        (, windowBase, maxSellable, soldInWindow, remaining,,) = router.sellQuota(ALICE);
        assertEq(windowBase, 10_000 ether, "mid-window buy cannot inflate current window cap");
        assertEq(remaining, 1_300 ether);

        // Attempting 1,301 OMR reverts; exact 1,300 OMR succeeds and exhausts the window.
        vm.prank(ALICE, ALICE);
        vm.expectRevert(
            abi.encodeWithSelector(OmertaSwapRouterV2.SellLimitExceeded.selector, 1_301 ether, 1_300 ether, expectedReset)
        );
        router.swap(key, SwapParams(false, -1_301 ether, Q96 * 2), 1, 1_301 ether, uint64(block.timestamp));

        vm.prank(ALICE, ALICE);
        router.swap(key, SwapParams(false, -1_300 ether, Q96 * 2), 1, 1_300 ether, uint64(block.timestamp));
        (,,,, remaining,,) = router.sellQuota(ALICE);
        assertEq(remaining, 0);

        // After 24h, window resets and snapshots current holdings cleanly.
        vm.warp(expectedReset);
        uint256 nextHoldings = omr.balanceOf(ALICE);
        uint256 nextMax = nextHoldings * 3300 / 10_000;
        (holdingsNow, windowBase, maxSellable, soldInWindow, remaining, resetsAt,) = router.sellQuota(ALICE);
        assertEq(holdingsNow, nextHoldings);
        assertEq(windowBase, nextHoldings);
        assertEq(maxSellable, nextMax);
        assertEq(soldInWindow, 0);
        assertEq(remaining, nextMax);
        assertEq(resetsAt, 0);

        vm.prank(ALICE, ALICE);
        router.swap(key, SwapParams(false, -int256(nextMax), Q96 * 2), 1, nextMax, uint64(vm.getBlockTimestamp()));
    }

    function testAntiDumpStakedHoldingsDustExitAndSafeRelaxationBounds() public {
        // Alice stakes 7,000 OMR (leaving 3,000 OMR liquid). Total holdings = 10,000 OMR -> 33% cap = 3,300 OMR.
        // Because staked OMR counts toward total holdings, Alice can sell all 3,000 liquid OMR in one 24h window!
        vm.prank(ALICE, ALICE);
        staking.stake(7_000 ether);
        assertEq(router.totalHoldings(ALICE), 10_000 ether);
        (,, uint256 maxSellable,, uint256 remaining,,) = router.sellQuota(ALICE);
        assertEq(maxSellable, 3_300 ether);
        assertEq(remaining, 3_000 ether, "remaining capped by liquid balance");

        vm.prank(ALICE, ALICE);
        router.swap(key, SwapParams(false, -3_000 ether, Q96 * 2), 1, 3_000 ether, uint64(block.timestamp));
        assertEq(omr.balanceOf(ALICE), 0);

        // Bob holds exactly 100 OMR (FULL_EXIT_DUST_THRESHOLD) -> can exit 100% without Zeno's paradox dust trap!
        (,, uint256 bobMax,, uint256 bobRem,,) = router.sellQuota(BOB);
        assertEq(bobMax, 100 ether);
        assertEq(bobRem, 100 ether);
        vm.prank(BOB, BOB);
        router.swap(key, SwapParams(false, -100 ether, Q96 * 2), 1, 100 ether, uint64(block.timestamp));
        assertEq(omr.balanceOf(BOB), 0);

        // Governance Safe can NEVER tighten below 33% (3300 bps), only relax within [3300, 10000] after 7-day timelock.
        vm.expectRevert(OmertaSwapRouterV2.InvalidConfiguration.selector);
        router.proposeSellLimit(3299);
        vm.expectRevert(OmertaSwapRouterV2.InvalidConfiguration.selector);
        router.proposeSellLimit(10_001);

        router.proposeSellLimit(5000);
        vm.expectRevert(OmertaSwapRouterV2.SellPolicyNotReady.selector);
        router.executeSellLimitProposal();
        vm.warp(block.timestamp + 7 days);
        router.executeSellLimitProposal();
        assertEq(router.sellLimitBps(), 5000);
    }

    function testGuardianPeripheralFreezeCannotFreezeCoreManager() public {
        assertTrue(omr.isOperator(address(router)));
        // Non-guardian cannot freeze.
        vm.prank(ALICE);
        vm.expectRevert(OmertaRestrictedOMRV2.UnauthorizedTransfer.selector);
        omr.freezeOperator(address(router));

        // Guardian CANNOT freeze the core settlement manager.
        vm.prank(GUARDIAN);
        vm.expectRevert(OmertaRestrictedOMRV2.InvalidOperator.selector);
        omr.freezeOperator(address(manager));

        // Guardian immediately freezes peripheral SwapRouter -> swaps halt immediately.
        vm.prank(GUARDIAN);
        omr.freezeOperator(address(router));
        assertFalse(omr.isOperator(address(router)));
        vm.prank(ALICE, ALICE);
        vm.expectRevert(OmertaSwapRouterV2.PolicyUnavailable.selector);
        router.swap{value: 1 ether}(key, SwapParams(true, -1 ether, Q96 / 2), 1, 1 ether, uint64(block.timestamp));

        // Guardian CANNOT unfreeze — only Governance Safe (owner) can unfreeze.
        vm.prank(GUARDIAN);
        vm.expectRevert();
        omr.unfreezeOperator(address(router));

        // Governance Safe unfreezes -> swaps resume cleanly.
        omr.unfreezeOperator(address(router));
        assertTrue(omr.isOperator(address(router)));
        vm.prank(ALICE, ALICE);
        router.swap{value: 1 ether}(key, SwapParams(true, -1 ether, Q96 / 2), 1, 1 ether, uint64(block.timestamp));
    }

    function testApprovedSmartWalletCodehashAdmissionAndAutoRegisterOnBuy() public {
        ReviewedSmartWalletFixtureV2 smartWallet = new ReviewedSmartWalletFixtureV2();
        vm.deal(address(smartWallet), 10 ether);
        bytes32 walletHash = address(smartWallet).codehash;

        // Before codehash approval, smart wallet buy is rejected.
        vm.expectRevert(OmertaSwapRouterV2.PolicyUnavailable.selector);
        smartWallet.executeSwap{value: 1 ether}(
            router, key, SwapParams(true, -1 ether, Q96 / 2), 1, 1 ether, uint64(block.timestamp)
        );

        // Governance Safe proposes smart-wallet codehash post-seal (7-day timelock).
        omr.proposeSmartWalletCodehash(walletHash);
        vm.expectRevert(OmertaRestrictedOMRV2.PolicyUpdateNotReady.selector);
        omr.executeSmartWalletCodehashProposal(walletHash);
        vm.warp(vm.getBlockTimestamp() + 7 days);
        omr.executeSmartWalletCodehashProposal(walletHash);
        assertTrue(omr.approvedSmartWalletCodehash(walletHash));

        // Smart wallet buys OMR without tx.origin == msg.sender -> auto-registers and succeeds!
        smartWallet.executeSwap{value: 5 ether}(
            router, key, SwapParams(true, -5 ether, Q96 / 2), 1, 5 ether, uint64(vm.getBlockTimestamp())
        );
        assertTrue(omr.isRecipient(address(smartWallet)));
        uint256 bought = omr.balanceOf(address(smartWallet));
        assertGt(bought, 0);

        // Smart wallet sells back OMR and obeys the 33% anti-dump rule if >100 OMR (<=100 OMR dust exits cleanly).
        smartWallet.approveOmr(IERC20(address(omr)), address(router), type(uint256).max);
        smartWallet.executeSwap(router, key, SwapParams(false, -int256(bought), Q96 * 2), 1, bought, uint64(vm.getBlockTimestamp()));
        assertEq(omr.balanceOf(address(smartWallet)), 0);
    }

    function testRewards30DayLeaseAndPermissionlessCollectAndFund() public {
        // 30-day maxHealthLease is accepted at construction; 30 days + 1 reverts!
        vm.expectRevert(OmertaEthRewardsV2.InvalidConfiguration.selector);
        new OmertaEthRewardsV2(
            omr, address(this), KEEPER, address(staking), address(manager), router, marketState, key, _policy(30 days + 1)
        );

        // Confirming beyond 30 days reverts; confirming 30 days succeeds and becomes healthReady after recoveryGrace.
        vm.prank(GUARDIAN);
        vm.expectRevert(OmertaEthRewardsV2.InvalidConfiguration.selector);
        rewards.confirmHealthyUntil(uint64(block.timestamp + 30 days + 1));

        vm.prank(GUARDIAN);
        rewards.confirmHealthyUntil(uint64(block.timestamp + 30 days));
        vm.warp(block.timestamp + 10 minutes);
        assertTrue(rewards.healthReady());

        // Generate native ETH trade fees from both a buy and a sell.
        vm.prank(ALICE, ALICE);
        router.swap{value: 20 ether}(key, SwapParams(true, -20 ether, Q96 / 2), 1, 20 ether, uint64(block.timestamp));
        vm.prank(ALICE, ALICE);
        router.swap(key, SwapParams(false, -20 ether, Q96 * 2), 1, 20 ether, uint64(block.timestamp));

        uint256 expectedRewards = revenue.owed(eth, 4);
        assertGt(expectedRewards, 0);
        assertEq(revenue.owed(token, 4), 0, "zero OMR rewards accrued");

        // Any external caller (even Bob!) can invoke single-tx collectAndFund(0) to sweep AND fund staking vault!
        vm.prank(BOB);
        (uint256 collectedNative, uint256 fundedEth) = rewards.collectAndFund(0);
        assertEq(collectedNative, expectedRewards);
        assertEq(fundedEth, expectedRewards);
        assertEq(staking.totalEthFunded(), expectedRewards);
        assertEq(address(rewards).balance, 0);
    }

    function testConsolidatedMultiSlabTurfControllerAndPerFamilyTreasuryIsolation() public {
        // Deploy Turf V2 + GameSettlement + single consolidated Multi-Slab Controller.
        OmertaGameSettlementV2 settlement = new OmertaGameSettlementV2(address(this), ADJUDICATOR);
        OmertaTurfV2 turfRegistry =
            new OmertaTurfV2(address(this), IERC20(address(omr)), address(settlement), marketState, 60, 1 days);
        settlement.bindRegistry(turfRegistry);

        OmertaTurfLiquidityControllerV2 controller =
            new OmertaTurfLiquidityControllerV2(address(this), KEEPER, manager, key, turfRegistry);
        turfRegistry.bindMultiSlabController(address(controller));

        // Register controller + turfRegistry via 7-day timelocked operator extension after seal.
        omr.proposeOperator(address(controller), IOmertaRestrictedOMRV2.OperatorRole.ProtocolCustody, address(controller).codehash);
        omr.proposeOperator(address(turfRegistry), IOmertaRestrictedOMRV2.OperatorRole.ProtocolCustody, address(turfRegistry).codehash);
        vm.warp(block.timestamp + 7 days);
        omr.executeOperatorProposal(address(controller));
        omr.executeOperatorProposal(address(turfRegistry));

        // Register two families and create a season with 2 non-overlapping slabs.
        vm.prank(ADJUDICATOR);
        settlement.setFamilyTreasury(1, FAM1_OLD, 0);
        vm.prank(ADJUDICATOR);
        settlement.setFamilyTreasury(2, FAM2_TREASURY, 0);

        uint64 start = uint64(block.timestamp + 100);
        uint64 end = start + 14 days;
        uint64 seasonId = turfRegistry.createSeason(start, end);

        OmertaTurfV2.Split memory owner1 = OmertaTurfV2.Split([uint64(1), 0, 0, 0], [uint16(10_000), 0, 0, 0], 1);
        OmertaTurfV2.Split memory owner2 = OmertaTurfV2.Split([uint64(2), 0, 0, 0], [uint16(10_000), 0, 0, 0], 1);
        uint32 slab0 = turfRegistry.createTurf(seasonId, -600, 0, owner1);
        uint32 slab1 = turfRegistry.createTurf(seasonId, 0, 600, owner2);

        turfRegistry.bindMultiSlabLane(seasonId, slab0);
        turfRegistry.bindMultiSlabLane(seasonId, slab1);
        settlement.registerMultiSlabLane(seasonId, slab0);
        settlement.registerMultiSlabLane(seasonId, slab1);
        assertEq(settlement.activeMultiSlabLanes().length, 2);

        // Fund single controller; pre-season deploySlab reverts, then active-season deploySlab succeeds.
        omr.approve(address(controller), type(uint256).max);
        controller.fund{value: 100 ether}(100 ether);
        vm.prank(KEEPER);
        vm.expectRevert(OmertaTurfLiquidityControllerV2.InvalidConfiguration.selector);
        controller.deploySlab(seasonId, slab0, 50e18, 50 ether, 50 ether);

        // Enter active season, deploy both slabs, and execute trades across both slabs so LP fees accrue.
        vm.warp(start + 10);
        vm.prank(KEEPER);
        controller.deploySlab(seasonId, slab0, 50e18, 50 ether, 50 ether);
        vm.prank(KEEPER);
        controller.deploySlab(seasonId, slab1, 50e18, 50 ether, 50 ether);
        vm.prank(ALICE, ALICE);
        router.swap{value: 40 ether}(key, SwapParams(true, -40 ether, Q96 / 2), 1, 40 ether, uint64(block.timestamp));
        vm.prank(ALICE, ALICE);
        router.swap(key, SwapParams(false, -40 ether, Q96 * 2), 1, 40 ether, uint64(block.timestamp));

        // Rotate Family 1 treasury -> checkpoints ONLY Family 1's slab (slab0), crediting FAM1_OLD without touching FAM2!
        vm.prank(ADJUDICATOR);
        settlement.setFamilyTreasury(1, FAM1_NEW, 1);
        (uint256 fam1OldEth, uint256 fam1OldOmr) = turfRegistry.credits(FAM1_OLD);
        (uint256 fam2BeforeEth, uint256 fam2BeforeOmr) = turfRegistry.credits(FAM2_TREASURY);
        assertTrue(fam1OldEth > 0 || fam1OldOmr > 0, "Family 1 slab0 fees settled to old treasury before rotation");
        assertEq(fam2BeforeEth, 0, "unrelated Family 2 slab1 was NOT unnecessarily checkpointed");
        assertEq(fam2BeforeOmr, 0, "unrelated Family 2 slab1 OMR untouched");

        // Warp past season end, archive both multi-slab lanes, verify principal returns to idle & Safe can retire it!
        vm.warp(end + 1);
        settlement.archiveMultiSlabLane(1);
        settlement.archiveMultiSlabLane(0);
        assertEq(settlement.activeMultiSlabLanes().length, 0);

        (uint256 fam2AfterEth, uint256 fam2AfterOmr) = turfRegistry.credits(FAM2_TREASURY);
        assertTrue(fam2AfterEth > 0 || fam2AfterOmr > 0, "Family 2 received slab1 fees upon archive");

        uint256 idleEth = controller.idleNative();
        uint256 idleOmr = controller.idleOmr();
        assertGt(idleEth, 0);
        assertGt(idleOmr, 0);
        controller.retireIdle(idleEth, idleOmr);
        assertEq(controller.idleNative(), 0);
        assertEq(controller.idleOmr(), 0);
    }

    receive() external payable {}
}
