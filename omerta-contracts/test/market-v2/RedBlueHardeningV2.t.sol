// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {Test} from "forge-std/Test.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import {IERC721} from "@openzeppelin/contracts/token/ERC721/IERC721.sol";
import {IERC165} from "@openzeppelin/contracts/utils/introspection/IERC165.sol";
import {IPoolManager} from "v4-core/interfaces/IPoolManager.sol";
import {IHooks} from "v4-core/interfaces/IHooks.sol";
import {Hooks} from "v4-core/libraries/Hooks.sol";
import {Currency} from "v4-core/types/Currency.sol";
import {PoolKey} from "v4-core/types/PoolKey.sol";
import {PoolIdLibrary} from "v4-core/types/PoolId.sol";
import {BalanceDelta} from "v4-core/types/BalanceDelta.sol";
import {ModifyLiquidityParams, SwapParams} from "v4-core/types/PoolOperation.sol";
import {StateLibrary} from "v4-core/libraries/StateLibrary.sol";
import {TickMath} from "v4-core/libraries/TickMath.sol";
import {PoolModifyLiquidityTest} from "v4-core/test/PoolModifyLiquidityTest.sol";
import {BaseTestHooks} from "v4-core/test/BaseTestHooks.sol";
import {IAllowanceTransfer} from "permit2/src/interfaces/IAllowanceTransfer.sol";
import {DeployPermit2} from "permit2/test/utils/DeployPermit2.sol";
import {IPositionDescriptor} from "../../lib/v4-periphery/src/interfaces/IPositionDescriptor.sol";
import {IWETH9} from "../../lib/v4-periphery/src/interfaces/external/IWETH9.sol";
import {Actions} from "../../lib/v4-periphery/src/libraries/Actions.sol";
import {LiquidityAmounts} from "../../lib/v4-periphery/src/libraries/LiquidityAmounts.sol";
import {IOmertaRestrictedOMRV2} from "../../src/market-v2/IOmertaRestrictedOMRV2.sol";
import {IOmertaMarketStateV2} from "../../src/market-v2/IOmertaMarketStateV2.sol";
import {OmertaRestrictedOMRV2} from "../../src/market-v2/OmertaRestrictedOMRV2.sol";
import {OmertaHookV2} from "../../src/market-v2/OmertaHookV2.sol";
import {OmertaSwapRouterV2} from "../../src/market-v2/OmertaSwapRouterV2.sol";
import {OmertaPositionManagerV2} from "../../src/market-v2/OmertaPositionManagerV2.sol";
import {OmertaMarketStateV2} from "../../src/market-v2/OmertaMarketStateV2.sol";
import {OmertaEthStakingV2} from "../../src/market-v2/OmertaEthStakingV2.sol";
import {OmertaEthRewardsV2} from "../../src/market-v2/OmertaEthRewardsV2.sol";
import {OmertaCreate1AnchorV2} from "../../src/market-v2/OmertaCreate1AnchorV2.sol";
import {OmertaCommitmentVaultV2, ICommitmentPositionManagerV2} from "../../src/market-v2/OmertaCommitmentVaultV2.sol";
import {OmertaTurfV2} from "../../src/market-v2/OmertaTurfV2.sol";
import {OmertaGameSettlementV2} from "../../src/market-v2/OmertaGameSettlementV2.sol";
import {OmertaTurfLiquidityControllerV2} from "../../src/market-v2/OmertaTurfLiquidityControllerV2.sol";
import {OmertaFamilyDistributorV2, IFamilyRegistryV2} from "../../src/market-v2/OmertaFamilyDistributorV2.sol";
import {OmertaStabilityControllerV2} from "../../src/market-v2/OmertaStabilityControllerV2.sol";
import {OmertaGameCustodyV2, IGameCustodyTokenV2, IGameCustodyGenesisV2} from "../../src/market-v2/OmertaGameCustodyV2.sol";
import {OmertaStreetDeedAccountV2} from "../../src/market-v2/OmertaStreetDeedAccountV2.sol";
import {OmertaStreetDeedSettlementV2} from "../../src/market-v2/OmertaStreetDeedSettlementV2.sol";
import {OmertaWorkEscrowV2} from "../../src/market-v2/OmertaWorkEscrowV2.sol";
import {StreetDeed} from "../../src/StreetDeed.sol";
import {StockVault} from "../../src/StockVault.sol";
import {ERC6551Registry} from "../vendor/ERC6551Registry.sol";
import {RestrictedSeedCustodyV2} from "../helpers/RestrictedSeedCustodyV2.sol";
import {DeployWave1Mainnet} from "../../script/DeployWave1Mainnet.s.sol";
import {GenesisLaunchTreasuryFixture} from "./PlayerGenesisProductionStackV2.t.sol";

/// @dev Helper token supporting multicall(bytes[]), ERC-1363, ERC-6909, ERC-777, and sneaky out-of-band allowance.
contract AdversarialMultiStandardToken is ERC20 {
    mapping(address => mapping(address => mapping(uint256 => uint256))) public erc6909Allow;
    mapping(address => mapping(address => bool)) public erc6909Op;
    mapping(address => mapping(address => bool)) public erc777Op;

    constructor() ERC20("AdvToken", "ADV") {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function multicall(bytes[] calldata data) external returns (bytes[] memory results) {
        results = new bytes[](data.length);
        for (uint256 i; i < data.length; ++i) {
            (bool ok, bytes memory ret) = address(this).delegatecall(data[i]);
            require(ok, "multicall failed");
            results[i] = ret;
        }
    }

    function approveAndCall(address spender, uint256 value) external returns (bool) {
        _approve(msg.sender, spender, value);
        return true;
    }

    function approve(address spender, uint256 id, uint256 amount) external returns (bool) {
        erc6909Allow[msg.sender][spender][id] = amount;
        return true;
    }

    function allowance(address owner_, address spender, uint256 id) external view returns (uint256) {
        return erc6909Allow[owner_][spender][id];
    }

    function setOperator(address operator, bool approved) external returns (bool) {
        erc6909Op[msg.sender][operator] = approved;
        return true;
    }

    function isOperator(address owner_, address operator) external view returns (bool) {
        return erc6909Op[owner_][operator];
    }

    function authorizeOperator(address operator) external {
        erc777Op[msg.sender][operator] = true;
    }

    function revokeOperator(address operator) external {
        erc777Op[msg.sender][operator] = false;
    }

    function isOperatorFor(address operator, address holder) external view returns (bool) {
        return erc777Op[holder][operator];
    }

    /// @dev Deliberately non-standard function selector to verify SettlementV2 live allowance backstop.
    function secretGrantAllowance(address spender, uint256 amount) external {
        _approve(msg.sender, spender, amount);
    }

    /// @dev Classic Solidity 0.4.x style short-calldata acceptor.
    fallback() external {}
}

/// @dev Hybrid ERC-404 fixture: claims ERC-721 via ERC-165 AND maintains ERC-20 allowances.
contract HybridErc404Fixture is ERC20, IERC165 {
    constructor() ERC20("Hybrid404", "H404") {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function supportsInterface(bytes4 interfaceId) external pure override returns (bool) {
        return interfaceId == type(IERC165).interfaceId || interfaceId == type(IERC721).interfaceId;
    }

    function ownerOf(uint256) external pure returns (address) {
        revert("not an nft id");
    }

    function getApproved(uint256) external pure returns (address) {
        revert("nonexistent token");
    }
}

/// @dev Simulates a legacy Solidity 0.4.x token that zero-pads and accepts short approve() calldata.
contract ShortCalldataAcceptor {
    fallback() external {}
}

/// @dev Non-ERC165 ERC-721 fixture with tokenId 0.
contract LegacyNonErc165Nft {
    mapping(uint256 => address) public ownerOf;
    mapping(uint256 => address) public getApproved;

    function mint(address to, uint256 id) external {
        ownerOf[id] = to;
    }

    function approve(address to, uint256 id) external {
        require(ownerOf[id] == msg.sender, "not owner");
        getApproved[id] = to;
    }
}

contract NegativeDeltaEvilHook is BaseTestHooks {
    IPoolManager public immutable poolManager;

    constructor(IPoolManager pm_) {
        poolManager = pm_;
    }

    function afterSwap(address, PoolKey calldata, SwapParams calldata, BalanceDelta, bytes calldata)
        external
        view
        override
        returns (bytes4, int128)
    {
        require(msg.sender == address(poolManager));
        return (IHooks.afterSwap.selector, -1);
    }
}

contract RedBlueSmartWalletFixture {
    function buy(OmertaSwapRouterV2 router, PoolKey calldata key, uint64 deadline) external payable {
        router.swap{value: msg.value}(
            key, SwapParams(true, -int256(msg.value), TickMath.MIN_SQRT_PRICE + 1), 1, msg.value, deadline
        );
    }

    function sell(OmertaSwapRouterV2 router, IERC20 omr, PoolKey calldata key, uint256 amount, uint64 deadline)
        external
    {
        omr.approve(address(router), amount);
        router.swap(key, SwapParams(false, -int256(amount), TickMath.MAX_SQRT_PRICE - 1), 1, amount, deadline);
    }

    receive() external payable {}
}

contract RedBlueMarketStateStub is IOmertaMarketStateV2 {
    Snapshot private _s;

    function set(Snapshot memory s_) external {
        _s = s_;
    }

    function snapshot() external view returns (Snapshot memory) {
        return _s;
    }
}

interface IRedBlueRevenueManager {
    function totalOwed(Currency currency) external view returns (uint256);
    function owed(Currency currency, uint8 bucket) external view returns (uint256);
}

/// @notice Full Red/Blue Team adversarial regression & invariant proofs covering all Critical/High/Medium findings.
contract RedBlueHardeningV2Test is Test, DeployPermit2 {
    using StateLibrary for IPoolManager;
    using PoolIdLibrary for PoolKey;

    uint160 private constant Q96 = 79228162514264337593543950336;
    uint256 private constant ROBINHOOD_CHAIN_ID = 4663;
    address private constant ROBINHOOD_USDG = 0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168;
    address private constant ROBINHOOD_WETH9 = 0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73;
    address private constant CANONICAL_CREATE2 = 0x4e59b44847b379578588920cA78FbF26c0B4956C;
    address private constant CANONICAL_PERMIT2 = 0x000000000022D473030F116dDEE9F6B43aC78BA3;
    address private constant CANONICAL_ERC6551 = 0x000000006551c19487814612e58FE06813775758;

    address private constant ALICE = address(0xA11CE);
    address private constant BOB = address(0xB0B);
    address private constant GUARDIAN = address(0x60A2D);
    address private constant KEEPER = address(0xFEE1);
    address private constant ADJUDICATOR = address(0xAD10);
    uint256 private constant SIGNER_PK = 0x5169E2;
    uint256 private constant SELLER_PK = 0x5E11E2;
    uint256 private constant LEADER_PK = 0x1EADE2;

    OmertaRestrictedOMRV2 private omr;
    IPoolManager private manager;
    IAllowanceTransfer private permit2;
    OmertaPositionManagerV2 private positions;
    OmertaSwapRouterV2 private router;
    OmertaHookV2 private hook;
    OmertaMarketStateV2 private marketState;
    OmertaEthStakingV2 private staking;
    OmertaEthRewardsV2 private rewards;
    RestrictedSeedCustodyV2 private seeder;
    PoolModifyLiquidityTest private lpRouter;
    PoolKey private key;
    Currency private eth = Currency.wrap(address(0));
    address[4] private recipients = [address(0xD1), address(0xD2), address(0xD3), address(0xD4)];

    function setUp() public {
        vm.warp(1_800_000_000);
        vm.roll(100);
        vm.deal(address(this), 1_000_000 ether);
        vm.deal(ALICE, 1_000 ether);
        vm.deal(BOB, 1_000 ether);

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
        lpRouter = new PoolModifyLiquidityTest(manager);
        staking = new OmertaEthStakingV2(omr, address(this));
        seeder = new RestrictedSeedCustodyV2(IERC20(address(omr)));

        uint160 flags = uint160(
            Hooks.BEFORE_INITIALIZE_FLAG | Hooks.AFTER_INITIALIZE_FLAG | Hooks.AFTER_ADD_LIQUIDITY_FLAG
                | Hooks.AFTER_REMOVE_LIQUIDITY_FLAG | Hooks.BEFORE_SWAP_FLAG | Hooks.AFTER_SWAP_FLAG
                | Hooks.AFTER_SWAP_RETURNS_DELTA_FLAG
        );
        address hookAddr = address(uint160((uint256(0x9B01) << 144) | flags));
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
        key = hook.poolKey();
        marketState = new OmertaMarketStateV2(hook, 1 ether, 1 days, 1000);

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
        rewards = OmertaEthRewardsV2(payable(anchor.deploy(rewardsInit)));
        rewards.setGuardian(GUARDIAN);
        staking.setDistributor(address(rewards), address(rewards).codehash);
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
        omr.setContractHolder(address(rewards), address(rewards).codehash);

        // Protect immutable core rails from Guardian freeze before sealing.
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

        _seedUser(ALICE, 20_000 ether);
        _seedUser(BOB, 10_000 ether);
    }

    function _seedUser(address who, uint256 amt) private {
        vm.prank(who, who);
        omr.registerWallet(who);
        seeder.distribute(address(this), who, amt);
        vm.startPrank(who, who);
        omr.approve(address(router), type(uint256).max);
        omr.approve(address(permit2), type(uint256).max);
        omr.approve(address(staking), type(uint256).max);
        permit2.approve(address(omr), address(positions), type(uint160).max, type(uint48).max);
        vm.stopPrank();
    }

    function _admitPostSeal(address op, IOmertaRestrictedOMRV2.OperatorRole role) private {
        omr.proposeOperator(op, role, op.codehash);
        vm.warp(block.timestamp + 7 days);
        omr.executeOperatorProposal(op);
    }

    function _mintLp(address who, int24 lo, int24 hi, uint256 ethMax, uint256 omrMax)
        private
        returns (uint256 tokenId)
    {
        (uint160 sqrtPrice,,,) = manager.getSlot0(key.toId());
        uint128 liq = LiquidityAmounts.getLiquidityForAmounts(
            sqrtPrice, TickMath.getSqrtPriceAtTick(lo), TickMath.getSqrtPriceAtTick(hi), ethMax, omrMax
        );
        tokenId = positions.nextTokenId();
        bytes[] memory params = new bytes[](3);
        params[0] = abi.encode(key, lo, hi, uint256(liq), uint128(ethMax), uint128(omrMax), who, bytes(""));
        params[1] = abi.encode(key.currency0, key.currency1);
        params[2] = abi.encode(key.currency0, who);
        vm.prank(who, who);
        positions.modifyLiquidities{value: ethMax}(
            abi.encode(
                abi.encodePacked(uint8(Actions.MINT_POSITION), uint8(Actions.SETTLE_PAIR), uint8(Actions.SWEEP)), params
            ),
            block.timestamp
        );
    }

    // ── CRIT-1: archiveMultiSlabLane must finalize expired siege and never strand escrowed ETH/OMR ──
    function test_CRIT1_archiveMultiSlabLaneFinalizesExpiredSiegeAndPreservesEscrow() public {
        OmertaGameSettlementV2 settlement = new OmertaGameSettlementV2(address(this), ADJUDICATOR);
        OmertaTurfV2 turfRegistry =
            new OmertaTurfV2(address(this), IERC20(address(omr)), address(settlement), marketState, 60, 1 days);
        settlement.bindRegistry(turfRegistry);
        OmertaTurfLiquidityControllerV2 controller =
            new OmertaTurfLiquidityControllerV2(address(this), KEEPER, manager, key, turfRegistry);
        turfRegistry.bindMultiSlabController(address(controller));

        _admitPostSeal(address(controller), IOmertaRestrictedOMRV2.OperatorRole.ProtocolCustody);
        _admitPostSeal(address(turfRegistry), IOmertaRestrictedOMRV2.OperatorRole.ProtocolCustody);

        vm.prank(ADJUDICATOR);
        settlement.setFamilyTreasury(1, ALICE, 0);
        vm.prank(ADJUDICATOR);
        settlement.setFamilyTreasury(2, BOB, 0);

        uint64 start = uint64(block.timestamp + 100);
        uint64 end = start + 14 days;
        uint64 seasonId = turfRegistry.createSeason(start, end);
        OmertaTurfV2.Split memory owner1 = OmertaTurfV2.Split([uint64(1), 0, 0, 0], [uint16(10_000), 0, 0, 0], 1);
        OmertaTurfV2.Split memory attacker2 = OmertaTurfV2.Split([uint64(2), 0, 0, 0], [uint16(10_000), 0, 0, 0], 1);
        uint32 slab0 = turfRegistry.createTurf(seasonId, -600, 600, owner1);
        turfRegistry.bindMultiSlabLane(seasonId, slab0);
        settlement.registerMultiSlabLane(seasonId, slab0);

        omr.approve(address(controller), type(uint256).max);
        controller.fund{value: 50 ether}(50 ether);

        // Advance into season, deploy slab, generate valid market epoch, start siege.
        vm.warp(start + 10);
        vm.prank(KEEPER);
        controller.deploySlab(seasonId, slab0, 50e18, 50 ether, 50 ether);

        vm.warp(block.timestamp + 3700);
        hook.checkpoint();
        marketState.refresh();
        uint64 ep = marketState.snapshot().epoch;

        vm.prank(ADJUDICATOR);
        settlement.startSiege(seasonId, slab0, attacker2, 1 days, 6000, 1, ep, bytes32("siege-1"));

        // Accrue LP fees during active siege and checkpoint them into siege escrow.
        vm.prank(ALICE, ALICE);
        router.swap{value: 20 ether}(key, SwapParams(true, -20 ether, Q96 / 2), 1, 20 ether, uint64(block.timestamp));
        vm.prank(ALICE, ALICE);
        router.swap(key, SwapParams(false, -20 ether, Q96 * 2), 1, 20 ether, uint64(block.timestamp));
        controller.checkpointSlab(seasonId, slab0);

        OmertaTurfV2.Siege memory sBefore = turfRegistry.siege(seasonId, slab0);
        assertTrue(sBefore.nativeEscrow > 0 || sBefore.omrEscrow > 0, "siege escrow funded");

        // Warp past season end with ZERO additional pending LP fees (the exact CRIT-1 trigger!).
        vm.warp(end + 1);
        vm.prank(address(0xBAD));
        settlement.archiveMultiSlabLane(0);

        // Siege MUST have finalized atomically and credited 100% of escrowed fees to defender ALICE!
        OmertaTurfV2.Siege memory sAfter = turfRegistry.siege(seasonId, slab0);
        assertEq(sAfter.expiresAt, 0, "expired siege finalized on archive");
        (uint256 aliceEth, uint256 aliceOmr) = turfRegistry.credits(ALICE);
        assertEq(aliceEth, sBefore.nativeEscrow, "100% escrowed ETH released to defender");
        assertEq(aliceOmr, sBefore.omrEscrow, "100% escrowed OMR released to defender");
    }

    // ── CRIT-2: CommitmentVault.withdraw cannot forward LP NFT to a third party ──
    function test_CRIT2_commitmentVaultWithdrawCannotForwardLpNftToThirdParty() public {
        RedBlueMarketStateStub stubState = new RedBlueMarketStateStub();
        (, int24 currentTick,,) = manager.getSlot0(key.toId());
        stubState.set(
            IOmertaMarketStateV2.Snapshot(1, uint64(block.timestamp), currentTick, 0, 100 ether, 1 ether, 0, 0, true)
        );
        OmertaCommitmentVaultV2 vault = new OmertaCommitmentVaultV2(
            address(this), ICommitmentPositionManagerV2(address(positions)), stubState, key, 1 hours, 1 ether
        );
        _admitPostSeal(address(vault), IOmertaRestrictedOMRV2.OperatorRole.ProtocolCustody);
        uint64 nowTs = uint64(vm.getBlockTimestamp());
        stubState.set(
            IOmertaMarketStateV2.Snapshot(2, nowTs, currentTick, 0, 100 ether, 1 ether, 0, 0, true)
        );

        OmertaCommitmentVaultV2.CampaignTerms memory terms = OmertaCommitmentVaultV2.CampaignTerms({
            startsAt: nowTs,
            endsAt: nowTs + 10 days,
            minLock: 1 hours,
            maxLock: 7 days,
            maxObservationGap: 2 hours,
            referenceHalfWidth: 120,
            maxEpochDepthWei: 10 ether,
            maxRewardPerEpoch: 2 ether,
            rewardWeiPerEthDay: 1 ether
        });
        uint64 cid = vault.createCampaign{value: 1 ether}(terms);

        int24 base = (currentTick / 60) * 60;
        uint256 tokenId = _mintLp(ALICE, base - 600, base + 600, 1 ether, 2 ether);

        vm.startPrank(ALICE, ALICE);
        positions.approve(address(vault), tokenId);
        vault.commit(tokenId, cid, 1 hours);
        vm.stopPrank();

        vm.warp(block.timestamp + 1 hours + 1);
        vm.prank(ALICE, ALICE);
        vm.expectRevert(OmertaCommitmentVaultV2.InvalidTransfer.selector);
        vault.withdraw(tokenId, BOB);

        vm.prank(ALICE, ALICE);
        vault.withdraw(tokenId, ALICE);
        assertEq(positions.ownerOf(tokenId), ALICE);
    }

    // ── HIGH-W1-1: PositionManager blocks 99% range-order evasion, 111ms exit, and EIP-7702 top-up ──
    function test_HIGH_W1_1_positionManagerBlocksAsymmetricRangeOrderShortHoldAndEip7702Increase() public {
        (uint160 sqrtPrice, int24 currentTick,,) = manager.getSlot0(key.toId());
        int24 base = (currentTick / 60) * 60;

        // 1. 99% single-sided OMR range order [base - 6000, base + 60] reverts SingleSidedPositionDisallowed.
        {
            int24 lo = base - 6000;
            int24 hi = base + 60;
            uint128 liq = LiquidityAmounts.getLiquidityForAmounts(
                sqrtPrice, TickMath.getSqrtPriceAtTick(lo), TickMath.getSqrtPriceAtTick(hi), 1 ether, 100 ether
            );
            bytes[] memory p = new bytes[](2);
            p[0] = abi.encode(key, lo, hi, uint256(liq), uint128(1 ether), uint128(100 ether), ALICE, bytes(""));
            p[1] = abi.encode(key.currency0, key.currency1);
            vm.prank(ALICE, ALICE);
            vm.expectRevert(OmertaPositionManagerV2.SingleSidedPositionDisallowed.selector);
            positions.modifyLiquidities{value: 1 ether}(
                abi.encode(abi.encodePacked(uint8(Actions.MINT_POSITION), uint8(Actions.SETTLE_PAIR)), p),
                block.timestamp
            );
        }

        // 2. Narrow [base - 120, base + 120] (< MIN_SIDE_TICKS = 240) reverts SingleSidedPositionDisallowed.
        {
            int24 lo = base - 120;
            int24 hi = base + 120;
            uint128 liq = LiquidityAmounts.getLiquidityForAmounts(
                sqrtPrice, TickMath.getSqrtPriceAtTick(lo), TickMath.getSqrtPriceAtTick(hi), 1 ether, 2 ether
            );
            bytes[] memory p = new bytes[](2);
            p[0] = abi.encode(key, lo, hi, uint256(liq), uint128(1 ether), uint128(2 ether), ALICE, bytes(""));
            p[1] = abi.encode(key.currency0, key.currency1);
            vm.prank(ALICE, ALICE);
            vm.expectRevert(OmertaPositionManagerV2.SingleSidedPositionDisallowed.selector);
            positions.modifyLiquidities{value: 1 ether}(
                abi.encode(abi.encodePacked(uint8(Actions.MINT_POSITION), uint8(Actions.SETTLE_PAIR)), p),
                block.timestamp
            );
        }

        // 3. Valid balanced position mints cleanly; next Orbit block (< 60s) still reverts; after 60s succeeds.
        uint256 tokenId = _mintLp(ALICE, base - 600, base + 600, 1 ether, 2 ether);
        vm.roll(block.number + 1);
        {
            bytes[] memory bp = new bytes[](2);
            bp[0] = abi.encode(tokenId, uint128(0), uint128(0), bytes(""));
            bp[1] = abi.encode(key.currency0, key.currency1, ALICE);
            vm.prank(ALICE, ALICE);
            vm.expectRevert(OmertaPositionManagerV2.SameBlockLiquidityExit.selector);
            positions.modifyLiquidities(
                abi.encode(abi.encodePacked(uint8(Actions.BURN_POSITION), uint8(Actions.TAKE_PAIR)), bp),
                block.timestamp
            );
        }

        // 4. Post-mint EIP-7702 delegation cannot call INCREASE_LIQUIDITY.
        vm.etch(ALICE, abi.encodePacked(bytes3(0xef0100), address(0x7702)));
        {
            bytes[] memory ip = new bytes[](2);
            ip[0] = abi.encode(tokenId, uint256(1e15), uint128(1 ether), uint128(2 ether), bytes(""));
            ip[1] = abi.encode(key.currency0, key.currency1);
            vm.prank(ALICE, ALICE);
            vm.expectRevert(OmertaPositionManagerV2.RestrictedRecipient.selector);
            positions.modifyLiquidities{value: 1 ether}(
                abi.encode(abi.encodePacked(uint8(Actions.INCREASE_LIQUIDITY), uint8(Actions.SETTLE_PAIR)), ip),
                block.timestamp
            );
        }
        vm.etch(ALICE, "");

        // 5. After MIN_LP_HOLD_SECONDS, clean burn to self succeeds.
        vm.warp(block.timestamp + positions.MIN_LP_HOLD_SECONDS());
        {
            bytes[] memory bp = new bytes[](2);
            bp[0] = abi.encode(tokenId, uint128(0), uint128(0), bytes(""));
            bp[1] = abi.encode(key.currency0, key.currency1, ALICE);
            vm.prank(ALICE, ALICE);
            positions.modifyLiquidities(
                abi.encode(abi.encodePacked(uint8(Actions.BURN_POSITION), uint8(Actions.TAKE_PAIR)), bp),
                block.timestamp
            );
        }
    }

    // ── HIGH-W1-2 & HIGH-W1-3 & MED-3: Smart-wallet revocation, Guardian protection, transferOwnership lock ──
    function test_HIGH_W1_2_W1_3_smartWalletRevocationAndCoreRailGuardianProtection() public {
        // 1. Guardian CANNOT freeze guardianProtected core rails (hook, staking, positions, permit2).
        vm.startPrank(GUARDIAN);
        vm.expectRevert(OmertaRestrictedOMRV2.InvalidOperator.selector);
        omr.freezeOperator(address(hook));
        vm.expectRevert(OmertaRestrictedOMRV2.InvalidOperator.selector);
        omr.freezeOperator(address(staking));
        vm.expectRevert(OmertaRestrictedOMRV2.InvalidOperator.selector);
        omr.freezeOperator(address(positions));
        vm.expectRevert(OmertaRestrictedOMRV2.InvalidOperator.selector);
        omr.freezeOperator(address(permit2));
        vm.stopPrank();

        // 2. Smart-wallet codehash approval -> buy -> Guardian reversible freeze halts buys, Safe can unfreeze immediately!
        RedBlueSmartWalletFixture sw = new RedBlueSmartWalletFixture();
        vm.deal(address(sw), 10 ether);
        bytes32 swHash = address(sw).codehash;
        omr.proposeSmartWalletCodehash(swHash);
        vm.warp(block.timestamp + 7 days);
        omr.executeSmartWalletCodehashProposal(swHash);
        sw.buy{value: 2 ether}(router, key, uint64(vm.getBlockTimestamp() + 60));
        uint256 swBal = omr.balanceOf(address(sw));
        assertGt(swBal, 0);

        // Guardian CANNOT permanently revoke (only Safe can); Guardian CAN reversibly freeze!
        vm.prank(GUARDIAN);
        vm.expectRevert();
        omr.revokeSmartWalletCodehash(swHash);

        vm.prank(GUARDIAN);
        omr.freezeSmartWalletCodehash(swHash);
        assertTrue(omr.smartWalletCodehashFrozen(swHash));
        assertFalse(omr.isRecipient(address(sw)));

        // Further buys fail closed while frozen, and Safe can unfreeze immediately (0 delay -> closes 7d Guardian DoS).
        vm.expectRevert(OmertaRestrictedOMRV2.UnauthorizedWalletRegistration.selector);
        sw.buy{value: 1 ether}(router, key, uint64(vm.getBlockTimestamp() + 60));
        omr.unfreezeSmartWalletCodehash(swHash);
        assertTrue(omr.isRecipient(address(sw)));

        // Safe permanent revocation halts buys while keeping existing holder's sell exit open!
        omr.revokeSmartWalletCodehash(swHash);
        assertFalse(omr.approvedSmartWalletCodehash(swHash));
        assertFalse(omr.isRecipient(address(sw)));
        vm.expectRevert(OmertaSwapRouterV2.PolicyUnavailable.selector);
        sw.buy{value: 1 ether}(router, key, uint64(vm.getBlockTimestamp() + 60));
        sw.sell(router, IERC20(address(omr)), key, swBal, uint64(vm.getBlockTimestamp() + 60));
        assertEq(omr.balanceOf(address(sw)), 0);

        // 3. transferOwnership rejects Guardian collision, renounceOwnership reverts, and Safe can revoke Guardian to 0.
        vm.expectRevert(OmertaRestrictedOMRV2.InvalidPolicyUpdate.selector);
        omr.transferOwnership(GUARDIAN);
        vm.expectRevert(OmertaRestrictedOMRV2.InvalidPolicyUpdate.selector);
        omr.renounceOwnership();
        omr.setGuardian(address(0));
        assertEq(omr.guardian(), address(0));
    }

    // ── HIGH-W1-4 & HIGH-W1-5: StreetDeed TBA generation rotation + TBA approval tracking & Settlement backstop ──
    function test_HIGH_W1_4_W1_5_streetDeedGenerationRotationAndTbaApprovalHardening() public {
        vm.chainId(ROBINHOOD_CHAIN_ID);
        AdversarialMultiStandardToken advTok = new AdversarialMultiStandardToken();
        vm.etch(ROBINHOOD_USDG, address(advTok).code);
        ERC6551Registry reg = new ERC6551Registry();
        address deedSigner = vm.addr(SIGNER_PK);
        address seller = vm.addr(SELLER_PK);
        vm.deal(seller, 10 ether);

        StreetDeed deed = new StreetDeed(address(this), deedSigner, "https://omerta.fun/p/", "https://omerta.fun/d/", 50);
        OmertaWorkEscrowV2 escrow = new OmertaWorkEscrowV2();
        OmertaStreetDeedAccountV2 impl = new OmertaStreetDeedAccountV2(address(deed), address(omr), address(escrow), ROBINHOOD_USDG);
        OmertaStreetDeedSettlementV2 settle =
            new OmertaStreetDeedSettlementV2(address(deed), address(reg), address(impl), bytes32(0), address(omr));
        StockVault stockVault = new StockVault(address(this), KEEPER, 0);

        // 1. Control-byte escaping in StreetDeed.tokenURI (D-7).
        uint256 id = _claimDeed(deed, seller, "Line1\nLine2\t\x01", "Docks", 1);
        string memory uri = deed.tokenURI(id);
        assertGt(bytes(uri).length, 40);

        // 2. Generation 1 TBA: Seller poisons T1 with max approval, then redeems deed!
        address tba1 = settle.tbaOf(id);
        reg.createAccount(address(impl), deed.tbaSalt(id, bytes32(0)), block.chainid, address(deed), id);
        vm.prank(seller);
        OmertaStreetDeedAccountV2(payable(tba1)).execute(
            address(advTok), 0, abi.encodeCall(IERC20.approve, (seller, type(uint256).max)), 0
        );
        assertEq(advTok.allowance(tba1, seller), type(uint256).max);
        vm.prank(seller);
        deed.redeem(id);

        // 3. Bob re-extracts the same street (gen == 2) -> TBA rotates to clean T2!
        _claimDeed(deed, BOB, "Line1\nLine2\t\x01", "Docks", 2);
        assertEq(deed.deedGeneration(id), 2);
        address tba2 = settle.tbaOf(id);
        assertNotEq(tba2, tba1, "re-extraction MUST rotate TBA address via deedGeneration salt");

        // StockVault delivers to T2; Seller's poisoned approval on T1 cannot steal anything from T2!
        advTok.mint(address(stockVault), 100 ether);
        vm.prank(KEEPER);
        stockVault.deliver(1, address(advTok), tba2, 50 ether);
        assertEq(advTok.balanceOf(tba2), 50 ether);
        assertEq(advTok.allowance(tba2, seller), 0);

        // 4. Deploy T2 and verify ALL D-2 approval bypasses are closed!
        reg.createAccount(address(impl), deed.tbaSalt(id, bytes32(0)), block.chainid, address(deed), id);
        OmertaStreetDeedAccountV2 acct2 = OmertaStreetDeedAccountV2(payable(tba2));

        // 4a. Short-calldata approve to a legacy acceptor reverts InvalidApprovalCalldata!
        ShortCalldataAcceptor shortAcc = new ShortCalldataAcceptor();
        vm.prank(BOB);
        vm.expectRevert(OmertaStreetDeedAccountV2.InvalidApprovalCalldata.selector);
        acct2.execute(address(shortAcc), 0, abi.encodePacked(bytes4(0x095ea7b3), bytes32(uint256(uint160(ALICE)))), 0);

        // 4b. Self-multicall hiding inner approve(ALICE, max) IS tracked!
        bytes[] memory inner = new bytes[](1);
        inner[0] = abi.encodeCall(IERC20.approve, (ALICE, 12345));
        vm.prank(BOB);
        acct2.execute(address(advTok), 0, abi.encodeCall(AdversarialMultiStandardToken.multicall, (inner)), 0);
        assertEq(acct2.activeTrackedApprovals(), 1, "multicall inner approve tracked");
        vm.prank(BOB);
        acct2.execute(address(advTok), 0, abi.encodeCall(IERC20.approve, (ALICE, 0)), 0);
        assertEq(acct2.activeTrackedApprovals(), 0);

        // 4c. ERC-1363, ERC-6909, ERC-777 tracked and reconcilable!
        vm.startPrank(BOB);
        acct2.execute(
            address(advTok), 0, abi.encodeWithSignature("approveAndCall(address,uint256)", ALICE, 100), 0
        );
        assertEq(acct2.activeTrackedApprovals(), 1, "ERC-1363 tracked");
        acct2.execute(address(advTok), 0, abi.encodeCall(IERC20.approve, (ALICE, 0)), 0);

        acct2.execute(
            address(advTok), 0, abi.encodeWithSignature("approve(address,uint256,uint256)", ALICE, 7, 50), 0
        );
        assertEq(acct2.activeTrackedApprovals(), 1, "ERC-6909 approve tracked");
        acct2.execute(address(advTok), 0, abi.encodeWithSignature("approve(address,uint256,uint256)", ALICE, 7, 0), 0);
        assertEq(acct2.activeTrackedApprovals(), 0);

        acct2.execute(address(advTok), 0, abi.encodeWithSignature("setOperator(address,bool)", ALICE, true), 0);
        assertEq(acct2.activeTrackedApprovals(), 1, "ERC-6909 setOperator tracked");
        acct2.execute(address(advTok), 0, abi.encodeWithSignature("setOperator(address,bool)", ALICE, false), 0);
        assertEq(acct2.activeTrackedApprovals(), 0);

        acct2.execute(address(advTok), 0, abi.encodeWithSignature("authorizeOperator(address)", ALICE), 0);
        assertEq(acct2.activeTrackedApprovals(), 1, "ERC-777 authorizeOperator tracked");
        acct2.execute(address(advTok), 0, abi.encodeWithSignature("revokeOperator(address)", ALICE), 0);
        assertEq(acct2.activeTrackedApprovals(), 0);

        // 4d. ERC-404 dual-interface cannot clear ERC-20 allowance via reconcileErc721Approval!
        HybridErc404Fixture h404 = new HybridErc404Fixture();
        acct2.execute(address(h404), 0, abi.encodeCall(IERC20.approve, (ALICE, 100 ether)), 0);
        assertEq(acct2.activeTrackedApprovals(), 1, "ERC-404 tracks ERC-20 allowance slot");
        acct2.reconcileErc721Approval(address(h404), 100 ether);
        assertEq(acct2.activeTrackedApprovals(), 1, "ERC-20 slot stays tracked after 721 reconcile");
        acct2.execute(address(h404), 0, abi.encodeCall(IERC20.approve, (ALICE, 0)), 0);
        assertEq(acct2.activeTrackedApprovals(), 0);

        // 4e. Non-ERC165 ERC-721 tokenId == 0 AND tokenId == 42 track cleanly without creating un-clearable ERC-20 keys!
        LegacyNonErc165Nft legacyNft = new LegacyNonErc165Nft();
        legacyNft.mint(tba2, 0);
        legacyNft.mint(tba2, 42);
        acct2.execute(address(legacyNft), 0, abi.encodeWithSignature("approve(address,uint256)", ALICE, 0), 0);
        assertEq(acct2.activeTrackedApprovals(), 1, "non-ERC165 NFT #0 tracked");
        acct2.execute(address(legacyNft), 0, abi.encodeWithSignature("approve(address,uint256)", address(0), 0), 0);
        assertEq(acct2.activeTrackedApprovals(), 0);
        acct2.execute(address(legacyNft), 0, abi.encodeWithSignature("approve(address,uint256)", ALICE, 42), 0);
        assertEq(acct2.activeTrackedApprovals(), 1, "non-ERC165 NFT #42 tracks only ERC-721 slot (no phantom ERC-20 slot)");
        acct2.execute(address(legacyNft), 0, abi.encodeWithSignature("approve(address,uint256)", address(0), 42), 0);
        assertEq(acct2.activeTrackedApprovals(), 0, "non-ERC165 NFT #42 revokes cleanly back to 0");
        vm.stopPrank();

        // 5. SettlementV2 direct allowance backstop blocks sneaky non-standard allowance to seller!
        uint256 id3 = _claimDeed(deed, seller, "Secret Alley", "Docks", 3);
        address tba3 = settle.tbaOf(id3);
        reg.createAccount(address(impl), deed.tbaSalt(id3, bytes32(0)), block.chainid, address(deed), id3);
        advTok.mint(tba3, 10 ether);
        vm.startPrank(seller);
        OmertaStreetDeedAccountV2(payable(tba3)).execute(
            address(advTok), 0, abi.encodeCall(AdversarialMultiStandardToken.secretGrantAllowance, (seller, 10 ether)), 0
        );
        deed.setTransferLock(id3, false);
        deed.approve(address(settle), id3);
        vm.stopPrank();

        OmertaStreetDeedSettlementV2.BalanceFloor[] memory floors = new OmertaStreetDeedSettlementV2.BalanceFloor[](1);
        floors[0] = OmertaStreetDeedSettlementV2.BalanceFloor(address(advTok), 10 ether);
        OmertaStreetDeedSettlementV2.DeedAskOrder memory order = OmertaStreetDeedSettlementV2.DeedAskOrder({
            seller: seller,
            buyer: BOB,
            tokenId: id3,
            paymentToken: address(0),
            price: 1 ether,
            expectedTbaState: OmertaStreetDeedAccountV2(payable(tba3)).state(),
            balanceCommitment: settle.hashBalanceCommitment(0, floors),
            requireCleanApprovals: true,
            requireUndeployed: false,
            nonce: 1,
            deadline: uint64(block.timestamp + 1 hours)
        });
        (uint8 ov, bytes32 or_, bytes32 os) = vm.sign(SELLER_PK, settle.hashAskOrder(order));
        vm.prank(BOB);
        vm.expectRevert(OmertaStreetDeedSettlementV2.ActiveApprovalsPresent.selector);
        settle.fillAsk{value: 1 ether}(order, abi.encodePacked(or_, os, ov), 0, floors, BOB);

        // 6. Un-synced post-transfer ERC-1271 signature fails closed (D-5)!
        vm.prank(seller);
        OmertaStreetDeedAccountV2(payable(tba3)).setErc1271Enabled(true);
        bytes32 digest = keccak256("test-1271");
        (uint8 sv, bytes32 sr, bytes32 ss) = vm.sign(SELLER_PK, digest);
        assertEq(
            OmertaStreetDeedAccountV2(payable(tba3)).isValidSignature(digest, abi.encodePacked(sr, ss, sv)),
            bytes4(0x1626ba7e)
        );
        // Transfer deed directly to BOB without calling syncOwner(); BOB's signature MUST fail closed until synced!
        vm.prank(seller);
        deed.transferFrom(seller, BOB, id3);
        assertEq(
            OmertaStreetDeedAccountV2(payable(tba3)).isValidSignature(digest, abi.encodePacked(sr, ss, sv)),
            bytes4(0),
            "prior owner invalid after transfer"
        );
        // Even if Bob were an EOA signing before syncOwner(), owner() != lastOwner fails closed.
        uint256 bobPk = 0xB0B123;
        address bob2 = vm.addr(bobPk);
        vm.startPrank(BOB);
        deed.setTransferLock(id3, false);
        deed.transferFrom(BOB, bob2, id3);
        vm.stopPrank();
        (uint8 bv, bytes32 br, bytes32 bs) = vm.sign(bobPk, digest);
        assertEq(
            OmertaStreetDeedAccountV2(payable(tba3)).isValidSignature(digest, abi.encodePacked(br, bs, bv)),
            bytes4(0),
            "un-synced new owner must fail closed on stale erc1271Enabled flag"
        );
    }

    function _claimDeed(StreetDeed deed, address to, string memory name, string memory district, uint256 nonce)
        private
        returns (uint256 id)
    {
        StreetDeed.DeedVoucher memory v = StreetDeed.DeedVoucher({
            to: to,
            name: name,
            district: district,
            nonce: nonce,
            deadline: block.timestamp + 1 hours
        });
        (uint8 sigV, bytes32 sigR, bytes32 sigS) = vm.sign(SIGNER_PK, deed.hashVoucher(v));
        vm.prank(to);
        deed.claim(v, abi.encodePacked(sigR, sigS, sigV));
        id = deed.tokenIdFor(name);
    }

    // ── HIGH-W2-1 & W2-8: FamilyDistributor checkpoints multi-slab Turf lanes and settles on setLeader ──
    function test_HIGH_W2_1_familyDistributorCheckpointsMultiSlabLanesAndSetLeader() public {
        OmertaGameSettlementV2 settlement = new OmertaGameSettlementV2(address(this), ADJUDICATOR);
        OmertaTurfV2 turfRegistry =
            new OmertaTurfV2(address(this), IERC20(address(omr)), address(settlement), marketState, 60, 1 days);
        settlement.bindRegistry(turfRegistry);
        OmertaTurfLiquidityControllerV2 controller =
            new OmertaTurfLiquidityControllerV2(address(this), KEEPER, manager, key, turfRegistry);
        turfRegistry.bindMultiSlabController(address(controller));

        address leader = vm.addr(LEADER_PK);
        OmertaFamilyDistributorV2 dist = new OmertaFamilyDistributorV2(
            address(this), ADJUDICATOR, leader, 2, IFamilyRegistryV2(address(turfRegistry))
        );

        _admitPostSeal(address(controller), IOmertaRestrictedOMRV2.OperatorRole.ProtocolCustody);
        _admitPostSeal(address(turfRegistry), IOmertaRestrictedOMRV2.OperatorRole.ProtocolCustody);
        _admitPostSeal(address(dist), IOmertaRestrictedOMRV2.OperatorRole.ProtocolCustody);

        // Configure initial split 80% ALICE / 20% BOB before attaching distributor as family 2 treasury.
        address[] memory members = new address[](2);
        members[0] = ALICE;
        members[1] = BOB;
        uint16[] memory w1 = new uint16[](2);
        w1[0] = 8000;
        w1[1] = 2000;
        {
            uint64 dl = uint64(block.timestamp + 1 hours);
            (uint8 v, bytes32 r, bytes32 s) = vm.sign(LEADER_PK, dist.hashSplit(members, w1, 0, dl));
            vm.prank(ADJUDICATOR);
            dist.setShares(members, w1, 0, dl, abi.encodePacked(r, s, v));
        }

        vm.prank(ADJUDICATOR);
        settlement.setFamilyTreasury(2, address(dist), 0);

        uint64 start = uint64(block.timestamp + 100);
        uint64 end = start + 14 days;
        uint64 seasonId = turfRegistry.createSeason(start, end);
        OmertaTurfV2.Split memory owner2 = OmertaTurfV2.Split([uint64(2), 0, 0, 0], [uint16(10_000), 0, 0, 0], 1);
        uint32 slab0 = turfRegistry.createTurf(seasonId, -600, 600, owner2);
        turfRegistry.bindMultiSlabLane(seasonId, slab0);
        settlement.registerMultiSlabLane(seasonId, slab0);

        omr.approve(address(controller), type(uint256).max);
        controller.fund{value: 50 ether}(50 ether);
        vm.warp(start + 10);
        vm.prank(KEEPER);
        controller.deploySlab(seasonId, slab0, 50e18, 50 ether, 50 ether);

        // Swaps accrue multi-slab LP fees while 80/20 split is active.
        vm.prank(ALICE, ALICE);
        router.swap{value: 20 ether}(key, SwapParams(true, -20 ether, Q96 / 2), 1, 20 ether, uint64(block.timestamp));

        // Rotate leader BEFORE anyone manually checkpoints -> setLeader MUST checkpoint multi-slab & credit 80/20!
        vm.prank(ADJUDICATOR);
        dist.setLeader(BOB, 1, bytes32("leader-rot"));
        (uint256 aEth, uint256 aOmr) = dist.credits(ALICE);
        (uint256 bEth, uint256 bOmr) = dist.credits(BOB);
        assertTrue(aEth > 0 || aOmr > 0, "multi-slab fees automatically checkpointed & split on setLeader");
        if (aEth > 0) assertApproxEqAbs(aEth, bEth * 4, 4, "80/20 historical split preserved");
    }

    // ── HIGH-W2-2 & HIGH-W2-3 & HIGH-W2-4: Stability dust/stale epoch + Turf emergency exit & min liquidity ──
    function test_HIGH_W2_2_W2_3_W2_4_stabilityStaleEpochAndTurfEmergencyExit() public {
        // 1. StabilityController rejects stale unrefreshed epochs even when observedAt < maxObservationAge!
        OmertaStabilityControllerV2.Limits memory lim = OmertaStabilityControllerV2.Limits({
            nativePerAction: 1 ether,
            omrPerAction: 1 ether,
            nativePerEpisode: 2 ether,
            omrPerEpisode: 2 ether,
            nativeLifetime: 10 ether,
            omrLifetime: 10 ether,
            nativeRegeneration: 0.5 ether,
            omrRegeneration: 0.5 ether
        });
        OmertaStabilityControllerV2.Limits[7] memory lims = [lim, lim, lim, lim, lim, lim, lim];
        address[7] memory feeRecips = [ALICE, ALICE, ALICE, ALICE, ALICE, ALICE, ALICE];
        OmertaStabilityControllerV2.Config memory scfg = OmertaStabilityControllerV2.Config({
            safe: address(this),
            manager: manager,
            key: key,
            marketState: marketState,
            feeRecipients: feeRecips,
            limits: lims,
            maxObservationAge: 1 days,
            cooldown: 1 minutes,
            recoveryInterval: 1 hours,
            minLiquidity: 1 ether,
            maxSpotDeviationTicks: 500,
            minBandTicks: 60,
            maxBandTicks: 600,
            stressOnBps: 5000,
            stressOffBps: 2000,
            recoveryX: 2,
            recoveryY: 3,
            turfLower: -600,
            turfUpper: 600,
            turfSeasonStart: uint64(block.timestamp),
            turfSeasonEnd: uint64(block.timestamp + 30 days)
        });
        OmertaStabilityControllerV2 sc = new OmertaStabilityControllerV2(scfg);
        _admitPostSeal(address(sc), IOmertaRestrictedOMRV2.OperatorRole.ProtocolCustody);
        omr.approve(address(sc), type(uint256).max);
        sc.fund{value: 5 ether}(OmertaStabilityControllerV2.Tranche.Core, 5 ether);

        // Generate a fresh epoch and refresh marketState.
        vm.warp(block.timestamp + 3700);
        hook.checkpoint();
        marketState.refresh();
        uint64 ep = marketState.snapshot().epoch;

        // Warp 2 full epochs (7200s < maxObservationAge=1 day) WITHOUT refreshing -> MUST revert InvalidObservation!
        vm.warp(block.timestamp + 7201);
        vm.expectRevert(OmertaStabilityControllerV2.InvalidObservation.selector);
        sc.deploy(OmertaStabilityControllerV2.Tranche.Core, ep);

        // 2. TurfLiquidityController rejects dust liquidity < MIN_SLAB_LIQUIDITY and supports Safe emergencyExitSlab!
        OmertaGameSettlementV2 settlement = new OmertaGameSettlementV2(address(this), ADJUDICATOR);
        OmertaTurfV2 turfRegistry =
            new OmertaTurfV2(address(this), IERC20(address(omr)), address(settlement), marketState, 60, 1 days);
        settlement.bindRegistry(turfRegistry);
        OmertaTurfLiquidityControllerV2 tlc =
            new OmertaTurfLiquidityControllerV2(address(this), KEEPER, manager, key, turfRegistry);
        turfRegistry.bindMultiSlabController(address(tlc));
        _admitPostSeal(address(tlc), IOmertaRestrictedOMRV2.OperatorRole.ProtocolCustody);
        _admitPostSeal(address(turfRegistry), IOmertaRestrictedOMRV2.OperatorRole.ProtocolCustody);

        vm.prank(ADJUDICATOR);
        settlement.setFamilyTreasury(1, ALICE, 0);
        uint64 start = uint64(block.timestamp + 100);
        uint64 seasonId = turfRegistry.createSeason(start, start + 30 days);
        uint32 slab = turfRegistry.createTurf(
            seasonId, -600, 600, OmertaTurfV2.Split([uint64(1), 0, 0, 0], [uint16(10_000), 0, 0, 0], 1)
        );
        turfRegistry.bindMultiSlabLane(seasonId, slab);
        settlement.registerMultiSlabLane(seasonId, slab);

        omr.approve(address(tlc), type(uint256).max);
        tlc.fund{value: 10 ether}(10 ether);
        vm.warp(start + 1);

        // Compromised keeper dust griefing (liquidity = 1) reverts BudgetExceeded.
        vm.prank(KEEPER);
        vm.expectRevert(OmertaTurfLiquidityControllerV2.BudgetExceeded.selector);
        tlc.deploySlab(seasonId, slab, 1, 10 ether, 10 ether);

        // Valid deploy -> non-Safe cannot emergency exit -> Safe emergency exits back to idle custody!
        vm.prank(KEEPER);
        tlc.deploySlab(seasonId, slab, 5e18, 10 ether, 10 ether);
        vm.prank(KEEPER);
        vm.expectRevert(OmertaTurfLiquidityControllerV2.Unauthorized.selector);
        tlc.emergencyExitSlab(seasonId, slab);
        tlc.emergencyExitSlab(seasonId, slab);
        (,, uint128 liqAfter,,,) = tlc.slabs(seasonId, slab);
        assertEq(liqAfter, 0, "emergency exit cleared active slab");
        assertGt(tlc.idleNative(), 9 ether, "principal returned to idle custody");
    }

    // ── MED-1 & MED-2 & MED-6: Exact-out 400 bps, partial-fill 199-wei clamp, smooth router cliff, Custody Guardian ──
    function test_MED_poolManagerFeeMathRouterCliffAndCustodyGuardian() public {
        // 1. Exact-out buy charges full 400 bps of total gross ETH paid (closes 384.6 bps discount).
        uint256 owedBefore = IRedBlueRevenueManager(address(manager)).totalOwed(eth);
        uint256 aliceEthBefore = ALICE.balance;
        vm.prank(ALICE, ALICE);
        router.swap{value: 5 ether}(key, SwapParams(true, 1 ether, Q96 / 2), 1 ether, 5 ether, uint64(block.timestamp));
        uint256 ethSpent = aliceEthBefore - ALICE.balance;
        uint256 feePaid = IRedBlueRevenueManager(address(manager)).totalOwed(eth) - owedBefore;
        // Effective fee rate on total gross ETH paid MUST be >= 399.9 bps (4.00% within 1-wei rounding)!
        assertGe(feePaid * 10_000, ethSpent * 3999 / 10 - 10_000, "exact-out buy pays full 400 bps");
        assertApproxEqAbs(feePaid, ethSpent * 400 / 10_000, 2, "exact-out fee matches exact-in 400 bps");

        // 2. Exact-in buy partial fill on G % 200 == 199 (1 ether - 1) never overshoots maxInput!
        uint256 oddGross = 1 ether - 1;
        assertEq(oddGross % 200, 199);
        (uint160 spotNow,,,) = manager.getSlot0(key.toId());
        vm.prank(ALICE, ALICE);
        router.swap{value: oddGross}(
            key, SwapParams(true, -int256(oddGross), spotNow - 1), 0, oddGross, uint64(block.timestamp)
        );

        // 3. Negative hookDeltaUnspecified reverts RestrictedHookNotAllowed!
        uint160 badFlags = uint160(Hooks.AFTER_SWAP_FLAG | Hooks.AFTER_SWAP_RETURNS_DELTA_FLAG);
        address evilHookAddr = address(uint160((uint256(0xE011) << 144) | badFlags));
        deployCodeTo("RedBlueHardeningV2.t.sol:NegativeDeltaEvilHook", abi.encode(manager), evilHookAddr);
        _admitPostSeal(evilHookAddr, IOmertaRestrictedOMRV2.OperatorRole.ProtocolCustody);
        PoolKey memory evilKey = PoolKey(eth, Currency.wrap(address(omr)), 3000, 60, IHooks(evilHookAddr));
        vm.prank(address(seeder));
        manager.initialize(evilKey, Q96);
        lpRouter.modifyLiquidity{value: 100 ether}(
            evilKey, ModifyLiquidityParams(-887220, 887220, 100e18, bytes32(0)), ""
        );
        vm.prank(ALICE, ALICE);
        vm.expectRevert(bytes4(keccak256("RestrictedHookNotAllowed()")));
        router.swap{value: 1 ether}(
            evilKey, SwapParams(true, -1 ether, Q96 / 2), 0, 1 ether, uint64(vm.getBlockTimestamp())
        );

        // 4. SwapRouter smooth 100 OMR dust floor (no cliff drop at 101 OMR!) & proposal grace expiry.
        address midHolder = address(0xC11FF);
        _seedUser(midHolder, 150 ether);
        (,, uint256 max150,,,,) = router.sellQuota(midHolder);
        assertEq(max150, 100 ether, "150 OMR holder gets smooth 100 OMR floor (never drops to 49.5 OMR)");

        router.proposeSellLimit(5000);
        vm.warp(block.timestamp + 7 days + 14 days + 1);
        vm.expectRevert(OmertaSwapRouterV2.SellPolicyExpired.selector);
        router.executeSellLimitProposal();

        // 5. GameCustody Guardian fast-pause + owner != signer transferOwnership guard!
        OmertaGameCustodyV2 custody = new OmertaGameCustodyV2(
            address(this),
            address(0x5169),
            IGameCustodyTokenV2(address(omr)),
            IGameCustodyGenesisV2(address(new RedBlueGenesisStub(address(omr), address(this)))),
            10_000 ether
        );
        custody.setGuardian(GUARDIAN);
        vm.prank(GUARDIAN);
        custody.pause();
        assertTrue(custody.paused());
        vm.prank(GUARDIAN);
        vm.expectRevert();
        custody.unpause();
        custody.unpause();
        vm.expectRevert(OmertaGameCustodyV2.InvalidConfiguration.selector);
        custody.transferOwnership(address(0x5169));
        vm.expectRevert(OmertaGameCustodyV2.InvalidConfiguration.selector);
        custody.renounceOwnership();
    }

    // ── MED-9: DeployWave1Mainnet atomic setup + funding Safe batch ──
    function test_MED9_wave1AtomicSetupAndFundingBatchAndValidation() public {
        vm.chainId(ROBINHOOD_CHAIN_ID);
        if (CANONICAL_CREATE2.code.length == 0) {
            vm.etch(
                CANONICAL_CREATE2,
                hex"7fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffe03601600081602082378035828234f58015156039578182fd5b8082525050506014600cf3"
            );
        }
        vm.etch(CANONICAL_PERMIT2, address(permit2).code);
        AdversarialMultiStandardToken mockTok = new AdversarialMultiStandardToken();
        vm.etch(ROBINHOOD_WETH9, address(mockTok).code);
        vm.etch(ROBINHOOD_USDG, address(mockTok).code);
        ERC6551Registry reg = new ERC6551Registry();
        vm.etch(CANONICAL_ERC6551, address(reg).code);

        DeployWave1Mainnet script = new DeployWave1Mainnet();
        GenesisLaunchTreasuryFixture safe = new GenesisLaunchTreasuryFixture();
        GenesisLaunchTreasuryFixture commSafe = new GenesisLaunchTreasuryFixture();

        DeployWave1Mainnet.Wave1Config memory cfg = DeployWave1Mainnet.Wave1Config({
            expectedChainId: ROBINHOOD_CHAIN_ID,
            requireSafeContract: true,
            requireCommunitySafeContract: true,
            governanceSafe: address(safe),
            guardian: GUARDIAN,
            keeper: KEEPER,
            voucherSigner: address(0x5169),
            nftSigner: address(0x5169),
            developerRecipient: address(0xD001),
            rwaRecipient: address(safe),
            communityRecipient: address(commSafe),
            vigRecipient: address(safe),
            liquidityOwner: address(safe),
            permit2: CANONICAL_PERMIT2,
            create2Factory: CANONICAL_CREATE2,
            weth9: ROBINHOOD_WETH9,
            stablecoin: ROBINHOOD_USDG,
            erc6551Registry: CANONICAL_ERC6551,
            erc6551Salt: bytes32(0),
            poolFee: 3000,
            tickSpacing: 60,
            surgeFullTicks: 100,
            epochDuration: 3600,
            marketStateRequiredLiquidity: 1 ether,
            marketStateMaxAge: 1 days,
            marketStateFullStressTicks: 1000,
            auctionSupply: 60_000_000 ether,
            genesisTokenReserve: 30_001_000 ether,
            requiredCurrencyRaised: 20 ether,
            auctionStartBlock: uint64(script.currentAuctionClock() + 50),
            auctionDurationBlocks: 3_900_000,
            rewardsPolicy: OmertaEthRewardsV2.Policy({
                maxOmrPerCall: 50_000 ether,
                maxOmrPerDay: 250_000 ether,
                maxNativePerCall: 10 ether,
                maxNativePerDay: 50 ether,
                maxSlippageBps: 300,
                maxStressBps: 3500,
                maxMarketAge: 2 hours,
                maxDeadlineDelay: 10 minutes,
                maxHealthLease: 14 days,
                recoveryGrace: 10 minutes
            }),
            gameCustodyDailyCapOmr: 100_000 ether,
            gameCustodyRequiredReserve: 100_000 ether,
            mintFeeWei: 0.01 ether,
            respawnFeeWei: 0.1 ether,
            dynastyBaseUri: "https://www.omerta.fun/v1/identity/",
            dynastyRoyaltyBps: 500,
            dynastyDailyMintCap: 100,
            deedImageBase: "https://www.omerta.fun/v1/deeds/plate/",
            deedExternalBase: "https://www.omerta.fun/deed/",
            deedDailyMintCap: 50
        });

        // Rejects dynastyDailyMintCap == 0 or supply + custody > 100M OMR upfront!
        cfg.dynastyDailyMintCap = 0;
        vm.expectRevert(DeployWave1Mainnet.FeePolicyDrift.selector);
        script.validateWave1Config(cfg, address(script));
        cfg.dynastyDailyMintCap = 100;

        cfg.gameCustodyRequiredReserve = 10_000_000 ether;
        vm.expectRevert(DeployWave1Mainnet.InvalidGenesisInventory.selector);
        script.validateWave1Config(cfg, address(script));
        cfg.gameCustodyRequiredReserve = 100_000 ether;

        // Deploy & execute ONE atomic setup+funding batch!
        DeployWave1Mainnet.Wave1Deployment memory dep = script.deployWave1(cfg, address(script));
        (address[] memory targets, bytes[] memory calls) = script.encodeWave1AtomicSetupAndFundingBatch(dep, cfg);
        assertEq(targets.length, 31, "25 setup calls (24 base + 1 commSafe holder) + 6 genesis funding calls");
        for (uint256 i; i < targets.length; ++i) {
            safe.execute(targets[i], calls[i]);
        }

        OmertaRestrictedOMRV2 w1Omr = OmertaRestrictedOMRV2(dep.omr);
        assertTrue(w1Omr.policySealed());
        assertEq(OmertaEthStakingV2(dep.ethStaking).swapRouter(), dep.swapRouter);
        assertTrue(w1Omr.guardianProtected(dep.ethStaking));
        assertTrue(w1Omr.guardianProtected(dep.hook));
        assertTrue(w1Omr.guardianProtected(dep.positionManager));
        assertTrue(w1Omr.guardianProtected(CANONICAL_PERMIT2));
        assertEq(OmertaGameCustodyV2(dep.gameCustody).guardian(), GUARDIAN);
        assertEq(w1Omr.balanceOf(dep.genesisCoordinator), cfg.genesisTokenReserve);
        assertEq(w1Omr.balanceOf(dep.guardedAuction), cfg.auctionSupply);
    }

    receive() external payable {}
}

contract RedBlueGenesisStub is IGameCustodyGenesisV2 {
    address public immutable override omr;
    address public immutable override treasury;
    bool public override playerClaimsOpen = true;

    constructor(address omr_, address treasury_) {
        omr = omr_;
        treasury = treasury_;
    }
}
