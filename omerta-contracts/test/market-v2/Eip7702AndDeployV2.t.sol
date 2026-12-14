// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IPoolManager} from "v4-core/interfaces/IPoolManager.sol";
import {IUnlockCallback} from "v4-core/interfaces/callback/IUnlockCallback.sol";
import {PoolKey} from "v4-core/types/PoolKey.sol";
import {Currency} from "v4-core/types/Currency.sol";
import {IHooks} from "v4-core/interfaces/IHooks.sol";
import {BalanceDelta} from "v4-core/types/BalanceDelta.sol";
import {ModifyLiquidityParams, SwapParams} from "v4-core/types/PoolOperation.sol";
import {TickMath} from "v4-core/libraries/TickMath.sol";
import {OmertaRestrictedOMRV2} from "../../src/market-v2/OmertaRestrictedOMRV2.sol";
import {IOmertaRestrictedOMRV2} from "../../src/market-v2/IOmertaRestrictedOMRV2.sol";
import {OmertaSwapRouterV2} from "../../src/market-v2/OmertaSwapRouterV2.sol";
import {OmertaEthStakingV2} from "../../src/market-v2/OmertaEthStakingV2.sol";
import {DeployMarketV2} from "../../script/DeployMarketV2.s.sol";

contract Eip7702SeedOperator is IUnlockCallback {
    IPoolManager public immutable manager;
    IERC20 public immutable omr;

    constructor(IPoolManager manager_, IERC20 omr_) {
        manager = manager_;
        omr = omr_;
    }

    function initAndSeed(PoolKey memory key, uint160 sqrtPriceX96, int24 lower, int24 upper, int256 liq) external payable {
        manager.initialize(key, sqrtPriceX96);
        manager.unlock(abi.encode(key, lower, upper, liq, msg.value));
    }

    function forward(address to, uint256 amount) external {
        require(omr.transfer(to, amount));
    }

    function unlockCallback(bytes calldata data) external override returns (bytes memory) {
        require(msg.sender == address(manager));
        (PoolKey memory key, int24 lower, int24 upper, int256 liq, uint256 ethIn) =
            abi.decode(data, (PoolKey, int24, int24, int256, uint256));
        (BalanceDelta delta,) = manager.modifyLiquidity(key, ModifyLiquidityParams(lower, upper, liq, bytes32(0)), "");
        if (delta.amount0() < 0) {
            uint256 need0 = uint256(-int256(delta.amount0()));
            require(ethIn >= need0);
            manager.sync(key.currency0);
            manager.settle{value: need0}();
        }
        if (delta.amount1() < 0) {
            uint256 need1 = uint256(-int256(delta.amount1()));
            manager.sync(key.currency1);
            require(omr.transfer(address(manager), need1));
            manager.settle();
        }
        return "";
    }

    receive() external payable {}
}

contract Eip7702MockHook {
    address public poolManager;

    function init(address manager_) external {
        poolManager = manager_;
    }
}

contract Eip7702MockDistributor {
    address public immutable omr;
    address public immutable rewardVault;

    constructor(address omr_, address rewardVault_) {
        omr = omr_;
        rewardVault = rewardVault_;
    }
}

contract Eip7702AndDeployV2Test is Test {
    uint160 private constant Q96 = 1 << 96;
    address private constant ALICE = address(0xA11CE);
    address private constant DELEGATE = address(0x77027702);
    address private constant DEV = address(0xD001);
    address private constant RWA = address(0xD002);
    address private constant COMM = address(0xD003);
    address private constant POL = address(0xD004);
    address private constant REWARDS = address(0xD005);
    address private constant HOOK = address(0x4000);

    OmertaRestrictedOMRV2 private omr;
    IPoolManager private manager;
    OmertaSwapRouterV2 private router;
    OmertaEthStakingV2 private staking;
    Eip7702SeedOperator private seeder;
    Eip7702MockDistributor private distributor;
    PoolKey private poolKey;

    function setUp() public {
        omr = new OmertaRestrictedOMRV2(address(this));
        Eip7702MockHook hookImpl = new Eip7702MockHook();
        vm.etch(HOOK, address(hookImpl).code);
        address[4] memory recipients = [DEV, RWA, COMM, POL];
        manager = IPoolManager(
            deployCode(
                "OmertaPoolManagerV2.sol:OmertaPoolManagerV2",
                abi.encode(address(omr), HOOK, recipients, REWARDS)
            )
        );
        Eip7702MockHook(HOOK).init(address(manager));
        router = new OmertaSwapRouterV2(manager, omr);
        staking = new OmertaEthStakingV2(omr, address(this));
        seeder = new Eip7702SeedOperator(manager, IERC20(address(omr)));
        distributor = new Eip7702MockDistributor(address(omr), address(staking));

        omr.bindSettlementManager(address(manager), address(manager).codehash);
        omr.setOperator(HOOK, IOmertaRestrictedOMRV2.OperatorRole.ProtocolCustody, HOOK.codehash);
        omr.setOperator(address(router), IOmertaRestrictedOMRV2.OperatorRole.SettlementInput, address(router).codehash);
        omr.setOperator(address(staking), IOmertaRestrictedOMRV2.OperatorRole.ProtocolCustody, address(staking).codehash);
        omr.setOperator(address(seeder), IOmertaRestrictedOMRV2.OperatorRole.ProtocolCustody, address(seeder).codehash);
        omr.sealPolicy();

        staking.setDistributor(address(distributor), address(distributor).codehash);
        staking.activate();

        poolKey = PoolKey(Currency.wrap(address(0)), Currency.wrap(address(omr)), 3000, 60, IHooks(HOOK));
        omr.approve(address(seeder), type(uint256).max);
        // Fund seeder via custody transfer from treasurySafe? Seeder is ProtocolCustody so pull from treasurySafe:
        vm.prank(address(seeder));
        omr.transferFrom(address(this), address(seeder), 10_000 ether);
        vm.deal(address(this), 100 ether);
        seeder.initAndSeed{value: 50 ether}(poolKey, Q96, -6000, 6000, 100 ether);
    }

    function testEip7702StakerCanWithdrawPrincipalAndSellOmrToEth() public {
        // 1. EOA registers, receives OMR, and stakes 500 OMR.
        vm.prank(ALICE, ALICE);
        omr.registerWallet(ALICE);
        seeder.forward(ALICE, 1_000 ether);

        vm.startPrank(ALICE, ALICE);
        omr.approve(address(staking), 500 ether);
        uint256 lockId = staking.stake(500 ether);
        vm.stopPrank();

        // 2. Alice later enables EIP-7702 smart-wallet delegation (0xef0100 || 20-byte delegate).
        bytes memory eip7702Code = abi.encodePacked(bytes3(0xef0100), DELEGATE);
        assertEq(eip7702Code.length, 23);
        vm.etch(ALICE, eip7702Code);

        // EIP-7702 delegated EOA remains a valid recipient while arbitrary contract code is still rejected.
        assertTrue(omr.isRecipient(ALICE), "EIP-7702 delegated registered EOA stays valid recipient");

        // 3. After lock matures, Alice withdraws principal cleanly (not trapped!).
        vm.warp(block.timestamp + staking.LOCK_DURATION() + 1);
        uint256 beforeWithdraw = omr.balanceOf(ALICE);
        vm.prank(ALICE, ALICE);
        staking.withdraw(lockId, 500 ether, ALICE);
        assertEq(omr.balanceOf(ALICE), beforeWithdraw + 500 ether, "EIP-7702 staker withdrew principal");

        // 4. Alice (still EIP-7702 delegated) sells OMR -> ETH via OmertaSwapRouterV2.
        uint256 ethBefore = ALICE.balance;
        vm.startPrank(ALICE, ALICE);
        omr.approve(address(router), 10 ether);
        router.swap(
            poolKey,
            SwapParams({zeroForOne: false, amountSpecified: -10 ether, sqrtPriceLimitX96: TickMath.MAX_SQRT_PRICE - 1}),
            1,
            10 ether,
            uint64(block.timestamp + 60)
        );
        vm.stopPrank();
        assertGt(ALICE.balance, ethBefore, "EIP-7702 wallet sold OMR for ETH cleanly");
    }

    function testNon7702ContractCanStillExitSellOmrToEthButCannotBuyOmr() public {
        address holder = address(0xBEEF1234);
        vm.prank(holder, holder);
        omr.registerWallet(holder);
        seeder.forward(holder, 20 ether);

        // Etch arbitrary non-EIP-7702 contract bytecode (1 byte 0x00) -> invalidates EOA receipt.
        vm.etch(holder, hex"00");
        assertFalse(omr.isRecipient(holder), "non-7702 contract code revokes receipt");

        // Buying OMR is still rejected.
        vm.deal(holder, 2 ether);
        vm.prank(holder, holder);
        vm.expectRevert(OmertaSwapRouterV2.PolicyUnavailable.selector);
        router.swap{value: 1 ether}(
            poolKey,
            SwapParams({zeroForOne: true, amountSpecified: -1 ether, sqrtPriceLimitX96: TickMath.MIN_SQRT_PRICE + 1}),
            1,
            1 ether,
            uint64(block.timestamp + 60)
        );

        // Selling OMR -> ETH is allowed so holders can never be trapped on exit.
        uint256 ethBefore = holder.balance;
        vm.startPrank(holder, holder);
        omr.approve(address(router), 5 ether);
        router.swap(
            poolKey,
            SwapParams({zeroForOne: false, amountSpecified: -5 ether, sqrtPriceLimitX96: TickMath.MAX_SQRT_PRICE - 1}),
            1,
            5 ether,
            uint64(block.timestamp + 60)
        );
        vm.stopPrank();
        assertGt(holder.balance, ethBefore, "OMR -> ETH sell exit succeeds even when isRecipient is false");
    }

    function testDeployMarketV2EnforcesRoleSeparationAndBuildsSafeBatch() public {
        DeployMarketV2 script = new DeployMarketV2();
        DeployMarketV2.DeploymentConfig memory badCfg = DeployMarketV2.DeploymentConfig({
            governanceSafe: address(0x1001),
            guardian: address(0x2002),
            keeper: address(0x2002),
            developerRecipient: DEV,
            rwaRecipient: RWA,
            communityRecipient: COMM,
            polRecipient: POL,
            rewardsRecipient: REWARDS
        });
        vm.expectRevert(DeployMarketV2.RoleSeparationViolation.selector);
        script.validateConfig(badCfg);

        DeployMarketV2.DeploymentConfig memory goodCfg = DeployMarketV2.DeploymentConfig({
            governanceSafe: address(0x1001),
            guardian: address(0x2002),
            keeper: address(0x3003),
            developerRecipient: DEV,
            rwaRecipient: RWA,
            communityRecipient: COMM,
            polRecipient: POL,
            rewardsRecipient: REWARDS
        });
        DeployMarketV2.CoreDeployment memory dep = script.deployCore(goodCfg);
        assertTrue(dep.omr != address(0) && dep.poolManager != address(0));
        assertTrue(dep.swapRouter != address(0) && dep.ethStaking != address(0));
        (address[] memory targets, bytes[] memory calldatas) = script.encodeSafeSetupBatch(dep);
        assertEq(targets.length, 3);
        assertEq(calldatas.length, 3);
        assertEq(targets[0], dep.omr);
    }
}
