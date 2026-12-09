// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {Test} from "forge-std/Test.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC4626} from "@openzeppelin/contracts/token/ERC20/extensions/ERC4626.sol";
import {IERC20} from "@openzeppelin/contracts/interfaces/IERC20.sol";
import {IERC4626} from "@openzeppelin/contracts/interfaces/IERC4626.sol";
import {Denari} from "../src/Denari.sol";
import {Alchemist} from "../src/Alchemist.sol";
import {Transmuter} from "../src/Transmuter.sol";
import {KeeperGasVault} from "../src/KeeperGasVault.sol";
import {BankBufferVault} from "../src/BankBufferVault.sol";
import {StockVault} from "../src/StockVault.sol";
import {OMR} from "../src/OMR.sol";
import {OMRStaking} from "../src/OMRStaking.sol";

contract W30MockUSDC is ERC20 {
    constructor() ERC20("USD Coin", "USDC") {}
    function decimals() public pure override returns (uint8) { return 6; }
    function mint(address to, uint256 a) external { _mint(to, a); }
}

contract W30MockVault is ERC4626 {
    constructor(IERC20 a) ERC4626(a) ERC20("Vault USDC", "vUSDC") {}
    function earn(uint256 a) external { W30MockUSDC(asset()).mint(address(this), a); }
}

contract Wave30HardeningTest is Test {
    address private safe = address(0x5AFE);
    address private alice = address(0xA11CE);
    address private bob = address(0xB0B);

    // ── #64, #65, #97: Alchemist active-borrower yield guard, impaired harvest, withdrawAll, & Transmuter FloorTooHigh ──
    function test_alchemist_yieldTaxGuard_impairedHarvest_withdrawAll_and_transmuterFloorBound() public {
        W30MockUSDC usdc = new W30MockUSDC();
        W30MockVault vault = new W30MockVault(IERC20(address(usdc)));
        Denari dnr = new Denari("Denari", "DNR", safe);
        Transmuter transmuter = new Transmuter(dnr, IERC20(address(usdc)), safe);
        Alchemist alchemist = new Alchemist(dnr, IERC20(address(usdc)), IERC4626(address(vault)), transmuter, safe);

        vm.startPrank(safe);
        dnr.setMinter(address(alchemist));
        dnr.setBurner(address(transmuter));
        transmuter.setFunder(address(alchemist), true);
        transmuter.setFunder(safe, true);
        alchemist.setLtvBps(5_000);
        // #97: Transmuter.setBufferFloorBps rejects > 10_000
        vm.expectRevert(Transmuter.FloorTooHigh.selector);
        transmuter.setBufferFloorBps(10_001);
        vm.stopPrank();

        usdc.mint(safe, 100_000e6);
        vm.startPrank(safe);
        usdc.approve(address(transmuter), type(uint256).max);
        transmuter.fund(100_000e6);
        vm.stopPrank();

        usdc.mint(alice, 10_000e6);
        vm.startPrank(alice);
        usdc.approve(address(alchemist), type(uint256).max);
        alchemist.deposit(10_000e6, 1);
        vm.roll(block.number + 1);
        alchemist.mint(2_000e18); // borrow 2,000 DNR (well under 5,000 maxDebt)
        vm.stopPrank();

        // Vault earns 1,000 USDC yield.
        vault.earn(1_000e6);
        // #64: Active borrower CANNOT bypass harvestFeeBps by withdrawing yield directly!
        vm.prank(alice);
        vm.expectRevert(Alchemist.Undercollateralised.selector);
        alchemist.withdraw(500e6);

        // #65: Governance winds down LTV to 0 (making position impaired: debt > maxDebt=0).
        vm.prank(safe);
        alchemist.setLtvBps(0);
        uint256 debtBefore = alchemist.debtOf(alice);
        // Harvest MUST still succeed and reduce deficit instead of reverting Undercollateralised!
        alchemist.harvest(alice);
        assertLt(alchemist.debtOf(alice), debtBefore, "impaired harvest reduces debt");

        // Repay remaining debt in USDC (6dp), then #97 withdrawAll() drains 100% of shares with zero dust!
        uint256 remDebt = alchemist.debtOf(alice);
        uint256 repayUsdc = (remDebt + 1e12 - 1) / 1e12;
        usdc.mint(alice, repayUsdc);
        vm.startPrank(alice);
        usdc.approve(address(alchemist), repayUsdc);
        alchemist.repay(repayUsdc);
        vm.roll(block.number + 1);
        alchemist.withdrawAll();
        vm.stopPrank();
        assertEq(alchemist.principalOf(alice), 0);
        assertEq(alchemist.collateralOf(alice), 0);
    }

    // ── #97: StockVault tracks deliveredOnDay even when daily cap is 0 ──
    function test_stockVault_tracksDeliveredOnDayWhenUncapped() public {
        W30MockUSDC stock = new W30MockUSDC();
        StockVault vault = new StockVault(safe, alice, 0); // cap = 0 (uncapped)
        stock.mint(address(vault), 100e6);
        vm.prank(alice);
        vault.deliver(1, address(stock), bob, 40e6);
        assertEq(vault.deliveredOnDay(address(stock), block.timestamp / 1 days), 40e6);
    }

    // ── #97: OMRStaking caps accrual by funded rewardPool (zero phantom unfunded debt) ──
    function test_omrStaking_zeroAccrualWhenRewardPoolEmpty() public {
        OMR omr = new OMR(safe);
        OMRStaking staking = new OMRStaking(safe, omr, 2000);
        vm.prank(safe);
        omr.transfer(alice, 1_000 ether);
        vm.startPrank(alice);
        omr.approve(address(staking), 1_000 ether);
        staking.stake(1_000 ether);
        vm.stopPrank();
        // Pool is completely empty (0 OMR) -> warping 1 year accrues 0 phantom debt
        vm.warp(block.timestamp + 365 days);
        assertEq(staking.pendingRewards(alice), 0);
        // Unstaked whale cannot drain a later fundRewards() with pre-funding phantom backlog
        vm.prank(alice);
        staking.unstake(1_000 ether);
        vm.startPrank(safe);
        omr.approve(address(staking), 50 ether);
        staking.fundRewards(50 ether);
        vm.stopPrank();
        assertEq(staking.pendingRewards(alice), 0);
    }

    // ── #78: KeeperGasVault blocks 1-wei stranger dust griefing while allowing keeper self-refill ──
    function test_keeperGasVault_blocksStrangerDustLockout() public {
        vm.warp(10 days);
        KeeperGasVault kv = new KeeperGasVault(address(this), 1 ether, 0.4 ether, 0.6 ether, 1 hours);
        kv.setKeeperAllowed(alice, true);
        vm.deal(address(kv), 2 ether);
        vm.deal(alice, 0.6 ether - 1); // only 1 wei deficit
        vm.prank(bob);
        vm.expectRevert(KeeperGasVault.NothingToRefill.selector);
        kv.topUp(payable(alice));
        assertEq(kv.nextRefillAt(alice), 0, "keeper not locked out by stranger dust");
    }

    // ── #97: BankBufferVault enforces per-block perActionCap ──
    function test_bankBufferVault_blocksSameBlockDoubleFund() public {
        W30MockUSDC usdc = new W30MockUSDC();
        Denari dnr = new Denari("Denari", "DNR", address(this));
        Transmuter t = new Transmuter(dnr, IERC20(address(usdc)), address(this));
        BankBufferVault bbv = new BankBufferVault(IERC20(address(usdc)), t, address(this), 50e6, 200e6);
        dnr.setMinter(address(this));
        dnr.mint(alice, 1_000e18); // requiredBuffer = 200e6
        usdc.mint(address(bbv), 500e6);
        t.setFunder(address(bbv), true);

        assertEq(bbv.fundDeficit(), 50e6);
        // Same-block second call blocked!
        assertEq(bbv.fundingAmount(), 0);
        vm.expectRevert(BankBufferVault.NothingToFund.selector);
        bbv.fundDeficit();
        // Next block opens again!
        vm.roll(block.number + 1);
        assertEq(bbv.fundDeficit(), 50e6);
    }
}
