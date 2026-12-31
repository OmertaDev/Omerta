// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {Test} from "forge-std/Test.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import {IERC721} from "@openzeppelin/contracts/token/ERC721/IERC721.sol";
import {IERC1271} from "@openzeppelin/contracts/interfaces/IERC1271.sol";
import {IERC721Receiver} from "@openzeppelin/contracts/token/ERC721/IERC721Receiver.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
import {StreetDeed} from "../../src/StreetDeed.sol";
import {StockVault} from "../../src/StockVault.sol";
import {OmertaWorkEscrowV2} from "../../src/market-v2/OmertaWorkEscrowV2.sol";
import {OmertaRestrictedOMRV2} from "../../src/market-v2/OmertaRestrictedOMRV2.sol";
import {IOmertaStreetDeedAccountV2} from "../../src/market-v2/IOmertaStreetDeedAccountV2.sol";
import {OmertaStreetDeedAccountV2} from "../../src/market-v2/OmertaStreetDeedAccountV2.sol";
import {OmertaStreetDeedSettlementV2} from "../../src/market-v2/OmertaStreetDeedSettlementV2.sol";
import {ERC6551Registry} from "../vendor/ERC6551Registry.sol";

/// @dev Includes Circle FiatTokenV2_2-style EIP-1271 `permit` to prove Finding #1 defenses.
contract ActorFixtureToken is ERC20 {
    uint8 private immutable _dec;
    mapping(address => uint256) public nonces;

    constructor(string memory name_, string memory sym_, uint8 dec_) ERC20(name_, sym_) {
        _dec = dec_;
    }

    function decimals() public view override returns (uint8) {
        return _dec;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function increaseAllowance(address spender, uint256 addedValue) external returns (bool) {
        _approve(msg.sender, spender, allowance(msg.sender, spender) + addedValue);
        return true;
    }

    function decreaseAllowance(address spender, uint256 subtractedValue) external returns (bool) {
        uint256 cur = allowance(msg.sender, spender);
        require(cur >= subtractedValue, "underflow");
        _approve(msg.sender, spender, cur - subtractedValue);
        return true;
    }

    function increaseApproval(address spender, uint256 addedValue) external returns (bool) {
        _approve(msg.sender, spender, allowance(msg.sender, spender) + addedValue);
        return true;
    }

    function decreaseApproval(address spender, uint256 subtractedValue) external returns (bool) {
        uint256 cur = allowance(msg.sender, spender);
        _approve(msg.sender, spender, subtractedValue >= cur ? 0 : cur - subtractedValue);
        return true;
    }

    function permitHash(address owner_, address spender, uint256 value, uint256 nonce, uint256 deadline)
        public
        view
        returns (bytes32)
    {
        return keccak256(abi.encode("EIP1271Permit", address(this), block.chainid, owner_, spender, value, nonce, deadline));
    }

    function permit(address owner_, address spender, uint256 value, uint256 deadline, bytes calldata signature) external {
        require(block.timestamp <= deadline, "expired");
        uint256 nonce = nonces[owner_]++;
        bytes32 digest = permitHash(owner_, spender, value, nonce, deadline);
        require(SignatureChecker.isValidSignatureNow(owner_, digest, signature), "bad permit sig");
        _approve(owner_, spender, value);
    }
}

contract ActorFixtureERC721 is ERC721 {
    constructor() ERC721("Fixture NFT", "FNFT") {}

    function mint(address to, uint256 tokenId) external {
        _mint(to, tokenId);
    }
}

contract ActorFixturePermit2 {
    struct PackedAllowance {
        uint160 amount;
        uint48 expiration;
        uint48 nonce;
    }

    mapping(address => mapping(address => mapping(address => PackedAllowance))) public allowance;

    function approve(address token, address spender, uint160 amount, uint48 expiration) external {
        uint48 exp = expiration == 0 ? uint48(block.timestamp) : expiration;
        PackedAllowance storage p = allowance[msg.sender][token][spender];
        p.amount = amount;
        p.expiration = exp;
    }
}

contract FeeOnTransferPaymentToken is ERC20 {
    constructor() ERC20("FeePay", "FEE") {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function _update(address from, address to, uint256 value) internal override {
        if (from != address(0) && to != address(0) && value > 1) {
            super._update(from, to, value - 1);
            super._update(from, address(0), 1);
        } else {
            super._update(from, to, value);
        }
    }
}

contract MockSettlementManagerForOmr {
    address public immutable omr;
    uint16 public constant TRADE_FEE_BPS = 400;
    bytes32 public constant revenuePolicyId =
        keccak256("OMERTA_RESTRICTED_LP_REVENUE_V2_350_BASE_50_ETH_STAKERS_BOTH_DIRECTIONS");

    constructor(address omr_) {
        omr = omr_;
    }

    function transferFrom(address token, address from, address to, uint256 amount) external {
        IERC20(token).transferFrom(from, to, amount);
    }

    function transfer(address token, address to, uint256 amount) external {
        IERC20(token).transfer(to, amount);
    }
}

contract NonReceiverContract {}

contract MaliciousCallbackSeller is IERC1271, IERC721Receiver {
    enum Mode {
        Clean,
        DrainPreApprovedToken,
        TryExecuteTbaDuringPayment,
        ReenterFill
    }

    address public immutable signer;
    StreetDeed public immutable deed;
    OmertaStreetDeedSettlementV2 public immutable settlement;
    Mode public mode;
    address public drainToken;
    address public drainTba;
    address public drainSink;
    uint256 public drainAmount;
    uint256 public activeTokenId;
    bool public callbackAttemptReverted;

    constructor(address signer_, StreetDeed deed_, OmertaStreetDeedSettlementV2 settlement_) {
        signer = signer_;
        deed = deed_;
        settlement = settlement_;
    }

    function configureAttack(
        Mode mode_,
        address drainToken_,
        address drainTba_,
        address drainSink_,
        uint256 drainAmount_,
        uint256 tokenId_
    ) external {
        mode = mode_;
        drainToken = drainToken_;
        drainTba = drainTba_;
        drainSink = drainSink_;
        drainAmount = drainAmount_;
        activeTokenId = tokenId_;
        callbackAttemptReverted = false;
    }

    function unlockAndApprove(uint256 tokenId) external {
        deed.setTransferLock(tokenId, false);
        deed.approve(address(settlement), tokenId);
    }

    function execTba(address tba, address to, uint256 value, bytes calldata data) external {
        OmertaStreetDeedAccountV2(payable(tba)).execute(to, value, data, 0);
    }

    function isValidSignature(bytes32 hash, bytes memory sig) external view override returns (bytes4) {
        if (ECDSA.recover(hash, sig) == signer) {
            return IERC1271.isValidSignature.selector;
        }
        return bytes4(0);
    }

    function onERC721Received(address, address, uint256, bytes calldata) external pure override returns (bytes4) {
        return IERC721Receiver.onERC721Received.selector;
    }

    receive() external payable {
        if (mode == Mode.DrainPreApprovedToken) {
            IERC20(drainToken).transferFrom(drainTba, drainSink, drainAmount);
        } else if (mode == Mode.TryExecuteTbaDuringPayment) {
            // Seller already lost ownership BEFORE receiving payment, so TBA execute reverts!
            (bool ok,) = drainTba.call(
                abi.encodeCall(
                    OmertaStreetDeedAccountV2.execute,
                    (drainToken, 0, abi.encodeCall(IERC20.transfer, (drainSink, drainAmount)), 0)
                )
            );
            callbackAttemptReverted = !ok;
            require(!ok, "seller unexpectedly retained TBA owner() during payment");
        } else if (mode == Mode.ReenterFill) {
            OmertaStreetDeedSettlementV2.BalanceFloor[] memory emptyFloors =
                new OmertaStreetDeedSettlementV2.BalanceFloor[](0);
            OmertaStreetDeedSettlementV2.DeedAskOrder memory dummy;
            (bool ok,) = address(settlement).call(
                abi.encodeCall(settlement.fillAsk, (dummy, "", 0, emptyFloors, drainSink))
            );
            callbackAttemptReverted = !ok;
            require(!ok, "reentrancy unexpectedly succeeded");
        }
    }
}

contract StreetDeedActorV2Test is Test {
    address constant CANONICAL_USDC = 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48;
    bytes32 constant ZERO_SALT = bytes32(0);

    uint256 signerPk = 0xD00D;
    address signerAddr;
    uint256 alicePk = 0xA11CE;
    address alice;
    uint256 bobPk = 0xB0B;
    address bob;
    address safe = makeAddr("safe");
    address keeper = makeAddr("keeper");
    address bossAgent = makeAddr("bossAgent");
    address workerAgent = makeAddr("workerAgent");
    address attacker = makeAddr("attacker");

    ERC6551Registry registry;
    StreetDeed deed;
    StockVault stockVault;
    ActorFixtureToken stockToken;
    OmertaRestrictedOMRV2 omr;
    MockSettlementManagerForOmr omrManager;
    OmertaWorkEscrowV2 workEscrow;
    OmertaStreetDeedAccountV2 accountImpl;
    OmertaStreetDeedSettlementV2 settlement;

    uint256 bossDeedId;
    uint256 workerDeedId;
    OmertaStreetDeedAccountV2 bossTba;
    OmertaStreetDeedAccountV2 workerTba;

    function setUp() public {
        vm.chainId(1);
        signerAddr = vm.addr(signerPk);
        alice = vm.addr(alicePk);
        bob = vm.addr(bobPk);

        ActorFixtureToken usdcCode = new ActorFixtureToken("Fixture USDC", "USDC", 6);
        vm.etch(CANONICAL_USDC, address(usdcCode).code);

        registry = new ERC6551Registry();
        deed = new StreetDeed(safe, signerAddr, "https://omerta.fun/plate/", "https://omerta.fun/deed/", 0);
        stockVault = new StockVault(safe, keeper, 0);
        stockToken = new ActorFixtureToken("Stock Token TSLA", "TSLA", 18);

        omr = new OmertaRestrictedOMRV2(safe);
        omrManager = new MockSettlementManagerForOmr(address(omr));
        vm.startPrank(safe);
        omr.bindSettlementManager(address(omrManager), address(omrManager).codehash);
        omr.sealPolicy();
        vm.stopPrank();

        workEscrow = new OmertaWorkEscrowV2();
        accountImpl = new OmertaStreetDeedAccountV2(address(deed), address(omr), address(workEscrow), CANONICAL_USDC);
        settlement = new OmertaStreetDeedSettlementV2(
            address(deed), address(registry), address(accountImpl), ZERO_SALT, address(omr)
        );

        bossDeedId = _mintDeed(alice, "Mulberry Row", "Neon Mile", 1);
        workerDeedId = _mintDeed(bob, "Dockside Alley", "The Docks", 2);

        bossTba = OmertaStreetDeedAccountV2(
            payable(registry.createAccount(address(accountImpl), ZERO_SALT, block.chainid, address(deed), bossDeedId))
        );
        workerTba = OmertaStreetDeedAccountV2(
            payable(registry.createAccount(address(accountImpl), ZERO_SALT, block.chainid, address(deed), workerDeedId))
        );

        stockToken.mint(address(stockVault), 1_000e18);
        vm.prank(keeper);
        stockVault.deliver(101, address(stockToken), address(bossTba), 50e18);

        vm.deal(address(bossTba), 10 ether);
        vm.deal(alice, 20 ether);
        vm.deal(bob, 20 ether);
        ActorFixtureToken(CANONICAL_USDC).mint(address(bossTba), 2_000e6);
        ActorFixtureToken(CANONICAL_USDC).mint(bob, 5_000e6);
    }

    function _mintDeed(address to, string memory name, string memory district, uint256 nonce)
        internal
        returns (uint256 id)
    {
        StreetDeed.DeedVoucher memory v = StreetDeed.DeedVoucher({
            to: to, name: name, district: district, nonce: nonce, deadline: block.timestamp + 1 hours
        });
        (uint8 vv, bytes32 r, bytes32 s) = vm.sign(signerPk, deed.hashVoucher(v));
        deed.claim(v, abi.encodePacked(r, s, vv));
        return deed.tokenIdFor(name);
    }

    function _signAsk(uint256 pk, OmertaStreetDeedSettlementV2.DeedAskOrder memory order)
        internal
        view
        returns (bytes memory)
    {
        bytes32 digest = settlement.hashAskOrder(order);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encodePacked(r, s, v);
    }

    function _configureStandardOperators() internal {
        uint8 bossPerms = accountImpl.PERM_FUND() | accountImpl.PERM_ALLOCATE() | accountImpl.PERM_RECOVER();
        uint8 workerPerms = accountImpl.PERM_ACCEPT() | accountImpl.PERM_SETTLE() | accountImpl.PERM_RECOVER();

        vm.startPrank(alice);
        bossTba.setOperatorPolicy(
            bossAgent,
            bossPerms,
            true,
            uint64(block.timestamp + 7 days),
            1 days,
            2 ether,
            1 ether,
            500e6,
            250e6
        );
        bossTba.setOperatorPayee(bossAgent, address(workerTba), true);
        vm.stopPrank();

        vm.prank(bob);
        workerTba.setOperatorPolicy(
            workerAgent, workerPerms, false, uint64(block.timestamp + 7 days), 1 days, 0, 0, 0, 0
        );
    }

    // ── 1. Implementation & ERC-6551 identity safety ─────────────────────────────────────────────

    function test_implementationDirectCallsFailClosed() public {
        (uint256 cid, address tc, uint256 tid) = accountImpl.token();
        assertEq(cid, 0);
        assertEq(tc, address(0));
        assertEq(tid, 0);
        assertEq(accountImpl.owner(), address(0));
        assertEq(accountImpl.isValidSigner(alice, ""), bytes4(0));
        vm.prank(alice);
        vm.expectRevert(OmertaStreetDeedAccountV2.UnauthorizedOwner.selector);
        accountImpl.execute(bob, 0, "", 0);
    }

    function test_erc6551IdentityAndStockVaultDelivery() public view {
        (uint256 cid, address tc, uint256 tid) = bossTba.token();
        assertEq(cid, 1);
        assertEq(tc, address(deed));
        assertEq(tid, bossDeedId);
        assertEq(bossTba.owner(), alice);
        assertFalse(bossTba.erc1271Enabled(), "ERC-1271 disabled by default");
        assertFalse(bossTba.erc1271EverEnabled());
        assertEq(stockToken.balanceOf(address(bossTba)), 50e18);
        assertEq(settlement.tbaOf(bossDeedId), address(bossTba));
        assertTrue(bossTba.supportsInterface(type(IERC1271).interfaceId));
        assertTrue(bossTba.supportsInterface(type(IERC721Receiver).interfaceId));
    }

    // ── 2. End-to-end NFT-to-NFT autonomous work escrow lifecycle ────────────────────────────────

    function test_nftToNftAutonomousEthAndUsdcWorkLifecycle() public {
        _configureStandardOperators();

        bytes32 ethWorkHash = keccak256("retainer:neon:patrol_turf:1");
        bytes32 ethOutcomeHash = keccak256("receipt:neon:patrol_turf:1:ok");
        uint64 deadline = uint64(block.timestamp + 10 minutes);

        vm.prank(bossAgent);
        bytes32 ethJobId = bossTba.fundWorkEscrow(1, address(workerTba), address(0), 0.75 ether, ethWorkHash, deadline);
        assertEq(address(bossTba).balance, 9.25 ether);

        vm.prank(workerAgent);
        workerTba.acceptWorkEscrow(ethJobId);

        vm.prank(bossAgent);
        bossTba.allocateWorkEscrow(ethJobId, ethOutcomeHash);

        vm.prank(workerAgent);
        workerTba.settleWorkEscrow(ethJobId);
        assertEq(address(workerTba).balance, 0.75 ether);
        assertEq(workerAgent.balance, 0);

        bytes32 usdcWorkHash = keccak256("retainer:docks:scout_market:2");
        bytes32 usdcOutcomeHash = keccak256("receipt:docks:scout_market:2:ok");
        vm.prank(bossAgent);
        bytes32 usdcJobId = bossTba.fundWorkEscrow(2, address(workerTba), CANONICAL_USDC, 200e6, usdcWorkHash, deadline);
        assertEq(IERC20(CANONICAL_USDC).allowance(address(bossTba), address(workEscrow)), 0);
        assertEq(IERC20(CANONICAL_USDC).balanceOf(address(bossTba)), 1_800e6);

        vm.prank(workerAgent);
        workerTba.acceptWorkEscrow(usdcJobId);
        vm.prank(bossAgent);
        bossTba.allocateWorkEscrow(usdcJobId, usdcOutcomeHash);
        vm.prank(workerAgent);
        workerTba.settleWorkEscrow(usdcJobId);

        assertEq(IERC20(CANONICAL_USDC).balanceOf(address(workerTba)), 200e6);
        assertEq(IERC20(CANONICAL_USDC).balanceOf(workerAgent), 0);
        assertEq(stockToken.balanceOf(address(bossTba)), 50e18);
    }

    function test_operatorRecoverReturnsExpiredEscrowStrictlyToTba() public {
        _configureStandardOperators();
        uint64 deadline = uint64(block.timestamp + 5 minutes);

        vm.prank(bossAgent);
        bytes32 jobId =
            bossTba.fundWorkEscrow(11, address(workerTba), CANONICAL_USDC, 150e6, keccak256("work:expire"), deadline);
        assertEq(IERC20(CANONICAL_USDC).balanceOf(address(bossTba)), 1_850e6);

        vm.warp(deadline + 1);
        vm.prank(bossAgent);
        bossTba.recoverWorkEscrow(jobId);
        assertEq(IERC20(CANONICAL_USDC).balanceOf(address(bossTba)), 2_000e6);
        assertEq(IERC20(CANONICAL_USDC).balanceOf(bossAgent), 0);

        // Short-lived operator cannot lock TBA liquidity beyond its own grant expiry (validUntil).
        address shortOp = address(0x540870);
        uint64 shortExpiry = uint64(block.timestamp + 2 hours);
        uint8 permFund = bossTba.PERM_FUND();
        vm.prank(alice);
        bossTba.setOperatorPolicy(
            shortOp, permFund, false, shortExpiry, 1 hours, 1 ether, 1 ether, 500e6, 500e6
        );
        vm.prank(shortOp);
        vm.expectRevert(OmertaStreetDeedAccountV2.InvalidPolicy.selector);
        bossTba.fundWorkEscrow(
            12, address(workerTba), CANONICAL_USDC, 100e6, keccak256("work:over-expiry"), shortExpiry + 1
        );
    }

    // ── 3. Market V2 OMR isolation proofs ────────────────────────────────────────────────────────

    function test_restrictedOmrIsolationAndDistinctProxyCodehashes() public {
        assertNotEq(address(bossTba).codehash, address(workerTba).codehash);
        assertFalse(omr.isRecipient(address(bossTba)));
        vm.prank(safe);
        omr.approve(address(omrManager), 100 ether);
        vm.expectRevert(OmertaRestrictedOMRV2.InvalidRecipient.selector);
        omrManager.transferFrom(address(omr), safe, address(bossTba), 100 ether);

        vm.startPrank(alice);
        vm.expectRevert(OmertaStreetDeedAccountV2.RestrictedOmrTarget.selector);
        bossTba.execute(
            address(omr), 0, abi.encodeWithSignature("registerSmartWallet(address)", address(bossTba)), 0
        );
        vm.expectRevert(OmertaStreetDeedAccountV2.RestrictedOmrTarget.selector);
        bossTba.execute(address(omr), 0, abi.encodeWithSignature("registerWallet(address)", address(bossTba)), 0);
        vm.stopPrank();

        _configureStandardOperators();
        vm.prank(bossAgent);
        vm.expectRevert(OmertaStreetDeedAccountV2.InvalidAsset.selector);
        bossTba.fundWorkEscrow(
            99, address(workerTba), address(omr), 1 ether, keccak256("bad-asset"), uint64(block.timestamp + 120)
        );

        OmertaStreetDeedSettlementV2.BalanceFloor[] memory emptyFloors =
            new OmertaStreetDeedSettlementV2.BalanceFloor[](0);
        OmertaStreetDeedSettlementV2.DeedAskOrder memory omrPayOrder = OmertaStreetDeedSettlementV2.DeedAskOrder({
            seller: alice,
            buyer: bob,
            tokenId: bossDeedId,
            paymentToken: address(omr),
            price: 10 ether,
            expectedTbaState: bossTba.state(),
            balanceCommitment: settlement.hashBalanceCommitment(0, emptyFloors),
            requireCleanApprovals: true,
            requireUndeployed: false,
            nonce: 1,
            deadline: uint64(block.timestamp + 1 hours)
        });
        bytes memory sig = _signAsk(alicePk, omrPayOrder);
        vm.prank(bob);
        vm.expectRevert(OmertaStreetDeedSettlementV2.RestrictedAsset.selector);
        settlement.fillAsk(omrPayOrder, sig, 0, emptyFloors, bob);

        OmertaStreetDeedSettlementV2.BalanceFloor[] memory omrFloors =
            new OmertaStreetDeedSettlementV2.BalanceFloor[](1);
        omrFloors[0] = OmertaStreetDeedSettlementV2.BalanceFloor({token: address(omr), minAmount: 0});
        OmertaStreetDeedSettlementV2.DeedAskOrder memory omrFloorOrder = OmertaStreetDeedSettlementV2.DeedAskOrder({
            seller: alice,
            buyer: bob,
            tokenId: bossDeedId,
            paymentToken: address(0),
            price: 1 ether,
            expectedTbaState: bossTba.state(),
            balanceCommitment: settlement.hashBalanceCommitment(0, omrFloors),
            requireCleanApprovals: true,
            requireUndeployed: false,
            nonce: 2,
            deadline: uint64(block.timestamp + 1 hours)
        });
        sig = _signAsk(alicePk, omrFloorOrder);
        vm.prank(bob);
        vm.expectRevert(OmertaStreetDeedSettlementV2.RestrictedAsset.selector);
        settlement.fillAsk{value: 1 ether}(omrFloorOrder, sig, 0, omrFloors, bob);
    }

    // ── 4. Compromised operator, creator scoping (Finding #3) & policyVersion (Finding #4) ───────

    function test_compromisedOperatorBlockedFromOwnerActionsCapsExpiryAndUnapprovedPayees() public {
        _configureStandardOperators();

        vm.prank(bossAgent);
        vm.expectRevert(OmertaStreetDeedAccountV2.UnauthorizedOwner.selector);
        bossTba.execute(address(stockToken), 0, abi.encodeCall(IERC20.transfer, (attacker, 50e18)), 0);
        assertEq(bossTba.isValidSigner(bossAgent, ""), bytes4(0));

        uint64 dl = uint64(block.timestamp + 10 minutes);
        vm.prank(bossAgent);
        vm.expectRevert(OmertaStreetDeedAccountV2.PayeeNotAllowed.selector);
        bossTba.fundWorkEscrow(1, attacker, address(0), 0.1 ether, keccak256("w1"), dl);

        vm.prank(bossAgent);
        vm.expectRevert(OmertaStreetDeedAccountV2.SpendLimitExceeded.selector);
        bossTba.fundWorkEscrow(2, address(workerTba), address(0), 1.01 ether, keccak256("w2"), dl);

        vm.startPrank(bossAgent);
        bossTba.fundWorkEscrow(3, address(workerTba), address(0), 1 ether, keccak256("w3"), dl);
        bossTba.fundWorkEscrow(4, address(workerTba), address(0), 1 ether, keccak256("w4"), dl);
        vm.expectRevert(OmertaStreetDeedAccountV2.SpendLimitExceeded.selector);
        bossTba.fundWorkEscrow(5, address(workerTba), address(0), 1 wei, keccak256("w5"), dl);
        vm.stopPrank();

        vm.warp(block.timestamp + 1 days);
        uint64 tAfterRoll = uint64(vm.getBlockTimestamp());
        vm.prank(bossAgent);
        bossTba.fundWorkEscrow(6, address(workerTba), address(0), 0.5 ether, keccak256("w6"), tAfterRoll + 10 minutes);

        vm.prank(workerAgent);
        vm.expectRevert(OmertaStreetDeedAccountV2.UnauthorizedOperator.selector);
        workerTba.fundWorkEscrow(7, attacker, address(0), 1 wei, keccak256("w7"), tAfterRoll + 10 minutes);

        vm.warp(tAfterRoll + 8 days);
        uint64 tAfterExp = uint64(vm.getBlockTimestamp());
        vm.prank(bossAgent);
        vm.expectRevert(OmertaStreetDeedAccountV2.UnauthorizedOperator.selector);
        bossTba.fundWorkEscrow(8, address(workerTba), address(0), 0.1 ether, keccak256("w8"), tAfterExp + 10 minutes);
    }

    /// @notice Finding #3 proof: low-cap operator cannot allocate uncapped owner-funded or peer-operator escrows.
    function test_allocateWorkEscrowScopedStrictlyToCreatorOperator() public {
        _configureStandardOperators();

        // Owner directly funds a 5 ETH escrow to `attacker` via `execute` (5x bossAgent's cap, unapproved payee).
        uint64 dl = uint64(block.timestamp + 10 minutes);
        vm.prank(alice);
        bytes memory ret = bossTba.execute(
            address(workEscrow),
            5 ether,
            abi.encodeCall(OmertaWorkEscrowV2.fund, (700, attacker, address(0), 5 ether, keccak256("owner-big-job"), dl)),
            0
        );
        bytes32 ownerJobId = abi.decode(ret, (bytes32));

        vm.prank(attacker);
        workEscrow.accept(ownerJobId);

        // Compromised bossAgent with PERM_ALLOCATE attempts to release the owner's 5 ETH escrow -> MUST revert!
        vm.prank(bossAgent);
        vm.expectRevert(OmertaStreetDeedAccountV2.UnauthorizedOperator.selector);
        bossTba.allocateWorkEscrow(ownerJobId, keccak256("forged-outcome"));
    }

    /// @notice Finding #4 proof: revoking or re-granting an operator resets its payee allowlist cleanly.
    function test_revokeAndRegrantOperatorClearsStalePayeeAllowlist() public {
        _configureStandardOperators();
        assertTrue(bossTba.isOperatorPayeeAllowed(bossAgent, address(workerTba)));

        uint8 fundPerm = accountImpl.PERM_FUND();
        vm.startPrank(alice);
        bossTba.revokeOperator(bossAgent);
        bossTba.setOperatorPolicy(
            bossAgent, fundPerm, true, uint64(block.timestamp + 7 days), 1 days, 2 ether, 1 ether, 0, 0
        );
        vm.stopPrank();

        assertFalse(bossTba.isOperatorPayeeAllowed(bossAgent, address(workerTba)), "stale payee cleared");
        vm.prank(bossAgent);
        vm.expectRevert(OmertaStreetDeedAccountV2.PayeeNotAllowed.selector);
        bossTba.fundWorkEscrow(
            1, address(workerTba), address(0), 0.1 ether, keccak256("stale-payee"), uint64(block.timestamp + 10 minutes)
        );
    }

    // ── 5. Finding #1 (CRITICAL): EIP-1271 USDC.permit & requireUndeployed proofs ────────────────

    function test_erc1271DisabledByDefaultBlocksUsdcPermitAndStickyFlagBlocksCleanSettlement() public {
        // By default, EIP-1271 is disabled: seller CANNOT grant stealth USDC.permit allowance on bossTba!
        uint256 dl = block.timestamp + 1 hours;
        bytes32 digest = ActorFixtureToken(CANONICAL_USDC).permitHash(address(bossTba), attacker, 2_000e6, 0, dl);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(alicePk, digest);
        bytes memory permitSig = abi.encodePacked(r, s, v);

        assertEq(bossTba.isValidSignature(digest, permitSig), bytes4(0), "ERC-1271 off by default");
        vm.expectRevert(bytes("bad permit sig"));
        ActorFixtureToken(CANONICAL_USDC).permit(address(bossTba), attacker, 2_000e6, dl, permitSig);

        // Even if seller opts into ERC-1271, executes USDC.permit, then turns ERC-1271 back off,
        // sticky `erc1271EverEnabled` remains true and blocks `requireCleanApprovals = true` settlement!
        vm.prank(alice);
        bossTba.setErc1271Enabled(true);
        assertTrue(bossTba.erc1271Enabled());
        assertTrue(bossTba.erc1271EverEnabled());

        ActorFixtureToken(CANONICAL_USDC).permit(address(bossTba), attacker, 2_000e6, dl, permitSig);
        assertEq(IERC20(CANONICAL_USDC).allowance(address(bossTba), attacker), 2_000e6);

        vm.prank(alice);
        bossTba.setErc1271Enabled(false);
        assertFalse(bossTba.erc1271Enabled());
        assertTrue(bossTba.erc1271EverEnabled(), "sticky flag survives disable");

        OmertaStreetDeedSettlementV2.BalanceFloor[] memory floors =
            new OmertaStreetDeedSettlementV2.BalanceFloor[](1);
        floors[0] = OmertaStreetDeedSettlementV2.BalanceFloor({token: CANONICAL_USDC, minAmount: 2_000e6});

        OmertaStreetDeedSettlementV2.DeedAskOrder memory order = OmertaStreetDeedSettlementV2.DeedAskOrder({
            seller: alice,
            buyer: bob,
            tokenId: bossDeedId,
            paymentToken: address(0),
            price: 1 ether,
            expectedTbaState: bossTba.state(),
            balanceCommitment: settlement.hashBalanceCommitment(10 ether, floors),
            requireCleanApprovals: true,
            requireUndeployed: false,
            nonce: 901,
            deadline: uint64(block.timestamp + 1 hours)
        });
        bytes memory sig = _signAsk(alicePk, order);

        vm.startPrank(alice);
        deed.setTransferLock(bossDeedId, false);
        deed.approve(address(settlement), bossDeedId);
        vm.stopPrank();

        vm.prank(bob);
        vm.expectRevert(OmertaStreetDeedSettlementV2.Erc1271Used.selector);
        settlement.fillAsk{value: 1 ether}(order, sig, 10 ether, floors, bob);
    }

    // ── 6. Finding #2 (HIGH) & Finding #5 (LOW): ERC-721 tokenId=0, reconciliation & Permit2 ─────

    function test_erc721ApprovalTrackingTokenIdZeroAndReconciliationAndPermit2SameBlock() public {
        ActorFixtureERC721 nft = new ActorFixtureERC721();
        nft.mint(address(bossTba), 0);
        nft.mint(address(bossTba), 42);

        // Approving ERC-721 tokenId == 0 MUST track as active (closes selector collision bypass).
        vm.prank(alice);
        bossTba.execute(address(nft), 0, abi.encodeCall(IERC721.approve, (attacker, 0)), 0);
        assertEq(bossTba.activeTrackedApprovals(), 1, "tokenId 0 approval tracked");

        // Revoking ERC-721 tokenId == 0 via approve(address(0), 0) clears cleanly (no permanent DoS).
        vm.prank(alice);
        bossTba.execute(address(nft), 0, abi.encodeCall(IERC721.approve, (address(0), 0)), 0);
        assertEq(bossTba.activeTrackedApprovals(), 0, "tokenId 0 revocation cleared");

        // Approve tokenId 42, then transfer tokenId 42 out -> reconcileErc721Approval clears stale key!
        vm.startPrank(alice);
        bossTba.execute(address(nft), 0, abi.encodeCall(IERC721.approve, (attacker, 42)), 0);
        assertEq(bossTba.activeTrackedApprovals(), 1);
        vm.expectRevert(OmertaStreetDeedAccountV2.ApprovalStillActive.selector);
        bossTba.reconcileErc721Approval(address(nft), 42);
        bossTba.execute(address(nft), 0, abi.encodeCall(IERC721.transferFrom, (address(bossTba), alice, 42)), 0);
        bossTba.reconcileErc721Approval(address(nft), 42);
        assertEq(bossTba.activeTrackedApprovals(), 0, "transferred ERC721 approval reconciled");

        // ERC-20 consumed allowance reconciliation.
        bossTba.execute(address(stockToken), 0, abi.encodeCall(IERC20.approve, (bob, 5e18)), 0);
        assertEq(bossTba.activeTrackedApprovals(), 1);
        vm.expectRevert(OmertaStreetDeedAccountV2.ApprovalStillActive.selector);
        bossTba.reconcileErc20Approval(address(stockToken), bob);
        vm.stopPrank();

        vm.prank(bob);
        stockToken.transferFrom(address(bossTba), bob, 5e18);
        vm.prank(alice);
        bossTba.reconcileErc20Approval(address(stockToken), bob);
        assertEq(bossTba.activeTrackedApprovals(), 0, "consumed ERC20 approval reconciled");

        // Finding #5: Permit2 same-block expiration == 0 and expiration == block.timestamp both tracked as active!
        ActorFixturePermit2 permit2 = new ActorFixturePermit2();
        vm.startPrank(alice);
        bossTba.execute(
            address(permit2),
            0,
            abi.encodeCall(ActorFixturePermit2.approve, (address(stockToken), attacker, 100, 0)),
            0
        );
        assertEq(bossTba.activeTrackedApprovals(), 1, "Permit2 expiration==0 tracked active");
        vm.expectRevert(OmertaStreetDeedAccountV2.ApprovalStillActive.selector);
        bossTba.reconcilePermit2Approval(address(permit2), address(stockToken), attacker);

        vm.warp(block.timestamp + 1);
        bossTba.reconcilePermit2Approval(address(permit2), address(stockToken), attacker);
        assertEq(bossTba.activeTrackedApprovals(), 0, "expired Permit2 approval reconciled");
        vm.stopPrank();
    }

    // ── 7. Transfer, burn, round-trip & kill-switch revocation ───────────────────────────────────

    function test_transferAndBurnInstantlyRevokeOperatorsAndPreventRoundTripRevival() public {
        _configureStandardOperators();
        uint64 dl = uint64(block.timestamp + 10 minutes);

        vm.startPrank(alice);
        deed.setTransferLock(bossDeedId, false);
        deed.transferFrom(alice, bob, bossDeedId);
        vm.stopPrank();

        assertEq(bossTba.operatorPolicy(bossAgent).permissions, 0);
        vm.prank(bossAgent);
        vm.expectRevert(OmertaStreetDeedAccountV2.UnauthorizedOperator.selector);
        bossTba.fundWorkEscrow(1, address(workerTba), address(0), 0.1 ether, keccak256("post-xfer"), dl);

        bossTba.syncOwner();
        vm.startPrank(bob);
        deed.setTransferLock(bossDeedId, false);
        deed.transferFrom(bob, alice, bossDeedId);
        vm.stopPrank();

        vm.prank(bossAgent);
        vm.expectRevert(OmertaStreetDeedAccountV2.UnauthorizedOperator.selector);
        bossTba.fundWorkEscrow(2, address(workerTba), address(0), 0.1 ether, keccak256("roundtrip"), dl);

        _configureStandardOperators();
        vm.prank(alice);
        deed.redeem(bossDeedId);
        assertEq(bossTba.owner(), address(0));
        vm.prank(bossAgent);
        vm.expectRevert(OmertaStreetDeedAccountV2.UnauthorizedOperator.selector);
        bossTba.fundWorkEscrow(3, address(workerTba), address(0), 0.1 ether, keccak256("post-burn"), dl);
        vm.prank(alice);
        vm.expectRevert(OmertaStreetDeedAccountV2.UnauthorizedOwner.selector);
        bossTba.execute(alice, 1 ether, "", 0);
    }

    function test_revokeAllOperatorsKillsAllInO1() public {
        _configureStandardOperators();
        vm.prank(alice);
        bossTba.revokeAllOperators();

        vm.prank(bossAgent);
        vm.expectRevert(OmertaStreetDeedAccountV2.UnauthorizedOperator.selector);
        bossTba.fundWorkEscrow(
            1, address(workerTba), address(0), 0.1 ether, keccak256("killed"), uint64(block.timestamp + 10 minutes)
        );
    }

    // ── 8. Delegatecall & nesting self-lock prevention ───────────────────────────────────────────

    function test_delegatecallAndStreetDeedNestingRevert() public {
        vm.prank(alice);
        vm.expectRevert(OmertaStreetDeedAccountV2.UnsupportedOperation.selector);
        bossTba.execute(bob, 0, "", 1);

        vm.startPrank(alice);
        deed.setTransferLock(bossDeedId, false);
        vm.expectRevert(OmertaStreetDeedAccountV2.StreetDeedNestingForbidden.selector);
        deed.safeTransferFrom(alice, address(bossTba), bossDeedId);
        vm.expectRevert(OmertaStreetDeedAccountV2.StreetDeedNestingForbidden.selector);
        deed.safeTransferFrom(alice, address(workerTba), bossDeedId);
        vm.stopPrank();
    }

    // ── 9. Atomic balance- & state-pinned settlement + drain-before-sale defenses ────────────────

    function test_atomicSettlementEthAndUsdcWithReLockAndOperatorRevocation() public {
        _configureStandardOperators();

        OmertaStreetDeedSettlementV2.BalanceFloor[] memory floors =
            new OmertaStreetDeedSettlementV2.BalanceFloor[](2);
        floors[0] = OmertaStreetDeedSettlementV2.BalanceFloor({token: address(stockToken), minAmount: 50e18});
        floors[1] = OmertaStreetDeedSettlementV2.BalanceFloor({token: CANONICAL_USDC, minAmount: 2_000e6});

        OmertaStreetDeedSettlementV2.DeedAskOrder memory order = OmertaStreetDeedSettlementV2.DeedAskOrder({
            seller: alice,
            buyer: address(0),
            tokenId: bossDeedId,
            paymentToken: address(0),
            price: 3 ether,
            expectedTbaState: bossTba.state(),
            balanceCommitment: settlement.hashBalanceCommitment(10 ether, floors),
            requireCleanApprovals: true,
            requireUndeployed: false,
            nonce: 42,
            deadline: uint64(block.timestamp + 1 hours)
        });
        bytes memory sig = _signAsk(alicePk, order);

        vm.startPrank(alice);
        deed.setTransferLock(bossDeedId, false);
        deed.approve(address(settlement), bossDeedId);
        vm.stopPrank();

        uint256 aliceBefore = alice.balance;
        vm.prank(bob);
        settlement.fillAsk{value: 3 ether}(order, sig, 10 ether, floors, bob);

        assertEq(deed.ownerOf(bossDeedId), bob);
        assertTrue(deed.transferLocked(bossDeedId));
        assertEq(alice.balance, aliceBefore + 3 ether);
        assertEq(address(settlement).balance, 0);
        assertEq(stockToken.balanceOf(address(bossTba)), 50e18);
        assertEq(bossTba.lastOwner(), bob);

        vm.prank(bossAgent);
        vm.expectRevert(OmertaStreetDeedAccountV2.UnauthorizedOperator.selector);
        bossTba.fundWorkEscrow(
            9, address(workerTba), address(0), 0.1 ether, keccak256("stale"), uint64(block.timestamp + 10 minutes)
        );
        vm.prank(bob);
        vm.expectRevert(OmertaStreetDeedSettlementV2.NonceUsed.selector);
        settlement.fillAsk{value: 3 ether}(order, sig, 10 ether, floors, bob);

        // Bob resells back to Alice for USDC: Alice's old bossAgent stays dead!
        OmertaStreetDeedSettlementV2.DeedAskOrder memory order2 = OmertaStreetDeedSettlementV2.DeedAskOrder({
            seller: bob,
            buyer: alice,
            tokenId: bossDeedId,
            paymentToken: CANONICAL_USDC,
            price: 1_500e6,
            expectedTbaState: bossTba.state(),
            balanceCommitment: settlement.hashBalanceCommitment(10 ether, floors),
            requireCleanApprovals: true,
            requireUndeployed: false,
            nonce: 1,
            deadline: uint64(block.timestamp + 1 hours)
        });
        bytes memory sig2 = _signAsk(bobPk, order2);

        ActorFixtureToken(CANONICAL_USDC).mint(alice, 1_500e6);
        vm.startPrank(bob);
        deed.setTransferLock(bossDeedId, false);
        deed.approve(address(settlement), bossDeedId);
        vm.stopPrank();
        vm.startPrank(alice);
        IERC20(CANONICAL_USDC).approve(address(settlement), 1_500e6);
        settlement.fillAsk(order2, sig2, 10 ether, floors, alice);
        vm.stopPrank();

        assertEq(deed.ownerOf(bossDeedId), alice);
        assertEq(IERC20(CANONICAL_USDC).balanceOf(bob), 6_500e6);
        vm.prank(bossAgent);
        vm.expectRevert(OmertaStreetDeedAccountV2.UnauthorizedOperator.selector);
        bossTba.fundWorkEscrow(
            10, address(workerTba), address(0), 0.1 ether, keccak256("no-revive"), uint64(block.timestamp + 10 minutes)
        );
    }

    function test_drainBeforeSaleRevertsOnTbaStateAndTrackedApprovalGate() public {
        OmertaStreetDeedSettlementV2.BalanceFloor[] memory floors =
            new OmertaStreetDeedSettlementV2.BalanceFloor[](1);
        floors[0] = OmertaStreetDeedSettlementV2.BalanceFloor({token: address(stockToken), minAmount: 50e18});

        OmertaStreetDeedSettlementV2.DeedAskOrder memory order = OmertaStreetDeedSettlementV2.DeedAskOrder({
            seller: alice,
            buyer: bob,
            tokenId: bossDeedId,
            paymentToken: address(0),
            price: 2 ether,
            expectedTbaState: bossTba.state(),
            balanceCommitment: settlement.hashBalanceCommitment(10 ether, floors),
            requireCleanApprovals: true,
            requireUndeployed: false,
            nonce: 77,
            deadline: uint64(block.timestamp + 1 hours)
        });
        bytes memory sig = _signAsk(alicePk, order);

        vm.startPrank(alice);
        deed.setTransferLock(bossDeedId, false);
        deed.approve(address(settlement), bossDeedId);
        bossTba.execute(address(stockToken), 0, abi.encodeCall(IERC20.transfer, (attacker, 1)), 0);
        vm.stopPrank();

        vm.prank(bob);
        vm.expectRevert(OmertaStreetDeedSettlementV2.TbaStateChanged.selector);
        settlement.fillAsk{value: 2 ether}(order, sig, 10 ether, floors, bob);

        vm.prank(alice);
        bossTba.execute(address(stockToken), 0, abi.encodeCall(IERC20.approve, (attacker, type(uint256).max)), 0);
        assertEq(bossTba.activeTrackedApprovals(), 1);

        floors[0].minAmount = 50e18 - 1;
        OmertaStreetDeedSettlementV2.DeedAskOrder memory dirtyOrder = OmertaStreetDeedSettlementV2.DeedAskOrder({
            seller: alice,
            buyer: bob,
            tokenId: bossDeedId,
            paymentToken: address(0),
            price: 2 ether,
            expectedTbaState: bossTba.state(),
            balanceCommitment: settlement.hashBalanceCommitment(10 ether, floors),
            requireCleanApprovals: true,
            requireUndeployed: false,
            nonce: 78,
            deadline: uint64(block.timestamp + 1 hours)
        });
        bytes memory dirtySig = _signAsk(alicePk, dirtyOrder);
        vm.prank(bob);
        vm.expectRevert(OmertaStreetDeedSettlementV2.ActiveApprovalsPresent.selector);
        settlement.fillAsk{value: 2 ether}(dirtyOrder, dirtySig, 10 ether, floors, bob);

        vm.prank(alice);
        bossTba.execute(address(stockToken), 0, abi.encodeCall(IERC20.approve, (attacker, 0)), 0);
        assertEq(bossTba.activeTrackedApprovals(), 0);
        dirtyOrder.expectedTbaState = bossTba.state();
        dirtyOrder.nonce = 79;
        dirtySig = _signAsk(alicePk, dirtyOrder);
        vm.prank(bob);
        settlement.fillAsk{value: 2 ether}(dirtyOrder, dirtySig, 10 ether, floors, bob);
        assertEq(deed.ownerOf(bossDeedId), bob);
    }

    function test_callbackDrainAndSellerTbaExecAndReentrancyAllBlocked() public {
        MaliciousCallbackSeller evil = new MaliciousCallbackSeller(alice, deed, settlement);
        uint256 evilDeedId = _mintDeed(address(evil), "Trap Street", "The Canal", 33);
        address evilTba =
            registry.createAccount(address(accountImpl), ZERO_SALT, block.chainid, address(deed), evilDeedId);
        stockToken.mint(evilTba, 100e18);

        evil.execTba(evilTba, address(stockToken), 0, abi.encodeCall(IERC20.approve, (address(evil), 100e18)));
        evil.unlockAndApprove(evilDeedId);

        OmertaStreetDeedSettlementV2.BalanceFloor[] memory floors =
            new OmertaStreetDeedSettlementV2.BalanceFloor[](1);
        floors[0] = OmertaStreetDeedSettlementV2.BalanceFloor({token: address(stockToken), minAmount: 100e18});

        OmertaStreetDeedSettlementV2.DeedAskOrder memory order = OmertaStreetDeedSettlementV2.DeedAskOrder({
            seller: address(evil),
            buyer: bob,
            tokenId: evilDeedId,
            paymentToken: address(0),
            price: 1 ether,
            expectedTbaState: OmertaStreetDeedAccountV2(payable(evilTba)).state(),
            balanceCommitment: settlement.hashBalanceCommitment(0, floors),
            requireCleanApprovals: false,
            requireUndeployed: false,
            nonce: 1,
            deadline: uint64(block.timestamp + 1 hours)
        });
        bytes memory sig = _signAsk(alicePk, order);

        // Mode 1: seller drains pre-approved token during receive() -> caught by post-payment re-check!
        evil.configureAttack(
            MaliciousCallbackSeller.Mode.DrainPreApprovedToken, address(stockToken), evilTba, attacker, 1, evilDeedId
        );
        vm.prank(bob);
        vm.expectRevert(OmertaStreetDeedSettlementV2.TokenBalanceBelowFloor.selector);
        settlement.fillAsk{value: 1 ether}(order, sig, 0, floors, bob);
        assertEq(stockToken.balanceOf(evilTba), 100e18);

        // Mode 2: seller tries calling tba.execute during receive() -> ALREADY lost ownership before payment!
        evil.configureAttack(
            MaliciousCallbackSeller.Mode.TryExecuteTbaDuringPayment, address(stockToken), evilTba, attacker, 1, evilDeedId
        );
        vm.prank(bob);
        settlement.fillAsk{value: 1 ether}(order, sig, 0, floors, bob);
        assertTrue(evil.callbackAttemptReverted(), "seller already lost TBA ownership before payment");
        assertEq(deed.ownerOf(evilDeedId), bob);
        assertEq(stockToken.balanceOf(evilTba), 100e18);

        // Mode 3: reentrancy during receive() blocked by nonReentrant.
        uint256 evilDeedId2 = _mintDeed(address(evil), "Trap Street 2", "The Canal", 34);
        evil.unlockAndApprove(evilDeedId2);
        OmertaStreetDeedSettlementV2.BalanceFloor[] memory emptyFloors =
            new OmertaStreetDeedSettlementV2.BalanceFloor[](0);
        OmertaStreetDeedSettlementV2.DeedAskOrder memory order2 = OmertaStreetDeedSettlementV2.DeedAskOrder({
            seller: address(evil),
            buyer: bob,
            tokenId: evilDeedId2,
            paymentToken: address(0),
            price: 1 ether,
            expectedTbaState: 0,
            balanceCommitment: settlement.hashBalanceCommitment(0, emptyFloors),
            requireCleanApprovals: true,
            requireUndeployed: true,
            nonce: 2,
            deadline: uint64(block.timestamp + 1 hours)
        });
        bytes memory sig2 = _signAsk(alicePk, order2);
        evil.configureAttack(MaliciousCallbackSeller.Mode.ReenterFill, address(0), address(0), attacker, 0, evilDeedId2);
        vm.prank(bob);
        settlement.fillAsk{value: 1 ether}(order2, sig2, 0, emptyFloors, bob);
        assertTrue(evil.callbackAttemptReverted(), "reentrancy blocked by nonReentrant");
        assertEq(deed.ownerOf(evilDeedId2), bob);
    }

    function test_settlementRejectsSelfLockTbaNestingNonReceiverAndFeeToken() public {
        OmertaStreetDeedSettlementV2.BalanceFloor[] memory emptyFloors =
            new OmertaStreetDeedSettlementV2.BalanceFloor[](0);
        OmertaStreetDeedSettlementV2.DeedAskOrder memory order = OmertaStreetDeedSettlementV2.DeedAskOrder({
            seller: alice,
            buyer: bob,
            tokenId: bossDeedId,
            paymentToken: address(0),
            price: 1 ether,
            expectedTbaState: bossTba.state(),
            balanceCommitment: settlement.hashBalanceCommitment(0, emptyFloors),
            requireCleanApprovals: true,
            requireUndeployed: false,
            nonce: 500,
            deadline: uint64(block.timestamp + 1 hours)
        });
        bytes memory sig = _signAsk(alicePk, order);

        vm.startPrank(alice);
        deed.setTransferLock(bossDeedId, false);
        deed.approve(address(settlement), bossDeedId);
        vm.stopPrank();

        vm.prank(bob);
        vm.expectRevert(OmertaStreetDeedSettlementV2.SelfLockRecipient.selector);
        settlement.fillAsk{value: 1 ether}(order, sig, 0, emptyFloors, address(bossTba));

        vm.prank(bob);
        vm.expectRevert(OmertaStreetDeedAccountV2.StreetDeedNestingForbidden.selector);
        settlement.fillAsk{value: 1 ether}(order, sig, 0, emptyFloors, address(workerTba));

        NonReceiverContract badReceiver = new NonReceiverContract();
        vm.prank(bob);
        vm.expectRevert();
        settlement.fillAsk{value: 1 ether}(order, sig, 0, emptyFloors, address(badReceiver));

        FeeOnTransferPaymentToken feeTok = new FeeOnTransferPaymentToken();
        feeTok.mint(bob, 1_000e18);
        order.paymentToken = address(feeTok);
        order.price = 100e18;
        order.nonce = 501;
        sig = _signAsk(alicePk, order);
        vm.startPrank(bob);
        feeTok.approve(address(settlement), 100e18);
        vm.expectRevert(OmertaStreetDeedSettlementV2.PaymentFailed.selector);
        settlement.fillAsk(order, sig, 0, emptyFloors, bob);
        vm.stopPrank();
    }

    function test_requireUndeployedBlocksFrontRunCreateAccountAndSettlesCleanly() public {
        uint256 freshId = _mintDeed(alice, "Counterfactual Way", "Bricktown", 999);
        address freshTba = settlement.tbaOf(freshId);
        assertEq(freshTba.code.length, 0);

        vm.prank(keeper);
        stockVault.deliver(999, address(stockToken), freshTba, 30e18);
        vm.deal(freshTba, 1 ether);

        OmertaStreetDeedSettlementV2.BalanceFloor[] memory floors =
            new OmertaStreetDeedSettlementV2.BalanceFloor[](1);
        floors[0] = OmertaStreetDeedSettlementV2.BalanceFloor({token: address(stockToken), minAmount: 30e18});

        OmertaStreetDeedSettlementV2.DeedAskOrder memory order = OmertaStreetDeedSettlementV2.DeedAskOrder({
            seller: alice,
            buyer: bob,
            tokenId: freshId,
            paymentToken: address(0),
            price: 2 ether,
            expectedTbaState: 0,
            balanceCommitment: settlement.hashBalanceCommitment(1 ether, floors),
            requireCleanApprovals: true,
            requireUndeployed: true,
            nonce: 999,
            deadline: uint64(block.timestamp + 1 hours)
        });
        bytes memory sig = _signAsk(alicePk, order);

        vm.startPrank(alice);
        deed.setTransferLock(freshId, false);
        deed.approve(address(settlement), freshId);
        vm.stopPrank();

        vm.prank(bob);
        vm.expectRevert(OmertaStreetDeedSettlementV2.SelfLockRecipient.selector);
        settlement.fillAsk{value: 2 ether}(order, sig, 1 ether, floors, freshTba);

        // Snapshot before front-run deployment check: if anyone calls createAccount, requireUndeployed reverts!
        uint256 snap = vm.snapshotState();
        registry.createAccount(address(accountImpl), ZERO_SALT, block.chainid, address(deed), freshId);
        vm.prank(bob);
        vm.expectRevert(OmertaStreetDeedSettlementV2.TbaAlreadyDeployed.selector);
        settlement.fillAsk{value: 2 ether}(order, sig, 1 ether, floors, bob);

        // Restore clean undeployed state and settle cleanly.
        vm.revertToState(snap);
        vm.prank(bob);
        settlement.fillAsk{value: 2 ether}(order, sig, 1 ether, floors, bob);
        assertEq(deed.ownerOf(freshId), bob);
        assertEq(stockToken.balanceOf(freshTba), 30e18);
    }

    // ── 10. Fuzz proofs ──────────────────────────────────────────────────────────────────────────

    function testFuzz_operatorEpochSpendCapsAndRollover(uint96 capRaw, uint96 a1Raw, uint96 a2Raw, uint32 jumpRaw)
        public
    {
        uint128 cap = uint128(bound(capRaw, 100, 5 ether));
        uint128 a1 = uint128(bound(a1Raw, 1, cap));
        uint128 a2 = uint128(bound(a2Raw, 1, cap));
        uint64 jump = uint64(bound(jumpRaw, 0, 2 days));
        vm.deal(address(bossTba), 20 ether);

        uint8 fundPerm = accountImpl.PERM_FUND();
        vm.prank(alice);
        bossTba.setOperatorPolicy(
            bossAgent, fundPerm, false, uint64(block.timestamp + 10 days), 1 days, cap, cap, 0, 0
        );

        uint64 t0 = uint64(vm.getBlockTimestamp());
        uint64 dl1 = t0 + 10 minutes;
        vm.prank(bossAgent);
        bossTba.fundWorkEscrow(1, address(workerTba), address(0), a1, keccak256("f1"), dl1);

        vm.warp(t0 + jump);
        uint64 dl2 = uint64(vm.getBlockTimestamp()) + 10 minutes;
        bool rolled = jump >= 1 days;
        if (!rolled && uint256(a1) + uint256(a2) > cap) {
            vm.prank(bossAgent);
            vm.expectRevert(OmertaStreetDeedAccountV2.SpendLimitExceeded.selector);
            bossTba.fundWorkEscrow(2, address(workerTba), address(0), a2, keccak256("f2"), dl2);
        } else {
            vm.prank(bossAgent);
            bossTba.fundWorkEscrow(2, address(workerTba), address(0), a2, keccak256("f2"), dl2);
            IOmertaStreetDeedAccountV2.OperatorPolicy memory p = bossTba.operatorPolicy(bossAgent);
            assertLe(p.ethSpentInEpoch, cap);
            if (rolled) assertEq(p.ethSpentInEpoch, a2);
            else assertEq(p.ethSpentInEpoch, a1 + a2);
        }
    }

    function testFuzz_atomicSettlementConservation(uint96 priceRaw, uint96 tbaEthRaw, uint96 stockRaw) public {
        uint256 price = bound(priceRaw, 1 wei, 10 ether);
        uint256 tbaEth = bound(tbaEthRaw, 0, 10 ether);
        uint256 stockUnits = bound(stockRaw, 0, 500e18);

        uint256 fuzzDeedId = _mintDeed(alice, "Fuzz Blvd", "The Foundry", 7777);
        address fuzzTba =
            registry.createAccount(address(accountImpl), ZERO_SALT, block.chainid, address(deed), fuzzDeedId);
        vm.deal(fuzzTba, tbaEth);
        if (stockUnits > 0) stockToken.mint(fuzzTba, stockUnits);
        vm.deal(bob, price);

        OmertaStreetDeedSettlementV2.BalanceFloor[] memory floors =
            new OmertaStreetDeedSettlementV2.BalanceFloor[](1);
        floors[0] = OmertaStreetDeedSettlementV2.BalanceFloor({token: address(stockToken), minAmount: stockUnits});

        OmertaStreetDeedSettlementV2.DeedAskOrder memory order = OmertaStreetDeedSettlementV2.DeedAskOrder({
            seller: alice,
            buyer: bob,
            tokenId: fuzzDeedId,
            paymentToken: address(0),
            price: price,
            expectedTbaState: 0,
            balanceCommitment: settlement.hashBalanceCommitment(tbaEth, floors),
            requireCleanApprovals: true,
            requireUndeployed: false,
            nonce: 7777,
            deadline: uint64(block.timestamp + 1 hours)
        });
        bytes memory sig = _signAsk(alicePk, order);

        vm.startPrank(alice);
        deed.setTransferLock(fuzzDeedId, false);
        deed.approve(address(settlement), fuzzDeedId);
        vm.stopPrank();

        uint256 aliceStart = alice.balance;
        uint256 bobStart = bob.balance;
        vm.prank(bob);
        settlement.fillAsk{value: price}(order, sig, tbaEth, floors, bob);

        assertEq(alice.balance, aliceStart + price);
        assertEq(bob.balance, bobStart - price);
        assertEq(address(settlement).balance, 0);
        assertEq(fuzzTba.balance, tbaEth);
        assertEq(stockToken.balanceOf(fuzzTba), stockUnits);
        assertEq(deed.ownerOf(fuzzDeedId), bob);
        assertTrue(deed.transferLocked(fuzzDeedId));
    }

    function test_paxosIncreaseApprovalTrackedAndBlocksCleanSettlement() public {
        ActorFixtureToken(CANONICAL_USDC).mint(address(bossTba), 200e6);
        vm.startPrank(alice);
        bossTba.execute(
            CANONICAL_USDC,
            0,
            abi.encodeWithSignature("increaseApproval(address,uint256)", attacker, uint256(200e6)),
            0
        );
        assertEq(bossTba.activeTrackedApprovals(), 1);
        deed.setTransferLock(bossDeedId, false);
        deed.approve(address(settlement), bossDeedId);
        vm.stopPrank();

        OmertaStreetDeedSettlementV2.BalanceFloor[] memory floors =
            new OmertaStreetDeedSettlementV2.BalanceFloor[](1);
        floors[0] = OmertaStreetDeedSettlementV2.BalanceFloor({token: CANONICAL_USDC, minAmount: 200e6});

        OmertaStreetDeedSettlementV2.DeedAskOrder memory order = OmertaStreetDeedSettlementV2.DeedAskOrder({
            seller: alice,
            buyer: bob,
            tokenId: bossDeedId,
            paymentToken: address(0),
            price: 1 ether,
            expectedTbaState: bossTba.state(),
            balanceCommitment: settlement.hashBalanceCommitment(0, floors),
            requireCleanApprovals: true,
            requireUndeployed: false,
            nonce: 9090,
            deadline: uint64(block.timestamp + 1 hours)
        });
        bytes memory sig = _signAsk(alicePk, order);

        vm.deal(bob, 2 ether);
        vm.prank(bob);
        vm.expectRevert(OmertaStreetDeedSettlementV2.ActiveApprovalsPresent.selector);
        settlement.fillAsk{value: 1 ether}(order, sig, 0, floors, bob);

        // Decreasing approval back to zero clears the tracked approval and permits clean settlement.
        vm.prank(alice);
        bossTba.execute(
            CANONICAL_USDC,
            0,
            abi.encodeWithSignature("decreaseApproval(address,uint256)", attacker, uint256(200e6)),
            0
        );
        assertEq(bossTba.activeTrackedApprovals(), 0);

        order.expectedTbaState = bossTba.state();
        order.nonce = 9091;
        sig = _signAsk(alicePk, order);
        vm.prank(bob);
        settlement.fillAsk{value: 1 ether}(order, sig, 0, floors, bob);
        assertEq(deed.ownerOf(bossDeedId), bob);
    }
}
