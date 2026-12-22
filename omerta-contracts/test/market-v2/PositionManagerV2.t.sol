// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC721} from "@openzeppelin/contracts/token/ERC721/IERC721.sol";
import {IPoolManager} from "v4-core/interfaces/IPoolManager.sol";
import {IHooks} from "v4-core/interfaces/IHooks.sol";
import {Hooks} from "v4-core/libraries/Hooks.sol";
import {PoolKey} from "v4-core/types/PoolKey.sol";
import {PoolIdLibrary} from "v4-core/types/PoolId.sol";
import {Currency} from "v4-core/types/Currency.sol";
import {StateLibrary} from "v4-core/libraries/StateLibrary.sol";
import {TickMath} from "v4-core/libraries/TickMath.sol";
import {IAllowanceTransfer} from "permit2/src/interfaces/IAllowanceTransfer.sol";
import {DeployPermit2} from "permit2/test/utils/DeployPermit2.sol";
import {IPositionDescriptor} from "../../lib/v4-periphery/src/interfaces/IPositionDescriptor.sol";
import {IWETH9} from "../../lib/v4-periphery/src/interfaces/external/IWETH9.sol";
import {Actions} from "../../lib/v4-periphery/src/libraries/Actions.sol";
import {LiquidityAmounts} from "../../lib/v4-periphery/src/libraries/LiquidityAmounts.sol";
import {OmertaRestrictedOMRV2} from "../../src/market-v2/OmertaRestrictedOMRV2.sol";
import {IOmertaRestrictedOMRV2} from "../../src/market-v2/IOmertaRestrictedOMRV2.sol";
import {OmertaPositionManagerV2} from "../../src/market-v2/OmertaPositionManagerV2.sol";
import {OmertaHookV2} from "../../src/market-v2/OmertaHookV2.sol";
import {OmertaCommitmentVaultV2, ICommitmentPositionManagerV2} from "../../src/market-v2/OmertaCommitmentVaultV2.sol";
import {IOmertaMarketStateV2} from "../../src/market-v2/IOmertaMarketStateV2.sol";
import {OmertaAuctionCoordinatorV2, ISingleGenesisAuction} from "../../src/market-v2/OmertaAuctionCoordinatorV2.sol";
import {OmertaCharacterGuardedAuction} from "../../src/genesis-auction/OmertaCharacterGuardedAuction.sol";
import {IOmertaGenesisClaimGate} from "../../src/genesis-auction/OmertaGuardedAuction.sol";
import {AuctionParameters} from "../../src/genesis-auction/vendor/cca/interfaces/IContinuousClearingAuction.sol";
import {OmertaGameCustodyV2, IGameCustodyTokenV2, IGameCustodyGenesisV2} from "../../src/market-v2/OmertaGameCustodyV2.sol";
import {GenesisCharacterMock} from "../helpers/GenesisCharacterMock.sol";
import {GenesisLaunchTreasuryFixture} from "./PlayerGenesisProductionStackV2.t.sol";

contract PositionManagerMarketStateMock is IOmertaMarketStateV2 {
    Snapshot private _s;

    function set(Snapshot memory s_) external {
        _s = s_;
    }

    function snapshot() external view returns (Snapshot memory) {
        return _s;
    }
}

contract PositionManagerCustodySeeder {
    IERC20 public immutable omr;

    constructor(IERC20 omr_) {
        omr = omr_;
    }

    function pullAndForward(address from, address to, uint256 amount) external {
        require(omr.transferFrom(from, address(this), amount));
        require(omr.transfer(to, amount));
    }
}

/// @notice Adversarial security proofs for OmertaPositionManagerV2 + restricted AuctionCoordinator/Custody flow.
contract PositionManagerV2Test is Test, DeployPermit2 {
    using StateLibrary for IPoolManager;
    using PoolIdLibrary for PoolKey;

    uint256 private constant Q96 = 1 << 96;
    uint128 private constant SALE_SUPPLY = 40_000_000 ether;
    uint128 private constant LP_RESERVE = 20_000_000 ether;

    GenesisLaunchTreasuryFixture private safe;
    OmertaRestrictedOMRV2 private omr;
    IPoolManager private manager;
    IAllowanceTransfer private permit2;
    OmertaPositionManagerV2 private positions;
    OmertaHookV2 private hook;
    OmertaAuctionCoordinatorV2 private coordinator;
    OmertaCharacterGuardedAuction private auction;
    OmertaGameCustodyV2 private custody;
    OmertaCommitmentVaultV2 private commitmentVault;
    PositionManagerMarketStateMock private marketState;
    PositionManagerCustodySeeder private seeder;
    GenesisCharacterMock private characterNft;
    PoolKey private key;

    address private alice = address(0xA11CE);
    address private bob = address(0xB0B);
    address private signer = address(0x5169);
    address[4] private recipients = [address(0xD001), address(0xD002), address(0xD003), address(0xD004)];
    address private rewardsRecipient = address(0xD005);

    function setUp() public {
        vm.warp(1_800_000_000);
        vm.roll(100);
        vm.deal(alice, 500 ether);
        vm.deal(bob, 500 ether);
        vm.deal(address(this), 500 ether);

        safe = new GenesisLaunchTreasuryFixture();
        characterNft = new GenesisCharacterMock();
        characterNft.mint(alice);
        characterNft.mint(bob);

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

        uint160 flags = uint160(
            Hooks.BEFORE_INITIALIZE_FLAG | Hooks.AFTER_INITIALIZE_FLAG | Hooks.AFTER_ADD_LIQUIDITY_FLAG
                | Hooks.AFTER_REMOVE_LIQUIDITY_FLAG | Hooks.BEFORE_SWAP_FLAG | Hooks.AFTER_SWAP_FLAG
                | Hooks.AFTER_SWAP_RETURNS_DELTA_FLAG
        );
        address hookAddr = address(uint160((uint256(0xBEEF) << 144) | flags));
        coordinator = new OmertaAuctionCoordinatorV2(
            manager, positions, permit2, omr, IHooks(hookAddr), 3000, 60, LP_RESERVE, address(safe), characterNft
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
        auction = OmertaCharacterGuardedAuction(
            deployCode(
                "out/OmertaCharacterGuardedAuction.sol/OmertaCharacterGuardedAuction.json",
                abi.encode(address(omr), SALE_SUPPLY, p, IOmertaGenesisClaimGate(address(coordinator)), characterNft)
            )
        );
        coordinator.bind(ISingleGenesisAuction(address(auction)));

        custody = new OmertaGameCustodyV2(
            address(safe),
            signer,
            IGameCustodyTokenV2(address(omr)),
            IGameCustodyGenesisV2(address(coordinator)),
            1_000_000 ether
        );

        marketState = new PositionManagerMarketStateMock();
        commitmentVault = new OmertaCommitmentVaultV2(
            address(safe), ICommitmentPositionManagerV2(address(positions)), marketState, key, 1 hours, 1 ether
        );
        seeder = new PositionManagerCustodySeeder(omr);

        // Configure restricted OMR operators & seal policy cleanly through Safe.
        _safe(address(omr), abi.encodeCall(omr.bindSettlementManager, (address(manager), address(manager).codehash)));
        _register(address(positions), IOmertaRestrictedOMRV2.OperatorRole.SettlementInput);
        _register(address(permit2), IOmertaRestrictedOMRV2.OperatorRole.SettlementInput);
        _register(hookAddr, IOmertaRestrictedOMRV2.OperatorRole.ProtocolCustody);
        _register(address(coordinator), IOmertaRestrictedOMRV2.OperatorRole.ProtocolCustody);
        _register(address(auction), IOmertaRestrictedOMRV2.OperatorRole.ProtocolCustody);
        _register(address(custody), IOmertaRestrictedOMRV2.OperatorRole.ProtocolCustody);
        _register(address(commitmentVault), IOmertaRestrictedOMRV2.OperatorRole.ProtocolCustody);
        _register(address(seeder), IOmertaRestrictedOMRV2.OperatorRole.ProtocolCustody);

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

    function _sealFundGraduateAndMigrate() private returns (uint256 bidId) {
        // Before sealing and funding coordinator, genesisBidsOpen() is false and bidding reverts fail-closed.
        assertFalse(coordinator.genesisBidsOpen());
        _safe(address(omr), abi.encodeCall(omr.sealPolicy, ()));
        assertFalse(coordinator.genesisBidsOpen(), "unfunded coordinator must keep bids closed");

        // Typed post-seal funding for both auction (40M) and coordinator (20M).
        _safe(address(omr), abi.encodeCall(omr.approve, (address(auction), SALE_SUPPLY)));
        _safe(address(auction), abi.encodeCall(auction.fundInventory, ()));
        _safe(address(omr), abi.encodeCall(omr.approve, (address(coordinator), LP_RESERVE)));
        _safe(address(coordinator), abi.encodeCall(coordinator.fundInventory, ()));
        assertTrue(coordinator.inventoryFunded());
        assertTrue(coordinator.genesisBidsOpen());

        // Alice bids 20 ETH, auction graduates, Alice claims OMR, coordinator migrates into real OmertaPositionManagerV2.
        vm.roll(110);
        vm.prank(alice, alice);
        bidId = auction.submitBid{value: 20 ether}(Q96, uint128(20 ether), alice, bytes(""));
        vm.roll(120);
        coordinator.checkpointAuction();
        auction.exitBid(bidId);
        auction.claimTokens(bidId);
        assertGt(omr.balanceOf(alice), 0);

        coordinator.migrate();
        assertTrue(coordinator.migrationSucceeded());
        assertEq(positions.ownerOf(1), address(safe));
        assertGt(positions.getPositionLiquidity(1), 0);

        // OmertaGameCustodyV2 seamlessly activates against OmertaAuctionCoordinatorV2 via treasury() + playerClaimsOpen().
        _safe(address(custody), abi.encodeCall(custody.setRequiredReserve, (10_000 ether)));
        _safe(address(omr), abi.encodeCall(omr.approve, (address(custody), 10_000 ether)));
        _safe(address(custody), abi.encodeCall(custody.fundReserve, (10_000 ether)));
        _safe(address(custody), abi.encodeCall(custody.activate, ()));
        assertTrue(custody.activated());
    }

    function _mintTwoSidedAs(address user, uint256 ethBudget, uint256 omrBudget) private returns (uint256 tokenId) {
        (uint160 sqrtPrice, int24 currentTick,,) = manager.getSlot0(key.toId());
        int24 lower = ((currentTick / 60) - 10) * 60;
        int24 upper = ((currentTick / 60) + 10) * 60;
        uint128 liq = LiquidityAmounts.getLiquidityForAmounts(
            sqrtPrice, TickMath.getSqrtPriceAtTick(lower), TickMath.getSqrtPriceAtTick(upper), ethBudget, omrBudget
        );
        tokenId = positions.nextTokenId();
        bytes[] memory params = new bytes[](3);
        params[0] = abi.encode(key, lower, upper, uint256(liq), uint128(ethBudget), uint128(omrBudget), user, bytes(""));
        params[1] = abi.encode(key.currency0, key.currency1);
        params[2] = abi.encode(key.currency0, user);
        vm.startPrank(user, user);
        omr.approve(address(permit2), omrBudget);
        permit2.approve(address(omr), address(positions), uint160(omrBudget), uint48(block.timestamp + 60));
        positions.modifyLiquidities{value: ethBudget}(
            abi.encode(
                abi.encodePacked(uint8(Actions.MINT_POSITION), uint8(Actions.SETTLE_PAIR), uint8(Actions.SWEEP)), params
            ),
            block.timestamp
        );
        vm.stopPrank();
    }

    function testEndToEndRestrictedAuctionMigrationAndCustodyActivation() public {
        _sealFundGraduateAndMigrate();
        assertLe(address(positions).code.length, 22_500, "OmertaPositionManagerV2 must stay under 22.5 KB safe limit");
    }

    function testUnfundedCoordinatorBlocksAuctionBidsFailClosed() public {
        _safe(address(omr), abi.encodeCall(omr.sealPolicy, ()));
        _safe(address(omr), abi.encodeCall(omr.approve, (address(auction), SALE_SUPPLY)));
        _safe(address(auction), abi.encodeCall(auction.fundInventory, ()));
        // Coordinator NOT funded yet -> genesisBidsOpen() is false.
        vm.roll(110);
        vm.prank(alice, alice);
        vm.expectRevert(OmertaCharacterGuardedAuction.LaunchBidsClosed.selector);
        auction.submitBid{value: 10 ether}(Q96, uint128(10 ether), alice, bytes(""));
    }

    function testBlocksMintToAnotherRecipientAndSingleSidedLimitOrders() public {
        _sealFundGraduateAndMigrate();
        (uint160 sqrtPrice, int24 currentTick,,) = manager.getSlot0(key.toId());
        int24 base = (currentTick / 60) * 60;

        vm.startPrank(alice, alice);
        omr.approve(address(permit2), type(uint256).max);
        permit2.approve(address(omr), address(positions), type(uint160).max, uint48(block.timestamp + 60));

        // 1. Minting LP NFT directly to Bob reverts RestrictedRecipient.
        {
            uint128 liq = LiquidityAmounts.getLiquidityForAmounts(
                sqrtPrice,
                TickMath.getSqrtPriceAtTick(base - 600),
                TickMath.getSqrtPriceAtTick(base + 600),
                1 ether,
                1_000_000 ether
            );
            bytes[] memory p = new bytes[](2);
            p[0] = abi.encode(key, base - 600, base + 600, uint256(liq), uint128(1 ether), uint128(1_000_000 ether), bob, bytes(""));
            p[1] = abi.encode(key.currency0, key.currency1);
            vm.expectRevert(OmertaPositionManagerV2.RestrictedRecipient.selector);
            positions.modifyLiquidities{value: 1 ether}(
                abi.encode(abi.encodePacked(uint8(Actions.MINT_POSITION), uint8(Actions.SETTLE_PAIR)), p),
                block.timestamp
            );
        }

        // 2. Single-sided OMR-only range (tickUpper <= currentTick) reverts SingleSidedPositionDisallowed.
        {
            int24 lo = base - 1200;
            int24 hi = base - 60;
            uint128 liq = LiquidityAmounts.getLiquidityForAmount1(
                TickMath.getSqrtPriceAtTick(lo), TickMath.getSqrtPriceAtTick(hi), 100_000 ether
            );
            bytes[] memory p = new bytes[](2);
            p[0] = abi.encode(key, lo, hi, uint256(liq), uint128(0), uint128(100_000 ether), alice, bytes(""));
            p[1] = abi.encode(key.currency0, key.currency1);
            vm.expectRevert(OmertaPositionManagerV2.SingleSidedPositionDisallowed.selector);
            positions.modifyLiquidities(
                abi.encode(abi.encodePacked(uint8(Actions.MINT_POSITION), uint8(Actions.SETTLE_PAIR)), p),
                block.timestamp
            );
        }

        // 3. Single-sided ETH-only range (tickLower >= currentTick) reverts SingleSidedPositionDisallowed.
        {
            int24 lo = base + 60;
            int24 hi = base + 1200;
            uint128 liq = LiquidityAmounts.getLiquidityForAmount0(
                TickMath.getSqrtPriceAtTick(lo), TickMath.getSqrtPriceAtTick(hi), 1 ether
            );
            bytes[] memory p = new bytes[](2);
            p[0] = abi.encode(key, lo, hi, uint256(liq), uint128(1 ether), uint128(0), alice, bytes(""));
            p[1] = abi.encode(key.currency0, key.currency1);
            vm.expectRevert(OmertaPositionManagerV2.SingleSidedPositionDisallowed.selector);
            positions.modifyLiquidities{value: 1 ether}(
                abi.encode(abi.encodePacked(uint8(Actions.MINT_POSITION), uint8(Actions.SETTLE_PAIR)), p),
                block.timestamp
            );
        }
        vm.stopPrank();
    }

    function testBlocksSameBlockBurnApproveBypassTakeToBobAndUserToUserTransfer() public {
        _sealFundGraduateAndMigrate();
        uint256 tokenId = _mintTwoSidedAs(alice, 1 ether, 2_000_000 ether);
        assertEq(positions.ownerOf(tokenId), alice);

        // 1. Same-block burn (atomic multicall / flash-LP bypass) reverts SameBlockLiquidityExit.
        {
            bytes[] memory burnParams = new bytes[](2);
            burnParams[0] = abi.encode(tokenId, uint128(0), uint128(0), bytes(""));
            burnParams[1] = abi.encode(key.currency0, key.currency1, alice);
            vm.prank(alice, alice);
            vm.expectRevert(OmertaPositionManagerV2.SameBlockLiquidityExit.selector);
            positions.modifyLiquidities(
                abi.encode(abi.encodePacked(uint8(Actions.BURN_POSITION), uint8(Actions.TAKE_PAIR)), burnParams),
                block.timestamp
            );
        }

        // 2. User-to-user LP NFT transfer (OTC shadow DEX) reverts RestrictedTransfer.
        vm.prank(alice, alice);
        vm.expectRevert(OmertaPositionManagerV2.RestrictedTransfer.selector);
        positions.transferFrom(alice, bob, tokenId);

        // 3. Next Orbit block BEFORE 60s wall-clock hold still reverts; approving Bob also never lets Bob burn.
        vm.roll(block.number + 1);
        vm.prank(alice, alice);
        positions.approve(bob, tokenId);
        {
            bytes[] memory burnParams = new bytes[](2);
            burnParams[0] = abi.encode(tokenId, uint128(0), uint128(0), bytes(""));
            burnParams[1] = abi.encode(key.currency0, key.currency1, alice);
            vm.prank(alice, alice);
            vm.expectRevert(OmertaPositionManagerV2.SameBlockLiquidityExit.selector);
            positions.modifyLiquidities(
                abi.encode(abi.encodePacked(uint8(Actions.BURN_POSITION), uint8(Actions.TAKE_PAIR)), burnParams),
                block.timestamp
            );
        }
        vm.warp(block.timestamp + positions.MIN_LP_HOLD_SECONDS());
        {
            bytes[] memory burnParams = new bytes[](2);
            burnParams[0] = abi.encode(tokenId, uint128(0), uint128(0), bytes(""));
            burnParams[1] = abi.encode(key.currency0, key.currency1, bob);
            vm.prank(bob, bob);
            vm.expectRevert(OmertaPositionManagerV2.RestrictedPositionOwner.selector);
            positions.modifyLiquidities(
                abi.encode(abi.encodePacked(uint8(Actions.BURN_POSITION), uint8(Actions.TAKE_PAIR)), burnParams),
                block.timestamp
            );
        }

        // 4. Alice burning and attempting TAKE_PAIR to Bob reverts RestrictedRecipient.
        {
            bytes[] memory burnParams = new bytes[](2);
            burnParams[0] = abi.encode(tokenId, uint128(0), uint128(0), bytes(""));
            burnParams[1] = abi.encode(key.currency0, key.currency1, bob);
            vm.prank(alice, alice);
            vm.expectRevert(OmertaPositionManagerV2.RestrictedRecipient.selector);
            positions.modifyLiquidities(
                abi.encode(abi.encodePacked(uint8(Actions.BURN_POSITION), uint8(Actions.TAKE_PAIR)), burnParams),
                block.timestamp
            );
        }

        // 5. Alice legitimately burns to herself on the later block -> succeeds cleanly!
        uint256 aliceOmrBefore = omr.balanceOf(alice);
        {
            bytes[] memory burnParams = new bytes[](2);
            burnParams[0] = abi.encode(tokenId, uint128(0), uint128(0), bytes(""));
            burnParams[1] = abi.encode(key.currency0, key.currency1, alice);
            vm.prank(alice, alice);
            positions.modifyLiquidities(
                abi.encode(abi.encodePacked(uint8(Actions.BURN_POSITION), uint8(Actions.TAKE_PAIR)), burnParams),
                block.timestamp
            );
        }
        assertGt(omr.balanceOf(alice), aliceOmrBefore, "genuine two-sided LP exit to self succeeds");
    }

    function testCommitmentVaultCustodyWorksWithRestrictedPositionManager() public {
        _sealFundGraduateAndMigrate();
        uint256 tokenId = _mintTwoSidedAs(alice, 1 ether, 2_000_000 ether);

        (, int24 currentTick,,) = manager.getSlot0(key.toId());
        marketState.set(
            IOmertaMarketStateV2.Snapshot(1, uint64(block.timestamp), currentTick, 0, 100 ether, 1 ether, 0, 0, true)
        );
        vm.deal(address(safe), 5 ether);
        OmertaCommitmentVaultV2.CampaignTerms memory terms = OmertaCommitmentVaultV2.CampaignTerms({
            startsAt: uint64(block.timestamp),
            endsAt: uint64(block.timestamp + 10 days),
            minLock: 1 hours,
            maxLock: 7 days,
            maxObservationGap: 2 hours,
            referenceHalfWidth: 120,
            maxEpochDepthWei: 10 ether,
            maxRewardPerEpoch: 2 ether,
            rewardWeiPerEthDay: 1 ether
        });
        vm.prank(address(safe));
        uint64 campaignId = commitmentVault.createCampaign{value: 1 ether}(terms);

        // Alice commits LP NFT to CommitmentVault (ProtocolCustody -> permitted transfer).
        vm.startPrank(alice, alice);
        positions.approve(address(commitmentVault), tokenId);
        commitmentVault.commit(tokenId, campaignId, 1 hours);
        vm.stopPrank();
        assertEq(positions.ownerOf(tokenId), address(commitmentVault));

        // After maturity, Alice withdraws LP NFT back from CommitmentVault cleanly.
        vm.warp(block.timestamp + 1 hours + 1);
        vm.prank(alice, alice);
        commitmentVault.withdraw(tokenId, alice);
        assertEq(positions.ownerOf(tokenId), alice);
    }
}
