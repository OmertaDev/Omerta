// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;
import {Test} from "forge-std/Test.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IPoolManager} from "v4-core/interfaces/IPoolManager.sol";
import {IHooks} from "v4-core/interfaces/IHooks.sol";
import {Hooks} from "v4-core/libraries/Hooks.sol";
import {StateLibrary} from "v4-core/libraries/StateLibrary.sol";
import {PoolIdLibrary} from "v4-core/types/PoolId.sol";
import {PoolKey} from "v4-core/types/PoolKey.sol";
import {PoolDonateTest} from "v4-core/test/PoolDonateTest.sol";
import {PositionManager} from "../../lib/v4-periphery/src/PositionManager.sol";
import {IPositionDescriptor} from "../../lib/v4-periphery/src/interfaces/IPositionDescriptor.sol";
import {IWETH9} from "../../lib/v4-periphery/src/interfaces/external/IWETH9.sol";
import {IAllowanceTransfer} from "permit2/src/interfaces/IAllowanceTransfer.sol";
import {DeployPermit2} from "permit2/test/utils/DeployPermit2.sol";
import {GenesisPlayerSale} from "../../src/GenesisPlayerSale.sol";
import {OmertaHookV2} from "../../src/market-v2/OmertaHookV2.sol";
import {OmertaGenesisCoordinatorV2, IGenesisGatedAuction} from "../../src/market-v2/OmertaGenesisCoordinatorV2.sol";

contract GenesisCoordinatorToken is ERC20 {
    address public immutable genesisTreasury;

    constructor() ERC20("OMR", "OMR") {
        genesisTreasury = msg.sender;
    }

    function policySealed() external pure returns (bool) {
        return true;
    }

    function isRecipient(address) external pure returns (bool) {
        return true;
    }

    function mint(address who, uint256 amount) external {
        _mint(who, amount);
    }
}

contract CoordinatorAuctionFixture is IGenesisGatedAuction {
    address public immutable launchGate;
    address public immutable token;
    bool public claimsReady;
    bool public swept;

    constructor(address gate, address token_) {
        launchGate = gate;
        token = token_;
    }

    function fundsRecipient() external view returns (address) {
        return launchGate;
    }

    function currency() external pure returns (address) {
        return address(0);
    }
    function checkpoint() external {}

    function startBlock() external pure returns (uint64) {
        return 101;
    }

    function blockNumberish() external view returns (uint256) {
        return block.number;
    }

    function totalSupply() external pure returns (uint128) {
        return 10 ether;
    }

    function floorPrice() external pure returns (uint256) {
        return uint256(1) << 96;
    }

    function MAX_BID_PRICE() external pure returns (uint256) {
        return uint256(2) << 96;
    }

    function requiredCurrencyRaised() external pure returns (uint256) {
        return 1 ether;
    }

    function lbpInitializationParams() external pure returns (uint256, uint256, uint256) {
        return (uint256(1) << 96, 10 ether, 10 ether);
    }

    function setClaimsReady() external {
        claimsReady = true;
    }

    function sweepCurrency() external {
        require(msg.sender == launchGate && !swept);
        swept = true;
        (bool ok,) = launchGate.call{value: 10 ether}("");
        require(ok);
    }
}

contract GenesisLiquidityFeeReentrantOwner {
    OmertaGenesisCoordinatorV2 private coordinator;
    PositionManager private positions;
    uint256 public callbacks;
    bool public collectedAgain;
    bool public releasedEarly;
    bool public transferredNft;

    function configure(OmertaGenesisCoordinatorV2 coordinator_, PositionManager positions_) external {
        coordinator = coordinator_;
        positions = positions_;
    }

    receive() external payable {
        ++callbacks;
        (collectedAgain,) = address(coordinator).call(abi.encodeCall(coordinator.collectLiquidityFees, ()));
        (releasedEarly,) = address(coordinator).call(abi.encodeCall(coordinator.releaseLiquidity, ()));
        (transferredNft,) = address(positions).call(abi.encodeWithSignature(
            "transferFrom(address,address,uint256)", address(coordinator), address(this), uint256(1)
        ));
    }
}

contract GenesisCoordinatorV2Test is Test, DeployPermit2 {
    using PoolIdLibrary for PoolKey;
    using StateLibrary for IPoolManager;
    IPoolManager manager;
    PositionManager positions;
    GenesisCoordinatorToken token;
    OmertaGenesisCoordinatorV2 coordinator;
    GenesisPlayerSale sale;
    CoordinatorAuctionFixture auction;
    address alice = address(0xAAA);

    function setUp() public {
        vm.warp(3600);
        vm.roll(100);
        vm.deal(alice, 20 ether);
        manager = IPoolManager(deployCode("PoolManager.sol:PoolManager", abi.encode(address(this))));
        token = new GenesisCoordinatorToken();
        IAllowanceTransfer permit = IAllowanceTransfer(deployPermit2());
        positions = new PositionManager(manager, permit, 100_000, IPositionDescriptor(address(0)), IWETH9(address(0)));
        uint160 flags = uint160(
            Hooks.BEFORE_INITIALIZE_FLAG | Hooks.AFTER_INITIALIZE_FLAG | Hooks.AFTER_ADD_LIQUIDITY_FLAG
                | Hooks.AFTER_REMOVE_LIQUIDITY_FLAG | Hooks.BEFORE_SWAP_FLAG | Hooks.AFTER_SWAP_FLAG
                | Hooks.AFTER_SWAP_RETURNS_DELTA_FLAG
        );
        address hookAddress = address(uint160((uint256(0xCAFE) << 144) | flags));
        coordinator = new OmertaGenesisCoordinatorV2(
            manager,
            positions,
            permit,
            token,
            IHooks(hookAddress),
            3000,
            60,
            20 ether,
            address(0xBEEF),
            address(0x11),
            address(0x12),
            address(0x13)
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
                OmertaHookV2.OpeningConfig(200, 50, 10 ether),
                uint24(100),
                uint32(60)
            , recipients[2]),
            hookAddress
        );
        auction = new CoordinatorAuctionFixture(address(coordinator), address(token));
        vm.deal(address(auction), 10 ether);
        address salePredicted = vm.computeCreateAddress(address(this), vm.getNonce(address(this)));
        bytes32 root = keccak256(bytes.concat(keccak256(abi.encode(block.chainid, salePredicted, alice, uint8(2)))));
        sale = new GenesisPlayerSale(
            token, coordinator, root, 10 ether, block.timestamp + 1 days, block.timestamp + 10 days, address(0x11)
        );
        token.mint(address(sale), 10 ether);
        token.mint(address(coordinator), 20 ether);
        coordinator.bind(auction, sale);
        coordinator.checkpointAuction();
        sale.open();
    }

    function _buyAndSettle() private {
        vm.prank(alice);
        sale.contribute{value: 1 ether}(2, new bytes32[](0));
        vm.warp(sale.closesAt());
        sale.settle(alice);
    }

    function testRealPositionCombinesBothLegsAndClaimsWaitForCliff() public {
        _buyAndSettle();
        coordinator.migrate();
        assertTrue(coordinator.playerMigrationSucceeded());
        assertFalse(coordinator.playerClaimsOpen());
        assertEq(positions.ownerOf(1), address(coordinator));
        assertGt(positions.getPositionLiquidity(1), 0);
        assertGt(address(manager).balance, 4 ether);
        auction.setClaimsReady();
        vm.expectRevert(OmertaGenesisCoordinatorV2.WrongPhase.selector);
        coordinator.releaseLiquidity();
        vm.warp(coordinator.liquidityUnlockTimestamp());
        coordinator.releaseLiquidity();
        assertEq(positions.ownerOf(1), address(0xBEEF));
        vm.prank(alice);
        sale.claim();
        assertEq(token.balanceOf(alice), 1 ether);
        vm.expectRevert();
        coordinator.migrate();
    }

    function testNoEarlyMigration() public {
        vm.expectRevert();
        coordinator.migrate();
        assertFalse(auction.swept());
    }

    function testNoFeeCollectionBeforeSuccessfulMigration() public {
        assertEq(coordinator.migrationTimestamp(), 0);
        assertEq(coordinator.liquidityUnlockTimestamp(), 0);
        vm.expectRevert(OmertaGenesisCoordinatorV2.WrongPhase.selector);
        coordinator.collectLiquidityFees();
    }

    function testFeeCollectionRetainsPrincipalAndResistsOwnerReentryBeforeClaimCliff() public {
        _buyAndSettle();
        coordinator.migrate();
        uint128 principal = positions.getPositionLiquidity(1);
        uint256 migratedAt = coordinator.migrationTimestamp();
        uint256 residual = address(coordinator).balance;
        PoolDonateTest donor = new PoolDonateTest(manager);
        vm.deal(address(this), 1 ether);
        token.mint(address(this), 1 ether);
        token.approve(address(donor), 1 ether);
        donor.donate{value: 0.1 ether}(coordinator.poolKey(), 0.1 ether, 1 ether, bytes(""));
        GenesisLiquidityFeeReentrantOwner implementation = new GenesisLiquidityFeeReentrantOwner();
        vm.etch(address(0xBEEF), address(implementation).code);
        GenesisLiquidityFeeReentrantOwner owner = GenesisLiquidityFeeReentrantOwner(payable(address(0xBEEF)));
        owner.configure(coordinator, positions);
        assertFalse(auction.claimsReady());
        vm.prank(alice);
        coordinator.collectLiquidityFees();
        assertGt(address(owner).balance, 0);
        assertGt(token.balanceOf(address(owner)), 0);
        assertEq(owner.callbacks(), 1);
        assertFalse(owner.collectedAgain());
        assertFalse(owner.releasedEarly());
        assertFalse(owner.transferredNft());
        assertEq(positions.ownerOf(1), address(coordinator));
        assertEq(positions.getPositionLiquidity(1), principal);
        assertEq(positions.getApproved(1), address(0));
        assertEq(coordinator.migrationTimestamp(), migratedAt);
        assertEq(coordinator.liquidityUnlockTimestamp(), migratedAt + 90 days);
        assertEq(address(coordinator).balance, residual);
        uint256 paid = address(owner).balance;
        coordinator.collectLiquidityFees();
        assertEq(address(owner).balance, paid, "a repeat fee poke cannot extract principal");
        assertEq(positions.getPositionLiquidity(1), principal);
    }

    function testFeeCollectionRejectsManagerRuntimeAndChainDrift() public {
        _buyAndSettle();
        coordinator.migrate();
        uint256 chain = block.chainid;
        vm.chainId(chain + 1);
        vm.expectRevert(OmertaGenesisCoordinatorV2.WrongPhase.selector);
        coordinator.collectLiquidityFees();
        vm.chainId(chain);
        bytes memory code = address(manager).code;
        vm.etch(address(manager), hex"00");
        vm.expectRevert(OmertaGenesisCoordinatorV2.WrongPhase.selector);
        coordinator.collectLiquidityFees();
        vm.etch(address(manager), code);
        assertEq(positions.ownerOf(1), address(coordinator));
    }

    function testInsufficientMatchingInventoryRollsBackAllLegs() public {
        _buyAndSettle();
        vm.prank(address(coordinator));
        token.transfer(address(this), 20 ether);
        vm.expectRevert();
        coordinator.migrate();
        assertFalse(sale.released());
        assertFalse(auction.swept());
        assertEq(address(sale).balance, 1 ether);
        (uint160 sqrtPrice,,,) = manager.getSlot0(coordinator.poolKey().toId());
        assertEq(sqrtPrice, 0);
        assertEq(coordinator.migrationTimestamp(), 0);
        assertEq(coordinator.liquidityUnlockTimestamp(), 0);
    }

    function testCancelledPlayersRefundAndPublicSaleStillMigrates() public {
        vm.prank(alice);
        sale.contribute{value: 1 ether}(2, new bytes32[](0));
        vm.warp(sale.migrationDeadline());
        sale.cancel();
        coordinator.migratePublicAfterCancellation();
        assertTrue(coordinator.playerMigrationSucceeded());
        assertFalse(sale.released());
        assertEq(coordinator.migrationTimestamp(), block.timestamp);
        assertEq(coordinator.liquidityUnlockTimestamp(), block.timestamp + 90 days);
        vm.prank(alice);
        sale.refund();
        assertEq(alice.balance, 20 ether);
    }

    function testCannotRebindOrSpoofPlayerCallback() public {
        vm.expectRevert();
        coordinator.bind(auction, sale);
        vm.expectRevert();
        coordinator.finalizePlayerProceeds();
    }

    function testConstructorRejectsCoordinatorAsLiquidityOwnerOrResidualRecipient() public {
        IAllowanceTransfer permit = coordinator.permit2();
        IHooks hook = coordinator.poolKey().hooks;
        for (uint256 role; role < 4; ++role) {
            address[4] memory recipients = [address(0xBEEF), address(0x11), address(0x12), address(0x13)];
            recipients[role] = vm.computeCreateAddress(address(this), vm.getNonce(address(this)));
            vm.expectRevert(OmertaGenesisCoordinatorV2.BadConfiguration.selector);
            new OmertaGenesisCoordinatorV2(
                manager,
                positions,
                permit,
                token,
                hook,
                3000,
                60,
                20 ether,
                recipients[0],
                recipients[1],
                recipients[2],
                recipients[3]
            );
        }
    }

    function testBindingRejectsWrongHookPoolBeforeBidding() public {
        IHooks hook = coordinator.poolKey().hooks;
        OmertaGenesisCoordinatorV2 other = new OmertaGenesisCoordinatorV2(
            manager,
            positions,
            coordinator.permit2(),
            token,
            hook,
            3000,
            60,
            20 ether,
            address(0xBEEF),
            address(0x11),
            address(0x12),
            address(0x13)
        );
        address[5] memory recipients = [address(0x11), address(0x12), address(0x13), address(0x14), address(0x15)];
        deployCodeTo(
            "OmertaHookV2.sol:OmertaHookV2",
            abi.encode(
                manager,
                address(token),
                address(other),
                uint24(500),
                int24(10),
                recipients,
                OmertaHookV2.OpeningConfig(200, 50, 10 ether),
                uint24(100),
                uint32(60)
            , recipients[2]),
            address(hook)
        );
        CoordinatorAuctionFixture otherAuction = new CoordinatorAuctionFixture(address(other), address(token));
        GenesisPlayerSale otherSale = new GenesisPlayerSale(
            token,
            other,
            bytes32(uint256(1)),
            10 ether,
            block.timestamp + 1 days,
            block.timestamp + 10 days,
            address(0x11)
        );
        vm.expectRevert(OmertaGenesisCoordinatorV2.BadConfiguration.selector);
        other.bind(otherAuction, otherSale);
    }

    function testFuzzBothLegsFundLiquidityAndResiduals(uint96 amount_) public {
        uint256 amount = bound(uint256(amount_), 1, 1 ether);
        vm.prank(alice);
        sale.contribute{value: amount}(2, new bytes32[](0));
        vm.warp(sale.closesAt());
        sale.settle(alice);
        coordinator.migrate();
        uint256 total = 10 ether + amount;
        uint256 budget = total * 5000 / 10_000;
        assertGe(address(manager).balance, budget * 9900 / 10_000);
        assertLe(address(manager).balance, budget);
        uint256 credit = coordinator.residualCredit(address(0x11)) + coordinator.residualCredit(address(0x12))
            + coordinator.residualCredit(address(0x13));
        assertEq(credit + address(manager).balance, total);
        assertEq(address(coordinator).balance, credit);
        assertEq(address(sale).balance, 0);
    }

    function testTreasuryRecoversForcedEthSurplusWithoutTouchingCredit() public {
        _buyAndSettle();
        coordinator.migrate();
        uint256 credit = coordinator.totalOutstandingCredit();
        assertEq(address(coordinator).balance, credit);
        vm.deal(address(coordinator), credit + 2 ether);
        uint256 treasuryBefore = address(0x11).balance;
        vm.prank(alice);
        vm.expectRevert(OmertaGenesisCoordinatorV2.WrongPhase.selector);
        coordinator.recoverEthSurplus();
        vm.prank(address(0x11));
        coordinator.recoverEthSurplus();
        assertEq(address(0x11).balance, treasuryBefore + 2 ether);
        assertEq(address(coordinator).balance, credit);
        assertEq(coordinator.totalOutstandingCredit(), credit);
    }
}
