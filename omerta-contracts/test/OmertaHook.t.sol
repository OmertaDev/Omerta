// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {Test} from "forge-std/Test.sol";
import {PoolManager} from "v4-core/PoolManager.sol";
import {IPoolManager} from "v4-core/interfaces/IPoolManager.sol";
import {IHooks} from "v4-core/interfaces/IHooks.sol";
import {Hooks} from "v4-core/libraries/Hooks.sol";
import {StateLibrary} from "v4-core/libraries/StateLibrary.sol";
import {PoolKey} from "v4-core/types/PoolKey.sol";
import {PoolId} from "v4-core/types/PoolId.sol";
import {Currency} from "v4-core/types/Currency.sol";
import {BalanceDelta} from "v4-core/types/BalanceDelta.sol";
import {ModifyLiquidityParams, SwapParams} from "v4-core/types/PoolOperation.sol";
import {PoolSwapTest} from "v4-core/test/PoolSwapTest.sol";
import {PoolModifyLiquidityTest} from "v4-core/test/PoolModifyLiquidityTest.sol";
import {OMR} from "../src/OMR.sol";
import {OmertaHook, IOmrHookObserver} from "../src/OmertaHook.sol";
import {OmrV4TwapOracle} from "../src/OmrV4TwapOracle.sol";

interface IOpeningDeadlineHook {
    function openingEndsAt(PoolId poolId) external view returns (uint256);
}

/// A quote token that is NOT on the hook's allow-list, for the pool gate.
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC165} from "@openzeppelin/contracts/utils/introspection/IERC165.sol";
import {IInitializerHook} from "../src/interfaces/IInitializerHook.sol";
import {IOmrV4ObservationSource} from "../src/interfaces/IOmrV4ObservationSource.sol";

contract Junk is ERC20 {
    constructor() ERC20("Junk", "JUNK") {
        _mint(msg.sender, 1_000_000e18);
    }
}

/// Refuses ETH. Stands in for a recipient that breaks — a multisig mid-upgrade, a contract with no
/// `receive`, an address that starts reverting after the fact.
contract Deadbeat {
    receive() external payable {
        revert("no");
    }
}

contract RevertingObserver is IOmrHookObserver {
    function observe(PoolKey calldata) external pure {
        revert("nope");
    }
}

contract GreedyObserver is IOmrHookObserver {
    uint256 public sink;

    function observe(PoolKey calldata) external {
        // Burn everything it is given. If the stipend were not bounded this would eat the swap.
        while (true) sink++;
    }
}

contract CountingObserver is IOmrHookObserver {
    uint256 public calls;

    function observe(PoolKey calldata) external {
        calls++;
    }
}

/// @title OmertaHook — the sell tax charged inside the swap.
///
/// @notice These run against the REAL `PoolManager` and the REAL v4 test routers: a real pool is
///         initialized, real liquidity is added, and real swaps move real balances. Nothing here is
///         mocked, so the fee arithmetic is measured against what a swapper actually received rather
///         than against a re-derivation of it.
///
///         What the suite is for, in the order the design (§11.2) asks for it:
///           - `MAX_SELL_TAX_BPS` survives as a compile-time cap
///           - the remainder rule leaves no dust (fuzzed through real swaps)
///           - BUYS ARE FREE
///           - `DISCOUNT_BPS < sellTaxBps` — the §9.6 operating rule, asserted here because the two
///             constants live in different contracts and nothing else relates them
///         plus the properties this contract adds on its own: the pool gate that makes its events
///         unforgeable, and pool liveness under a broken recipient or a broken observer.
contract OmertaHookTest is Test {
    // The flag set is restated here rather than read off the contract ON PURPOSE: this is the test's
    // independent statement of which permissions the hook is allowed to hold. Changing HOOK_FLAGS
    // then fails here instead of being silently followed.
    uint160 constant FLAGS = uint160(
        Hooks.BEFORE_INITIALIZE_FLAG | Hooks.AFTER_INITIALIZE_FLAG | Hooks.BEFORE_SWAP_FLAG
            | Hooks.BEFORE_SWAP_RETURNS_DELTA_FLAG | Hooks.AFTER_SWAP_FLAG | Hooks.AFTER_SWAP_RETURNS_DELTA_FLAG
    );

    uint160 constant SQRT_PRICE_1_1 = 79228162514264337593543950336;
    int24 constant TICK_SPACING = 60;
    int24 constant MIN_TICK = -887220;
    int24 constant MAX_TICK = 887220;

    // The shipped rates (tokenomics v2 §4 / rules.tail.js SELL_TAX), 9% split 2/4/3. COMMUNITY ships
    // ZERO (treasury-to-family Phase 1 byte-identity) — the flip that arms it lowers rwa in the same
    // change, which is deploy config, not a contract change. The four-way tests re-arm below.
    uint256 constant TAX_BPS = 900;
    uint256 constant DEV_BPS = 200;
    uint256 constant RWA_BPS = 400;
    uint256 constant COMM_BPS = 0;

    address safe = address(0x5AFE);
    address dev = address(0xD3F);
    address rwa = address(0x67A);
    address community = address(0xC0117);
    address lp = address(0x1BB);
    address trader = address(0x7EAD);

    PoolManager manager;
    OMR omr;
    OmertaHook hook;
    PoolSwapTest swapRouter;
    PoolModifyLiquidityTest lpRouter;
    PoolKey key;
    Currency eth = Currency.wrap(address(0));
    Currency omrC;

    function setUp() public {
        manager = new PoolManager(address(this));
        omr = new OMR(safe);
        omrC = Currency.wrap(address(omr));

        address hookAddr = address(uint160((uint256(0xBEEF) << 144) | uint256(FLAGS)));
        deployCodeTo("OmertaHook.sol:OmertaHook", abi.encode(manager, address(omr), safe, address(this)), hookAddr);
        hook = OmertaHook(payable(hookAddr));

        vm.startPrank(safe);
        hook.setRecipients(dev, rwa, community, lp);
        hook.setAllowedQuote(eth, true);
        hook.setSellTax(TAX_BPS, DEV_BPS, RWA_BPS, COMM_BPS);
        omr.transfer(address(this), 10_000_000e18);
        omr.transfer(trader, 1_000_000e18);
        vm.stopPrank();

        swapRouter = new PoolSwapTest(manager);
        lpRouter = new PoolModifyLiquidityTest(manager);

        // Native ETH is address(0), so it always sorts first: currency0 = ETH, currency1 = OMR.
        key = PoolKey(eth, omrC, 3000, TICK_SPACING, IHooks(hookAddr));
        manager.initialize(key, SQRT_PRICE_1_1);

        vm.deal(address(this), 10_000 ether);
        vm.deal(trader, 1_000 ether);
        omr.approve(address(lpRouter), type(uint256).max);
        omr.approve(address(swapRouter), type(uint256).max);
        vm.prank(trader);
        omr.approve(address(swapRouter), type(uint256).max);

        lpRouter.modifyLiquidity{value: 5_000 ether}(
            key, ModifyLiquidityParams(MIN_TICK, MAX_TICK, 1_000e18, bytes32(0)), ""
        );
    }

    /// The v4 test routers refund unspent ETH to their caller.
    receive() external payable {}

    // ── helpers ──────────────────────────────────────────────────────────────────────────────────

    function _swap(bool zeroForOne, int256 amountSpecified) internal returns (BalanceDelta) {
        return _swapWithHookData(zeroForOne, amountSpecified, "");
    }

    function _swapWithHookData(bool zeroForOne, int256 amountSpecified, bytes memory hookData)
        internal
        returns (BalanceDelta)
    {
        uint256 value = zeroForOne && amountSpecified < 0 ? uint256(-amountSpecified) : 0;
        vm.prank(trader);
        return swapRouter.swap{value: zeroForOne ? (value == 0 ? 100 ether : value) : 0}(
            key,
            SwapParams({
                zeroForOne: zeroForOne,
                amountSpecified: amountSpecified,
                sqrtPriceLimitX96: zeroForOne ? SQRT_PRICE_1_1 / 2 : SQRT_PRICE_1_1 * 2
            }),
            PoolSwapTest.TestSettings({takeClaims: false, settleUsingBurn: false}),
            hookData
        );
    }

    /// A SELL is OMR in, ETH out — OMR is currency1 here, so `zeroForOne` is false.
    function _sellExactIn(uint256 omrIn) internal returns (BalanceDelta) {
        return _swap(false, -int256(omrIn));
    }

    function _sellExactOut(uint256 ethOut) internal returns (BalanceDelta) {
        return _swap(false, int256(ethOut));
    }

    function _buyExactIn(uint256 ethIn) internal returns (BalanceDelta) {
        return _swap(true, -int256(ethIn));
    }

    /// The fixture ships COMM_BPS = 0 (Phase-1 byte-identity), so every three-slice assertion below
    /// stays exact with the community slot skipped; the four-way tests read `hook.owed` directly.
    function _owed(Currency c) internal view returns (uint256 d, uint256 r, uint256 l) {
        (d, r,, l) = hook.owed(c);
    }

    function _owedCommunity(Currency c) internal view returns (uint256 cm) {
        (,, cm,) = hook.owed(c);
    }

    // ── the permission set lives in the address ──────────────────────────────────────────────────

    function test_the_hook_refuses_to_exist_at_an_address_that_does_not_carry_its_flags() public {
        // An ordinary `new` lands wherever CREATE puts it, which will not carry the mined bits. This
        // is why deployment needs a CREATE2 salt search rather than an assumption.
        vm.expectRevert(OmertaHook.HookAddressMismatch.selector);
        new OmertaHook(manager, address(omr), safe, address(this));
    }

    function test_the_deployed_address_carries_exactly_the_permissions_it_implements() public view {
        assertEq(uint160(address(hook)) & Hooks.ALL_HOOK_MASK, FLAGS, "flag set drifted from the address");
        assertEq(hook.HOOK_FLAGS(), FLAGS, "HOOK_FLAGS drifted from what this suite permits");
    }

    function test_liquidity_launcher_initializer_interface_is_pinned() public view {
        assertEq(hook.authorized(), address(this), "wrong LBP initializer");
        assertTrue(hook.supportsInterface(type(IInitializerHook).interfaceId), "initializer ERC-165 signal missing");
        assertTrue(
            hook.supportsInterface(type(IOmrV4ObservationSource).interfaceId),
            "v4 cumulative observation source signal missing"
        );
        assertTrue(hook.supportsInterface(type(IERC165).interfaceId), "ERC-165 signal missing");
        assertFalse(hook.supportsInterface(0xffffffff), "invalid interface reported as supported");
    }

    /// Uniswap Labs requires manual routing review for the four return-delta flags. Omerta uses the
    /// two swap flags and no liquidity return deltas; this pins the exact review-triggering surface.
    function test_routing_review_flags_are_limited_to_swap_return_deltas() public pure {
        uint160 reviewFlags = uint160(
            Hooks.BEFORE_SWAP_RETURNS_DELTA_FLAG | Hooks.AFTER_SWAP_RETURNS_DELTA_FLAG
                | Hooks.AFTER_ADD_LIQUIDITY_RETURNS_DELTA_FLAG | Hooks.AFTER_REMOVE_LIQUIDITY_RETURNS_DELTA_FLAG
        );
        uint160 expected = uint160(Hooks.BEFORE_SWAP_RETURNS_DELTA_FLAG | Hooks.AFTER_SWAP_RETURNS_DELTA_FLAG);
        assertEq(FLAGS & reviewFlags, expected, "manual-review flag surface changed");
    }

    // ── THE POOL GATE — what makes `SellTaxTaken` unforgeable ────────────────────────────────────

    function test_a_pool_without_omr_cannot_use_this_hook() public {
        Junk a = new Junk();
        Junk b = new Junk();
        (Currency c0, Currency c1) = address(a) < address(b)
            ? (Currency.wrap(address(a)), Currency.wrap(address(b)))
            : (Currency.wrap(address(b)), Currency.wrap(address(a)));
        PoolKey memory bad = PoolKey(c0, c1, 3000, TICK_SPACING, IHooks(address(hook)));
        vm.expectRevert();
        manager.initialize(bad, SQRT_PRICE_1_1);
    }

    function test_a_pool_against_an_unapproved_quote_cannot_use_this_hook() public {
        Junk j = new Junk();
        (Currency c0, Currency c1) =
            address(j) < address(omr) ? (Currency.wrap(address(j)), omrC) : (omrC, Currency.wrap(address(j)));
        PoolKey memory bad = PoolKey(c0, c1, 3000, TICK_SPACING, IHooks(address(hook)));

        // Nobody can stand up an (OMR, WORTHLESS) pool, swap against themselves and emit a real
        // `SellTaxTaken` with a real transaction hash — fabricated revenue wearing the credential
        // the backend's anti-fabrication gate trusts.
        vm.expectRevert();
        manager.initialize(bad, SQRT_PRICE_1_1);

        // ...until the Safe chooses to hold that asset.
        vm.prank(safe);
        hook.setAllowedQuote(Currency.wrap(address(j)), true);
        manager.initialize(bad, SQRT_PRICE_1_1);
    }

    function test_only_the_committed_lbp_strategy_can_initialize_an_allowed_pool() public {
        PoolKey memory second = PoolKey(eth, omrC, 500, 10, IHooks(address(hook)));
        address outsider = address(0xBAD);

        vm.prank(address(manager));
        vm.expectRevert(abi.encodeWithSelector(OmertaHook.InvalidInitializer.selector, outsider, address(this)));
        hook.beforeInitialize(outsider, second, SQRT_PRICE_1_1);

        vm.prank(outsider);
        vm.expectRevert(); // PoolManager wraps the hook's exact error; the direct callback above pins it.
        manager.initialize(second, SQRT_PRICE_1_1);

        // The failed attempt did not consume the pool key. The configured initializer can still
        // establish the exact pool committed in the launch parameters.
        manager.initialize(second, SQRT_PRICE_1_1);
    }

    // ── the fee ──────────────────────────────────────────────────────────────────────────────────

    function test_buys_are_free() public {
        uint256 before = omr.balanceOf(trader);
        _buyExactIn(1 ether);
        assertGt(omr.balanceOf(trader), before, "the buy did not go through");
        (uint256 d, uint256 r, uint256 l) = _owed(eth);
        assertEq(d + r + l, 0, "a buy was taxed");
        (d, r, l) = _owed(omrC);
        assertEq(d + r + l, 0, "a buy was taxed in OMR");
    }

    /// The Labs router must not synthesize hook-specific calldata. Empty data is the production path;
    /// arbitrary data is ignored as well, so integrating this hook does not require a router change.
    function test_standard_router_swap_requires_no_custom_hook_data() public {
        _sellExactIn(100e18); // empty hookData
        (uint256 d0, uint256 r0, uint256 l0) = _owed(eth);
        uint256 afterEmpty = d0 + r0 + l0;
        assertGt(afterEmpty, 0, "empty hookData did not clear");

        _swapWithHookData(false, -int256(100e18), hex"deadbeef");
        (uint256 d1, uint256 r1, uint256 l1) = _owed(eth);
        assertGt(d1 + r1 + l1, afterEmpty, "hookData unexpectedly controlled the swap");
    }

    /// The hook fee is additional accounting on the unspecified currency; it neither changes nor
    /// bypasses the PoolManager's independently configured protocol fee on the input currency.
    function test_the_hook_does_not_bypass_the_amm_protocol_fee() public {
        manager.setProtocolFeeController(address(this));
        manager.setProtocolFee(key, uint24(1000) << 12); // one-for-zero: OMR is the input

        _sellExactIn(100e18);

        assertGt(manager.protocolFeesAccrued(omrC), 0, "PoolManager protocol fee did not accrue");
        (uint256 d, uint256 r, uint256 l) = _owed(eth);
        assertGt(d + r + l, 0, "hook fee did not coexist with the protocol fee");
    }

    function test_an_exact_input_sell_pays_in_the_quote_currency() public {
        uint256 ethBefore = trader.balance;
        BalanceDelta delta = _sellExactIn(100e18);

        // `delta.amount0()` is what the SWAPPER got in ETH, already net of the hook's cut.
        uint256 received = uint256(int256(delta.amount0()));
        assertEq(trader.balance - ethBefore, received, "the trader did not receive the net delta");

        (uint256 d, uint256 r, uint256 l) = _owed(eth);
        uint256 total = d + r + l;
        assertGt(total, 0, "no fee was taken on a sell");

        // gross = what the pool paid out = the trader's share + ours. The rate applies to the gross.
        uint256 gross = received + total;
        assertEq(total, (gross * TAX_BPS) / 10000, "the fee is not 9% of the gross output");

        // THE FEE ARRIVES AS ETH — the whole point of the migration. Nothing accrued in OMR.
        (uint256 od, uint256 orr, uint256 ol) = _owed(omrC);
        assertEq(od + orr + ol, 0, "an exact-input sell should never accrue OMR");

        assertEq(d, (total * DEV_BPS) / TAX_BPS, "dev slice");
        assertEq(r, (total * RWA_BPS) / TAX_BPS, "rwa slice");
        assertEq(l, total - d - r, "lp takes the remainder");
        assertEq(address(hook).balance, total, "the hook did not take what it charged");
    }

    function test_an_exact_output_sell_is_taxed_at_the_same_rate_in_omr() public {
        uint256 omrBefore = omr.balanceOf(trader);
        BalanceDelta delta = _sellExactOut(1 ether);

        // The swapper's OMR delta is negative — what they paid, already including the hook's cut.
        uint256 paid = uint256(int256(-delta.amount1()));
        assertEq(omrBefore - omr.balanceOf(trader), paid, "the trader did not pay the net delta");

        (uint256 d, uint256 r, uint256 l) = _owed(omrC);
        uint256 total = d + r + l;
        assertGt(total, 0, "an exact-output sell escaped the tax");
        // Charged on the input the pool actually consumed — which is `paid` less our own charge.
        assertEq(total, ((paid - total) * TAX_BPS) / 10000, "the exact-output rate does not match");

        // This path is at parity with the ERC-20 tax it replaces: taxed, in OMR. It is documented
        // rather than hidden, and it is emphatically not a bypass.
        (uint256 ed, uint256 er, uint256 el) = _owed(eth);
        assertEq(ed + er + el, 0, "an exact-output sell should not accrue the quote");
        assertEq(omr.balanceOf(address(hook)), total, "the hook did not take what it charged");
    }

    function test_the_remainder_rule_leaves_no_dust(uint96 amount) public {
        amount = uint96(bound(amount, 1e15, 500e18));
        _sellExactIn(amount);
        (uint256 d, uint256 r, uint256 l) = _owed(eth);
        uint256 total = d + r + l;
        // The property: whatever the bps division does, the three slices reconstruct the total
        // EXACTLY. Two of them round down; a "natural" third would strand a wei belonging to nobody.
        assertEq(d, (total * DEV_BPS) / TAX_BPS, "dev");
        assertEq(r, (total * RWA_BPS) / TAX_BPS, "rwa");
        assertEq(d + r + l, total, "the slices do not reconstruct the total");
        assertEq(address(hook).balance, total, "held != charged");
    }

    function test_the_fee_is_off_until_the_safe_arms_it() public {
        vm.prank(safe);
        hook.setSellTax(0, 0, 0, 0);
        _sellExactIn(100e18);
        (uint256 d, uint256 r, uint256 l) = _owed(eth);
        assertEq(d + r + l, 0, "a disarmed hook still charged");
    }

    // ── the hard cap, mirrored from OMR.sol ──────────────────────────────────────────────────────

    function test_the_safe_can_never_set_a_confiscatory_rate() public {
        vm.startPrank(safe);
        vm.expectRevert(OmertaHook.BadBps.selector);
        hook.setSellTax(1001, 200, 400, 0);

        hook.setSellTax(1000, 200, 400, 0); // exactly at the cap is allowed
        assertEq(hook.sellTaxBps(), 1000);

        // The slices can never exceed the total either — LP's remainder can be zero, never negative.
        vm.expectRevert(OmertaHook.BadBps.selector);
        hook.setSellTax(900, 600, 400, 0);
        vm.stopPrank();

        assertEq(hook.MAX_SELL_TAX_BPS(), 1000, "the compile-time cap moved");
    }

    function test_only_the_safe_can_tune_it() public {
        vm.expectRevert();
        hook.setSellTax(0, 0, 0, 0);
        vm.expectRevert();
        hook.setRecipients(address(1), address(2), address(3), address(4));
        vm.expectRevert();
        hook.setAllowedQuote(eth, false);
        vm.expectRevert();
        hook.setObserver(IOmrHookObserver(address(0)));
    }

    // ── the sweep ────────────────────────────────────────────────────────────────────────────────

    function test_sweep_pays_the_four_wallets_and_nobody_else() public {
        _sellExactIn(100e18);
        (uint256 d, uint256 r, uint256 l) = _owed(eth);

        // Permissionless: a stalled Safe must not be able to strand fees, and there is nowhere else
        // for them to go.
        vm.prank(address(0xCAFE));
        hook.sweep(eth);

        assertEq(dev.balance, d, "dev");
        assertEq(rwa.balance, r, "rwa");
        assertEq(community.balance, 0, "at COMM_BPS 0 the community wallet gets NOTHING (Phase-1 byte-identity)");
        assertEq(lp.balance, l, "lp");
        assertEq(address(hook).balance, 0, "the hook kept something");

        (d, r, l) = _owed(eth);
        assertEq(d + r + l, 0, "the counters did not clear");
        vm.expectRevert(OmertaHook.NothingToSweep.selector);
        hook.sweep(eth);
    }

    // ── the COMMUNITY slice (treasury-to-family Phase 3) ─────────────────────────────────────────

    /// The four-way split at the LOCKED flip shape (dev 200 / rwa 160 / community 240 / lp remainder
    /// 300 of 900) — every slice lands, the remainder rule still leaves no dust, and the community
    /// ETH reaches ITS OWN wallet (the custody rule: the family keeper's key, never the treasury's).
    function test_the_flip_shape_splits_four_ways_and_the_community_eth_reaches_its_own_wallet() public {
        vm.prank(safe);
        hook.setSellTax(900, 200, 160, 240);

        _sellExactIn(100e18);
        (uint256 d, uint256 r, uint256 cm, uint256 l) = hook.owed(eth);
        uint256 total = d + r + cm + l;
        assertGt(total, 0, "the sell was not taxed");
        assertEq(d, (total * 200) / 900, "dev slice");
        assertEq(r, (total * 160) / 900, "rwa slice");
        assertEq(cm, (total * 240) / 900, "community slice");
        assertEq(l, total - d - r - cm, "the remainder rule sits on LP");

        hook.sweep(eth);
        assertEq(community.balance, cm, "the community wallet did not receive its slice");
        assertEq(rwa.balance, r, "the treasury took the community's money -- the custody rule broken");
    }

    /// Three of four slices round down; the remainder must absorb ALL the dust. Driven at a gross
    /// chosen to actually produce dust on every rounded slice (the OMR dust-fuzz discipline).
    function test_the_four_way_split_leaves_no_dust() public {
        vm.prank(safe);
        hook.setSellTax(900, 199, 161, 239); // deliberately ragged bps

        _sellExactIn(33_333_333_333_333_333_333); // a gross that divides nothing cleanly
        (uint256 d, uint256 r, uint256 cm, uint256 l) = hook.owed(eth);
        assertGt(d + r + cm + l, 0, "nothing accrued");
        // the identity IS the assertion: whatever the total, the four sum to it exactly, so sweep
        // can never strand a wei in the hook
        hook.sweep(eth);
        assertEq(address(hook).balance, 0, "dust stranded in the hook");
        assertEq(
            dev.balance + rwa.balance + community.balance + lp.balance,
            d + r + cm + l,
            "the wallets do not sum to the take"
        );
    }

    function test_the_community_bps_count_against_the_total() public {
        vm.prank(safe);
        vm.expectRevert(OmertaHook.BadBps.selector);
        hook.setSellTax(900, 400, 400, 200); // 1000 of a 900 total — community is not free room
    }

    function test_arming_a_community_slice_needs_a_community_wallet() public {
        // a fresh hook with no recipients set: arming any rate fails closed on the zero address
        address bare = address(uint160((uint256(0xBEE0) << 144) | uint256(FLAGS)));
        deployCodeTo("OmertaHook.sol:OmertaHook", abi.encode(manager, address(omr), safe, address(this)), bare);
        vm.prank(safe);
        vm.expectRevert(OmertaHook.ZeroAddress.selector);
        OmertaHook(payable(bare)).setSellTax(900, 200, 160, 240);
    }

    /// The reason the fee accrues instead of being pushed to three addresses mid-swap.
    function test_a_recipient_that_reverts_cannot_brick_the_pool() public {
        Deadbeat bad = new Deadbeat();
        vm.prank(safe);
        hook.setRecipients(address(bad), rwa, community, lp);

        // Swaps keep working — a broken wallet is a treasury problem, not a market outage.
        _sellExactIn(100e18);
        (uint256 d, uint256 r, uint256 l) = _owed(eth);
        assertGt(d + r + l, 0, "the swap did not go through");

        vm.expectRevert();
        hook.sweep(eth);

        // ...and the Safe repoints and the money moves. Nothing was lost in the meantime.
        vm.prank(safe);
        hook.setRecipients(dev, rwa, community, lp);
        hook.sweep(eth);
        assertEq(dev.balance, d, "the repointed sweep did not pay");
    }

    // ── liveness: no pause, and no observer can stop a trade ─────────────────────────────────────

    function test_there_is_no_pause_only_an_off_switch() public {
        // A hook that could revert `beforeSwap` could halt a public market. This one cannot: the
        // only lever is the rate, and setting it to zero stops the fee, not the pool.
        vm.prank(safe);
        hook.setSellTax(0, 0, 0, 0);
        uint256 before = trader.balance;
        _sellExactIn(50e18);
        assertGt(trader.balance, before, "an unarmed hook stopped a trade");
    }

    function test_a_broken_observer_cannot_stop_a_swap() public {
        // Deployed ABOVE the prank on purpose: an inline `new` in the argument list makes its own
        // call and consumes the pending prank (the cheatcode footgun this subtree already records
        // against `OmertaBond._sign`).
        RevertingObserver rev = new RevertingObserver();
        vm.prank(safe);
        hook.setObserver(rev);
        uint256 before = trader.balance;
        _sellExactIn(50e18);
        assertGt(trader.balance, before, "a reverting observer stopped a trade");
        hook.pokeObserver(key);

        // The gas stipend is the other half: an observer that tries to burn the whole budget is cut
        // off at OBSERVER_GAS rather than taking the swap down with it.
        GreedyObserver greedy = new GreedyObserver();
        vm.prank(safe);
        hook.setObserver(greedy);
        before = trader.balance;
        _sellExactIn(50e18);
        assertGt(trader.balance, before, "a gas-hungry observer stopped a trade");
        hook.pokeObserver(key);
    }

    function test_a_working_observer_is_poked_after_each_swap_and_pool_opening() public {
        CountingObserver obs = new CountingObserver();
        vm.prank(safe);
        hook.setObserver(obs);
        _sellExactIn(10e18);
        assertEq(obs.calls(), 0, "the observer ran inside PoolManager settlement");
        hook.pokeObserver(key);
        _buyExactIn(1 ether);
        hook.pokeObserver(key);
        assertEq(obs.calls(), 2, "the oracle seam was not poked after both swaps");

        // Initialize emits the request; the keeper then seeds the fresh oracle outside settlement.
        PoolKey memory k2 = PoolKey(eth, omrC, 500, 10, IHooks(address(hook)));
        manager.initialize(k2, SQRT_PRICE_1_1);
        assertEq(obs.calls(), 2, "initialize synchronously entered the observer");
        hook.pokeObserver(k2);
        assertEq(obs.calls(), 3, "the oracle seam was not poked after initialize");
    }

    function test_tick_accumulator_preserves_the_price_path_between_keeper_pokes() public {
        PoolId id = key.toId();
        (int56 initialCumulative, uint32 initializedAt, bool initialized) = hook.currentTickCumulative(id);
        assertTrue(initialized);
        assertEq(initialCumulative, 0);
        assertEq(initializedAt, uint32(block.timestamp));

        vm.warp(block.timestamp + 10);
        _sellExactIn(100e18);
        (, int24 sellTick,,) = StateLibrary.getSlot0(manager, id);
        assertTrue(sellTick != 0, "the sell did not move the v4 tick");

        // The first ten seconds belonged to tick zero, so their contribution is exactly zero.
        (int56 afterSell, uint32 sellAt,) = hook.currentTickCumulative(id);
        assertEq(afterSell, 0);
        assertEq(sellAt, uint32(block.timestamp));

        vm.warp(block.timestamp + 7);
        (int56 beforeBuy,,) = hook.currentTickCumulative(id);
        assertEq(beforeBuy, int56(sellTick) * 7, "idle time did not accrue at the active sell tick");

        _buyExactIn(1 ether);
        (, int24 buyTick,,) = StateLibrary.getSlot0(manager, id);
        (int56 storedAfterBuy,,) = hook.currentTickCumulative(id);
        assertEq(storedAfterBuy, beforeBuy, "a same-timestamp swap double-counted elapsed time");

        vm.warp(block.timestamp + 11);
        (int56 finalCumulative,,) = hook.currentTickCumulative(id);
        assertEq(
            finalCumulative,
            beforeBuy + int56(buyTick) * 11,
            "the post-buy tick was not integrated through the next quiet interval"
        );
    }

    function test_tick_accumulator_refuses_to_invent_an_unopened_pool() public view {
        PoolId unknown = PoolId.wrap(keccak256("unopened"));
        (int56 cumulative, uint32 timestamp, bool initialized) = hook.currentTickCumulative(unknown);
        assertEq(cumulative, 0);
        assertEq(timestamp, 0);
        assertFalse(initialized);
    }

    function test_tick_accumulator_preserves_full_idle_time_across_counterfactual_wrap() public {
        _sellExactIn(100e18);
        PoolId id = key.toId();
        (, int24 tick,,) = StateLibrary.getSlot0(manager, id);
        (int56 start,,) = hook.currentTickCumulative(id);
        uint256 initialAt = block.timestamp;
        vm.warp(initialAt + type(uint32).max);
        (int56 beforeWrap,,) = hook.currentTickCumulative(id);
        assertEq(beforeWrap, start + int56(int256(tick) * int256(uint256(type(uint32).max))));
        OmrV4TwapOracle delayed =
            new OmrV4TwapOracle(IOmrV4ObservationSource(address(hook)), address(omr), key.fee, key.tickSpacing, 600);
        vm.warp(block.timestamp + 600);
        delayed.update();
        assertEq(delayed.arithmeticMeanTick(), tick, "counterfactual elapsed wrap corrupted a fresh window");
        (uint256 price, uint256 updatedAt) = delayed.consult();
        assertGt(price, 0);
        assertEq(updatedAt, block.timestamp);

        (int56 beforeWrite,,) = hook.currentTickCumulative(id);
        assertEq(beforeWrite, start + int56(int256(tick) * int256(block.timestamp - initialAt)));
        _sellExactIn(1e18);
        (int56 afterWrite, uint32 timestamp,) = hook.currentTickCumulative(id);
        assertEq(afterWrite, beforeWrite, "writing after a full idle interval lost cumulative history");
        assertEq(timestamp, uint32(block.timestamp));
    }

    function test_real_hook_and_oracle_close_a_window_without_a_poke_after_every_swap() public {
        uint32 period = 10 minutes;
        OmrV4TwapOracle oracle =
            new OmrV4TwapOracle(IOmrV4ObservationSource(address(hook)), address(omr), 3000, TICK_SPACING, period);
        vm.prank(safe);
        hook.setObserver(oracle);

        // Nine minutes at tick zero, then a sell changes the tick. No observer poke follows the
        // swap: the source accumulator, not keeper timing, must retain the transition.
        vm.warp(block.timestamp + 9 minutes);
        _sellExactIn(100e18);
        (, int24 spotTick,,) = StateLibrary.getSlot0(manager, key.toId());
        assertTrue(spotTick != 0);

        vm.warp(block.timestamp + 1 minutes);
        hook.pokeObserver(key);

        (uint256 price, uint256 updatedAt) = oracle.consult();
        assertGt(price, 1e18, "the unpoked swap disappeared from the cumulative price path");
        assertEq(updatedAt, block.timestamp);
        assertTrue(oracle.arithmeticMeanTick() != 0);
        assertLt(oracle.arithmeticMeanTick(), spotTick, "the oracle adopted spot instead of averaging the window");
    }

    function test_an_observer_poke_only_accepts_a_pool_this_hook_opened() public {
        PoolKey memory unopened = PoolKey(eth, omrC, 10_000, 200, IHooks(address(hook)));
        vm.expectRevert(OmertaHook.PoolNotAllowed.selector);
        hook.pokeObserver(unopened);

        PoolKey memory wrongHook = PoolKey(eth, omrC, 3000, TICK_SPACING, IHooks(address(0)));
        vm.expectRevert(OmertaHook.PoolNotAllowed.selector);
        hook.pokeObserver(wrongHook);
    }

    // ── access ───────────────────────────────────────────────────────────────────────────────────

    function test_only_the_pool_manager_may_call_the_hooks() public {
        vm.expectRevert(OmertaHook.NotPoolManager.selector);
        hook.beforeInitialize(address(this), key, SQRT_PRICE_1_1);
        vm.expectRevert(OmertaHook.NotPoolManager.selector);
        hook.afterInitialize(address(this), key, SQRT_PRICE_1_1, 0);
        vm.expectRevert(OmertaHook.NotPoolManager.selector);
        hook.beforeSwap(address(this), key, SwapParams(false, -1, 0), "");
        vm.expectRevert(OmertaHook.NotPoolManager.selector);
        hook.afterSwap(address(this), key, SwapParams(false, -1, 0), BalanceDelta.wrap(0), "");
    }

    function test_the_callbacks_it_does_not_implement_refuse_loudly() public {
        ModifyLiquidityParams memory p = ModifyLiquidityParams(MIN_TICK, MAX_TICK, 1, bytes32(0));
        vm.expectRevert(OmertaHook.HookNotImplemented.selector);
        hook.beforeAddLiquidity(address(this), key, p, "");
        vm.expectRevert(OmertaHook.HookNotImplemented.selector);
        hook.afterAddLiquidity(address(this), key, p, BalanceDelta.wrap(0), BalanceDelta.wrap(0), "");
        vm.expectRevert(OmertaHook.HookNotImplemented.selector);
        hook.beforeRemoveLiquidity(address(this), key, p, "");
        vm.expectRevert(OmertaHook.HookNotImplemented.selector);
        hook.afterRemoveLiquidity(address(this), key, p, BalanceDelta.wrap(0), BalanceDelta.wrap(0), "");
        vm.expectRevert(OmertaHook.HookNotImplemented.selector);
        hook.beforeDonate(address(this), key, 0, 0, "");
        vm.expectRevert(OmertaHook.HookNotImplemented.selector);
        hook.afterDonate(address(this), key, 0, 0, "");
    }

    // ── §9.6, the operating rule ─────────────────────────────────────────────────────────────────

    /// @notice **The sell tax is what makes a bond a HOLD rather than an arbitrage**, and nothing
    ///         else in the system relates the two numbers — `BONDS.DISCOUNT_BPS` lives in the
    ///         backend (`src/rules.tail.js`) and feeds `OmertaBond`'s signed quotes; the tax lives
    ///         here. A bonder is the most motivated bypass-seeker OMR will have: known size, known
    ///         schedule, capital raised for the purpose. If the discount ever exceeds the tax, a
    ///         bond stops being capital formation and becomes a subsidy on selling.
    function test_a_bond_flipped_straight_back_through_the_pool_must_lose_money() public pure {
        uint256 discountBps = 800; // rules.tail.js BONDS.DISCOUNT_BPS (env BOND_DISCOUNT_BPS)
        assertLt(discountBps, TAX_BPS, "DISCOUNT_BPS must stay strictly below the sell tax");

        // 1 ETH bonds (1 + discount) ETH-worth of OMR; selling it back pays the tax.
        uint256 out = ((10000 + discountBps) * (10000 - TAX_BPS)) / 10000;
        assertLt(out, 10000, "an immediate bond flip is profitable at these numbers");

        // The 20% MAX_DISCOUNT_BPS is deliberately ABOVE the tax: it is a rogue-signer backstop, not
        // a setting. Stated here so the relationship is a decision on the record rather than an
        // accident of two independently-chosen constants.
        assertGt(uint256(2000), TAX_BPS, "MAX_DISCOUNT_BPS is a backstop, above the operating rate");
    }
    // ── THE OPENING WINDOW (anti-snipe) — the only thing here that can refuse a swap ─────────────
    //
    // The launch argues nobody can dump at the bell because the bond vest outlasts the genesis
    // window. That is an argument about BONDERS; it says nothing about a buyer in block 0. These
    // pin the guard's whole shape.

    function _configureWindow(uint256 blocks_, uint256 buyBps, uint256 maxBuy) internal {
        vm.prank(safe);
        hook.setAntiSnipe(blocks_, buyBps, maxBuy);
    }

    /// Window duration is captured at initialization, so behavior tests open a fresh pool after
    /// configuring it. Reassigning `key` keeps the existing real-router helpers on that pool.
    function _armWindow(uint256 blocks_, uint256 buyBps, uint256 maxBuy) internal {
        _configureWindow(blocks_, buyBps, maxBuy);
        key = PoolKey(eth, omrC, 500, 10, IHooks(address(hook)));
        manager.initialize(key, SQRT_PRICE_1_1);
        lpRouter.modifyLiquidity{value: 5_000 ether}(
            key, ModifyLiquidityParams(MIN_TICK, MAX_TICK, 1_000e18, bytes32(0)), ""
        );
    }

    function test_a_buy_over_the_cap_is_refused_inside_the_window() public {
        _armWindow(50, 0, 1 ether);
        vm.expectRevert(); // SnipeTooLarge, wrapped by the manager/router
        _buyExactIn(2 ether);
    }

    function test_a_buy_under_the_cap_clears_inside_the_window() public {
        _armWindow(50, 0, 1 ether);
        BalanceDelta d = _buyExactIn(0.5 ether);
        assertGt(d.amount1(), 0, "an in-size buy must clear during the window");
    }

    function test_an_exact_output_buy_is_refused_outright_because_it_dodges_the_cap() public {
        // Tested with NO size cap (fee-only window) ON PURPOSE. When a cap IS set the refusal looks
        // redundant, because `uint256(-amountSpecified)` for a positive (exact-output) amount
        // underflows to a huge number and SnipeTooLarge catches it anyway — a mutation removing the
        // refusal then still reverts, so that regime cannot tell the refusal is doing anything. With
        // cap == 0 the size branch returns early, so ONLY the explicit refusal stands between an
        // exact-output buy and the pool — which is exactly where the guard earns its place.
        _armWindow(50, 500, 0);
        vm.expectRevert(); // SnipeExactOutput — with cap 0, nothing else would stop it
        _swap(true, int256(0.5e18));
    }

    function test_an_exact_input_buy_still_clears_a_fee_only_window() public {
        _armWindow(50, 500, 0);
        BalanceDelta d = _buyExactIn(0.5 ether);
        assertGt(d.amount1(), 0, "an exact-input buy clears a fee-only window");
    }

    /// (red team 2026-08-16) THE LAUNCH LANDMINE. `_accrue` splits the fee with
    /// `total * taxDevBps / sellTaxBps` — but the BUY path never touches `sellTaxBps`: its rate is
    /// `antiSnipeBuyBps`, an independent lever. Both ship at 0, and the window is armed for the pool's
    /// OPENING, which is exactly the moment the sell tax may not be armed yet. In that configuration
    /// every buy inside the window divided by zero and reverted — so the guard written to protect the
    /// launch would instead have closed the market to buyers for its whole window, on an IMMUTABLE
    /// contract, and looked like a honeypot while doing it. Invisible to every other test here because
    /// the fixture arms the tax in `setUp`.
    function test_a_fee_window_with_the_sell_tax_still_disarmed_does_not_brick_buys() public {
        vm.prank(safe);
        hook.setSellTax(0, 0, 0, 0); // the DEPLOY DEFAULT — the Safe arms the tax later
        _armWindow(50, 500, 0); // and the window is armed for the pool's birth
        BalanceDelta d = _buyExactIn(0.5 ether);
        assertGt(d.amount1(), 0, "a buy must clear a fee-only window before the sell tax is armed");
        // and the fee it charged is still booked — to LP, the remainder, since no split is configured
        (,,, uint256 lpOwed) = hook.owed(omrC);
        assertGt(lpOwed, 0, "the window fee still accrues with no split configured");
    }

    /// (red team 2026-08-16) THE SAME DEFECT ON THE SELL SIDE, and the worse half. `_sellRate` proceeds
    /// whenever `surgeMaxBps > sellTaxBps` — which a disarmed tax (0) satisfies for ANY armed surge — so
    /// the surge alone can charge a sell while the divisor its split uses is still zero. A reverting SELL
    /// is precisely the honeypot `MAX_SELL_TAX_BPS` and "refusing sells would be a honeypot" exist to make
    /// impossible, reached here by arithmetic rather than by policy. `setSurge` does not require the tax
    /// to be armed first, so this is a plain ordering of two Safe calls.
    function test_a_surge_armed_before_the_sell_tax_does_not_brick_sells() public {
        vm.startPrank(safe);
        hook.setSellTax(0, 0, 0, 0); // the deploy default
        hook.setSurge(500, 300); // and the surge armed first
        vm.stopPrank();
        BalanceDelta d = _sellExactIn(100e18);
        // amount0 is the ETH the seller receives (native sorts first), the same side
        // `test_sells_are_NEVER_refused_by_the_window` reads.
        assertGt(d.amount0(), 0, "a sell must NEVER be refused: that is the honeypot the cap forbids");
    }

    function test_sells_are_NEVER_refused_by_the_window() public {
        // A window that blocks exits is a honeypot. Cap at 1 wei so ANY buy would refuse — and a
        // sell far over it still clears.
        _armWindow(50, 0, 1);
        BalanceDelta d = _sellExactIn(100e18);
        assertGt(d.amount0(), 0, "a sell during the window must always clear");
    }

    function test_the_window_fee_taxes_buys_and_lands_in_the_book() public {
        _armWindow(50, 500, 0); // fee-only window, no size cap
        (uint256 d0, uint256 r0, uint256 l0) = _owed(omrC);
        _buyExactIn(1 ether);
        (uint256 d1, uint256 r1, uint256 l1) = _owed(omrC);
        assertGt((d1 + r1 + l1) - (d0 + r0 + l0), 0, "the window fee must accrue to the sweep book");
    }

    function test_the_window_expires_by_block_count_with_nobody_acting() public {
        _armWindow(10, 500, 1 ether);
        vm.roll(block.number + 10);
        (uint256 d0, uint256 r0, uint256 l0) = _owed(omrC);
        BalanceDelta d = _buyExactIn(2 ether);
        assertGt(d.amount1(), 0, "past the window a big buy clears");
        (uint256 d1, uint256 r1, uint256 l1) = _owed(omrC);
        assertEq(d1 + r1 + l1, d0 + r0 + l0, "past the window a buy pays nothing");
    }

    function test_arming_the_window_late_cannot_rearm_an_already_open_pool() public {
        // The property that keeps this from being a pause: the window counts from a birth block that
        // is already in the past. Arm it AFTER the pool has been open longer than the window and
        // nothing is refused — a compromised Safe cannot halt an open market this way.
        vm.roll(block.number + 300); // pool opened at setUp; MAX is 200
        _configureWindow(200, 500, 1);
        BalanceDelta d = _buyExactIn(2 ether);
        assertGt(d.amount1(), 0, "a pool past MAX_ANTISNIPE_BLOCKS can never re-enter a window");
    }

    function test_changing_global_duration_cannot_extend_a_pool_opening_deadline() public {
        _armWindow(10, 500, 1 ether);
        PoolKey memory laterPool = PoolKey(eth, omrC, 10_000, 200, IHooks(address(hook)));
        uint256 opened = block.number;
        manager.initialize(laterPool, SQRT_PRICE_1_1);

        uint256 deadline = IOpeningDeadlineHook(address(hook)).openingEndsAt(laterPool.toId());
        assertEq(deadline, opened + 10, "the pool did not snapshot its opening deadline");

        _configureWindow(200, 500, 1);
        assertEq(
            IOpeningDeadlineHook(address(hook)).openingEndsAt(laterPool.toId()),
            deadline,
            "changing the global duration rearmed an already-open pool"
        );
    }

    function test_the_window_length_is_capped_at_compile_time() public {
        // Hoisted ABOVE the cheatcodes — an inline `hook.MAX_ANTISNIPE_BLOCKS()` is a staticcall
        // that consumes the expectRevert (the suite's own recorded footgun, hit again right here).
        uint256 tooLong = hook.MAX_ANTISNIPE_BLOCKS() + 1;
        vm.prank(safe);
        vm.expectRevert(OmertaHook.BadBps.selector);
        hook.setAntiSnipe(tooLong, 0, 0);
    }

    function test_the_window_fee_lives_under_the_anti_rug_cap() public {
        vm.prank(safe);
        vm.expectRevert(OmertaHook.BadBps.selector);
        hook.setAntiSnipe(50, 1001, 0); // MAX_SELL_TAX_BPS is 1000
    }

    // ── THE SURGE — the rate follows the damage ──────────────────────────────────────────────────
    //
    // `tools/bond-dials.js` sized the daily bond cap on PRICE IMPACT against depth. The surge taxes
    // exactly that behaviour: a sell that barely moves the pool pays the base; one that shoves the
    // price pays toward the ceiling. Measured off the pool's own sqrtPrice — no oracle.

    function test_a_small_sell_pays_the_base_rate_even_with_the_surge_armed() public {
        vm.prank(safe);
        hook.setSurge(1000, 500); // ceiling 10%, full at 5% impact
        (uint256 d0, uint256 r0, uint256 l0) = _owed(eth);
        BalanceDelta d = _sellExactIn(0.01e18); // dust against 1000e18 of liquidity
        uint256 gross = uint256(uint128(int128(d.amount0()))) * 10000 / (10000 - TAX_BPS);
        (uint256 d1, uint256 r1, uint256 l1) = _owed(eth);
        uint256 fee = (d1 + r1 + l1) - (d0 + r0 + l0);
        assertApproxEqRel(fee, gross * TAX_BPS / 10000, 0.02e18, "a no-impact sell must pay the base rate");
    }

    function test_a_pool_shoving_sell_pays_more_than_the_base_and_at_most_the_ceiling() public {
        vm.prank(safe);
        hook.setSurge(1000, 50); // ceiling 10%, full at 0.5% sqrtPrice impact — reachable here
        (uint256 d0, uint256 r0, uint256 l0) = _owed(eth);
        BalanceDelta d = _sellExactIn(50e18); // 5% of the pool's OMR side
        uint256 net = uint256(uint128(int128(d.amount0())));
        (uint256 d1, uint256 r1, uint256 l1) = _owed(eth);
        uint256 fee = (d1 + r1 + l1) - (d0 + r0 + l0);
        uint256 gross = net + fee;
        assertGt(fee * 10000 / gross, TAX_BPS, "a big sell must pay MORE than the flat rate");
        assertLe(fee * 10000 / gross, 1000, "and never more than MAX_SELL_TAX_BPS");
    }

    function test_the_surge_ceiling_cannot_exceed_the_anti_rug_cap() public {
        vm.startPrank(safe);
        vm.expectRevert(OmertaHook.BadBps.selector);
        hook.setSurge(1001, 500);
        // And an armed surge must carry a real ramp — full-at-zero is a flat raise in a costume.
        vm.expectRevert(OmertaHook.BadBps.selector);
        hook.setSurge(1000, 0);
        vm.stopPrank();
    }

    /// (red team 2026-08-16) A FEE MUST NEVER BE ARMED INTO UNSET WALLETS, AND A SWEEP MUST NEVER BURN.
    /// `setSellTax` and `setAntiSnipe` both refuse while a recipient is address(0); `setSurge` did not,
    /// and the deploy order arms the surge before the wallets. On a fresh hook the surge charged a real
    /// fee, and `sweep` — which is permissionless by design — paid every wei of it to address(0),
    /// irrecoverably. Both halves are asserted: the setter refuses, and the sweep refuses whatever put
    /// the fees there, because that is the wall at the point of irreversible loss.
    function test_a_fee_cannot_be_armed_into_unset_wallets_and_a_sweep_cannot_burn() public {
        OmertaHook fresh = OmertaHook(payable(address(uint160((uint256(0xFEED) << 144) | uint256(FLAGS)))));
        deployCodeTo(
            "OmertaHook.sol:OmertaHook", abi.encode(manager, address(omr), safe, address(this)), address(fresh)
        );
        assertEq(fresh.lpRecipient(), address(0), "precondition: a fresh hook has no wallets set");

        vm.startPrank(safe);
        vm.expectRevert(OmertaHook.ZeroAddress.selector);
        fresh.setSurge(1000, 50); // the sibling guard the surge was missing
        // its two siblings already refused on this exact state — that asymmetry is what made it a bug
        vm.expectRevert(OmertaHook.ZeroAddress.selector);
        fresh.setSellTax(900, 200, 160, 240);
        vm.expectRevert(OmertaHook.ZeroAddress.selector);
        fresh.setAntiSnipe(10, 500, 0);
        vm.stopPrank();

        // The sweep carries the same guard as unreachable defence in depth: with all three setters
        // closed AND `setRecipients` refusing a zero, no armed fee can accrue unwired, so there is no
        // honest way to drive it from here. That it cannot fire is asserted rather than assumed —
        // a hook with no wallets has nothing owed, so the sweep refuses on the FIRST guard.
        vm.expectRevert(OmertaHook.NothingToSweep.selector);
        fresh.sweep(eth);
    }

    function test_the_surge_off_is_byte_for_byte_the_flat_tax() public {
        // surgeMaxBps = 0 is the deploy default; this run must be indistinguishable from the flat
        // suite above. One representative sell, checked to the wei.
        (uint256 d0, uint256 r0, uint256 l0) = _owed(eth);
        BalanceDelta d = _sellExactIn(10e18);
        uint256 net = uint256(uint128(int128(d.amount0())));
        (uint256 d1, uint256 r1, uint256 l1) = _owed(eth);
        uint256 fee = (d1 + r1 + l1) - (d0 + r0 + l0);
        assertApproxEqAbs(fee * (10000 - TAX_BPS), net * TAX_BPS, 10000, "surge-off must be the flat 9%");
    }

    function test_the_surge_never_touches_buys() public {
        vm.prank(safe);
        hook.setSurge(1000, 50);
        (uint256 d0, uint256 r0, uint256 l0) = _owed(eth);
        (uint256 od0, uint256 or0, uint256 ol0) = _owed(omrC);
        _buyExactIn(50 ether); // a pool-shoving BUY
        (uint256 d1, uint256 r1, uint256 l1) = _owed(eth);
        (uint256 od1, uint256 or1, uint256 ol1) = _owed(omrC);
        assertEq(d1 + r1 + l1, d0 + r0 + l0, "no ETH-side fee on a buy");
        assertEq(od1 + or1 + ol1, od0 + or0 + ol0, "no OMR-side fee on a buy");
    }

    function test_split_sells_in_one_tx_cannot_bypass_surge_tax() public {
        vm.prank(safe);
        hook.setSurge(1000, 50); // +10% at 50 bps impact
        // Two consecutive sells in the same EVM tx share transient pre-tx price anchor.
        BalanceDelta d1 = _sellExactIn(20e18);
        (uint256 a0, uint256 b0, uint256 c0) = _owed(eth);
        uint256 fee1 = a0 + b0 + c0;
        uint256 net1 = uint256(uint128(int128(d1.amount0())));
        BalanceDelta d2 = _sellExactIn(20e18);
        (uint256 a1, uint256 b1, uint256 c1) = _owed(eth);
        uint256 fee2 = (a1 + b1 + c1) - fee1;
        uint256 net2 = uint256(uint128(int128(d2.amount0())));
        // Second chunk sees cumulative drop from the pre-tx anchor -> strictly higher effective rate!
        assertGt(fee2 * (net1 + fee1), fee1 * (net2 + fee2), "second split sell pays strictly higher surge rate");
    }

    function test_prior_buy_in_same_block_does_not_corrupt_surge_anchor() public {
        vm.prank(safe);
        hook.setSurge(1000, 50); // 9% base -> 10% ceiling at 50 bps sell impact

        // Case 1: Large buy in block B followed by tiny sell must pay ~base rate, NOT surge ceiling.
        _buyExactIn(10 ether);
        (uint256 d0, uint256 r0, uint256 l0) = _owed(eth);
        BalanceDelta tiny = _sellExactIn(0.01e18);
        (uint256 d1, uint256 r1, uint256 l1) = _owed(eth);
        uint256 tinyFee = (d1 + r1 + l1) - (d0 + r0 + l0);
        uint256 tinyGross = uint256(uint128(int128(tiny.amount0()))) + tinyFee;
        uint256 tinyBps = (tinyFee * 10000) / tinyGross;
        assertLe(tinyBps, TAX_BPS + 5, "tiny sell after big buy must not trigger surge ceiling");

        // Case 2: Large dump right after a big buy in a new block must trigger surge from post-buy peak,
        // NOT diff == 0 back to the pre-buy price.
        vm.roll(block.number + 1);
        _buyExactIn(20 ether);
        (uint256 a0, uint256 b0, uint256 c0) = _owed(eth);
        BalanceDelta dump = _sellExactIn(20e18);
        (uint256 a1, uint256 b1, uint256 c1) = _owed(eth);
        uint256 dumpFee = (a1 + b1 + c1) - (a0 + b0 + c0);
        uint256 dumpGross = uint256(uint128(int128(dump.amount0()))) + dumpFee;
        uint256 dumpBps = (dumpFee * 10000) / dumpGross;
        assertGt(dumpBps, TAX_BPS + 50, "dump after same-block buy must pay surge from post-buy high watermark");
    }
}
