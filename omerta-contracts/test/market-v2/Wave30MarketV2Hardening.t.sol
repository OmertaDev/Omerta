// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/interfaces/IERC20.sol";
import {IPoolManager} from "v4-core/interfaces/IPoolManager.sol";
import {IUnlockCallback} from "v4-core/interfaces/callback/IUnlockCallback.sol";
import {Currency} from "v4-core/types/Currency.sol";
import {PoolKey} from "v4-core/types/PoolKey.sol";
import {IHooks} from "v4-core/interfaces/IHooks.sol";
import {OmertaRestrictedOMRV2} from "../../src/market-v2/OmertaRestrictedOMRV2.sol";
import {IOmertaRestrictedOMRV2} from "../../src/market-v2/IOmertaRestrictedOMRV2.sol";
import {OmertaEthStakingV2} from "../../src/market-v2/OmertaEthStakingV2.sol";
import {OmertaGameCustodyV2, IGameCustodyTokenV2, IGameCustodyGenesisV2} from "../../src/market-v2/OmertaGameCustodyV2.sol";

contract W30SettleTakeExploit is IUnlockCallback {
    IPoolManager public immutable pm;
    IERC20 public immutable omr;

    constructor(IPoolManager pm_, IERC20 omr_) {
        pm = pm_;
        omr = omr_;
    }

    function attemptOtcTransfer(address from, address to, uint256 amount) external {
        pm.unlock(abi.encode(from, to, amount));
    }

    function unlockCallback(bytes calldata data) external override returns (bytes memory) {
        (address from, address to, uint256 amount) = abi.decode(data, (address, address, uint256));
        Currency c = Currency.wrap(address(omr));
        pm.sync(c);
        omr.transferFrom(from, address(pm), amount);
        pm.settle();
        pm.take(c, to, amount);
        return "";
    }
}

contract W30GenesisStub is IGameCustodyGenesisV2 {
    address public immutable override omr;
    address public immutable override treasury;
    bool public override playerClaimsOpen;

    constructor(address omr_, address treasury_) {
        omr = omr_;
        treasury = treasury_;
    }
}

contract W30ManagerMock {
    address public immutable omr;
    uint16 public constant TRADE_FEE_BPS = 400;
    constructor(address omr_) { omr = omr_; }
    function revenuePolicyId() external pure returns (bytes32) {
        return keccak256("OMERTA_RESTRICTED_LP_REVENUE_V2_350_BASE_50_ETH_STAKERS_BOTH_DIRECTIONS");
    }
}

contract W30DummyContract {}

contract W30CustodyFunder {
    function fund(IERC20 t, address from, address to, uint256 amt) external {
        t.transferFrom(from, address(this), amt);
        t.transfer(to, amt);
    }
}

contract W30EthDistributor {
    address public immutable omr;
    address public immutable rewardVault;
    constructor(address omr_, address vault_) { omr = omr_; rewardVault = vault_; }
    function fund(uint256 amount) external { OmertaEthStakingV2(rewardVault).fundEth{value: amount}(); }
}

contract Wave30MarketV2HardeningTest is Test {
    bytes4 private constant ERR_SETTLEMENT_NOT_ALLOWED = bytes4(keccak256("RestrictedSettlementNotAllowed()"));
    bytes4 private constant ERR_OPERATOR_REQUIRED = bytes4(keccak256("RestrictedOperatorRequired()"));
    address private alice = address(0xA11CE);
    address private bob = address(0xB0B);

    // ── #19 & #69: OmertaPoolManagerV2 blocks 0%-fee P2P OTC transfer via settle()+take() and rogue initialize() ──
    function test_poolManagerV2_blocksSettleTakeOtcBypassAndRogueInitialize() public {
        OmertaRestrictedOMRV2 omr = new OmertaRestrictedOMRV2(address(this));
        address[4] memory recipients = [address(0x11), address(0x12), address(0x13), address(0x14)];
        IPoolManager pm = IPoolManager(
            deployCode(
                "OmertaPoolManagerV2.sol:OmertaPoolManagerV2",
                abi.encode(address(omr), address(this), recipients, address(0x15))
            )
        );
        W30SettleTakeExploit exploit = new W30SettleTakeExploit(pm, IERC20(address(omr)));
        W30CustodyFunder funder = new W30CustodyFunder();
        vm.prank(alice, alice);
        omr.registerWallet(alice);
        vm.prank(bob, bob);
        omr.registerWallet(bob);
        omr.setOperator(address(funder), IOmertaRestrictedOMRV2.OperatorRole.ProtocolCustody, address(funder).codehash);
        omr.setOperator(address(exploit), IOmertaRestrictedOMRV2.OperatorRole.SettlementInput, address(exploit).codehash);
        omr.bindSettlementManager(address(pm), address(pm).codehash);
        omr.sealPolicy();
        omr.approve(address(funder), 100 ether);
        funder.fund(IERC20(address(omr)), address(this), alice, 100 ether);
        vm.prank(alice, alice);
        omr.approve(address(exploit), 10 ether);

        // Atomic [SETTLE(OMR, 10), TAKE(OMR, bob, 10)] MUST revert RestrictedSettlementNotAllowed!
        vm.expectRevert(ERR_SETTLEMENT_NOT_ALLOWED);
        exploit.attemptOtcTransfer(alice, bob, 10 ether);
        assertEq(omr.balanceOf(bob), 0);

        // Non-ProtocolCustody operator (SettlementInput) cannot initialize a hookless pool!
        PoolKey memory rogueKey = PoolKey(Currency.wrap(address(0)), Currency.wrap(address(omr)), 3000, 60, IHooks(address(0)));
        vm.prank(address(exploit));
        vm.expectRevert(ERR_OPERATOR_REQUIRED);
        pm.initialize(rogueKey, 79228162514264337593543950336);
    }

    // ── #75: OmertaGameCustodyV2 recovers pre-activation reserve on failed launch ──
    function test_gameCustodyV2_recoversPreActivationReserve() public {
        OmertaRestrictedOMRV2 omr = new OmertaRestrictedOMRV2(address(this));
        W30GenesisStub genesis = new W30GenesisStub(address(omr), address(this));
        OmertaGameCustodyV2 custody = new OmertaGameCustodyV2(
            address(this), address(0x516), IGameCustodyTokenV2(address(omr)), genesis, 10_000 ether
        );
        omr.setOperator(address(custody), IOmertaRestrictedOMRV2.OperatorRole.ProtocolCustody, address(custody).codehash);
        W30ManagerMock mgr = new W30ManagerMock(address(omr));
        omr.bindSettlementManager(address(mgr), address(mgr).codehash);
        omr.sealPolicy();
        omr.approve(address(custody), 500 ether);
        custody.setRequiredReserve(500 ether);
        custody.fundReserve(500 ether);
        assertEq(omr.balanceOf(address(custody)), 500 ether);

        // Launch fails (playerClaimsOpen == false, activated == false): Safe recovers reserve!
        uint256 before = omr.balanceOf(address(this));
        custody.recoverPreActivationReserve(address(this));
        assertEq(omr.balanceOf(address(this)) - before, 500 ether);
        assertEq(omr.balanceOf(address(custody)), 0);
    }

    // ── #77: OmertaRestrictedOMRV2 proposals expire after 14-day grace period ──
    function test_restrictedOmrV2_proposalExpiresAfterGracePeriod() public {
        OmertaRestrictedOMRV2 omr = new OmertaRestrictedOMRV2(address(this));
        W30ManagerMock mgr = new W30ManagerMock(address(omr));
        W30DummyContract candidate = new W30DummyContract();
        omr.bindSettlementManager(address(mgr), address(mgr).codehash);
        omr.sealPolicy();
        omr.proposeOperator(address(candidate), IOmertaRestrictedOMRV2.OperatorRole.ProtocolCustody, address(candidate).codehash);
        // Warp past 7d delay + 14d grace period
        vm.warp(block.timestamp + 21 days + 1);
        vm.expectRevert(OmertaRestrictedOMRV2.PolicyUpdateExpired.selector);
        omr.executeOperatorProposal(address(candidate));
    }

    // ── #72: OmertaEthStakingV2 blocks < 1 OMR dust stake & routes fundEth to next epoch ──
    function test_ethStakingV2_enforcesMinStakeAndProspectiveEpoch() public {
        vm.warp(1_000_000);
        OmertaRestrictedOMRV2 omr = new OmertaRestrictedOMRV2(address(this));
        OmertaEthStakingV2 staking = new OmertaEthStakingV2(omr, address(this));
        W30EthDistributor dist = new W30EthDistributor(address(omr), address(staking));
        W30CustodyFunder funder = new W30CustodyFunder();
        staking.setDistributor(address(dist), address(dist).codehash);
        vm.prank(alice, alice);
        omr.registerWallet(alice);
        omr.setOperator(address(funder), IOmertaRestrictedOMRV2.OperatorRole.ProtocolCustody, address(funder).codehash);
        omr.setOperator(address(staking), IOmertaRestrictedOMRV2.OperatorRole.ProtocolCustody, address(staking).codehash);
        W30ManagerMock mgr = new W30ManagerMock(address(omr));
        omr.bindSettlementManager(address(mgr), address(mgr).codehash);
        omr.sealPolicy();
        omr.approve(address(funder), 10 ether);
        funder.fund(IERC20(address(omr)), address(this), alice, 10 ether);
        staking.activate();
        vm.prank(alice, alice);
        omr.approve(address(staking), type(uint256).max);

        // 1-wei dust stake rejected
        vm.prank(alice, alice);
        vm.expectRevert(OmertaEthStakingV2.InvalidAmount.selector);
        staking.stake(1);

        // fundEth during epoch 0 credits epoch 1 (not current epoch 0)
        vm.deal(address(dist), 2 ether);
        dist.fund(1 ether);
        assertEq(staking.epoch(0).budget, 0);
        assertEq(staking.epoch(1).budget, 1 ether);
    }
}
