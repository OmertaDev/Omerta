// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IPoolManager} from "v4-core/interfaces/IPoolManager.sol";
import {Hooks} from "v4-core/libraries/Hooks.sol";
import {Currency} from "v4-core/types/Currency.sol";
import {PoolKey} from "v4-core/types/PoolKey.sol";
import {PoolIdLibrary} from "v4-core/types/PoolId.sol";
import {ModifyLiquidityParams, SwapParams} from "v4-core/types/PoolOperation.sol";
import {StateLibrary} from "v4-core/libraries/StateLibrary.sol";
import {TickMath} from "v4-core/libraries/TickMath.sol";
import {PoolModifyLiquidityTest} from "v4-core/test/PoolModifyLiquidityTest.sol";
import {IAllowanceTransfer} from "permit2/src/interfaces/IAllowanceTransfer.sol";
import {DeployPermit2} from "permit2/test/utils/DeployPermit2.sol";
import {IPositionDescriptor} from "../../lib/v4-periphery/src/interfaces/IPositionDescriptor.sol";
import {IWETH9} from "../../lib/v4-periphery/src/interfaces/external/IWETH9.sol";
import {Actions} from "../../lib/v4-periphery/src/libraries/Actions.sol";
import {LiquidityAmounts} from "../../lib/v4-periphery/src/libraries/LiquidityAmounts.sol";
import {IOmertaRestrictedOMRV2} from "../../src/market-v2/IOmertaRestrictedOMRV2.sol";
import {OmertaRestrictedOMRV2} from "../../src/market-v2/OmertaRestrictedOMRV2.sol";
import {OmertaHookV2} from "../../src/market-v2/OmertaHookV2.sol";
import {OmertaSwapRouterV2} from "../../src/market-v2/OmertaSwapRouterV2.sol";
import {OmertaPositionManagerV2} from "../../src/market-v2/OmertaPositionManagerV2.sol";
import {OmertaMarketStateV2} from "../../src/market-v2/OmertaMarketStateV2.sol";
import {OmertaEthStakingV2} from "../../src/market-v2/OmertaEthStakingV2.sol";
import {OmertaEthRewardsV2} from "../../src/market-v2/OmertaEthRewardsV2.sol";
import {OmertaCreate1AnchorV2} from "../../src/market-v2/OmertaCreate1AnchorV2.sol";
import {OmertaWorkEscrowV2} from "../../src/market-v2/OmertaWorkEscrowV2.sol";
import {OmertaStreetDeedAccountV2} from "../../src/market-v2/OmertaStreetDeedAccountV2.sol";
import {StreetDeed} from "../../src/StreetDeed.sol";
import {ERC6551Registry} from "../vendor/ERC6551Registry.sol";
import {RestrictedSeedCustodyV2} from "../helpers/RestrictedSeedCustodyV2.sol";

interface IRedBlueInvRevenueManager {
    function totalOwed(Currency currency) external view returns (uint256);
    function sweep(Currency currency, uint8 bucket) external returns (uint256);
}

contract RedBlueGlobalHandler is Test {
    using StateLibrary for IPoolManager;
    using PoolIdLibrary for PoolKey;

    uint160 private constant Q96 = 79228162514264337593543950336;
    uint256 private constant SIGNER_PK = 0x5169E2;

    OmertaRestrictedOMRV2 public immutable omr;
    IPoolManager public immutable manager;
    OmertaPositionManagerV2 public immutable positions;
    OmertaSwapRouterV2 public immutable router;
    OmertaHookV2 public immutable hook;
    OmertaEthStakingV2 public immutable staking;
    StreetDeed public immutable deed;
    ERC6551Registry public immutable reg;
    OmertaStreetDeedAccountV2 public immutable tbaImpl;
    OmertaWorkEscrowV2 public immutable escrow;
    address public immutable guardian;
    address public immutable unreg;
    address[3] public actors;
    PoolKey public key;

    uint256[] public activeLpTokens;
    mapping(uint256 => address) public lpOwner;
    mapping(uint256 => uint64) public lpMintedAt;

    uint256 public deedId;
    uint64 public ghostLastGen;
    address public ghostLastTba;
    bool public ghostDeedMinted;
    address public ghostDeedOwner;
    uint256 public ghostDeedNonce;
    uint256 public ghostEscrowLockedWei;
    bytes32[] public openEscrows;
    mapping(bytes32 => uint256) public escrowAmt;
    mapping(bytes32 => address) public escrowFunder;
    mapping(bytes32 => address) public escrowPayee;
    uint256 public ghostEscrowNonce;

    constructor(
        OmertaRestrictedOMRV2 omr_,
        IPoolManager manager_,
        OmertaPositionManagerV2 positions_,
        OmertaSwapRouterV2 router_,
        OmertaHookV2 hook_,
        OmertaEthStakingV2 staking_,
        StreetDeed deed_,
        ERC6551Registry reg_,
        OmertaStreetDeedAccountV2 tbaImpl_,
        OmertaWorkEscrowV2 escrow_,
        address guardian_,
        address unreg_,
        address[3] memory actors_
    ) {
        omr = omr_;
        manager = manager_;
        positions = positions_;
        router = router_;
        hook = hook_;
        staking = staking_;
        deed = deed_;
        reg = reg_;
        tbaImpl = tbaImpl_;
        escrow = escrow_;
        guardian = guardian_;
        unreg = unreg_;
        actors = actors_;
        key = hook_.poolKey();
        deedId = deed_.tokenIdFor("Harbor Mile");
    }

    function buyExactIn(uint8 actorSeed, uint256 rawEth) external {
        address actor = actors[actorSeed % 3];
        uint256 amt = bound(rawEth, 0.01 ether, 2 ether);
        if (actor.balance < amt) return;
        vm.prank(actor, actor);
        try router.swap{value: amt}(
            key, SwapParams(true, -int256(amt), TickMath.MIN_SQRT_PRICE + 1), 0, amt, uint64(vm.getBlockTimestamp())
        ) {} catch {}
    }

    function buyExactOut(uint8 actorSeed, uint256 rawOmr) external {
        address actor = actors[actorSeed % 3];
        uint256 amt = bound(rawOmr, 0.01 ether, 1 ether);
        uint256 maxEth = 5 ether;
        if (actor.balance < maxEth) return;
        vm.prank(actor, actor);
        try router.swap{value: maxEth}(
            key, SwapParams(true, int256(amt), TickMath.MIN_SQRT_PRICE + 1), amt, maxEth, uint64(vm.getBlockTimestamp())
        ) {} catch {}
    }

    function sellExactIn(uint8 actorSeed, uint256 rawOmr) external {
        address actor = actors[actorSeed % 3];
        uint256 bal = omr.balanceOf(actor);
        if (bal < 1e15) return;
        uint256 amt = bound(rawOmr, 1e15, bal > 5 ether ? 5 ether : bal);
        vm.prank(actor, actor);
        try router.swap(
            key, SwapParams(false, -int256(amt), TickMath.MAX_SQRT_PRICE - 1), 0, amt, uint64(vm.getBlockTimestamp())
        ) {} catch {}
    }

    function mintLp(uint8 actorSeed, uint8 widthSteps) external {
        address actor = actors[actorSeed % 3];
        if (actor.balance < 1 ether || omr.balanceOf(actor) < 2 ether) return;
        (uint160 sqrtPrice, int24 tick,,) = manager.getSlot0(key.toId());
        int24 base = (tick / 60) * 60;
        int24 half = int24(int256(bound(uint256(widthSteps), 5, 20)) * 60);
        int24 lo = base - half;
        int24 hi = base + half;
        if (lo <= TickMath.MIN_TICK + 60 || hi >= TickMath.MAX_TICK - 60) return;
        uint128 liq = LiquidityAmounts.getLiquidityForAmounts(
            sqrtPrice, TickMath.getSqrtPriceAtTick(lo), TickMath.getSqrtPriceAtTick(hi), 0.5 ether, 1 ether
        );
        if (liq == 0) return;
        uint256 tid = positions.nextTokenId();
        bytes[] memory p = new bytes[](3);
        p[0] = abi.encode(key, lo, hi, uint256(liq), uint128(0.5 ether), uint128(1 ether), actor, bytes(""));
        p[1] = abi.encode(key.currency0, key.currency1);
        p[2] = abi.encode(key.currency0, actor);
        vm.prank(actor, actor);
        try positions.modifyLiquidities{value: 0.5 ether}(
            abi.encode(
                abi.encodePacked(uint8(Actions.MINT_POSITION), uint8(Actions.SETTLE_PAIR), uint8(Actions.SWEEP)), p
            ),
            vm.getBlockTimestamp()
        ) {
            activeLpTokens.push(tid);
            lpOwner[tid] = actor;
            lpMintedAt[tid] = uint64(vm.getBlockTimestamp());
        } catch {}
    }

    function burnLp(uint256 idxSeed) external {
        if (activeLpTokens.length == 0) return;
        uint256 idx = idxSeed % activeLpTokens.length;
        uint256 tid = activeLpTokens[idx];
        address owner_ = lpOwner[tid];
        if (vm.getBlockTimestamp() < uint256(lpMintedAt[tid]) + positions.MIN_LP_HOLD_SECONDS()) return;
        bytes[] memory p = new bytes[](2);
        p[0] = abi.encode(tid, uint128(0), uint128(0), bytes(""));
        p[1] = abi.encode(key.currency0, key.currency1, owner_);
        vm.prank(owner_, owner_);
        try positions.modifyLiquidities(
            abi.encode(abi.encodePacked(uint8(Actions.BURN_POSITION), uint8(Actions.TAKE_PAIR)), p),
            vm.getBlockTimestamp()
        ) {
            activeLpTokens[idx] = activeLpTokens[activeLpTokens.length - 1];
            activeLpTokens.pop();
        } catch {}
    }

    function stakeOmr(uint8 actorSeed, uint256 rawAmt) external {
        address actor = actors[actorSeed % 3];
        uint256 bal = omr.balanceOf(actor);
        if (bal < 100 ether) return;
        uint256 amt = bound(rawAmt, 100 ether, bal > 500 ether ? 500 ether : bal);
        vm.prank(actor, actor);
        try staking.stake(amt) {} catch {}
    }

    function sweepRevenue(uint8 bucketSeed) external {
        try IRedBlueInvRevenueManager(address(manager)).sweep(Currency.wrap(address(0)), bucketSeed % 5) {} catch {}
    }

    function tryAttackerBypass(uint8 actorSeed, uint8 railSeed) external {
        address actor = actors[actorSeed % 3];
        uint256 bal = omr.balanceOf(actor);
        if (bal > 0) {
            // Direct P2P transfer to unregistered wallet MUST always fail.
            vm.prank(actor, actor);
            (bool ok,) = address(omr).call(abi.encodeCall(IERC20.transfer, (unreg, 1)));
            assertFalse(ok, "direct P2P transfer to unregistered wallet must revert");
        }
        // Guardian attempt to freeze any protected core rail MUST always fail.
        address[3] memory protected = [address(hook), address(staking), address(positions)];
        vm.prank(guardian);
        (bool okFreeze,) =
            address(omr).call(abi.encodeCall(OmertaRestrictedOMRV2.freezeOperator, (protected[railSeed % 3])));
        assertFalse(okFreeze, "guardian must never freeze protected core rail");
    }

    function cycleDeedAndEscrow(uint8 actorSeed, uint256 rawEth) external {
        address actor = actors[actorSeed % 3];
        if (!ghostDeedMinted) {
            uint256 nonce = ++ghostDeedNonce;
            StreetDeed.DeedVoucher memory v = StreetDeed.DeedVoucher({
                to: actor,
                name: "Harbor Mile",
                district: "Docks",
                nonce: nonce,
                deadline: vm.getBlockTimestamp() + 1 hours
            });
            (uint8 sv, bytes32 sr, bytes32 ss) = vm.sign(SIGNER_PK, deed.hashVoucher(v));
            vm.prank(actor);
            deed.claim(v, abi.encodePacked(sr, ss, sv));
            uint64 newGen = deed.deedGeneration(deedId);
            bytes32 salt = deed.tbaSalt(deedId, bytes32(0));
            address newTba = reg.account(address(tbaImpl), salt, block.chainid, address(deed), deedId);
            assertGt(newGen, ghostLastGen, "deed generation must strictly increase on every extraction");
            if (ghostLastTba != address(0)) {
                assertNotEq(newTba, ghostLastTba, "re-extracted deed must rotate to fresh TBA address");
            }
            ghostLastGen = newGen;
            ghostLastTba = newTba;
            ghostDeedMinted = true;
            ghostDeedOwner = actor;
        } else {
            vm.prank(ghostDeedOwner);
            deed.redeem(deedId);
            ghostDeedMinted = false;
            ghostDeedOwner = address(0);
        }

        // Fund or settle/recover a bounded WorkEscrow ETH position to verify liability conservation.
        uint256 amt = bound(rawEth, 0.01 ether, 0.5 ether);
        address payee = actors[(actorSeed + 1) % 3];
        if (actor.balance >= amt && openEscrows.length < 8) {
            uint256 en = ++ghostEscrowNonce;
            vm.prank(actor);
            bytes32 eid = escrow.fund{value: amt}(
                en, payee, address(0), amt, keccak256(abi.encode(en)), uint64(vm.getBlockTimestamp() + 10 minutes)
            );
            vm.prank(payee);
            escrow.accept(eid);
            openEscrows.push(eid);
            escrowAmt[eid] = amt;
            escrowFunder[eid] = actor;
            escrowPayee[eid] = payee;
            ghostEscrowLockedWei += amt;
        } else if (openEscrows.length > 0) {
            bytes32 eid = openEscrows[openEscrows.length - 1];
            openEscrows.pop();
            uint256 a = escrowAmt[eid];
            vm.prank(escrowFunder[eid]);
            try escrow.allocate(eid, keccak256("done")) {
                vm.prank(escrowPayee[eid]);
                escrow.settle(eid);
                ghostEscrowLockedWei -= a;
            } catch {}
        }
    }

    function warpTime(uint32 delta) external {
        uint256 dt = bound(uint256(delta), 1, 2 hours);
        vm.warp(vm.getBlockTimestamp() + dt);
        vm.roll(vm.getBlockNumber() + (dt / 12) + 1);
    }
}

contract RedBlueGlobalInvariantV2Test is Test, DeployPermit2 {
    uint160 private constant Q96 = 79228162514264337593543950336;
    uint256 private constant SIGNER_PK = 0x5169E2;
    address private constant ALICE = address(0xA11CE);
    address private constant BOB = address(0xB0B);
    address private constant CAROL = address(0xCA201);
    address private constant UNREG = address(0xDEAD1);
    address private constant GUARDIAN = address(0x60A2D);
    address private constant KEEPER = address(0xFEE1);

    OmertaRestrictedOMRV2 private omr;
    IPoolManager private manager;
    IAllowanceTransfer private permit2;
    OmertaPositionManagerV2 private positions;
    OmertaSwapRouterV2 private router;
    OmertaHookV2 private hook;
    OmertaEthStakingV2 private staking;
    OmertaWorkEscrowV2 private escrow;
    StreetDeed private deed;
    RedBlueGlobalHandler private handler;
    address[4] private recipients = [address(0xD1), address(0xD2), address(0xD3), address(0xD4)];

    function setUp() public {
        vm.chainId(4663);
        vm.etch(0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168, hex"00");
        vm.warp(1_800_000_000);
        vm.roll(100);
        vm.deal(address(this), 1_000_000 ether);
        address[3] memory actors = [ALICE, BOB, CAROL];
        for (uint256 i; i < 3; ++i) vm.deal(actors[i], 500 ether);

        omr = new OmertaRestrictedOMRV2(address(this));
        OmertaCreate1AnchorV2 anchor = new OmertaCreate1AnchorV2(address(this));
        address predictedRewards = vm.computeCreateAddress(address(anchor), 1);

        manager = IPoolManager(
            deployCode(
                "OmertaPoolManagerV2.sol:OmertaPoolManagerV2",
                abi.encode(address(omr), address(this), recipients, predictedRewards)
            )
        );
        permit2 = IAllowanceTransfer(deployPermit2());
        positions = new OmertaPositionManagerV2(
            manager, permit2, 100_000, IPositionDescriptor(address(0)), IWETH9(address(0)), omr
        );
        router = new OmertaSwapRouterV2(manager, omr);
        PoolModifyLiquidityTest lpRouter = new PoolModifyLiquidityTest(manager);
        staking = new OmertaEthStakingV2(omr, address(this));
        RestrictedSeedCustodyV2 seeder = new RestrictedSeedCustodyV2(IERC20(address(omr)));

        uint160 flags = uint160(
            Hooks.BEFORE_INITIALIZE_FLAG | Hooks.AFTER_INITIALIZE_FLAG | Hooks.AFTER_ADD_LIQUIDITY_FLAG
                | Hooks.AFTER_REMOVE_LIQUIDITY_FLAG | Hooks.BEFORE_SWAP_FLAG | Hooks.AFTER_SWAP_FLAG
                | Hooks.AFTER_SWAP_RETURNS_DELTA_FLAG
        );
        address hookAddr = address(uint160((uint256(0x9C01) << 144) | flags));
        address[5] memory hookRecipients = [recipients[0], recipients[1], recipients[2], recipients[3], address(0xD5)];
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
                predictedRewards
            ),
            hookAddr
        );
        hook = OmertaHookV2(payable(hookAddr));
        PoolKey memory key = hook.poolKey();
        OmertaMarketStateV2 marketState = new OmertaMarketStateV2(hook, 1 ether, 1 days, 1000);

        bytes memory rewardsInit = abi.encodePacked(
            type(OmertaEthRewardsV2).creationCode,
            abi.encode(
                omr,
                address(this),
                KEEPER,
                address(staking),
                address(manager),
                router,
                marketState,
                key,
                OmertaEthRewardsV2.Policy({
                    maxOmrPerCall: 50_000 ether,
                    maxOmrPerDay: 250_000 ether,
                    maxNativePerCall: 100 ether,
                    maxNativePerDay: 500 ether,
                    maxSlippageBps: 500,
                    maxStressBps: 5000,
                    maxMarketAge: 1 days,
                    maxDeadlineDelay: 1 hours,
                    maxHealthLease: 14 days,
                    recoveryGrace: 10 minutes
                })
            )
        );
        address rewardsAddr = anchor.deploy(rewardsInit);
        staking.setDistributor(rewardsAddr, rewardsAddr.codehash);
        router.bindStakingVault(address(staking));

        omr.setGuardian(GUARDIAN);
        omr.bindSettlementManager(address(manager), address(manager).codehash);
        omr.setOperator(address(router), IOmertaRestrictedOMRV2.OperatorRole.SettlementInput, address(router).codehash);
        omr.setOperator(
            address(positions), IOmertaRestrictedOMRV2.OperatorRole.SettlementInput, address(positions).codehash
        );
        omr.setOperator(address(permit2), IOmertaRestrictedOMRV2.OperatorRole.SettlementInput, address(permit2).codehash);
        omr.setOperator(address(lpRouter), IOmertaRestrictedOMRV2.OperatorRole.SettlementInput, address(lpRouter).codehash);
        omr.setOperator(address(seeder), IOmertaRestrictedOMRV2.OperatorRole.ProtocolCustody, address(seeder).codehash);
        omr.setOperator(address(hook), IOmertaRestrictedOMRV2.OperatorRole.ProtocolCustody, address(hook).codehash);
        omr.setOperator(address(staking), IOmertaRestrictedOMRV2.OperatorRole.ProtocolCustody, address(staking).codehash);
        omr.setContractHolder(rewardsAddr, rewardsAddr.codehash);
        omr.setGuardianProtected(address(hook), true);
        omr.setGuardianProtected(address(staking), true);
        omr.setGuardianProtected(address(positions), true);
        omr.setGuardianProtected(address(permit2), true);
        omr.sealPolicy();

        omr.approve(address(seeder), type(uint256).max);
        omr.approve(address(lpRouter), type(uint256).max);
        vm.prank(address(seeder));
        manager.initialize(key, Q96);
        lpRouter.modifyLiquidity{value: 5_000 ether}(
            key, ModifyLiquidityParams(-887220, 887220, 5_000e18, bytes32(0)), ""
        );
        staking.activate();

        for (uint256 i; i < 3; ++i) {
            address a = actors[i];
            vm.prank(a, a);
            omr.registerWallet(a);
            seeder.distribute(address(this), a, 10_000 ether);
            vm.startPrank(a, a);
            omr.approve(address(router), type(uint256).max);
            omr.approve(address(permit2), type(uint256).max);
            omr.approve(address(staking), type(uint256).max);
            permit2.approve(address(omr), address(positions), type(uint160).max, type(uint48).max);
            vm.stopPrank();
        }

        deed = new StreetDeed(address(this), vm.addr(SIGNER_PK), "https://omerta.fun/p/", "https://omerta.fun/d/", 1000);
        ERC6551Registry reg = new ERC6551Registry();
        escrow = new OmertaWorkEscrowV2();
        OmertaStreetDeedAccountV2 tbaImpl = new OmertaStreetDeedAccountV2(
            address(deed), address(omr), address(escrow), 0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168
        );

        handler = new RedBlueGlobalHandler(
            omr, manager, positions, router, hook, staking, deed, reg, tbaImpl, escrow, GUARDIAN, UNREG, actors
        );
        targetContract(address(handler));
    }

    /// forge-config: default.invariant.runs = 128
    /// forge-config: default.invariant.depth = 64
    function invariant_globalRedBlueSupplySolvencyAndCustody() public view {
        assertEq(omr.totalSupply(), 100_000_000 ether, "OMR supply conserved");
        assertEq(omr.balanceOf(UNREG), 0, "unregistered wallet never acquires OMR");
        assertGe(
            address(manager).balance,
            IRedBlueInvRevenueManager(address(manager)).totalOwed(Currency.wrap(address(0))),
            "PoolManager ETH strictly covers owed revenue buckets"
        );
        assertGe(omr.balanceOf(address(staking)), staking.totalStaked(), "EthStaking OMR covers totalStaked");
        assertTrue(omr.policySealed(), "policy remains sealed");
        assertTrue(omr.isOperator(address(hook)), "hook never frozen by guardian");
        assertTrue(omr.isOperator(address(staking)), "staking never frozen by guardian");
        assertTrue(omr.isOperator(address(positions)), "positions never frozen by guardian");
        assertTrue(omr.isOperator(address(permit2)), "permit2 never frozen by guardian");
        assertGe(address(escrow).balance, handler.ghostEscrowLockedWei(), "WorkEscrow ETH covers all open escrows");
    }

    receive() external payable {}
}
