// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IPoolManager} from "v4-core/interfaces/IPoolManager.sol";
import {IHooks} from "v4-core/interfaces/IHooks.sol";
import {Hooks} from "v4-core/libraries/Hooks.sol";
import {PoolKey} from "v4-core/types/PoolKey.sol";
import {PoolIdLibrary} from "v4-core/types/PoolId.sol";
import {Currency} from "v4-core/types/Currency.sol";
import {StateLibrary} from "v4-core/libraries/StateLibrary.sol";
import {TickMath} from "v4-core/libraries/TickMath.sol";
import {SwapParams} from "v4-core/types/PoolOperation.sol";
import {IAllowanceTransfer} from "permit2/src/interfaces/IAllowanceTransfer.sol";
import {DeployPermit2} from "permit2/test/utils/DeployPermit2.sol";
import {IPositionDescriptor} from "../../lib/v4-periphery/src/interfaces/IPositionDescriptor.sol";
import {IWETH9} from "../../lib/v4-periphery/src/interfaces/external/IWETH9.sol";
import {Actions} from "../../lib/v4-periphery/src/libraries/Actions.sol";
import {ActionConstants} from "../../lib/v4-periphery/src/libraries/ActionConstants.sol";
import {LiquidityAmounts} from "../../lib/v4-periphery/src/libraries/LiquidityAmounts.sol";
import {OmertaRestrictedOMRV2} from "../../src/market-v2/OmertaRestrictedOMRV2.sol";
import {IOmertaRestrictedOMRV2} from "../../src/market-v2/IOmertaRestrictedOMRV2.sol";
import {OmertaPositionManagerV2} from "../../src/market-v2/OmertaPositionManagerV2.sol";
import {OmertaSwapRouterV2} from "../../src/market-v2/OmertaSwapRouterV2.sol";
import {OmertaHookV2} from "../../src/market-v2/OmertaHookV2.sol";
import {OmertaGenesisCoordinatorV2, IGenesisGatedAuction} from "../../src/market-v2/OmertaGenesisCoordinatorV2.sol";
import {OmertaGuardedAuction, IOmertaGenesisClaimGate} from "../../src/genesis-auction/OmertaGuardedAuction.sol";
import {AuctionParameters} from "../../src/genesis-auction/vendor/cca/interfaces/IContinuousClearingAuction.sol";
import {GenesisLaunchTreasuryFixture} from "./PlayerGenesisProductionStackV2.t.sol";

contract R3ProtocolCustodyRelay {
    IERC20 public immutable omr;

    constructor(IERC20 omr_) {
        omr = omr_;
    }

    function pull(address from, uint256 amount) external {
        require(omr.transferFrom(from, address(this), amount));
    }

    function send(address to, uint256 amount) external {
        require(omr.transfer(to, amount));
    }
}

/// @dev Subclass harness to exercise the defense-in-depth `_transferOwnership` guard independently of `setGuardian`.
contract R3RestrictedOmrGuardianRaceHarness is OmertaRestrictedOMRV2 {
    constructor(address treasurySafe) OmertaRestrictedOMRV2(treasurySafe) {}

    function forceSetGuardianForTest(address next) external {
        guardian = next;
    }
}

/// @notice Regression & adversarial proofs for Round 3 Market V2 Solidity fixes (R3-H6-001, R3-H6-002, R3-H6-003).
contract Round3AuditRemediationV2Test is Test, DeployPermit2 {
    using StateLibrary for IPoolManager;
    using PoolIdLibrary for PoolKey;

    uint256 private constant Q96 = 1 << 96;
    uint128 private constant PUBLIC_INVENTORY = 40_000_000 ether;
    uint128 private constant LP_RESERVE = 25_000_000 ether;

    GenesisLaunchTreasuryFixture private safe;
    OmertaRestrictedOMRV2 private omr;
    IPoolManager private manager;
    IAllowanceTransfer private permit2;
    OmertaPositionManagerV2 private positions;
    OmertaSwapRouterV2 private router;
    OmertaHookV2 private hook;
    OmertaGenesisCoordinatorV2 private coordinator;
    OmertaGuardedAuction private auction;
    R3ProtocolCustodyRelay private custodyRelay;
    PoolKey private key;

    address private alice = address(0xA11CE);
    address private bob = address(0xB0B);
    address[4] private recipients = [address(0xD001), address(0xD002), address(0xD003), address(0xD004)];
    address private rewardsRecipient = address(0xD005);

    function setUp() public {
        vm.warp(1_800_000_000);
        vm.roll(100);
        vm.deal(alice, 500 ether);
        vm.deal(bob, 500 ether);
        vm.deal(address(this), 500 ether);

        safe = new GenesisLaunchTreasuryFixture();
        omr = new OmertaRestrictedOMRV2(address(safe));
        manager = IPoolManager(
            deployCode(
                "OmertaPoolManagerV2.sol:OmertaPoolManagerV2",
                abi.encode(address(omr), address(safe), recipients, rewardsRecipient)
            )
        );
        permit2 = IAllowanceTransfer(deployPermit2());
        positions = new OmertaPositionManagerV2(
            manager, permit2, 100_000, IPositionDescriptor(address(0)), IWETH9(address(0)), omr
        );
        router = new OmertaSwapRouterV2(manager, omr);

        uint160 flags = uint160(
            Hooks.BEFORE_INITIALIZE_FLAG | Hooks.AFTER_INITIALIZE_FLAG | Hooks.AFTER_ADD_LIQUIDITY_FLAG
                | Hooks.AFTER_REMOVE_LIQUIDITY_FLAG | Hooks.BEFORE_SWAP_FLAG | Hooks.AFTER_SWAP_FLAG
                | Hooks.AFTER_SWAP_RETURNS_DELTA_FLAG
        );
        address hookAddr = address(uint160((uint256(0xBEE3) << 144) | flags));
        coordinator = new OmertaGenesisCoordinatorV2(
            manager,
            positions,
            permit2,
            omr,
            IHooks(hookAddr),
            3000,
            60,
            LP_RESERVE,
            address(safe),
            address(safe),
            recipients[1],
            recipients[2]
        );
        address[5] memory hookRecipients =
            [recipients[0], recipients[1], recipients[2], recipients[3], address(0xD006)];
        deployCodeTo(
            "OmertaHookV2.sol:OmertaHookV2",
            abi.encode(
                manager,
                address(omr),
                address(coordinator),
                uint24(3000),
                int24(60),
                hookRecipients,
                OmertaHookV2.OpeningConfig(0, 0, 0),
                uint24(100),
                uint32(60),
                rewardsRecipient
            ),
            hookAddr
        );
        hook = OmertaHookV2(payable(hookAddr));
        key = hook.poolKey();

        AuctionParameters memory p = AuctionParameters(
            address(0),
            address(safe),
            address(coordinator),
            110,
            120,
            120,
            2,
            address(0),
            (Q96 / 4_000_000) / 2 * 2,
            10 ether,
            abi.encodePacked(uint24(1_000_000), uint40(10))
        );
        auction = OmertaGuardedAuction(
            deployCode(
                "out/OmertaGuardedAuction.sol/OmertaGuardedAuction.json",
                abi.encode(address(omr), PUBLIC_INVENTORY, p, IOmertaGenesisClaimGate(address(coordinator)))
            )
        );
        custodyRelay = new R3ProtocolCustodyRelay(omr);

        _safe(address(omr), abi.encodeCall(omr.bindSettlementManager, (address(manager), address(manager).codehash)));
        _register(address(positions), IOmertaRestrictedOMRV2.OperatorRole.SettlementInput);
        _register(address(router), IOmertaRestrictedOMRV2.OperatorRole.SettlementInput);
        _register(address(permit2), IOmertaRestrictedOMRV2.OperatorRole.SettlementInput);
        _register(hookAddr, IOmertaRestrictedOMRV2.OperatorRole.ProtocolCustody);
        _register(address(coordinator), IOmertaRestrictedOMRV2.OperatorRole.ProtocolCustody);
        _register(address(auction), IOmertaRestrictedOMRV2.OperatorRole.ProtocolCustody);
        _register(address(custodyRelay), IOmertaRestrictedOMRV2.OperatorRole.ProtocolCustody);

        for (uint256 i; i < recipients.length; ++i) {
            vm.prank(recipients[i], recipients[i]);
            omr.registerWallet(recipients[i]);
        }
        vm.prank(alice, alice);
        omr.registerWallet(alice);
        vm.prank(bob, bob);
        omr.registerWallet(bob);
    }

    function _safe(address target, bytes memory data) private {
        safe.execute(target, data);
    }

    function _register(address operator, IOmertaRestrictedOMRV2.OperatorRole role) private {
        _safe(address(omr), abi.encodeCall(omr.setOperator, (operator, role, operator.codehash)));
    }

    function _sealAndOpenAuction() private {
        coordinator.bindPublicAuction(IGenesisGatedAuction(address(auction)));
        _safe(address(omr), abi.encodeCall(omr.sealPolicy, ()));
        _safe(address(omr), abi.encodeCall(omr.approve, (address(coordinator), LP_RESERVE)));
        _safe(address(coordinator), abi.encodeCall(coordinator.fundInventory, ()));
        _safe(address(omr), abi.encodeCall(omr.approve, (address(auction), PUBLIC_INVENTORY)));
        _safe(address(auction), abi.encodeCall(auction.fundInventory, ()));
        vm.roll(110);
    }

    function _graduateAndMigrate() private {
        _sealAndOpenAuction();
        vm.prank(alice, alice);
        uint256 bidId = auction.submitBid{value: 20 ether}(Q96, uint128(20 ether), alice, bytes(""));
        vm.roll(120);
        coordinator.checkpointAuction();
        auction.exitBid(bidId);
        coordinator.migrate();
        auction.claimTokens(bidId);
        assertGt(omr.balanceOf(alice), 0);
        assertTrue(coordinator.playerMigrationSucceeded());
    }

    // ── R3-H6-001: OmertaPositionManagerV2 blocks unprivileged Actions.SETTLE(OMR, *, payerIsUser=false) ──

    function test_R3_H6_001_BlocksUnprivilegedSettleOmrFromContractBalance() public {
        _graduateAndMigrate();
        assertLe(address(positions).code.length, 22_500, "OmertaPositionManagerV2 must remain within 22.5 KB cap");

        // Inject OMR balance onto OmertaPositionManagerV2 directly via storage to prove R3-H6-001 defense-in-depth
        // independently of R3-H6-002 (which already blocks normal transfers to SettlementInput operators).
        uint256 trappedOmr = 500_000 ether;
        deal(address(omr), address(positions), trappedOmr);
        assertEq(omr.balanceOf(address(positions)), trappedOmr);

        (uint160 sqrtPrice, int24 currentTick,,) = manager.getSlot0(key.toId());
        int24 lower = ((currentTick / 60) - 10) * 60;
        int24 upper = ((currentTick / 60) + 10) * 60;
        uint256 tokenIdBefore = positions.nextTokenId();

        // 1. Live exploit PoC: SETTLE(OMR, CONTRACT_BALANCE, false) + SETTLE(ETH, 1 ether, false) + MINT_POSITION_FROM_DELTAS
        {
            bytes[] memory params = new bytes[](3);
            params[0] = abi.encode(key.currency1, ActionConstants.CONTRACT_BALANCE, false);
            params[1] = abi.encode(key.currency0, uint256(1 ether), false);
            params[2] = abi.encode(key, lower, upper, uint128(1 ether), uint128(trappedOmr), bob, bytes(""));
            bytes memory unlockData = abi.encode(
                abi.encodePacked(
                    uint8(Actions.SETTLE), uint8(Actions.SETTLE), uint8(Actions.MINT_POSITION_FROM_DELTAS)
                ),
                params
            );
            vm.prank(bob, bob);
            vm.expectRevert(OmertaPositionManagerV2.RestrictedRecipient.selector);
            positions.modifyLiquidities{value: 1 ether}(unlockData, block.timestamp);
        }

        // 2. Variant with explicit OMR amount + payerIsUser=false + MINT_POSITION
        {
            uint128 liq = LiquidityAmounts.getLiquidityForAmounts(
                sqrtPrice, TickMath.getSqrtPriceAtTick(lower), TickMath.getSqrtPriceAtTick(upper), 1 ether, 200_000 ether
            );
            bytes[] memory params = new bytes[](3);
            params[0] = abi.encode(key, lower, upper, uint256(liq), uint128(1 ether), uint128(200_000 ether), bob, bytes(""));
            params[1] = abi.encode(key.currency1, uint256(200_000 ether), false);
            params[2] = abi.encode(key.currency0, ActionConstants.OPEN_DELTA, false);
            bytes memory unlockData = abi.encode(
                abi.encodePacked(uint8(Actions.MINT_POSITION), uint8(Actions.SETTLE), uint8(Actions.SETTLE)),
                params
            );
            vm.prank(bob, bob);
            vm.expectRevert(OmertaPositionManagerV2.RestrictedRecipient.selector);
            positions.modifyLiquidities{value: 1 ether}(unlockData, block.timestamp);
        }

        // 3. Variant with OPEN_DELTA and payerIsUser=false
        {
            uint128 liq = LiquidityAmounts.getLiquidityForAmounts(
                sqrtPrice, TickMath.getSqrtPriceAtTick(lower), TickMath.getSqrtPriceAtTick(upper), 1 ether, 200_000 ether
            );
            bytes[] memory params = new bytes[](3);
            params[0] = abi.encode(key, lower, upper, uint256(liq), uint128(1 ether), uint128(200_000 ether), bob, bytes(""));
            params[1] = abi.encode(key.currency1, uint256(ActionConstants.OPEN_DELTA), false);
            params[2] = abi.encode(key.currency0, uint256(ActionConstants.OPEN_DELTA), false);
            bytes memory unlockData = abi.encode(
                abi.encodePacked(uint8(Actions.MINT_POSITION), uint8(Actions.SETTLE), uint8(Actions.SETTLE)),
                params
            );
            vm.prank(bob, bob);
            vm.expectRevert(OmertaPositionManagerV2.RestrictedRecipient.selector);
            positions.modifyLiquidities{value: 1 ether}(unlockData, block.timestamp);
        }

        // 4. Variant with amount=0 and payerIsUser=false also reverts unconditionally
        {
            bytes[] memory params = new bytes[](1);
            params[0] = abi.encode(key.currency1, uint256(0), false);
            bytes memory unlockData = abi.encode(abi.encodePacked(uint8(Actions.SETTLE)), params);
            vm.prank(bob, bob);
            vm.expectRevert(OmertaPositionManagerV2.RestrictedRecipient.selector);
            positions.modifyLiquidities(unlockData, block.timestamp);
        }

        assertEq(omr.balanceOf(address(positions)), trappedOmr, "contract-held OMR untouched");
        assertEq(positions.nextTokenId(), tokenIdBefore, "no LP NFT minted");
    }

    function test_R3_H6_001_PreservesLegitimateUserSettleOmrAndNativeEthContractSettle() public {
        _graduateAndMigrate();

        uint256 trappedOmr = 100_000 ether;
        deal(address(omr), address(positions), trappedOmr);

        (uint160 sqrtPrice, int24 currentTick,,) = manager.getSlot0(key.toId());
        int24 lower = ((currentTick / 60) - 10) * 60;
        int24 upper = ((currentTick / 60) + 10) * 60;
        uint256 ethBudget = 1 ether;
        uint256 omrBudget = 2_000_000 ether;
        uint128 liq = LiquidityAmounts.getLiquidityForAmounts(
            sqrtPrice, TickMath.getSqrtPriceAtTick(lower), TickMath.getSqrtPriceAtTick(upper), ethBudget, omrBudget
        );

        uint256 aliceOmrBefore = omr.balanceOf(alice);
        uint256 expectedTokenId = positions.nextTokenId();

        // Legitimate retail LP using explicit Actions.SETTLE:
        // - ETH settled with payerIsUser=false (from msg.value held by PositionManager)
        // - OMR settled with payerIsUser=true (pulled from Alice via Permit2)
        bytes[] memory params = new bytes[](4);
        params[0] = abi.encode(key, lower, upper, uint256(liq), uint128(ethBudget), uint128(omrBudget), alice, bytes(""));
        params[1] = abi.encode(key.currency0, uint256(ActionConstants.OPEN_DELTA), false);
        params[2] = abi.encode(key.currency1, uint256(ActionConstants.OPEN_DELTA), true);
        params[3] = abi.encode(key.currency0, alice);

        vm.startPrank(alice, alice);
        omr.approve(address(permit2), omrBudget);
        permit2.approve(address(omr), address(positions), uint160(omrBudget), uint48(block.timestamp + 60));
        positions.modifyLiquidities{value: ethBudget}(
            abi.encode(
                abi.encodePacked(
                    uint8(Actions.MINT_POSITION), uint8(Actions.SETTLE), uint8(Actions.SETTLE), uint8(Actions.SWEEP)
                ),
                params
            ),
            block.timestamp
        );
        vm.stopPrank();

        assertEq(positions.ownerOf(expectedTokenId), alice, "Alice minted two-sided LP position cleanly");
        assertLt(omr.balanceOf(alice), aliceOmrBefore, "OMR debited from Alice via Permit2");
        assertEq(omr.balanceOf(address(positions)), trappedOmr, "PositionManager OMR balance never touched");
    }

    // ── R3-H6-002: OmertaRestrictedOMRV2.isRecipient() excludes OperatorRole.SettlementInput ──

    function test_R3_H6_002_IsRecipientRejectsSettlementInputOperatorsAndAuctionBidOwners() public {
        _sealAndOpenAuction();

        // 1. SettlementInput operators remain active operators, but MUST NOT be OMR recipients.
        assertTrue(omr.isOperator(address(positions)));
        assertTrue(omr.isOperator(address(router)));
        assertTrue(omr.isOperator(address(permit2)));
        assertEq(uint8(omr.operatorRole(address(positions))), uint8(IOmertaRestrictedOMRV2.OperatorRole.SettlementInput));
        assertEq(uint8(omr.operatorRole(address(router))), uint8(IOmertaRestrictedOMRV2.OperatorRole.SettlementInput));
        assertEq(uint8(omr.operatorRole(address(permit2))), uint8(IOmertaRestrictedOMRV2.OperatorRole.SettlementInput));

        assertFalse(omr.isRecipient(address(positions)), "PositionManager must not be a valid OMR recipient");
        assertFalse(omr.isRecipient(address(router)), "SwapRouter must not be a valid OMR recipient");
        assertFalse(omr.isRecipient(address(permit2)), "Permit2 must not be a valid OMR recipient");

        // 2. SettlementManager, ProtocolCustody, genesisTreasury, and registered EOAs remain valid recipients.
        assertTrue(omr.isRecipient(address(manager)), "SettlementManager remains a valid recipient");
        assertTrue(omr.isRecipient(address(hook)), "Hook (ProtocolCustody) remains a valid recipient");
        assertTrue(omr.isRecipient(address(coordinator)), "Coordinator (ProtocolCustody) remains a valid recipient");
        assertTrue(omr.isRecipient(address(auction)), "Auction (ProtocolCustody) remains a valid recipient");
        assertTrue(omr.isRecipient(address(custodyRelay)), "Custody relay (ProtocolCustody) remains a valid recipient");
        assertTrue(omr.isRecipient(address(safe)), "genesisTreasury remains a valid recipient");
        assertTrue(omr.isRecipient(alice), "registered EOA remains a valid recipient");

        // 3. Wave 1 OmertaGuardedAuction rejects SettlementInput addresses as bid owners.
        vm.startPrank(alice, alice);
        vm.expectRevert(OmertaGuardedAuction.UnsupportedBidOwner.selector);
        auction.submitBid{value: 1 ether}(Q96, uint128(1 ether), address(positions), bytes(""));

        vm.expectRevert(OmertaGuardedAuction.UnsupportedBidOwner.selector);
        auction.submitBid{value: 1 ether}(Q96, uint128(1 ether), address(router), bytes(""));

        vm.expectRevert(OmertaGuardedAuction.UnsupportedBidOwner.selector);
        auction.submitBid{value: 1 ether}(Q96, uint128(1 ether), address(permit2), bytes(""));
        vm.stopPrank();

        // 4. ProtocolCustody operators cannot transfer OMR into SettlementInput operators (reverts InvalidRecipient).
        _safe(address(omr), abi.encodeCall(omr.approve, (address(custodyRelay), 1_000 ether)));
        custodyRelay.pull(address(safe), 1_000 ether);

        vm.expectRevert(OmertaRestrictedOMRV2.InvalidRecipient.selector);
        custodyRelay.send(address(positions), 100 ether);

        vm.expectRevert(OmertaRestrictedOMRV2.InvalidRecipient.selector);
        custodyRelay.send(address(router), 100 ether);

        vm.expectRevert(OmertaRestrictedOMRV2.InvalidRecipient.selector);
        custodyRelay.send(address(permit2), 100 ether);

        // Custody relay can still transfer to a legitimate registered EOA.
        uint256 bobBefore = omr.balanceOf(bob);
        custodyRelay.send(bob, 100 ether);
        assertEq(omr.balanceOf(bob), bobBefore + 100 ether);
    }

    function test_R3_H6_002_SettlementInputSwapRouterStillOperatesNormally() public {
        _graduateAndMigrate();

        // Registered EOA Bob buys OMR through SwapRouter (SettlementInput) and sells back cleanly.
        uint256 bobOmrBefore = omr.balanceOf(bob);
        vm.startPrank(bob, bob);
        router.swap{value: 0.5 ether}(
            key,
            SwapParams({zeroForOne: true, amountSpecified: -0.5 ether, sqrtPriceLimitX96: TickMath.MIN_SQRT_PRICE + 1}),
            1,
            0.5 ether,
            uint64(block.timestamp + 60)
        );
        uint256 bought = omr.balanceOf(bob) - bobOmrBefore;
        assertGt(bought, 0, "buy via SwapRouter succeeded");

        uint256 sellAmt = bought / 10; // within 33%/24h sell quota
        omr.approve(address(router), sellAmt);
        router.swap(
            key,
            SwapParams({zeroForOne: false, amountSpecified: -int256(sellAmt), sqrtPriceLimitX96: TickMath.MAX_SQRT_PRICE - 1}),
            1,
            sellAmt,
            uint64(block.timestamp + 60)
        );
        vm.stopPrank();
        assertEq(omr.balanceOf(bob), bobOmrBefore + bought - sellAmt, "sell via SwapRouter succeeded");
    }

    // ── R3-H6-003: OmertaRestrictedOMRV2 prevents owner() == guardian across Ownable2Step ──

    function test_R3_H6_003_SetGuardianRejectsPendingOwnerAndPreservesRevocation() public {
        OmertaRestrictedOMRV2 fresh = new OmertaRestrictedOMRV2(address(this));
        address nextOwner = address(0x5AFE1);
        address guardianA = address(0x60A1);
        address guardianB = address(0x60A2);

        // 1. Exact two-step collision sequence: transferOwnership(X) -> setGuardian(X) MUST revert.
        fresh.transferOwnership(nextOwner);
        assertEq(fresh.pendingOwner(), nextOwner);

        vm.expectRevert(OmertaRestrictedOMRV2.InvalidOperator.selector);
        fresh.setGuardian(nextOwner);
        assertEq(fresh.guardian(), address(0));

        // 2. Setting a distinct guardian while pendingOwner is set succeeds.
        fresh.setGuardian(guardianA);
        assertEq(fresh.guardian(), guardianA);

        // 3. Revoking guardian to address(0) while pendingOwner is set succeeds.
        fresh.setGuardian(address(0));
        assertEq(fresh.guardian(), address(0));

        // 4. Reverse ordering: setGuardian(G) -> transferOwnership(G) reverts InvalidPolicyUpdate.
        fresh.setGuardian(guardianA);
        vm.expectRevert(OmertaRestrictedOMRV2.InvalidPolicyUpdate.selector);
        fresh.transferOwnership(guardianA);

        // 5. Completing valid two-step rotation with distinct guardian succeeds cleanly.
        assertEq(fresh.pendingOwner(), nextOwner);
        vm.prank(nextOwner);
        fresh.acceptOwnership();
        assertEq(fresh.owner(), nextOwner);
        assertEq(fresh.pendingOwner(), address(0));
        assertEq(fresh.guardian(), guardianA);

        // 6. New owner cannot setGuardian to itself or genesisTreasury, but can rotate or revoke to address(0).
        vm.startPrank(nextOwner);
        vm.expectRevert(OmertaRestrictedOMRV2.InvalidOperator.selector);
        fresh.setGuardian(nextOwner);
        vm.expectRevert(OmertaRestrictedOMRV2.InvalidOperator.selector);
        fresh.setGuardian(address(this));
        fresh.setGuardian(guardianB);
        assertEq(fresh.guardian(), guardianB);
        fresh.setGuardian(address(0));
        assertEq(fresh.guardian(), address(0));
        vm.stopPrank();
    }

    function test_R3_H6_003_AcceptOwnershipRevertsIfGuardianMatchesNewOwner() public {
        R3RestrictedOmrGuardianRaceHarness harness = new R3RestrictedOmrGuardianRaceHarness(address(this));
        address nextOwner = address(0x5AFE2);

        harness.transferOwnership(nextOwner);
        assertEq(harness.pendingOwner(), nextOwner);

        // Even if guardian somehow equaled pendingOwner (bypassing setGuardian), _transferOwnership MUST fail closed.
        harness.forceSetGuardianForTest(nextOwner);
        assertEq(harness.guardian(), nextOwner);

        vm.prank(nextOwner);
        vm.expectRevert(OmertaRestrictedOMRV2.InvalidPolicyUpdate.selector);
        harness.acceptOwnership();

        assertEq(harness.owner(), address(this), "owner unchanged on colliding acceptOwnership");
        assertTrue(harness.owner() != harness.guardian(), "owner != guardian invariant preserved");
    }
}
