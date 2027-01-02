// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {Test} from "forge-std/Test.sol";
import {Base64} from "@openzeppelin/contracts/utils/Base64.sol";
import {Strings} from "@openzeppelin/contracts/utils/Strings.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IPoolManager} from "v4-core/interfaces/IPoolManager.sol";
import {IHooks} from "v4-core/interfaces/IHooks.sol";
import {PoolKey} from "v4-core/types/PoolKey.sol";
import {Currency} from "v4-core/types/Currency.sol";
import {TickMath} from "v4-core/libraries/TickMath.sol";
import {IAllowanceTransfer} from "permit2/src/interfaces/IAllowanceTransfer.sol";
import {DeployPermit2} from "permit2/test/utils/DeployPermit2.sol";
import {Actions} from "../lib/v4-periphery/src/libraries/Actions.sol";
import {ActionConstants} from "../lib/v4-periphery/src/libraries/ActionConstants.sol";
import {LiquidityAmounts} from "../lib/v4-periphery/src/libraries/LiquidityAmounts.sol";
import {SettlementGasPool} from "../src/SettlementGasPool.sol";
import {StockVault} from "../src/StockVault.sol";
import {RwaStockBuyer} from "../src/RwaStockBuyer.sol";
import {KeeperGasVault} from "../src/KeeperGasVault.sol";
import {LiquidityBuybackExecutor} from "../src/LiquidityBuybackExecutor.sol";
import {VoucherClaim, IGearVault} from "../src/VoucherClaim.sol";
import {IOmrOracle} from "../src/IOmrOracle.sol";
import {ILiquidityHealth} from "../src/interfaces/ILiquidityHealth.sol";
import {OmertaRestrictedOMRV2} from "../src/market-v2/OmertaRestrictedOMRV2.sol";
import {IOmertaRestrictedOMRV2} from "../src/market-v2/IOmertaRestrictedOMRV2.sol";
import {OmertaEthRewardsV2} from "../src/market-v2/OmertaEthRewardsV2.sol";
import {OmertaPositionManagerV2} from "../src/market-v2/OmertaPositionManagerV2.sol";
import {OmertaPositionDescriptorV2} from "../src/market-v2/OmertaPositionDescriptorV2.sol";
import {DeployMarketV2} from "../script/DeployMarketV2.s.sol";

/// @dev Minimal Safe-like contract fixture for DeployMarketV2 tests.
contract R4SafeFixture {
    function execute(address target, bytes calldata data) external returns (bytes memory ret) {
        (bool ok, bytes memory res) = target.call(data);
        if (!ok) {
            assembly ("memory-safe") {
                revert(add(res, 32), mload(res))
            }
        }
        return res;
    }

    receive() external payable {}
}

/// @dev Malicious recipient for SettlementGasPool.withdrawCreditTo that attempts to reenter receive() and withdrawCreditTo().
contract R4ReentrantGasPoolRecipient {
    SettlementGasPool public immutable pool;
    bool public receiveReentryOk;
    bytes4 public receiveReentrySelector;
    bool public withdrawToReentryOk;
    bytes4 public withdrawToReentrySelector;

    constructor(SettlementGasPool pool_) {
        pool = pool_;
    }

    receive() external payable {
        bytes memory data;
        (receiveReentryOk, data) = address(pool).call{value: msg.value}("");
        if (!receiveReentryOk && data.length >= 4) receiveReentrySelector = bytes4(data);

        (withdrawToReentryOk, data) =
            address(pool).call(abi.encodeCall(SettlementGasPool.withdrawCreditTo, (payable(address(this)))));
        if (!withdrawToReentryOk && data.length >= 4) withdrawToReentrySelector = bytes4(data);
    }
}

/// @dev Subclass harness to test StockVault._transferOwnership defense-in-depth independently of setters.
contract R4StockVaultRaceHarness is StockVault {
    constructor(address owner_, address keeper_, uint256 defaultDailyCap_)
        StockVault(owner_, keeper_, defaultDailyCap_)
    {}

    function forceSetAllocationSignerForTest(address next) external {
        allocationSigner = next;
    }

    function forceSetKeeperForTest(address next) external {
        keeper = next;
    }
}

/// @dev ERC-20 with optional reentrancy callback into an owner-controlled target during transfer.
contract R4ReentrantToken is ERC20 {
    address public reenterTarget;
    bytes public reenterCalldata;
    bool public callbackArmed;
    bool public reentryAttempted;
    bool public reentrySucceeded;
    bytes4 public reentrySelector;

    constructor() ERC20("Reentrant Token", "REENT") {
        _mint(msg.sender, 1_000_000 ether);
    }

    function arm(address target, bytes calldata data) external {
        reenterTarget = target;
        reenterCalldata = data;
        callbackArmed = true;
        reentryAttempted = false;
        reentrySucceeded = false;
        reentrySelector = bytes4(0);
    }

    function _update(address from, address to, uint256 amount) internal override {
        super._update(from, to, amount);
        if (callbackArmed && from == reenterTarget) {
            callbackArmed = false;
            reentryAttempted = true;
            (bool ok, bytes memory ret) = reenterTarget.call(reenterCalldata);
            reentrySucceeded = ok;
            if (!ok && ret.length >= 4) reentrySelector = bytes4(ret);
        }
    }
}

contract R4DummyContract {}

contract R4DummyOracle is IOmrOracle {
    function consult() external view returns (uint256, uint256) {
        return (1 ether, block.timestamp);
    }
}

contract R4DummyHealth is ILiquidityHealth {
    function healthy() external pure returns (bool) {
        return true;
    }
}

/// @notice Regression proofs for Round 4 Solidity audit findings (R4-H6-001 through R4-H6-004).
contract Round4AuditRemediationTest is Test, DeployPermit2 {
    uint160 private constant Q96 = 1 << 96;
    address private constant SAFE = address(0x5AFE0001);
    address private constant VAULT = address(0x7A010001);
    address private constant EXECUTOR = address(0xE0EC0001);
    address private constant SPONSOR = address(0x59090001);
    address private constant KEEPER = address(0x6EE90001);
    address private constant SIGNER = address(0x51690001);
    address private constant STRANGER = address(0xBAD00001);

    // ── R4-H6-001: SettlementGasPool.withdrawCreditTo self-call & contribution reentrancy ─────────

    function test_R4_H6_001_WithdrawCreditToRejectsSelfAndZeroAndPreservesAccounting() public {
        SettlementGasPool pool = new SettlementGasPool(SAFE, VAULT, address(0), 21_000, 2 gwei, 0.02 ether, 0);
        vm.deal(SPONSOR, 10 ether);
        vm.prank(SPONSOR);
        pool.contribute{value: 1 ether}(keccak256("seed"));
        vm.prank(SAFE);
        pool.unpauseCredits(keccak256("launch"));

        vm.fee(20 gwei);
        vm.txGasPrice(30 gwei);
        vm.prank(VAULT);
        (uint256 credit,) = pool.recordSettlementCredit(
            SettlementGasPool.CreditRequest({
                eventId: keccak256("ev-1"),
                victimAccountId: keccak256("vic-1"),
                victimNonce: 1,
                executor: EXECUTOR,
                measuredSettlementGas: 79_000
            })
        );
        assertEq(credit, 0.0022 ether);

        // Zero recipient still reverts ZeroAddress().
        vm.prank(EXECUTOR);
        vm.expectRevert(SettlementGasPool.ZeroAddress.selector);
        pool.withdrawCreditTo(payable(address(0)));

        // Self-targeted withdrawal MUST revert InvalidRecipient() without forfeiting credit or forging logs.
        vm.prank(EXECUTOR);
        vm.expectRevert(SettlementGasPool.InvalidRecipient.selector);
        pool.withdrawCreditTo(payable(address(pool)));

        assertEq(pool.credits(EXECUTOR), 0.0022 ether, "executor credit preserved");
        assertEq(pool.totalOutstandingCredits(), 0.0022 ether, "outstanding credits preserved");
        assertEq(pool.totalCreditsWithdrawn(), 0, "withdrawn counter unchanged");
        assertEq(address(pool).balance, 1 ether, "pool balance unchanged");
        assertEq(pool.unreservedBalance(), 1 ether - 0.0022 ether, "unreserved balance unchanged");

        // Valid third-party recipient withdrawal succeeds cleanly.
        address altRecipient = makeAddr("altRecipient");
        vm.prank(EXECUTOR);
        uint256 withdrawn = pool.withdrawCreditTo(payable(altRecipient));
        assertEq(withdrawn, 0.0022 ether);
        assertEq(altRecipient.balance, 0.0022 ether);
        assertEq(pool.credits(EXECUTOR), 0);
        assertEq(pool.totalOutstandingCredits(), 0);
        assertEq(pool.totalCreditsWithdrawn(), 0.0022 ether);
        assertEq(address(pool).balance, 1 ether - 0.0022 ether);
    }

    function test_R4_H6_001_ReentrantReceiveAndWithdrawToBlockedDuringWithdrawal() public {
        SettlementGasPool pool = new SettlementGasPool(SAFE, VAULT, address(0), 21_000, 2 gwei, 0.02 ether, 0);
        R4ReentrantGasPoolRecipient recipient = new R4ReentrantGasPoolRecipient(pool);

        vm.deal(SPONSOR, 10 ether);
        vm.prank(SPONSOR);
        pool.contribute{value: 1 ether}(keccak256("seed"));
        vm.prank(SAFE);
        pool.unpauseCredits(keccak256("launch"));

        vm.fee(20 gwei);
        vm.txGasPrice(30 gwei);
        vm.prank(VAULT);
        pool.recordSettlementCredit(
            SettlementGasPool.CreditRequest({
                eventId: keccak256("ev-2"),
                victimAccountId: keccak256("vic-2"),
                victimNonce: 1,
                executor: EXECUTOR,
                measuredSettlementGas: 79_000
            })
        );

        vm.prank(EXECUTOR);
        uint256 withdrawn = pool.withdrawCreditTo(payable(address(recipient)));
        assertEq(withdrawn, 0.0022 ether);
        assertFalse(recipient.receiveReentryOk(), "reentrant receive() must revert");
        assertEq(
            recipient.receiveReentrySelector(),
            ReentrancyGuard.ReentrancyGuardReentrantCall.selector,
            "receive() reverts ReentrancyGuardReentrantCall"
        );
        assertFalse(recipient.withdrawToReentryOk(), "reentrant withdrawCreditTo() must revert");
        assertEq(
            recipient.withdrawToReentrySelector(),
            ReentrancyGuard.ReentrancyGuardReentrantCall.selector,
            "withdrawCreditTo() reverts ReentrancyGuardReentrantCall"
        );
        assertEq(address(recipient).balance, 0.0022 ether, "recipient retained withdrawn ETH");
        assertEq(address(pool).balance, 1 ether - 0.0022 ether, "pool balance matches exact withdrawal");
    }

    // ── R4-H6-002: StockVault Ownable2Step role-collision prevention ──────────────────────────────

    function test_R4_H6_002_StockVaultEnforcesRoleSeparationAcrossOwnable2Step() public {
        // Constructor rejects owner == keeper.
        vm.expectRevert("SV: role collision");
        new StockVault(SAFE, SAFE, 0);

        // Constructor permits keeper == address(0) (deliveries disabled).
        StockVault disabledVault = new StockVault(SAFE, address(0), 0);
        assertEq(disabledVault.keeper(), address(0));

        StockVault vault = new StockVault(SAFE, KEEPER, 0);
        address nextSafe = makeAddr("nextSafe");
        address altSigner = makeAddr("altSigner");

        vm.startPrank(SAFE);
        // Direct collisions rejected.
        vm.expectRevert("SV: role collision");
        vault.setKeeper(SAFE);
        vm.expectRevert("SV: role collision");
        vault.setKeeper(address(vault));
        vm.expectRevert("SV: role collision");
        vault.setAllocationSigner(SAFE);
        vm.expectRevert("SV: role collision");
        vault.setAllocationSigner(KEEPER);
        vm.expectRevert("SV: role collision");
        vault.setAllocationSigner(address(vault));

        // Zero and self ownership transfers rejected.
        vm.expectRevert("SV: invalid owner");
        vault.transferOwnership(address(0));
        vm.expectRevert("SV: invalid owner");
        vault.transferOwnership(address(vault));

        // Sequence 1: setAllocationSigner(X) -> transferOwnership(X) rejected.
        vault.setAllocationSigner(SIGNER);
        vm.expectRevert("SV: role collision");
        vault.transferOwnership(SIGNER);

        // Sequence 2: transferOwnership(K) where K == keeper rejected.
        vm.expectRevert("SV: role collision");
        vault.transferOwnership(KEEPER);

        // Sequence 3: transferOwnership(nextSafe) -> setAllocationSigner(nextSafe) / setKeeper(nextSafe) rejected.
        vault.transferOwnership(nextSafe);
        assertEq(vault.pendingOwner(), nextSafe);
        vm.expectRevert("SV: role collision");
        vault.setAllocationSigner(nextSafe);
        vm.expectRevert("SV: role collision");
        vault.setKeeper(nextSafe);

        // Distinct rotation and zero revocation still work while pendingOwner is set.
        vault.setAllocationSigner(altSigner);
        assertEq(vault.allocationSigner(), altSigner);
        vault.setAllocationSigner(address(0));
        assertEq(vault.allocationSigner(), address(0));
        vault.setKeeper(address(0));
        assertEq(vault.keeper(), address(0));
        vm.stopPrank();

        // Valid two-step rotation completes cleanly.
        vm.prank(nextSafe);
        vault.acceptOwnership();
        assertEq(vault.owner(), nextSafe);
        assertEq(vault.pendingOwner(), address(0));
    }

    function test_R4_H6_002_AcceptOwnershipDefenseInDepthBlocksCollidingSignerOrKeeper() public {
        address nextSafe = makeAddr("nextSafeRace");

        // Case A: allocationSigner collides with pendingOwner before acceptOwnership().
        R4StockVaultRaceHarness harnessA = new R4StockVaultRaceHarness(SAFE, KEEPER, 0);
        vm.prank(SAFE);
        harnessA.transferOwnership(nextSafe);
        harnessA.forceSetAllocationSignerForTest(nextSafe);

        vm.prank(nextSafe);
        vm.expectRevert("SV: role collision");
        harnessA.acceptOwnership();
        assertEq(harnessA.owner(), SAFE, "owner unchanged on colliding allocationSigner");

        // Case B: keeper collides with pendingOwner before acceptOwnership().
        R4StockVaultRaceHarness harnessB = new R4StockVaultRaceHarness(SAFE, KEEPER, 0);
        vm.prank(SAFE);
        harnessB.transferOwnership(nextSafe);
        harnessB.forceSetKeeperForTest(nextSafe);

        vm.prank(nextSafe);
        vm.expectRevert("SV: role collision");
        harnessB.acceptOwnership();
        assertEq(harnessB.owner(), SAFE, "owner unchanged on colliding keeper");
    }

    // ── R4-H6-003: DeployMarketV2 auto-deploys OmertaPositionDescriptorV2 & LP tokenURI works ────

    function _baseFullConfig(address safeAddr, address poolInitAddr, address permit2Addr, address create2Addr, address weth9Addr)
        private
        view
        returns (DeployMarketV2.FullDeploymentConfig memory)
    {
        return DeployMarketV2.FullDeploymentConfig({
            expectedChainId: block.chainid,
            requireSafeContract: true,
            governanceSafe: safeAddr,
            guardian: address(0x2002),
            keeper: address(0x3003),
            developerRecipient: address(0xD001),
            rwaRecipient: address(0xD002),
            communityRecipient: address(0xD003),
            permit2: permit2Addr,
            create2Factory: create2Addr,
            poolInitializer: poolInitAddr,
            weth9: weth9Addr,
            positionDescriptor: address(0),
            poolFee: 3000,
            tickSpacing: 60,
            surgeFullTicks: 100,
            epochDuration: 3600,
            marketStateRequiredLiquidity: 1 ether,
            marketStateMaxAge: 1 days,
            marketStateFullStressTicks: 1000,
            rewardsPolicy: OmertaEthRewardsV2.Policy({
                maxOmrPerCall: 50_000 ether,
                maxOmrPerDay: 250_000 ether,
                maxNativePerCall: 10 ether,
                maxNativePerDay: 50 ether,
                maxSlippageBps: 300,
                maxStressBps: 3500,
                maxMarketAge: 2 hours,
                maxDeadlineDelay: 10 minutes,
                maxHealthLease: 72 hours,
                recoveryGrace: 10 minutes
            })
        });
    }

    function test_R4_H6_003_ValidateFullConfigRejectsMissingWeth9OrEoaDescriptor() public {
        DeployMarketV2 script = new DeployMarketV2();
        R4SafeFixture safe = new R4SafeFixture();
        R4SafeFixture poolInit = new R4SafeFixture();
        address permit2 = deployPermit2();
        address create2Factory = address(0x4e59b44847b379578588920cA78FbF26c0B4956C);
        vm.etch(
            create2Factory,
            hex"7fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffe03601600081602082378035828234f58015156039578182fd5b8082525050506014600cf3"
        );

        // positionDescriptor == 0 and weth9 == 0 MUST fail validation.
        DeployMarketV2.FullDeploymentConfig memory cfg =
            _baseFullConfig(address(safe), address(poolInit), permit2, create2Factory, address(0));
        vm.expectRevert(DeployMarketV2.InvalidAddress.selector);
        script.validateFullConfig(cfg);

        // Non-zero positionDescriptor without bytecode (EOA) MUST fail validation.
        cfg.positionDescriptor = address(0x123456);
        vm.expectRevert(DeployMarketV2.InvalidAddress.selector);
        script.validateFullConfig(cfg);
    }

    function test_R4_H6_003_DeployFullAutoDeploysDescriptorAndMintedLpTokenUriWorks() public {
        DeployMarketV2 script = new DeployMarketV2();
        R4SafeFixture safe = new R4SafeFixture();
        R4SafeFixture poolInit = new R4SafeFixture();
        address permit2 = deployPermit2();
        address create2Factory = address(0x4e59b44847b379578588920cA78FbF26c0B4956C);
        vm.etch(
            create2Factory,
            hex"7fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffe03601600081602082378035828234f58015156039578182fd5b8082525050506014600cf3"
        );
        address mockWeth9 = address(0x4200000000000000000000000000000000000006);
        vm.etch(mockWeth9, hex"00");

        DeployMarketV2.FullDeploymentConfig memory cfg =
            _baseFullConfig(address(safe), address(poolInit), permit2, create2Factory, mockWeth9);
        DeployMarketV2.FullDeployment memory full = script.deployFull(cfg, address(script));

        assertTrue(full.positionDescriptor != address(0), "descriptor deployed");
        OmertaPositionManagerV2 pos = OmertaPositionManagerV2(payable(full.positionManager));
        assertEq(address(pos.tokenDescriptor()), full.positionDescriptor, "positionManager uses deployed descriptor");
        assertEq(address(OmertaPositionDescriptorV2(full.positionDescriptor).poolManager()), full.poolManager);
        assertEq(OmertaPositionDescriptorV2(full.positionDescriptor).wrappedNative(), mockWeth9);

        // Wire Safe setup batch, registering poolInit as ProtocolCustody immediately prior to sealPolicy().
        (address[] memory targets, bytes[] memory calldatas) =
            script.encodeFullSafeSetupBatch(full, permit2, cfg.guardian);
        for (uint256 i; i < targets.length - 1; ++i) {
            safe.execute(targets[i], calldatas[i]);
        }
        safe.execute(
            full.omr,
            abi.encodeCall(
                OmertaRestrictedOMRV2.setOperator,
                (address(poolInit), IOmertaRestrictedOMRV2.OperatorRole.ProtocolCustody, address(poolInit).codehash)
            )
        );
        safe.execute(targets[targets.length - 1], calldatas[targets.length - 1]);

        // Initialize the canonical pool from poolInitializer.
        PoolKey memory key = PoolKey({
            currency0: Currency.wrap(address(0)),
            currency1: Currency.wrap(full.omr),
            fee: cfg.poolFee,
            tickSpacing: cfg.tickSpacing,
            hooks: IHooks(full.hook)
        });
        poolInit.execute(full.poolManager, abi.encodeCall(IPoolManager.initialize, (key, Q96)));

        // Mint an actual LP NFT as a registered EOA and verify tokenURI() renders valid Base64 JSON metadata.
        address lp = address(0xA11CE999);
        vm.deal(lp, 10 ether);
        deal(full.omr, lp, 10_000 ether);
        vm.prank(lp, lp);
        OmertaRestrictedOMRV2(full.omr).registerWallet(lp);

        int24 lower = -600;
        int24 upper = 600;
        uint128 liq = LiquidityAmounts.getLiquidityForAmounts(
            Q96, TickMath.getSqrtPriceAtTick(lower), TickMath.getSqrtPriceAtTick(upper), 1 ether, 1_000 ether
        );
        uint256 tokenId = pos.nextTokenId();

        bytes[] memory params = new bytes[](4);
        params[0] = abi.encode(key, lower, upper, uint256(liq), uint128(1 ether), uint128(1_000 ether), lp, bytes(""));
        params[1] = abi.encode(key.currency0, uint256(ActionConstants.OPEN_DELTA), false);
        params[2] = abi.encode(key.currency1, uint256(ActionConstants.OPEN_DELTA), true);
        params[3] = abi.encode(key.currency0, lp);

        vm.startPrank(lp, lp);
        IERC20(full.omr).approve(permit2, 1_000 ether);
        IAllowanceTransfer(permit2).approve(full.omr, full.positionManager, uint160(1_000 ether), uint48(block.timestamp + 60));
        pos.modifyLiquidities{value: 1 ether}(
            abi.encode(
                abi.encodePacked(
                    uint8(Actions.MINT_POSITION), uint8(Actions.SETTLE), uint8(Actions.SETTLE), uint8(Actions.SWEEP)
                ),
                params
            ),
            block.timestamp
        );
        vm.stopPrank();

        assertEq(pos.ownerOf(tokenId), lp, "LP NFT minted");
        string memory uri = pos.tokenURI(tokenId);
        string memory expectedJson = string.concat(
            '{"name":"OMERTA Liquidity Position #',
            vm.toString(tokenId),
            '","description":"OMERTA liquidity position managed by ',
            Strings.toHexString(full.poolManager),
            '. Principal and fees are controlled by the NFT owner.","attributes":[{"trait_type":"Chain ID","value":',
            vm.toString(block.chainid),
            '},{"trait_type":"Pool Fee","value":3000},{"trait_type":"Lower Tick","value":-600},{"trait_type":"Upper Tick","value":600}]}'
        );
        assertEq(
            uri,
            string.concat("data:application/json;base64,", Base64.encode(bytes(expectedJson))),
            "LP NFT tokenURI() renders canonical Base64 metadata"
        );
    }

    // ── R4-H6-004: renounceOwnership() disabled on 5 vaults + sweep self/reentrancy guards ───────

    function test_R4_H6_004_RenounceOwnershipDisabledOnAllFiveCustodyVaults() public {
        R4DummyContract dummyRegistry = new R4DummyContract();
        R4DummyContract dummyStockVault = new R4DummyContract();
        R4DummyContract dummyPoolManager = new R4DummyContract();
        R4DummyOracle dummyOracle = new R4DummyOracle();
        R4DummyHealth dummyHealth = new R4DummyHealth();
        R4ReentrantToken token = new R4ReentrantToken();

        StockVault stockVault = new StockVault(SAFE, KEEPER, 0);
        RwaStockBuyer stockBuyer = new RwaStockBuyer(
            SAFE, KEEPER, address(dummyRegistry), address(0), address(dummyStockVault), 5 ether
        );
        KeeperGasVault gasVault = new KeeperGasVault(SAFE, 1 ether, 0.2 ether, 0.5 ether, 1 hours);
        LiquidityBuybackExecutor buyback = new LiquidityBuybackExecutor(
            SAFE,
            IPoolManager(address(dummyPoolManager)),
            PoolKey(Currency.wrap(address(0)), Currency.wrap(address(token)), 3000, 60, IHooks(address(0))),
            dummyOracle,
            dummyHealth,
            LiquidityBuybackExecutor.Stream.Desk,
            address(0xD001),
            address(0),
            LiquidityBuybackExecutor.Policy(1 ether, 2 ether, 600, 3600, 500)
        );
        VoucherClaim voucherClaim = new VoucherClaim(SAFE, SIGNER, IERC20(address(token)), IGearVault(address(0)), 1000 ether);

        // Non-owner calls still revert OwnableUnauthorizedAccount.
        vm.startPrank(STRANGER);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, STRANGER));
        stockVault.renounceOwnership();
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, STRANGER));
        stockBuyer.renounceOwnership();
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, STRANGER));
        gasVault.renounceOwnership();
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, STRANGER));
        buyback.renounceOwnership();
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, STRANGER));
        voucherClaim.renounceOwnership();
        vm.stopPrank();

        // Owner calls revert explicitly on all five custody vaults (including RwaStockBuyer deployed paused).
        vm.startPrank(SAFE);
        vm.expectRevert("SV: renounce disabled");
        stockVault.renounceOwnership();

        assertTrue(stockBuyer.paused(), "RwaStockBuyer deploys paused");
        vm.expectRevert(RwaStockBuyer.OwnershipRenunciationDisabled.selector);
        stockBuyer.renounceOwnership();

        vm.expectRevert(KeeperGasVault.OwnershipRenunciationDisabled.selector);
        gasVault.renounceOwnership();

        vm.expectRevert(LiquidityBuybackExecutor.OwnershipRenunciationDisabled.selector);
        buyback.renounceOwnership();

        vm.expectRevert("VC: renounce disabled");
        voucherClaim.renounceOwnership();
        vm.stopPrank();

        // Ownership remains intact on all five vaults.
        assertEq(stockVault.owner(), SAFE);
        assertEq(stockBuyer.owner(), SAFE);
        assertEq(gasVault.owner(), SAFE);
        assertEq(buyback.owner(), SAFE);
        assertEq(voucherClaim.owner(), SAFE);
    }

    function test_R4_H6_004_RwaStockBuyerSweepGuardsBlockSelfAndReentrancy() public {
        R4DummyContract dummyRegistry = new R4DummyContract();
        R4DummyContract dummyStockVault = new R4DummyContract();
        R4ReentrantToken token = new R4ReentrantToken();

        // Use test contract as owner so the ERC-20 transfer callback can attempt a privileged reentrant sweep.
        RwaStockBuyer buyer = new RwaStockBuyer(
            address(this), KEEPER, address(dummyRegistry), address(0), address(dummyStockVault), 5 ether
        );
        vm.deal(address(buyer), 5 ether);
        token.transfer(address(buyer), 100 ether);

        // Self-targeted ETH sweep reverts InvalidRecipient (preventing receive() Funded+EthSwept forgery).
        vm.expectRevert(RwaStockBuyer.InvalidRecipient.selector);
        buyer.sweepEth(payable(address(buyer)), 1 ether);
        assertEq(address(buyer).balance, 5 ether);

        // Self-targeted token sweep reverts InvalidRecipient.
        vm.expectRevert(RwaStockBuyer.InvalidRecipient.selector);
        buyer.sweepToken(address(token), address(buyer), 10 ether);
        assertEq(token.balanceOf(address(buyer)), 100 ether);

        // Reentrant sweepToken -> sweepToken is blocked by nonReentrant.
        address dest = makeAddr("treasuryDest");
        token.arm(address(buyer), abi.encodeCall(RwaStockBuyer.sweepToken, (address(token), dest, 10 ether)));
        // Execute via an owner proxy so the token callback can call as owner (this contract cannot impersonate itself
        // across nested call unless the token itself is owner; make token's callback call via R4SafeFixture owner).
        R4SafeFixture ownerProxy = new R4SafeFixture();
        RwaStockBuyer buyerOwnedByToken = new RwaStockBuyer(
            address(token), KEEPER, address(dummyRegistry), address(0), address(dummyStockVault), 5 ether
        );
        vm.deal(address(buyerOwnedByToken), 2 ether);
        token.transfer(address(buyerOwnedByToken), 50 ether);
        token.arm(
            address(buyerOwnedByToken),
            abi.encodeCall(RwaStockBuyer.sweepToken, (address(token), dest, 10 ether))
        );
        vm.prank(address(token));
        buyerOwnedByToken.sweepToken(address(token), dest, 10 ether);

        assertTrue(token.reentryAttempted(), "reentry callback fired");
        assertFalse(token.reentrySucceeded(), "reentrant sweepToken must fail");
        assertEq(
            token.reentrySelector(),
            ReentrancyGuard.ReentrancyGuardReentrantCall.selector,
            "sweepToken guarded by nonReentrant"
        );
        assertEq(token.balanceOf(dest), 10 ether, "only initial sweep transferred");

        // Legitimate sweeps succeed cleanly.
        buyer.sweepEth(payable(address(ownerProxy)), 2 ether);
        assertEq(address(ownerProxy).balance, 2 ether);
        assertEq(address(buyer).balance, 3 ether);
        buyer.sweepToken(address(token), dest, 25 ether);
        assertEq(token.balanceOf(dest), 35 ether);
    }

    function test_R4_H6_004_VoucherClaimSweepGuardsBlockZeroSelfAndReentrancy() public {
        R4ReentrantToken token = new R4ReentrantToken();
        VoucherClaim vc = new VoucherClaim(SAFE, SIGNER, IERC20(address(token)), IGearVault(address(0)), 1000 ether);
        token.transfer(address(vc), 100 ether);

        // Zero and self recipients revert.
        vm.startPrank(SAFE);
        vm.expectRevert("VC: zero recipient");
        vc.sweep(address(0), 10 ether);

        vm.expectRevert("VC: self recipient");
        vc.sweep(address(vc), 10 ether);
        assertEq(token.balanceOf(address(vc)), 100 ether);

        // Legitimate sweep succeeds.
        address dest = makeAddr("safeDest");
        vc.sweep(dest, 25 ether);
        assertEq(token.balanceOf(dest), 25 ether);
        assertEq(token.balanceOf(address(vc)), 75 ether);
        vm.stopPrank();

        // Reentrant sweep -> sweep is blocked by nonReentrant.
        VoucherClaim vcOwnedByToken =
            new VoucherClaim(address(token), SIGNER, IERC20(address(token)), IGearVault(address(0)), 1000 ether);
        token.transfer(address(vcOwnedByToken), 50 ether);
        token.arm(address(vcOwnedByToken), abi.encodeCall(VoucherClaim.sweep, (dest, 10 ether)));
        vm.prank(address(token));
        vcOwnedByToken.sweep(dest, 10 ether);

        assertTrue(token.reentryAttempted(), "reentry callback fired");
        assertFalse(token.reentrySucceeded(), "reentrant sweep must fail");
        assertEq(
            token.reentrySelector(),
            ReentrancyGuard.ReentrancyGuardReentrantCall.selector,
            "VoucherClaim.sweep guarded by nonReentrant"
        );
        assertEq(token.balanceOf(dest), 35 ether, "only single sweep succeeded");
    }
}
