// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IPoolManager} from "v4-core/interfaces/IPoolManager.sol";
import {IHooks} from "v4-core/interfaces/IHooks.sol";
import {Hooks} from "v4-core/libraries/Hooks.sol";
import {Currency} from "v4-core/types/Currency.sol";
import {PoolKey} from "v4-core/types/PoolKey.sol";
import {PoolIdLibrary} from "v4-core/types/PoolId.sol";
import {StateLibrary} from "v4-core/libraries/StateLibrary.sol";
import {BalanceDelta} from "v4-core/types/BalanceDelta.sol";
import {ModifyLiquidityParams, SwapParams} from "v4-core/types/PoolOperation.sol";
import {PoolModifyLiquidityTest} from "v4-core/test/PoolModifyLiquidityTest.sol";
import {TickMath} from "v4-core/libraries/TickMath.sol";
import {Actions} from "../../lib/v4-periphery/src/libraries/Actions.sol";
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
import {OmertaTurfV2} from "../../src/market-v2/OmertaTurfV2.sol";
import {OmertaGameSettlementV2} from "../../src/market-v2/OmertaGameSettlementV2.sol";
import {
    OmertaFamilyDistributorV2,
    IFamilyRegistryV2,
    FamilyMultiSlabLaneV2
} from "../../src/market-v2/OmertaFamilyDistributorV2.sol";
import {RestrictedSeedCustodyV2} from "../helpers/RestrictedSeedCustodyV2.sol";
import {MarketGameFixtureV2} from "./GameFixtureV2.sol";

// ── Helper Actors & Stubs ────────────────────────────────────────────────────

/// @dev Stateless (no immutables) smart-wallet LP actor so identical runtime code can be etched
///      onto arbitrary deterministic addresses with identical codehash.
contract R2SmartWalletLpActorV2 {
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

    function modifyLp(OmertaPositionManagerV2 pm, bytes calldata unlockData, uint256 deadline) external payable {
        pm.modifyLiquidities{value: msg.value}(unlockData, deadline);
    }

    receive() external payable {}
}

contract R2MultiSlabControllerStubV2 {
    OmertaTurfV2 public immutable turf;
    IERC20 public immutable omr;
    uint256 public checkpointCount;
    mapping(uint64 => mapping(uint32 => uint256)) public pendingNative;
    mapping(uint64 => mapping(uint32 => uint256)) public pendingOmr;

    constructor(OmertaTurfV2 turf_, IERC20 omr_) {
        turf = turf_;
        omr = omr_;
    }

    function stageFees(uint64 seasonId, uint32 turfId, uint256 omrAmount) external payable {
        if (omrAmount != 0) {
            require(omr.transferFrom(msg.sender, address(this), omrAmount));
            pendingOmr[seasonId][turfId] += omrAmount;
        }
        pendingNative[seasonId][turfId] += msg.value;
    }

    function checkpointSlab(uint64 seasonId, uint32 turfId) external {
        ++checkpointCount;
        uint256 n = pendingNative[seasonId][turfId];
        uint256 o = pendingOmr[seasonId][turfId];
        if (n == 0 && o == 0) return;
        pendingNative[seasonId][turfId] = 0;
        pendingOmr[seasonId][turfId] = 0;
        if (o != 0) omr.approve(address(turf), o);
        turf.depositFees{value: n}(seasonId, turfId, o);
    }

    function closeSlab(uint64, uint32) external {}
}

contract R2NoopBridgeStubV2 {
    uint256 public checkpoints;

    function checkpointFees() external {
        ++checkpoints;
    }
}

contract R2NoopMultiCtrlStubV2 {
    uint256 public checkpoints;

    function checkpointSlab(uint64, uint32) external {
        ++checkpoints;
    }
}

contract R2CombinedLaneGameMockV2 {
    address public registry;
    address public immutable adjudicator;
    address[] private _lanes;
    FamilyMultiSlabLaneV2[] private _multi;

    constructor(address adjudicator_) {
        adjudicator = adjudicator_;
    }

    function bindRegistry(address r) external {
        registry = r;
    }

    function setLanes(address[] calldata lanes_, FamilyMultiSlabLaneV2[] calldata multi_) external {
        delete _lanes;
        delete _multi;
        for (uint256 i; i < lanes_.length; ++i) _lanes.push(lanes_[i]);
        for (uint256 i; i < multi_.length; ++i) _multi.push(multi_[i]);
    }

    function activeLanes() external view returns (address[] memory) {
        return _lanes;
    }

    function activeMultiSlabLanes() external view returns (FamilyMultiSlabLaneV2[] memory) {
        return _multi;
    }
}

contract R2CombinedLaneRegistryMockV2 {
    OmertaRestrictedOMRV2 public immutable omr;
    address public immutable game;
    address public immutable owner;
    address public immutable multiSlabController;
    mapping(uint64 => address) public familyTreasury;

    struct Credit {
        uint256 nativeAmount;
        uint256 omrAmount;
    }

    mapping(address => Credit) public credits;

    constructor(OmertaRestrictedOMRV2 omr_, address game_, address ctrl_) {
        omr = omr_;
        game = game_;
        owner = msg.sender;
        multiSlabController = ctrl_;
    }

    function bind(uint64 family, address treasury) external {
        familyTreasury[family] = treasury;
    }

    function claim(address payable) external {}
}

contract R2MinimalManagerStubV2 {
    address public immutable omr;
    uint16 public constant TRADE_FEE_BPS = 400;

    constructor(address token) {
        omr = token;
    }

    function revenuePolicyId() external pure returns (bytes32) {
        return keccak256("OMERTA_RESTRICTED_LP_REVENUE_V2_350_BASE_50_ETH_STAKERS_BOTH_DIRECTIONS");
    }
}

// ── R2-H9-001 & R2-H9-003: OmertaPositionManagerV2 Regressions ───────────────

contract Round2PositionManagerRemediationV2Test is Test, DeployPermit2 {
    using StateLibrary for IPoolManager;
    using PoolIdLibrary for PoolKey;

    uint160 private constant Q96 = 79228162514264337593543950336;
    address private constant ALICE = address(0xA11CE);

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
        address hookTarget = address(uint160((uint256(0xAC89) << 144) | flags));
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
                OmertaHookV2.OpeningConfig(0, 0, 0),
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
        omr.sealPolicy();

        vm.prank(ALICE, ALICE);
        omr.registerWallet(ALICE);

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

    function _mintUnlockData(address owner, uint128 liq) private view returns (bytes memory) {
        bytes[] memory params = new bytes[](3);
        params[0] = abi.encode(
            key,
            TickMath.minUsableTick(60),
            TickMath.maxUsableTick(60),
            uint256(liq),
            uint128(3 ether),
            uint128(3 ether),
            owner,
            bytes("")
        );
        params[1] = abi.encode(key.currency0, key.currency1);
        params[2] = abi.encode(key.currency0, owner);
        return abi.encode(
            abi.encodePacked(uint8(Actions.MINT_POSITION), uint8(Actions.SETTLE_PAIR), uint8(Actions.SWEEP)), params
        );
    }

    function _increaseUnlockData(uint256 tokenId, address owner, uint128 liqDelta) private view returns (bytes memory) {
        bytes[] memory params = new bytes[](3);
        params[0] = abi.encode(tokenId, uint256(liqDelta), uint128(2 ether), uint128(2 ether), bytes(""));
        params[1] = abi.encode(key.currency0, key.currency1);
        params[2] = abi.encode(key.currency0, owner);
        return abi.encode(
            abi.encodePacked(uint8(Actions.INCREASE_LIQUIDITY), uint8(Actions.SETTLE_PAIR), uint8(Actions.SWEEP)),
            params
        );
    }

    /// @notice R2-H9-001: Safe-pinned ContractHolder that also has registeredSmartWallet[W] == true
    ///         (with non-zero upper 16 bytes) succeeds on LP mint & increase, while a colliding
    ///         revocable smart wallet sharing the low 32 bits of a 16-zero-byte-prefixed ContractHolder
    ///         cannot spoof the exemption and reverts RestrictedRecipient.
    function test_R2_H9_001_DualRegisteredSafePinnedContractHolderCanMintIncreaseAndCannotBeSpoofed() public {
        R2SmartWalletLpActorV2 template = new R2SmartWalletLpActorV2();
        bytes memory runtimeCode = address(template).code;
        bytes32 swHash = address(template).codehash;

        // 1. Dual-registered Safe-pinned ContractHolder with NON-ZERO upper 128 bits.
        address payable pinnedHolder = payable(address(0x1234567890Abcdef1234567890AbCdEf11223344));
        // 2. 16-zero-byte-prefixed Safe-pinned ContractHolder (matches truncated low 32 bits of spoofLowZero).
        address payable lowZeroPinned = payable(address(0x00000000000000000000000000000000cafebabe));
        // 3. Revocable smart wallet sharing low 32 bits (0xcafebabe) with lowZeroPinned, non-zero upper 128 bits.
        address payable spoofLowZero = payable(address(0xDEaDBeef000011112222333344445555cAfEBABe));
        // 4. Revocable smart wallet sharing low 32 bits (0x11223344) with pinnedHolder, different upper 128 bits.
        address payable spoofPinnedLow = payable(address(0x9999999999999999999999999999999911223344));

        vm.etch(pinnedHolder, runtimeCode);
        vm.etch(lowZeroPinned, runtimeCode);
        vm.etch(spoofLowZero, runtimeCode);
        vm.etch(spoofPinnedLow, runtimeCode);

        vm.deal(pinnedHolder, 30 ether);
        vm.deal(lowZeroPinned, 30 ether);
        vm.deal(spoofLowZero, 30 ether);
        vm.deal(spoofPinnedLow, 30 ether);

        // Step 1: Approve smart-wallet codehash; all 4 wallets buy OMR via router and auto-register as smart wallets.
        omr.proposeSmartWalletCodehash(swHash);
        skip(7 days);
        omr.executeSmartWalletCodehashProposal(swHash);

        address payable[4] memory actors = [pinnedHolder, lowZeroPinned, spoofLowZero, spoofPinnedLow];
        for (uint256 i; i < actors.length; ++i) {
            R2SmartWalletLpActorV2 actor = R2SmartWalletLpActorV2(actors[i]);
            actor.buyViaRouter{value: 5 ether}(
                router,
                key,
                SwapParams(true, -int256(5 ether), TickMath.MIN_SQRT_PRICE + 1),
                1,
                5 ether,
                uint64(vm.getBlockTimestamp())
            );
            assertTrue(omr.registeredSmartWallet(actors[i]), "smart wallet registered");
            assertGt(omr.balanceOf(actors[i]), 2 ether, "wallet holds OMR");
            actor.approveAll(IERC20(address(omr)), address(permit2), address(pm), type(uint256).max);
        }

        // Before Safe ContractHolder pinning, pinnedHolder is still revocable and MUST be blocked from LP mint.
        vm.expectRevert(OmertaPositionManagerV2.RestrictedRecipient.selector);
        R2SmartWalletLpActorV2(pinnedHolder).modifyLp{value: 3 ether}(
            pm, _mintUnlockData(pinnedHolder, 0.5 ether), vm.getBlockTimestamp()
        );

        // Step 2: Governance Safe pins ONLY pinnedHolder & lowZeroPinned as immutable ContractHolders.
        omr.proposeContractHolder(pinnedHolder, swHash);
        omr.proposeContractHolder(lowZeroPinned, swHash);
        skip(7 days);
        omr.executeContractHolderProposal(pinnedHolder);
        omr.executeContractHolderProposal(lowZeroPinned);

        // Preconditions proving the exact R2-H9-001 address truncation geometry:
        assertEq(omr.contractHolderRuntimeHash(pinnedHolder), swHash);
        assertEq(
            omr.contractHolderRuntimeHash(address(uint160(uint32(uint160(address(pinnedHolder)))))),
            bytes32(0),
            "truncated pinnedHolder address is NOT pinned"
        );
        assertEq(omr.contractHolderRuntimeHash(spoofLowZero), bytes32(0), "spoofLowZero is revocable");
        assertEq(
            omr.contractHolderRuntimeHash(address(uint160(uint32(uint160(address(spoofLowZero)))))),
            swHash,
            "spoofLowZero low 32 bits collide with pinned lowZeroPinned"
        );

        // A. Dual-registered Safe-pinned ContractHolder with non-zero upper 16 bytes MUST succeed on MINT & INCREASE.
        uint256 tokenId = pm.nextTokenId();
        R2SmartWalletLpActorV2(pinnedHolder).modifyLp{value: 3 ether}(
            pm, _mintUnlockData(pinnedHolder, 0.5 ether), vm.getBlockTimestamp()
        );
        assertEq(pm.ownerOf(tokenId), pinnedHolder, "pinnedHolder minted LP NFT");
        uint128 liqBefore = pm.getPositionLiquidity(tokenId);
        assertGt(liqBefore, 0);

        R2SmartWalletLpActorV2(pinnedHolder).modifyLp{value: 2 ether}(
            pm, _increaseUnlockData(tokenId, pinnedHolder, 0.25 ether), vm.getBlockTimestamp()
        );
        assertGt(pm.getPositionLiquidity(tokenId), liqBefore, "pinnedHolder increased LP liquidity");

        // B. Genuine lowZeroPinned ContractHolder can also mint LP cleanly.
        uint256 lowZeroTokenId = pm.nextTokenId();
        R2SmartWalletLpActorV2(lowZeroPinned).modifyLp{value: 3 ether}(
            pm, _mintUnlockData(lowZeroPinned, 0.5 ether), vm.getBlockTimestamp()
        );
        assertEq(pm.ownerOf(lowZeroTokenId), lowZeroPinned);

        // C. Colliding revocable smart wallets sharing low 32 bits MUST NOT spoof ContractHolder exemption.
        vm.expectRevert(OmertaPositionManagerV2.RestrictedRecipient.selector);
        R2SmartWalletLpActorV2(spoofLowZero).modifyLp{value: 3 ether}(
            pm, _mintUnlockData(spoofLowZero, 0.5 ether), vm.getBlockTimestamp()
        );

        vm.expectRevert(OmertaPositionManagerV2.RestrictedRecipient.selector);
        R2SmartWalletLpActorV2(spoofPinnedLow).modifyLp{value: 3 ether}(
            pm, _mintUnlockData(spoofPinnedLow, 0.5 ether), vm.getBlockTimestamp()
        );
    }

    /// @notice R2-H9-003: address(100).staticcall in _blockNumber() is gas-capped at 50_000,
    ///         preventing sentinel 0xfe INVALID bytecode from burning 63/64 of tx gas, and
    ///         OmertaPositionManagerV2 runtime bytecode remains strictly under the 22,500 B safe budget.
    function test_R2_H9_003_ArbSysProbeGasCappedAndBytecodeUnderSafeLimit() public {
        assertLe(address(pm).code.length, 22_500, "OmertaPositionManagerV2 must stay under 22,500 B safe budget");
        assertLt(address(pm).code.length, 24_576, "OmertaPositionManagerV2 must stay under EIP-170 24,576 B limit");

        // Install 1-byte INVALID (0xfe) sentinel at address(100) which consumes all forwarded gas.
        vm.etch(address(100), hex"fe");

        uint256 gasBefore = gasleft();
        uint64 blk = pm.currentBlock();
        uint256 gasUsed = gasBefore - gasleft();
        assertEq(blk, uint64(block.number), "falls back cleanly to block.number on INVALID sentinel");
        assertLt(gasUsed, 100_000, "gas cap prevents 63/64 tx gas burn on address(100) sentinel");

        // Give Alice OMR and verify a live LP MINT_POSITION succeeds under a tight gas stipend despite 0xfe at 0x64.
        vm.startPrank(ALICE, ALICE);
        router.swap{value: 5 ether}(
            key, SwapParams(true, -int256(5 ether), TickMath.MIN_SQRT_PRICE + 1), 1, 5 ether, uint64(block.timestamp)
        );
        omr.approve(address(permit2), type(uint256).max);
        permit2.approve(address(omr), address(pm), type(uint160).max, type(uint48).max);
        uint256 tokenId = pm.nextTokenId();
        pm.modifyLiquidities{value: 3 ether, gas: 800_000}(_mintUnlockData(ALICE, 0.5 ether), block.timestamp);
        vm.stopPrank();

        assertEq(pm.ownerOf(tokenId), ALICE);
        assertEq(pm.mintedAtBlock(tokenId), uint64(block.number));
    }

    receive() external payable {}
}

// ── R2-H9-002: OmertaFamilyDistributorV2 65..128 Lane Overlap Regressions ────

contract Round2FamilyDistributorRemediationV2Test is Test {
    OmertaRestrictedOMRV2 private omr;
    MarketGameFixtureV2 private market;
    OmertaGameSettlementV2 private game;
    OmertaTurfV2 private turf;
    R2MultiSlabControllerStubV2 private ctrl;
    OmertaFamilyDistributorV2 private distributor;

    address private safe = address(this);
    address private adjudicator = address(0xAD10);
    address private fam1Treasury = address(0xF001);
    address private alice = address(0xA11CE);
    address private bob = address(0xB0B);
    uint256 private constant LEADER_PK = 0x555111;
    address private leader;

    function setUp() public {
        vm.warp(1_800_000_000);
        vm.deal(address(this), 1_000 ether);
        leader = vm.addr(LEADER_PK);

        omr = new OmertaRestrictedOMRV2(safe);
        market = new MarketGameFixtureV2();
        market.set(IOmertaMarketStateV2.Snapshot(1, uint64(block.timestamp), 0, 0, 100 ether, 1 ether, 0, 0, true));

        game = new OmertaGameSettlementV2(safe, adjudicator);
        turf = new OmertaTurfV2(safe, IERC20(address(omr)), address(game), market, 60, 1 days);
        game.bindRegistry(turf);

        ctrl = new R2MultiSlabControllerStubV2(turf, IERC20(address(omr)));
        turf.bindMultiSlabController(address(ctrl));

        distributor =
            new OmertaFamilyDistributorV2(safe, adjudicator, leader, 2, IFamilyRegistryV2(address(turf)));

        R2MinimalManagerStubV2 mgr = new R2MinimalManagerStubV2(address(omr));
        omr.bindSettlementManager(address(mgr), address(mgr).codehash);
        omr.setOperator(address(turf), IOmertaRestrictedOMRV2.OperatorRole.ProtocolCustody, address(turf).codehash);
        omr.setOperator(address(ctrl), IOmertaRestrictedOMRV2.OperatorRole.ProtocolCustody, address(ctrl).codehash);
        omr.setOperator(
            address(distributor), IOmertaRestrictedOMRV2.OperatorRole.ProtocolCustody, address(distributor).codehash
        );
        vm.prank(alice, alice);
        omr.registerWallet(alice);
        vm.prank(bob, bob);
        omr.registerWallet(bob);
        vm.prank(fam1Treasury, fam1Treasury);
        omr.registerWallet(fam1Treasury);
        omr.sealPolicy();
        omr.approve(address(ctrl), type(uint256).max);

        // Configure initial 60/40 split for Family 2 before binding distributor as Family 2 treasury.
        _signAndSetShares(LEADER_PK, 6000);
        vm.startPrank(adjudicator);
        game.setFamilyTreasury(1, fam1Treasury, 0);
        game.setFamilyTreasury(2, address(distributor), 0);
        vm.stopPrank();
    }

    function _single(uint64 fam) private pure returns (OmertaTurfV2.Split memory s) {
        s.count = 1;
        s.families[0] = fam;
        s.shares[0] = 10_000;
    }

    function _signAndSetShares(uint256 pk, uint16 aliceWeight) private {
        address[] memory m = new address[](2);
        uint16[] memory w = new uint16[](2);
        m[0] = alice;
        m[1] = bob;
        w[0] = aliceWeight;
        w[1] = 10_000 - aliceWeight;
        uint64 rev = distributor.revision();
        uint64 dl = uint64(block.timestamp + 1 hours);
        bytes32 digest = distributor.hashSplit(m, w, rev, dl);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        vm.prank(adjudicator);
        distributor.setShares(m, w, rev, dl, abi.encodePacked(r, s, v));
    }

    /// @notice R2-H9-002: When 65..128 multi-slab lanes are active across two overlapping seasons in
    ///         OmertaGameSettlementV2, OmertaFamilyDistributorV2 succeeds on collect(), setShares(),
    ///         suspendMember(), setLeader(), and dissolve() without reverting InvalidConfiguration.
    function test_R2_H9_002_FamilyDistributorSucceedsAcross65To128OverlappingSeasonLanes() public {
        assertEq(distributor.MAX_LANES(), 128, "MAX_LANES matches OmertaGameSettlementV2.MAX_ACTIVE_LANES");
        assertEq(distributor.MAX_LANES(), game.MAX_ACTIVE_LANES());
        assertLe(address(distributor).code.length, 22_500, "OmertaFamilyDistributorV2 within safe size budget");

        uint64 t0 = uint64(block.timestamp + 100);
        uint64 t1 = t0 + 30 days;
        uint64 t2 = t1 + 30 days;

        // Season 1: full 64 turfs (turfs 0..2 owned by Family 2, turfs 3..63 owned by Family 1).
        uint64 s1 = turf.createSeason(t0, t1);
        for (uint32 i; i < 64; ++i) {
            int24 lo = int24(int32(i) * 60 - 1920);
            turf.createTurf(s1, lo, lo + 60, _single(i < 3 ? uint64(2) : uint64(1)));
            turf.bindMultiSlabLane(s1, i);
            game.registerMultiSlabLane(s1, i);
        }
        assertEq(game.activeMultiSlabLanes().length, 64);

        // Season 1 is live; Season 1 lanes cannot be archived yet (< t1), while Season 2 must be pre-staged before t1.
        vm.warp(t0 + 1 days);
        uint64 s2 = turf.createSeason(t1, t2);

        // Register 65th active lane (first turf of Season 2) -> previously bricked every distributor entry point!
        turf.createTurf(s2, -1920, -1860, _single(2));
        turf.bindMultiSlabLane(s2, 0);
        game.registerMultiSlabLane(s2, 0);
        assertEq(game.activeMultiSlabLanes().length, 65);

        // 1a. collect() succeeds at 65 active lanes.
        ctrl.stageFees{value: 10 ether}(s1, 0, 100 ether);
        distributor.collect();
        (uint256 aN, uint256 aO) = distributor.credits(alice);
        (uint256 bN, uint256 bO) = distributor.credits(bob);
        assertEq(aN, 6 ether);
        assertEq(aO, 60 ether);
        assertEq(bN, 4 ether);
        assertEq(bO, 40 ether);

        // Pre-stage remaining 63 lanes of Season 2 -> full 128 active lanes!
        for (uint32 i = 1; i < 64; ++i) {
            int24 lo = int24(int32(i) * 60 - 1920);
            turf.createTurf(s2, lo, lo + 60, _single(i < 3 ? uint64(2) : uint64(1)));
            turf.bindMultiSlabLane(s2, i);
            game.registerMultiSlabLane(s2, i);
        }
        assertEq(game.activeMultiSlabLanes().length, 128);

        // 1b. collect() succeeds at 128 active lanes.
        ctrl.stageFees{value: 10 ether}(s1, 1, 100 ether);
        distributor.collect();
        (aN, aO) = distributor.credits(alice);
        (bN, bO) = distributor.credits(bob);
        assertEq(aN, 12 ether);
        assertEq(aO, 120 ether);
        assertEq(bN, 8 ether);
        assertEq(bO, 80 ether);

        // 2. setShares() succeeds at 128 active lanes (checkpoints pending 60/40 before switching to 70/30).
        ctrl.stageFees{value: 10 ether}(s1, 2, 100 ether);
        _signAndSetShares(LEADER_PK, 7000);
        (aN, aO) = distributor.credits(alice);
        (bN, bO) = distributor.credits(bob);
        assertEq(aN, 18 ether);
        assertEq(aO, 180 ether);
        assertEq(bN, 12 ether);
        assertEq(bO, 120 ether);

        // 3. suspendMember(bob) succeeds at 128 active lanes (settles 70/30 before suspending bob).
        ctrl.stageFees{value: 10 ether}(s1, 0, 100 ether);
        uint64 revBeforeSuspendBob = distributor.revision();
        vm.prank(adjudicator);
        distributor.suspendMember(bob, revBeforeSuspendBob, bytes32("dep-bob"));
        assertTrue(distributor.suspended(bob));
        (aN, aO) = distributor.credits(alice);
        (bN, bO) = distributor.credits(bob);
        assertEq(aN, 25 ether);
        assertEq(aO, 250 ether);
        assertEq(bN, 15 ether);
        assertEq(bO, 150 ether);

        // 4. setLeader() succeeds at 128 active lanes (bob's suspended 30% accrues to reserve).
        ctrl.stageFees{value: 10 ether}(s1, 1, 100 ether);
        address nextLeader = address(0x9999);
        uint64 revBeforeLeader = distributor.revision();
        vm.prank(adjudicator);
        distributor.setLeader(nextLeader, revBeforeLeader, bytes32("rot-leader"));
        assertEq(distributor.leader(), nextLeader);
        assertEq(distributor.nativeReserve(), 3 ether);
        assertEq(distributor.omrReserve(), 30 ether);

        // 5. suspendMember(alice) + dissolve() succeeds at 128 active lanes (reserves credited to Safe).
        uint64 revBeforeSuspendAlice = distributor.revision();
        vm.prank(adjudicator);
        distributor.suspendMember(alice, revBeforeSuspendAlice, bytes32("dep-alice"));
        ctrl.stageFees{value: 2 ether}(s1, 2, 20 ether);
        uint64 revBeforeDissolve = distributor.revision();
        vm.prank(adjudicator);
        distributor.dissolve(revBeforeDissolve, bytes32("dissolve-fam2"));
        assertTrue(distributor.dissolved());
        (uint256 safeN, uint256 safeO) = distributor.credits(safe);
        assertEq(safeN, 5 ether, "all held + final reserves credited to Safe on dissolution");
        assertEq(safeO, 50 ether);
    }

    /// @notice R2-H9-002 boundary: combined lanes.length + multiLanes.length <= 128 succeeds,
    ///         while 129 in any split (64+65, 0+129, 129+0) reverts InvalidConfiguration.
    function test_R2_H9_002_CombinedLaneCapAllows128AndReverts129() public {
        OmertaRestrictedOMRV2 localOmr = new OmertaRestrictedOMRV2(safe);
        R2CombinedLaneGameMockV2 mockGame = new R2CombinedLaneGameMockV2(adjudicator);
        R2NoopMultiCtrlStubV2 noopCtrl = new R2NoopMultiCtrlStubV2();
        R2CombinedLaneRegistryMockV2 mockReg =
            new R2CombinedLaneRegistryMockV2(localOmr, address(mockGame), address(noopCtrl));
        mockGame.bindRegistry(address(mockReg));

        OmertaFamilyDistributorV2 localDist =
            new OmertaFamilyDistributorV2(safe, adjudicator, leader, 2, IFamilyRegistryV2(address(mockReg)));

        R2MinimalManagerStubV2 mgr = new R2MinimalManagerStubV2(address(localOmr));
        localOmr.bindSettlementManager(address(mgr), address(mgr).codehash);
        localOmr.setOperator(
            address(localDist), IOmertaRestrictedOMRV2.OperatorRole.ProtocolCustody, address(localDist).codehash
        );
        vm.prank(alice, alice);
        localOmr.registerWallet(alice);
        localOmr.sealPolicy();

        // Set 100% split to Alice.
        address[] memory m = new address[](1);
        uint16[] memory w = new uint16[](1);
        m[0] = alice;
        w[0] = 10_000;
        uint64 dl = uint64(block.timestamp + 1 hours);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(LEADER_PK, localDist.hashSplit(m, w, 0, dl));
        vm.prank(adjudicator);
        localDist.setShares(m, w, 0, dl, abi.encodePacked(r, s, v));
        mockReg.bind(2, address(localDist));

        R2NoopBridgeStubV2 bridge = new R2NoopBridgeStubV2();

        // Case 1: 64 bridge lanes + 64 multi-slab lanes = 128 combined -> SUCCEEDS.
        {
            address[] memory bridges = new address[](64);
            FamilyMultiSlabLaneV2[] memory multis = new FamilyMultiSlabLaneV2[](64);
            for (uint256 i; i < 64; ++i) {
                bridges[i] = address(bridge);
                multis[i] = FamilyMultiSlabLaneV2(1, uint32(i));
            }
            mockGame.setLanes(bridges, multis);
            localDist.collect();
            assertEq(bridge.checkpoints(), 64);
            assertEq(noopCtrl.checkpoints(), 64);
        }

        // Case 2: 64 bridge lanes + 65 multi-slab lanes = 129 combined -> REVERTS InvalidConfiguration.
        {
            address[] memory bridges = new address[](64);
            FamilyMultiSlabLaneV2[] memory multis = new FamilyMultiSlabLaneV2[](65);
            for (uint256 i; i < 64; ++i) bridges[i] = address(bridge);
            for (uint256 i; i < 65; ++i) multis[i] = FamilyMultiSlabLaneV2(1, uint32(i));
            mockGame.setLanes(bridges, multis);
            vm.expectRevert(OmertaFamilyDistributorV2.InvalidConfiguration.selector);
            localDist.collect();
        }

        // Case 3: 0 bridge lanes + 129 multi-slab lanes = 129 -> REVERTS InvalidConfiguration.
        {
            address[] memory bridges = new address[](0);
            FamilyMultiSlabLaneV2[] memory multis = new FamilyMultiSlabLaneV2[](129);
            for (uint256 i; i < 129; ++i) multis[i] = FamilyMultiSlabLaneV2(1, uint32(i));
            mockGame.setLanes(bridges, multis);
            vm.expectRevert(OmertaFamilyDistributorV2.InvalidConfiguration.selector);
            localDist.collect();
        }

        // Case 4: 129 bridge lanes + 0 multi-slab lanes = 129 -> REVERTS InvalidConfiguration.
        {
            address[] memory bridges = new address[](129);
            FamilyMultiSlabLaneV2[] memory multis = new FamilyMultiSlabLaneV2[](0);
            for (uint256 i; i < 129; ++i) bridges[i] = address(bridge);
            mockGame.setLanes(bridges, multis);
            vm.expectRevert(OmertaFamilyDistributorV2.InvalidConfiguration.selector);
            localDist.collect();
        }
    }
}
