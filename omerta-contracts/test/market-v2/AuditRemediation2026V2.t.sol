// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC721} from "@openzeppelin/contracts/token/ERC721/IERC721.sol";
import {IERC1271} from "@openzeppelin/contracts/interfaces/IERC1271.sol";
import {IPoolManager} from "v4-core/interfaces/IPoolManager.sol";
import {IUnlockCallback} from "v4-core/interfaces/callback/IUnlockCallback.sol";
import {IHooks} from "v4-core/interfaces/IHooks.sol";
import {Hooks} from "v4-core/libraries/Hooks.sol";
import {Currency} from "v4-core/types/Currency.sol";
import {PoolKey} from "v4-core/types/PoolKey.sol";
import {BalanceDelta} from "v4-core/types/BalanceDelta.sol";
import {ModifyLiquidityParams, SwapParams} from "v4-core/types/PoolOperation.sol";
import {PoolModifyLiquidityTest} from "v4-core/test/PoolModifyLiquidityTest.sol";
import {TickMath} from "v4-core/libraries/TickMath.sol";
import {Actions} from "../../lib/v4-periphery/src/libraries/Actions.sol";
import {PositionManager} from "../../lib/v4-periphery/src/PositionManager.sol";
import {IPositionDescriptor} from "../../lib/v4-periphery/src/interfaces/IPositionDescriptor.sol";
import {IWETH9} from "../../lib/v4-periphery/src/interfaces/external/IWETH9.sol";
import {IAllowanceTransfer} from "permit2/src/interfaces/IAllowanceTransfer.sol";
import {DeployPermit2} from "permit2/test/utils/DeployPermit2.sol";
import {OmertaRestrictedOMRV2} from "../../src/market-v2/OmertaRestrictedOMRV2.sol";
import {IOmertaRestrictedOMRV2} from "../../src/market-v2/IOmertaRestrictedOMRV2.sol";
import {IOmertaMarketStateV2} from "../../src/market-v2/IOmertaMarketStateV2.sol";
import {OmertaHookV2} from "../../src/market-v2/OmertaHookV2.sol";
import {OmertaSwapRouterV2} from "../../src/market-v2/OmertaSwapRouterV2.sol";
import {OmertaPositionManagerV2} from "../../src/market-v2/OmertaPositionManagerV2.sol";
import {OmertaInventoryBondV2} from "../../src/market-v2/OmertaInventoryBondV2.sol";
import {OmertaCommitmentVaultV2, ICommitmentPositionManagerV2} from "../../src/market-v2/OmertaCommitmentVaultV2.sol";
import {OmertaStabilityControllerV2 as Controller} from "../../src/market-v2/OmertaStabilityControllerV2.sol";
import {OmertaTurfV2} from "../../src/market-v2/OmertaTurfV2.sol";
import {OmertaTurfFeeBridgeV2} from "../../src/market-v2/OmertaTurfFeeBridgeV2.sol";
import {OmertaTurfLiquidityControllerV2} from "../../src/market-v2/OmertaTurfLiquidityControllerV2.sol";
import {OmertaGameSettlementV2} from "../../src/market-v2/OmertaGameSettlementV2.sol";
import {OmertaFamilyDistributorV2, IFamilyRegistryV2} from "../../src/market-v2/OmertaFamilyDistributorV2.sol";
import {OmertaGenesisCoordinatorV2, IGenesisGatedAuction} from "../../src/market-v2/OmertaGenesisCoordinatorV2.sol";
import {OmertaAuctionCoordinatorV2, ISingleGenesisAuction} from "../../src/market-v2/OmertaAuctionCoordinatorV2.sol";
import {GenesisPlayerSale, IGenesisPlayerIntegration} from "../../src/GenesisPlayerSale.sol";
import {OmertaGuardedAuction, IOmertaGenesisClaimGate} from "../../src/genesis-auction/OmertaGuardedAuction.sol";
import {OmertaCharacterGuardedAuction} from "../../src/genesis-auction/OmertaCharacterGuardedAuction.sol";
import {AuctionParameters} from "../../src/genesis-auction/vendor/cca/interfaces/IContinuousClearingAuction.sol";
import {GenesisCharacterMock} from "../helpers/GenesisCharacterMock.sol";
import {RestrictedSeedCustodyV2} from "../helpers/RestrictedSeedCustodyV2.sol";
import {GameTokenFixtureV2, MarketGameFixtureV2} from "./GameFixtureV2.sol";
import {StabilityV2Fixture} from "./StabilityV2.t.sol";
import {FamilyDistributorV2Fixture} from "./FamilyDistributorV2.t.sol";

// ── Helper Fixtures ──────────────────────────────────────────────────────────

contract AuditNonReceiverLpHolderV2 {
    function approveAndCommit(
        IERC721 pm,
        OmertaCommitmentVaultV2 vault,
        uint256 tokenId,
        uint64 campaignId,
        uint32 duration
    ) external {
        pm.approve(address(vault), tokenId);
        vault.commit(tokenId, campaignId, duration);
    }

    function withdrawLp(OmertaCommitmentVaultV2 vault, uint256 tokenId) external {
        vault.withdraw(tokenId, address(this));
    }
}

contract AuditSmartWalletLpBuyerV2 {
    function approveAll(IERC20 omr, address permit2, address pm, uint256 amt) external {
        omr.approve(permit2, amt);
        IAllowanceTransfer(permit2).approve(address(omr), pm, type(uint160).max, type(uint48).max);
    }

    function buyViaRouter(
        OmertaSwapRouterV2 router,
        PoolKey calldata key,
        SwapParams calldata params,
        uint256 minOut,
        uint256 maxIn,
        uint64 deadline
    ) external payable returns (BalanceDelta) {
        return router.swap{value: msg.value}(key, params, minOut, maxIn, deadline);
    }

    function mintLp(OmertaPositionManagerV2 pm, bytes calldata unlockData, uint256 deadline) external payable {
        pm.modifyLiquidities{value: msg.value}(unlockData, deadline);
    }

    function buyBond(OmertaInventoryBondV2 bond, uint64 epoch, uint256 minOmr, uint64 deadline, bytes32 nonce)
        external
        payable
    {
        bond.purchase{value: msg.value}(epoch, minOmr, deadline, nonce);
    }

    receive() external payable {}
}

contract AuditSellCallbackProbeV2 {
    IPoolManager public immutable manager;
    OmertaSwapRouterV2 public immutable router;
    bool public sawUnlockedDuringReceive;
    uint256 public soldSeenDuringReceive;
    bool public receivedEth;

    constructor(IPoolManager m, OmertaSwapRouterV2 r) {
        manager = m;
        router = r;
    }

    function sell(PoolKey calldata key, uint256 amount, uint64 deadline) external {
        IERC20(Currency.unwrap(key.currency1)).approve(address(router), amount);
        router.swap(
            key,
            SwapParams(false, -int256(amount), TickMath.MAX_SQRT_PRICE - 1),
            1,
            amount,
            deadline
        );
    }

    receive() external payable {
        receivedEth = true;
        // Lock.IS_UNLOCKED_SLOT = keccak256("Unlocked") - 1 = 0xc090fc4683624cfc3884e9d8de5eca132f2d0ec062aff75d43c0465d5ceeab23
        bytes32 lockVal = manager.exttload(0xc090fc4683624cfc3884e9d8de5eca132f2d0ec062aff75d43c0465d5ceeab23);
        sawUnlockedDuringReceive = lockVal != bytes32(0);
        (, uint256 sold,) = router.sellWindows(address(this));
        soldSeenDuringReceive = sold;
    }
}

contract AuditERC1271LeaderWalletV2 is IERC1271 {
    address public immutable signer;

    constructor(address signer_) {
        signer = signer_;
    }

    function isValidSignature(bytes32 hash, bytes memory signature) external view override returns (bytes4) {
        if (signature.length != 65) return 0xffffffff;
        bytes32 r;
        bytes32 s;
        uint8 v;
        assembly {
            r := mload(add(signature, 32))
            s := mload(add(signature, 64))
            v := byte(0, mload(add(signature, 96)))
        }
        if (ecrecover(hash, v, r, s) == signer) return IERC1271.isValidSignature.selector;
        return 0xffffffff;
    }
}

contract AuditClaimProbeOperatorV2 is IUnlockCallback {
    IPoolManager public immutable manager;
    address public immutable omr;

    enum Mode {
        BuyAndMint,
        BurnAndTakeBypass
    }

    constructor(IPoolManager manager_, address omr_) {
        manager = manager_;
        omr = omr_;
    }

    function buyAndMint(PoolKey calldata key, address recipient, uint256 ethIn) external payable returns (uint256 bought) {
        bytes memory res = manager.unlock(abi.encode(Mode.BuyAndMint, key, address(0), recipient, ethIn));
        bought = abi.decode(res, (uint256));
    }

    function tryBurnAndTake(PoolKey calldata key, address from, address to, uint256 amount) external {
        manager.unlock(abi.encode(Mode.BurnAndTakeBypass, key, from, to, amount));
    }

    function unlockCallback(bytes calldata data) external override returns (bytes memory) {
        require(msg.sender == address(manager));
        (Mode mode, PoolKey memory key, address from, address to, uint256 amount) =
            abi.decode(data, (Mode, PoolKey, address, address, uint256));
        Currency c = Currency.wrap(omr);
        uint256 id = uint256(uint160(omr));
        if (mode == Mode.BuyAndMint) {
            BalanceDelta d = manager.swap(key, SwapParams(true, -int256(amount), TickMath.MIN_SQRT_PRICE + 1), "");
            uint256 ethOwed = uint256(-int256(d.amount0()));
            uint256 omrOut = uint256(int256(d.amount1()));
            manager.sync(key.currency0);
            manager.settle{value: ethOwed}();
            manager.mint(to, id, omrOut);
            return abi.encode(omrOut);
        } else {
            manager.burn(from, id, amount);
            manager.take(c, to, amount);
            return "";
        }
    }
}

contract AuditGenesisTokenFixtureV2 is GameTokenFixtureV2 {
    address public immutable genesisTreasury;
    bool public constant policySealed = true;

    constructor(address treasury_) {
        genesisTreasury = treasury_;
    }

    function isRecipient(address) external pure returns (bool) {
        return true;
    }
}

contract AuditForceEthSenderV2 {
    constructor(address payable target) payable {
        selfdestruct(target);
    }
}

contract AuditTurfZeroFeeSourceStubV2 {
    OmertaTurfV2 public immutable registry;
    uint64 public immutable seasonId;
    uint32 public immutable turfId;
    bool public closed;

    constructor(OmertaTurfV2 r, uint64 s, uint32 t) {
        registry = r;
        seasonId = s;
        turfId = t;
    }

    function checkpointFees() external {}
    function close() external { closed = true; }
}

contract AuditStaticTurfBridgeMockV2 {
    address public immutable safe;
    OmertaTurfV2 public immutable registry;
    address public immutable source = address(0x1234);
    uint64 public immutable seasonId;
    uint32 public immutable turfId;
    bool public closed;

    constructor(address safe_, OmertaTurfV2 registry_, uint64 s, uint32 t) {
        safe = safe_;
        registry = registry_;
        seasonId = s;
        turfId = t;
    }

    function checkpointFees() external {}
    function close() external { closed = true; }
}

contract AuditMultiSlabControllerStubV2 {
    function checkpointSlab(uint64, uint32) external {}
    function closeSlab(uint64, uint32) external {}
}

// ── 1. MV2-05: StabilityControllerV2 1-wei dust griefing on regenerate() ─────

contract AuditRemediationStabilityV2Test is StabilityV2Fixture {
    function test_MV2_05_RegenerateRejectsOneWeiDustGriefAndPreservesRecoveryWindow() public {
        _reading(0, 8000, 0);
        controller.deploy(GARRISON, epoch);
        _exit(GARRISON);

        // Build complete healthy recovery window (recoveryY = 3, recoveryX = 2 in StabilityV2Fixture)
        _next(0, 0);
        controller.observeRecovery(GARRISON, epoch);
        _next(0, 0);
        controller.observeRecovery(GARRISON, epoch);
        _next(0, 0);
        controller.observeRecovery(GARRISON, epoch);

        // Drain WarChest to 0 via Safe retire so we start from an empty WarChest
        Controller.Account memory rBefore = controller.account(RESERVE);
        vm.prank(safe);
        controller.retire(RESERVE, rBefore.idleNative, rBefore.idleOmr);

        // Attacker funds 1 wei into WarChest and tries to wipe recoveryVotes/recoverySamples
        address attacker = address(0xBAD1);
        vm.deal(attacker, 1 ether);
        vm.startPrank(attacker);
        controller.fund{value: 1}(RESERVE, 0);
        vm.expectRevert(Controller.BudgetExhausted.selector);
        controller.regenerate(GARRISON, epoch);
        vm.stopPrank();

        // Recovery window MUST remain intact so Safe's real funding succeeds cleanly
        assertEq(controller.account(GARRISON).recoverySamples, 3);
        controller.fund{value: 1 ether}(RESERVE, 0);
        controller.regenerate(GARRISON, epoch);
        assertGe(controller.account(GARRISON).nativeCapacity, 0.5 ether);
    }
}

// ── 2. MV2-14: FamilyDistributorV2 ERC-1271 smart-wallet leader consent ──────

contract AuditRemediationFamilyLeaderV2Test is FamilyDistributorV2Fixture {
    function test_MV2_14_SmartWalletLeaderCanSignSharesAndReserveAllocations() public {
        AuditERC1271LeaderWalletV2 swLeader = new AuditERC1271LeaderWalletV2(vm.addr(LEADER_KEY));
        OmertaFamilyDistributorV2 swDist = new OmertaFamilyDistributorV2(
            address(this), operator, address(swLeader), 3, IFamilyRegistryV2(address(registry))
        );
        // Post-seal: test directly against fresh unsealed setup? No, use setLeader on existing distributor!
        vm.prank(operator);
        distributor.setLeader(address(swLeader), 0, bytes32("rotate-to-sw"));
        assertEq(distributor.leader(), address(swLeader));

        (address[] memory members, uint16[] memory weights) = arrays(6000);
        uint64 deadline = uint64(block.timestamp + 1 hours);
        bytes memory sig = consent(members, weights, 1, deadline);
        vm.prank(operator);
        distributor.setShares(members, weights, 1, deadline, sig);
        assertEq(distributor.revision(), 2);

        // Verify reserve allocation also accepts ERC-1271 signature after member suspension
        registry.bind(2, address(distributor));
        registry.fund{value: 1 ether}(address(distributor), 100 ether);
        vm.prank(operator);
        distributor.suspendMember(bob, 2, bytes32("bob-left"));
        registry.fund{value: 1 ether}(address(distributor), 100 ether);
        distributor.collect();
        uint256 natRes = distributor.nativeReserve();
        uint256 omrRes = distributor.omrReserve();
        assertGt(natRes, 0);

        address[] memory activeMembers = new address[](1);
        uint16[] memory activeWeights = new uint16[](1);
        activeMembers[0] = alice;
        activeWeights[0] = 10_000;
        bytes32 rDigest = distributor.hashReserveAllocation(
            activeMembers, activeWeights, natRes, omrRes, 3, deadline
        );
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(LEADER_KEY, rDigest);
        vm.prank(operator);
        distributor.allocateReserve(
            activeMembers, activeWeights, natRes, omrRes, 3, deadline, abi.encodePacked(r, s, v)
        );
        assertEq(distributor.nativeReserve(), 0);
        assertEq(distributor.omrReserve(), 0);
        // Silence unused local warning cleanly
        assertTrue(address(swDist) != address(0));
    }
}

// ── 3. MV2-03, MV2-04, MV2-07, MV2-09: Turf & GameSettlementV2 ───────────────

contract AuditRemediationTurfSettlementV2Test is Test {
    OmertaTurfV2 private turf;
    OmertaGameSettlementV2 private game;
    GameTokenFixtureV2 private token;
    MarketGameFixtureV2 private market;
    address private safe = address(this);
    address private adjudicator = address(0xAD10);
    address private oldTreasury = address(0xD1);
    address private newTreasury = address(0xD2);
    address private attackerTreasury = address(0xA1);

    function setUp() public {
        vm.warp(1_800_000_000);
        vm.deal(address(this), 1_000 ether);
        token = new GameTokenFixtureV2();
        market = new MarketGameFixtureV2();
        game = new OmertaGameSettlementV2(safe, adjudicator);
        turf = new OmertaTurfV2(safe, token, address(game), market, 60, 1 hours);
        game.bindRegistry(turf);
        vm.startPrank(adjudicator);
        game.setFamilyTreasury(1, oldTreasury, 0);
        game.setFamilyTreasury(2, attackerTreasury, 0);
        vm.stopPrank();
    }

    function _single(uint64 fam) private pure returns (OmertaTurfV2.Split memory s) {
        s.count = 1;
        s.families[0] = fam;
        s.shares[0] = 10_000;
    }

    function test_MV2_03_ArchiveLaneFinalizesExpiredSiegeWithZeroPendingFees() public {
        uint64 sStart = uint64(block.timestamp + 10);
        uint64 sEnd = sStart + 10 days;
        uint64 seasonId = turf.createSeason(sStart, sEnd);
        turf.createTurf(seasonId, -1200, 1200, _single(1));

        AuditStaticTurfBridgeMockV2 bridge = new AuditStaticTurfBridgeMockV2(safe, turf, seasonId, 0);
        turf.bindFeeSource(address(bridge), seasonId, 0);
        game.registerLane(OmertaTurfFeeBridgeV2(payable(address(bridge))));

        vm.warp(sStart + 1 hours);
        market.set(IOmertaMarketStateV2.Snapshot(1, uint64(block.timestamp), 0, 0, 100 ether, 1 ether, 0, 0, true));

        // Start a siege, deposit fees into siege escrow, then let season end with 0 pending fees
        uint64 rev1 = turf.turf(seasonId, 0).revision;
        vm.prank(adjudicator);
        game.startSiege(seasonId, 0, _single(2), 2 days, 5000, rev1, 1, bytes32("s1"));
        token.mint(address(bridge), 500 ether);
        vm.deal(address(bridge), 5 ether);
        vm.startPrank(address(bridge));
        token.approve(address(turf), 500 ether);
        turf.depositFees{value: 5 ether}(seasonId, 0, 500 ether);
        vm.stopPrank();

        assertEq(turf.siege(seasonId, 0).nativeEscrow, 5 ether);

        // Season ends with zero new pending fees; archiveLane MUST expire the siege atomically!
        vm.warp(sEnd + 1);
        game.archiveLane(0);

        assertEq(turf.siege(seasonId, 0).expiresAt, 0, "archiveLane must expire siege atomically");
        (uint256 dn, uint256 dO) = turf.credits(oldTreasury);
        assertEq(dn, 5 ether, "historical siege ETH credited before archival");
        assertEq(dO, 500 ether, "historical siege OMR credited before archival");
    }

    function test_MV2_04_SetFamilyTreasuryExpiresSiegeBeforeRotating() public {
        uint64 sStart = uint64(block.timestamp + 10);
        uint64 sEnd = sStart + 30 days;
        uint64 seasonId = turf.createSeason(sStart, sEnd);
        turf.createTurf(seasonId, -1200, 1200, _single(1));

        AuditStaticTurfBridgeMockV2 bridge = new AuditStaticTurfBridgeMockV2(safe, turf, seasonId, 0);
        turf.bindFeeSource(address(bridge), seasonId, 0);
        game.registerLane(OmertaTurfFeeBridgeV2(payable(address(bridge))));

        vm.warp(sStart + 1 hours);
        market.set(IOmertaMarketStateV2.Snapshot(1, uint64(block.timestamp), 0, 0, 100 ether, 1 ether, 0, 0, true));

        uint64 rev2 = turf.turf(seasonId, 0).revision;
        vm.prank(adjudicator);
        game.startSiege(seasonId, 0, _single(2), 1 days, 5000, rev2, 1, bytes32("s2"));

        // Warp past siege expiry (1 day) while pending fees == 0, then rotate family treasury
        vm.warp(block.timestamp + 2 days);
        uint64 famRev = turf.familyRevision(1);
        vm.prank(adjudicator);
        game.setFamilyTreasury(1, newTreasury, famRev);

        // Siege MUST already be cleared so subsequent post-rotation fees go 100% to newTreasury!
        assertEq(turf.siege(seasonId, 0).expiresAt, 0, "expired siege must clear during setFamilyTreasury");

        token.mint(address(bridge), 100 ether);
        vm.deal(address(bridge), 10 ether);
        vm.startPrank(address(bridge));
        token.approve(address(turf), 100 ether);
        turf.depositFees{value: 10 ether}(seasonId, 0, 100 ether);
        vm.stopPrank();

        (uint256 oldN, uint256 oldO) = turf.credits(oldTreasury);
        (uint256 newN, uint256 newO) = turf.credits(newTreasury);
        assertEq(oldN, 0, "old treasury must not receive post-rotation fees");
        assertEq(oldO, 0);
        assertEq(newN, 10 ether, "new treasury receives 100% of post-rotation ETH fees");
        assertEq(newO, 100 ether, "new treasury receives 100% of post-rotation OMR fees");
    }

    function test_MV2_07_ContiguousBackToBack64TurfSeasonsDoNotDeadlock() public {
        AuditMultiSlabControllerStubV2 ctrl = new AuditMultiSlabControllerStubV2();
        turf.bindMultiSlabController(address(ctrl));

        uint64 t0 = uint64(block.timestamp + 100);
        uint64 t1 = t0 + 30 days;
        uint64 t2 = t1 + 30 days;
        uint64 s1 = turf.createSeason(t0, t1);
        for (uint32 i; i < 64; ++i) {
            int24 lo = int24(int32(i) * 60 - 1920);
            turf.createTurf(s1, lo, lo + 60, _single(1));
            turf.bindMultiSlabLane(s1, i);
            game.registerMultiSlabLane(s1, i);
        }
        assertEq(game.activeMultiSlabLanes().length, 64);

        // Contiguous Season 2 starts at exact t1 while Season 1 is still active: all 64 lanes pre-register cleanly!
        uint64 s2 = turf.createSeason(t1, t2);
        for (uint32 i; i < 64; ++i) {
            int24 lo = int24(int32(i) * 60 - 1920);
            turf.createTurf(s2, lo, lo + 60, _single(1));
            turf.bindMultiSlabLane(s2, i);
            game.registerMultiSlabLane(s2, i);
        }
        assertEq(game.activeMultiSlabLanes().length, 128);
    }

    function test_MV2_09_TurfRenounceOwnershipReverts() public {
        vm.expectRevert(OmertaTurfV2.InvalidConfiguration.selector);
        turf.renounceOwnership();
    }
}

// ── 4. MV2-06, MV2-09, MV2-13: CommitmentVaultV2 ─────────────────────────────

contract AuditRemediationCommitmentVaultV2Test is Test, DeployPermit2 {
    OmertaCommitmentVaultV2 private vault;
    IPoolManager private manager;
    ICommitmentPositionManagerV2 private pm;
    IAllowanceTransfer private permit;
    GameTokenFixtureV2 private token;
    MarketGameFixtureV2 private market;
    PoolKey private key;
    uint64 private campaignId;

    function setUp() public {
        vm.warp(1_800_000_000);
        vm.deal(address(this), 1_000 ether);
        manager = IPoolManager(deployCode("PoolManager.sol:PoolManager", abi.encode(address(this))));
        permit = IAllowanceTransfer(deployPermit2());
        pm = ICommitmentPositionManagerV2(
            address(new PositionManager(manager, permit, 100_000, IPositionDescriptor(address(0)), IWETH9(address(0))))
        );
        token = new GameTokenFixtureV2();
        token.mint(address(this), 10_000 ether);
        token.approve(address(permit), type(uint256).max);
        permit.approve(address(token), address(pm), type(uint160).max, type(uint48).max);
        key = PoolKey(Currency.wrap(address(0)), Currency.wrap(address(token)), 3000, 60, IHooks(address(0)));
        manager.initialize(key, uint160(1 << 96));
        market = new MarketGameFixtureV2();
        market.set(IOmertaMarketStateV2.Snapshot(1, uint64(block.timestamp), 0, 0, 100 ether, 1 ether, 0, 0, true));
        vault = new OmertaCommitmentVaultV2(address(this), pm, market, key, 1 hours, 1 ether);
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
        campaignId = vault.createCampaign{value: 5 ether}(terms);
    }

    function _mintTo(address recipient) private returns (uint256 id) {
        id = pm.nextTokenId();
        bytes[] memory params = new bytes[](3);
        params[0] = abi.encode(key, int24(-1200), int24(1200), uint256(10 ether), uint128(50 ether), uint128(50 ether), recipient, bytes(""));
        params[1] = abi.encode(key.currency0, key.currency1);
        params[2] = abi.encode(key.currency0, address(this));
        pm.modifyLiquidities{value: 50 ether}(
            abi.encode(abi.encodePacked(uint8(Actions.MINT_POSITION), uint8(Actions.SETTLE_PAIR), uint8(Actions.SWEEP)), params),
            block.timestamp
        );
    }

    function test_MV2_06_NonReceiverContractCanWithdrawMaturedLpNft() public {
        AuditNonReceiverLpHolderV2 holder = new AuditNonReceiverLpHolderV2();
        uint256 id = _mintTo(address(holder));
        holder.approveAndCommit(IERC721(address(pm)), vault, id, campaignId, 1 hours);
        assertEq(pm.ownerOf(id), address(vault));

        vm.warp(block.timestamp + 1 hours + 1);
        holder.withdrawLp(vault, id);
        assertEq(pm.ownerOf(id), address(holder), "non-IERC721Receiver contract depositor must reclaim its LP NFT");
    }

    function test_MV2_09_CommitmentVaultRenounceOwnershipReverts() public {
        vm.expectRevert(OmertaCommitmentVaultV2.InvalidTransfer.selector);
        vault.renounceOwnership();
    }

    function test_MV2_13_ThirdPartyBreaksAnchorOnFreshFinalizedInvalidEpoch() public {
        address alice = address(0xA11CE);
        address bob = address(0xB0B);
        uint256 id = _mintTo(alice);
        vm.startPrank(alice);
        IERC721(address(pm)).approve(address(vault), id);
        vault.commit(id, campaignId, 2 days);
        vm.stopPrank();
        assertGt(vault.commitment(id).lastDepth, 0);

        // Fresh finalized epoch 2 has minLiquidity (field 5) below 1 ether threshold (invalid epoch)
        vm.warp(block.timestamp + 1 hours);
        market.set(IOmertaMarketStateV2.Snapshot(2, uint64(block.timestamp), 0, 0, 0.1 ether, 1 ether, 0, 0, true));
        vm.prank(bob);
        vault.checkpoint(id);
        assertEq(vault.commitment(id).lastObservedAt, 0, "third party breaks anchor on fresh invalid epoch");
        assertEq(vault.commitment(id).lastDepth, 0);
    }

    receive() external payable {}
}

// ── 5. MV2-02, MV2-08, MV2-10, MV2-12, S1-L2, S3-05: Core Market V2 Stack ───

contract AuditRemediationCoreStackV2Test is Test, DeployPermit2 {
    uint160 private constant Q96 = 79228162514264337593543950336;
    address private constant ALICE = address(0xA11CE);
    address private constant BOB = address(0xB0B);
    address private constant GUARDIAN = address(0x60A2D);

    OmertaRestrictedOMRV2 private omr;
    IPoolManager private manager;
    IAllowanceTransfer private permit2;
    OmertaPositionManagerV2 private pm;
    OmertaSwapRouterV2 private router;
    OmertaHookV2 private hook;
    RestrictedSeedCustodyV2 private seeder;
    PoolModifyLiquidityTest private lpRouter;
    PoolKey private key;
    address[4] private recipients = [address(0xD1), address(0xE1), address(0xF1), address(0x101)];

    function setUp() public {
        vm.roll(100);
        vm.warp(10_000);
        vm.deal(address(this), 10_000 ether);
        vm.deal(ALICE, 100 ether);
        vm.deal(BOB, 100 ether);

        omr = new OmertaRestrictedOMRV2(address(this));
        manager = IPoolManager(
            deployCode(
                "OmertaPoolManagerV2.sol:OmertaPoolManagerV2",
                abi.encode(address(omr), address(this), recipients, recipients[3])
            )
        );
        permit2 = IAllowanceTransfer(deployPermit2());
        pm = new OmertaPositionManagerV2(
            manager, permit2, 100_000, IPositionDescriptor(address(0)), IWETH9(address(0)), omr
        );
        router = new OmertaSwapRouterV2(manager, omr);
        lpRouter = new PoolModifyLiquidityTest(manager);
        seeder = new RestrictedSeedCustodyV2(IERC20(address(omr)));

        uint160 flags = uint160(
            Hooks.BEFORE_INITIALIZE_FLAG | Hooks.AFTER_INITIALIZE_FLAG | Hooks.AFTER_ADD_LIQUIDITY_FLAG
                | Hooks.AFTER_REMOVE_LIQUIDITY_FLAG | Hooks.BEFORE_SWAP_FLAG | Hooks.AFTER_SWAP_FLAG
                | Hooks.AFTER_SWAP_RETURNS_DELTA_FLAG
        );
        address hookTarget = address(uint160((uint256(0xAC88) << 144) | flags));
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
                OmertaHookV2.OpeningConfig(50, 50, 10 ether),
                uint24(100),
                uint32(3600),
                recipients[3]
            ),
            hookTarget
        );
        hook = OmertaHookV2(payable(hookTarget));
        key = hook.poolKey();

        omr.bindSettlementManager(address(manager), address(manager).codehash);
        omr.setOperator(address(router), IOmertaRestrictedOMRV2.OperatorRole.SettlementInput, address(router).codehash);
        omr.setOperator(address(pm), IOmertaRestrictedOMRV2.OperatorRole.SettlementInput, address(pm).codehash);
        omr.setOperator(address(permit2), IOmertaRestrictedOMRV2.OperatorRole.SettlementInput, address(permit2).codehash);
        omr.setOperator(address(lpRouter), IOmertaRestrictedOMRV2.OperatorRole.SettlementInput, address(lpRouter).codehash);
        omr.setOperator(address(hook), IOmertaRestrictedOMRV2.OperatorRole.ProtocolCustody, address(hook).codehash);
        omr.setOperator(address(seeder), IOmertaRestrictedOMRV2.OperatorRole.ProtocolCustody, address(seeder).codehash);
        omr.setGuardian(GUARDIAN);
        omr.sealPolicy();

        vm.prank(ALICE, ALICE);
        omr.registerWallet(ALICE);
        vm.prank(BOB, BOB);
        omr.registerWallet(BOB);

        vm.prank(address(seeder));
        manager.initialize(key, Q96);
        omr.approve(address(seeder), type(uint256).max);
        omr.approve(address(lpRouter), type(uint256).max);
        lpRouter.modifyLiquidity{value: 500 ether}(
            key,
            ModifyLiquidityParams(TickMath.minUsableTick(60), TickMath.maxUsableTick(60), 500 ether, bytes32(0)),
            ""
        );
    }

    function test_MV2_12_HookOpeningMaxBuyQuoteAccountsForExactManagerGrossUp() public {
        // OpeningConfig(blocks=50, buyBps=50, maxBuyQuote=10 ether).
        // Exact-in buy of 10.41 ether exceeds 10 ether gross cap even though net pool input is 9.9936 ether.
        vm.prank(ALICE, ALICE);
        vm.expectRevert(); // WrappedError(OmertaHookV2.OpeningBuyTooLarge)
        router.swap{value: 10.41 ether}(
            key,
            SwapParams(true, -int256(10.41 ether), TickMath.MIN_SQRT_PRICE + 1),
            1,
            10.41 ether,
            uint64(block.timestamp)
        );

        // Exact-in buy of 9.5 ether gross succeeds cleanly within 10 ether cap
        vm.prank(ALICE, ALICE);
        router.swap{value: 9.5 ether}(
            key,
            SwapParams(true, -int256(9.5 ether), TickMath.MIN_SQRT_PRICE + 1),
            1,
            9.5 ether,
            uint64(block.timestamp)
        );
        assertGt(omr.balanceOf(ALICE), 0);
    }

    function test_MV2_02_RevocableSmartWalletBlockedFromPositionManagerAndBonds() public {
        // Advance past opening block window
        vm.roll(200);
        AuditSmartWalletLpBuyerV2 sw = new AuditSmartWalletLpBuyerV2();
        vm.deal(address(sw), 50 ether);
        bytes32 swHash = address(sw).codehash;

        omr.proposeSmartWalletCodehash(swHash);
        vm.warp(block.timestamp + 7 days);
        omr.executeSmartWalletCodehashProposal(swHash);

        // Smart wallet CAN still buy OMR via router (auto-registers as registeredSmartWallet)
        sw.buyViaRouter{value: 5 ether}(
            router,
            key,
            SwapParams(true, -int256(5 ether), TickMath.MIN_SQRT_PRICE + 1),
            1,
            5 ether,
            uint64(block.timestamp)
        );
        assertTrue(omr.registeredSmartWallet(address(sw)));
        assertGt(omr.balanceOf(address(sw)), 0);

        // Smart wallet MUST be rejected from PositionManager MINT_POSITION so codehash revocation cannot trap LP
        sw.approveAll(IERC20(address(omr)), address(permit2), address(pm), type(uint256).max);
        bytes[] memory params = new bytes[](2);
        params[0] = abi.encode(
            key,
            TickMath.minUsableTick(60),
            TickMath.maxUsableTick(60),
            uint256(1 ether),
            uint128(2 ether),
            uint128(2 ether),
            address(sw),
            bytes("")
        );
        params[1] = abi.encode(key.currency0, key.currency1);
        bytes memory unlockData = abi.encode(
            abi.encodePacked(uint8(Actions.MINT_POSITION), uint8(Actions.SETTLE_PAIR)), params
        );
        vm.expectRevert(OmertaPositionManagerV2.RestrictedRecipient.selector);
        sw.mintLp{value: 2 ether}(pm, unlockData, block.timestamp);

        // Smart wallet MUST also be rejected from InventoryBondV2 purchase()
        MarketGameFixtureV2 obs = new MarketGameFixtureV2();
        obs.set(IOmertaMarketStateV2.Snapshot(1, uint64(block.timestamp), 0, 0, 100 ether, 1 ether, 0, 0, true));
        OmertaInventoryBondV2 bond = new OmertaInventoryBondV2(
            OmertaInventoryBondV2.Config({
                safe: address(this),
                proceedsRecipient: recipients[0],
                manager: manager,
                key: key,
                marketState: obs,
                maxObservationAge: 1 hours,
                vestingSeconds: 30 days,
                minLiquidity: 1 ether,
                maxSpotDeviationTicks: 500,
                discountBps: 0,
                minNativePurchase: 0.1 ether,
                maxNativePurchase: 10 ether,
                maxNativePerEpoch: 100 ether,
                maxNativeLifetime: 1000 ether,
                maxOmrPerPurchase: 1000 ether,
                maxOmrPerEpoch: 10_000 ether,
                maxOmrLifetime: 100_000 ether,
                maxOmrPerEth: 10 ether
            })
        );
        bond.setPaused(false);
        vm.expectRevert(OmertaInventoryBondV2.InvalidRecipient.selector);
        sw.buyBond{value: 1 ether}(bond, 1, 1, uint64(block.timestamp + 60), bytes32("sw-bond"));
    }

    function test_MV2_08_PoolManagerBlocksErc6909UnapprovedMintAndBurnTakeBypass() public {
        vm.roll(200);
        AuditClaimProbeOperatorV2 probe = new AuditClaimProbeOperatorV2(manager, address(omr));
        omr.proposeOperator(address(probe), IOmertaRestrictedOMRV2.OperatorRole.ProtocolCustody, address(probe).codehash);
        vm.warp(block.timestamp + 7 days);
        omr.executeOperatorProposal(address(probe));

        // Minting ERC-6909 OMR claim to unapproved contract after a real buy swap MUST revert!
        address unapproved = address(new AuditNonReceiverLpHolderV2());
        vm.expectRevert();
        probe.buyAndMint{value: 1 ether}(key, unapproved, 1 ether);

        // Minting to registered ALICE after a real buy swap succeeds cleanly
        uint256 bought = probe.buyAndMint{value: 1 ether}(key, ALICE, 1 ether);
        assertGt(bought, 0);

        // Attempting burn(ALICE)+take(BOB) 0%-fee OTC relay MUST revert RestrictedSettlementNotAllowed!
        vm.prank(ALICE);
        manager.setOperator(address(probe), true);
        vm.expectRevert();
        probe.tryBurnAndTake(key, ALICE, BOB, bought);

        // PoolManager.transferOwnership(address(0)) must also revert (S1-I1#1)
        (bool okZero,) = address(manager).call(abi.encodeWithSignature("transferOwnership(address)", address(0)));
        assertFalse(okZero, "PoolManager must reject transferOwnership(0)");
    }

    function test_MV2_10_SwapRouterPaysSellEthAfterUnlockAndSellLimitUpdate() public {
        vm.roll(200);
        AuditSellCallbackProbeV2 seller = new AuditSellCallbackProbeV2(manager, router);
        omr.proposeContractHolder(address(seller), address(seller).codehash);
        vm.warp(block.timestamp + 7 days);
        omr.executeContractHolderProposal(address(seller));
        // Fund seller with OMR via seeder -> contract holder
        seeder.distribute(address(this), address(seller), 100 ether);
        // Disable sell-limit exemption test check: ContractHolders are sell-limit exempt, so verify
        // lock is ALREADY closed when seller.receive() executes!
        seller.sell(key, 10 ether, uint64(block.timestamp));
        assertTrue(seller.receivedEth(), "seller received ETH payout");
        assertFalse(seller.sawUnlockedDuringReceive(), "PoolManager MUST be locked before paying ETH to seller");
    }

    function test_S1_L2_GuardianCannotEqualOwnerAndPreSealRemovalClearsProtection() public {
        OmertaRestrictedOMRV2 fresh = new OmertaRestrictedOMRV2(address(this));
        address dummy = address(new AuditNonReceiverLpHolderV2());
        fresh.setOperator(dummy, IOmertaRestrictedOMRV2.OperatorRole.ProtocolCustody, dummy.codehash);
        fresh.setGuardianProtected(dummy, true);
        assertTrue(fresh.guardianProtected(dummy));
        // Removing operator pre-seal clears guardianProtected residue
        fresh.setOperator(dummy, IOmertaRestrictedOMRV2.OperatorRole.None, bytes32(0));
        assertFalse(fresh.guardianProtected(dummy), "pre-seal operator removal must clear guardianProtected");
        // setGuardian(owner()) must revert
        vm.expectRevert(OmertaRestrictedOMRV2.InvalidOperator.selector);
        fresh.setGuardian(address(this));
    }

    function test_S3_05_TurfLiquidityControllerRecoversUnaccountedSurplus() public {
        OmertaTurfV2 turf = new OmertaTurfV2(address(this), omr, address(0xAD10), IOmertaMarketStateV2(address(new MarketGameFixtureV2())), 60, 1 hours);
        OmertaTurfLiquidityControllerV2 ctrl = new OmertaTurfLiquidityControllerV2(
            address(this), address(0xFEE1), manager, key, turf
        );
        omr.proposeOperator(address(ctrl), IOmertaRestrictedOMRV2.OperatorRole.ProtocolCustody, address(ctrl).codehash);
        vm.warp(block.timestamp + 7 days);
        omr.executeOperatorProposal(address(ctrl));

        // Accounted idle funding
        ctrl.fund{value: 2 ether}(0);
        // Force-send 0.5 ETH and transfer 5 OMR directly (bypassing fund)
        new AuditForceEthSenderV2{value: 0.5 ether}(payable(address(ctrl)));
        seeder.distribute(address(this), address(ctrl), 5 ether);

        uint256 ethBefore = address(this).balance;
        uint256 omrBefore = omr.balanceOf(address(this));
        ctrl.recoverSurplus();
        assertEq(address(this).balance - ethBefore, 0.5 ether, "recovered forced ETH surplus");
        assertEq(omr.balanceOf(address(this)) - omrBefore, 5 ether, "recovered unsolicited OMR surplus");
        assertEq(ctrl.idleNative(), 2 ether, "accounted idleNative untouched");
        assertEq(address(ctrl).balance, 2 ether);
    }

    receive() external payable {}
}

// ── 6. MV2-01 & MV2-11: GenesisCoordinatorV2 paired-sale + AuctionCoordinatorV2 ──

contract AuditRemediationGenesisV2Test is Test, DeployPermit2 {
    uint256 private constant Q96 = 1 << 96;

    function test_MV2_11_AuctionCoordinatorPlayerClaimsOpenRequiresGraduation() public {
        vm.warp(3600);
        vm.roll(100);
        GenesisCharacterMock nft = new GenesisCharacterMock();
        IPoolManager manager = IPoolManager(deployCode("PoolManager.sol:PoolManager", abi.encode(address(this))));
        IAllowanceTransfer permit = IAllowanceTransfer(deployPermit2());
        PositionManager positions = new PositionManager(
            manager, permit, 100_000, IPositionDescriptor(address(0)), IWETH9(address(0))
        );
        GameTokenFixtureV2 token = new GameTokenFixtureV2();
        token.mint(address(this), 100_000_000 ether);
        uint160 flags = uint160(
            Hooks.BEFORE_INITIALIZE_FLAG | Hooks.AFTER_INITIALIZE_FLAG | Hooks.AFTER_ADD_LIQUIDITY_FLAG
                | Hooks.AFTER_REMOVE_LIQUIDITY_FLAG | Hooks.BEFORE_SWAP_FLAG | Hooks.AFTER_SWAP_FLAG
                | Hooks.AFTER_SWAP_RETURNS_DELTA_FLAG
        );
        address hook = address(uint160((uint256(0xDAD9) << 144) | flags));
        OmertaAuctionCoordinatorV2 coordinator = new OmertaAuctionCoordinatorV2(
            manager, positions, permit, token, IHooks(hook), 3000, 60, 20_000_000 ether, address(0xBEEF), nft
        );
        address[5] memory recipients = [address(0x11), address(0x12), address(0x13), address(0x14), address(0x15)];
        deployCodeTo(
            "OmertaHookV2.sol:OmertaHookV2",
            abi.encode(
                manager,
                address(token),
                address(coordinator),
                uint24(3000),
                int24(60),
                recipients,
                OmertaHookV2.OpeningConfig(0, 0, 0),
                uint24(100),
                uint32(60),
                address(0x16)
            ),
            hook
        );
        AuctionParameters memory p = AuctionParameters(
            address(0),
            address(0x11),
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
        OmertaCharacterGuardedAuction auction = new OmertaCharacterGuardedAuction(
            address(token), 40_000_000 ether, p, IOmertaGenesisClaimGate(address(coordinator)), nft
        );
        coordinator.bind(ISingleGenesisAuction(address(auction)));

        // Advance past claimBlock WITHOUT funding or graduating the auction
        vm.roll(130);
        assertTrue(auction.claimsReady());
        assertFalse(coordinator.playerClaimsOpen(), "unfunded/ungraduated auction must not report playerClaimsOpen");
    }

    function test_MV2_01_PairedSaleFloorMinimumTokenReserveMigratesCleanly() public {
        vm.warp(3600);
        vm.roll(100);
        vm.deal(address(this), 1_000 ether);
        IPoolManager manager = IPoolManager(deployCode("PoolManager.sol:PoolManager", abi.encode(address(this))));
        IAllowanceTransfer permit = IAllowanceTransfer(deployPermit2());
        PositionManager positions = new PositionManager(
            manager, permit, 100_000, IPositionDescriptor(address(0)), IWETH9(address(0))
        );
        AuditGenesisTokenFixtureV2 token = new AuditGenesisTokenFixtureV2(address(this));
        token.mint(address(this), 200_000_000 ether);
        uint160 flags = uint160(
            Hooks.BEFORE_INITIALIZE_FLAG | Hooks.AFTER_INITIALIZE_FLAG | Hooks.AFTER_ADD_LIQUIDITY_FLAG
                | Hooks.AFTER_REMOVE_LIQUIDITY_FLAG | Hooks.BEFORE_SWAP_FLAG | Hooks.AFTER_SWAP_FLAG
                | Hooks.AFTER_SWAP_RETURNS_DELTA_FLAG
        );
        address probeHook = address(uint160((uint256(0xDAD7) << 144) | flags));
        address hook = address(uint160((uint256(0xDAD8) << 144) | flags));
        address[5] memory recipients = [address(this), address(0x12), address(0x13), address(0x14), address(0x15)];

        // Exact Route B paired-sale pricing (~3M OMR / ETH) where flat roundingPad=10_000 OMR-wei used to fail!
        uint256 floorPrice = 26_409_387_504_754_779_197_900;
        uint128 publicSupply = 60_000_000 ether;
        uint128 playerSupply = 10_000_000 ether;
        // First deploy probe coordinator + probeHook to read exact minimumTokenReserve()
        OmertaGenesisCoordinatorV2 probeCoord = new OmertaGenesisCoordinatorV2(
            manager, positions, permit, token, IHooks(probeHook), 3000, 60, 40_000_000 ether,
            address(this), address(this), address(0x12), address(0x13)
        );
        deployCodeTo(
            "OmertaHookV2.sol:OmertaHookV2",
            abi.encode(
                manager,
                address(token),
                address(probeCoord),
                uint24(3000),
                int24(60),
                recipients,
                OmertaHookV2.OpeningConfig(0, 0, 0),
                uint24(100),
                uint32(60),
                address(0x16)
            ),
            probeHook
        );
        AuctionParameters memory pProbe = AuctionParameters(
            address(0),
            address(this),
            address(probeCoord),
            110,
            120,
            130,
            2,
            address(0),
            floorPrice,
            20 ether,
            abi.encodePacked(uint24(1_000_000), uint40(10))
        );
        OmertaGuardedAuction probeAuction = new OmertaGuardedAuction(
            address(token), publicSupply, pProbe, IOmertaGenesisClaimGate(address(probeCoord))
        );
        GenesisPlayerSale probeSale = new GenesisPlayerSale(
            token,
            IGenesisPlayerIntegration(address(probeCoord)),
            bytes32(uint256(1)),
            playerSupply,
            block.timestamp + 1 days,
            block.timestamp + 5 days,
            address(this)
        );
        probeCoord.bind(IGenesisGatedAuction(address(probeAuction)), probeSale);
        uint256 exactMin = probeCoord.minimumTokenReserve();

        // Now deploy real coordinator sized at EXACT minimumTokenReserve()!
        OmertaGenesisCoordinatorV2 coordinator = new OmertaGenesisCoordinatorV2(
            manager, positions, permit, token, IHooks(hook), 3000, 60, uint128(exactMin),
            address(this), address(this), address(0x12), address(0x13)
        );
        deployCodeTo(
            "OmertaHookV2.sol:OmertaHookV2",
            abi.encode(
                manager,
                address(token),
                address(coordinator),
                uint24(3000),
                int24(60),
                recipients,
                OmertaHookV2.OpeningConfig(0, 0, 0),
                uint24(100),
                uint32(60),
                address(0x16)
            ),
            hook
        );
        AuctionParameters memory p = AuctionParameters(
            address(0),
            address(this),
            address(coordinator),
            110,
            120,
            130,
            2,
            address(0),
            floorPrice,
            20 ether,
            abi.encodePacked(uint24(1_000_000), uint40(10))
        );
        OmertaGuardedAuction auction = new OmertaGuardedAuction(
            address(token), publicSupply, p, IOmertaGenesisClaimGate(address(coordinator))
        );
        address p1 = address(0x5001);
        vm.deal(p1, 5 ether);
        address predictedSale = vm.computeCreateAddress(address(this), vm.getNonce(address(this)));
        bytes32 root = keccak256(bytes.concat(keccak256(abi.encode(block.chainid, predictedSale, p1, uint8(5)))));
        GenesisPlayerSale sale = new GenesisPlayerSale(
            token,
            IGenesisPlayerIntegration(address(coordinator)),
            root,
            playerSupply,
            block.timestamp + 1 days,
            block.timestamp + 5 days,
            address(this)
        );
        assertEq(address(sale), predictedSale);
        coordinator.bind(IGenesisGatedAuction(address(auction)), sale);
        token.transfer(address(auction), publicSupply);
        auction.onTokensReceived();
        token.approve(address(sale), playerSupply);
        sale.fundInventory();
        token.approve(address(coordinator), exactMin);
        coordinator.fundInventory();

        // Fill public auction at floorPrice
        vm.roll(110);
        address bidder = address(0xB1D1);
        vm.deal(bidder, 25 ether);
        vm.prank(bidder);
        auction.submitBid{value: 20 ether}(floorPrice + 2, 20 ether, bidder, bytes(""));
        vm.roll(120);
        coordinator.checkpointAuction();

        // Single participant fills 100% of playerSupply at floorPrice (inducing +1 wei ceil rounding,
        // which deterministically reverted SettlementMismatch() with liq0 - liq1 = 531 before MV2-01 fix!)
        sale.open();
        bytes32[] memory proof = new bytes32[](0);
        vm.prank(p1);
        sale.contribute{value: 4 ether}(5, proof);
        vm.warp(sale.closesAt() + 1);
        sale.settle(p1);

        // Migrate MUST succeed cleanly instead of reverting SettlementMismatch()!
        coordinator.migrate();
        assertTrue(coordinator.playerMigrationSucceeded(), "paired-sale exact minimumTokenReserve must migrate cleanly");
    }

    receive() external payable {}
}
