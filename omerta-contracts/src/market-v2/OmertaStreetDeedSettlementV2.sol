// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IERC721} from "@openzeppelin/contracts/token/ERC721/IERC721.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IOmertaStreetDeedAccountV2} from "./IOmertaStreetDeedAccountV2.sol";

interface IERC6551RegistryViewV2 {
    function account(address implementation, bytes32 salt, uint256 chainId, address tokenContract, uint256 tokenId)
        external
        view
        returns (address);
}

interface ISettlementPermit2ViewV2 {
    function allowance(address user, address token, address spender)
        external
        view
        returns (uint160 amount, uint48 expiration, uint48 nonce);
}

/// @title OmertaStreetDeedSettlementV2 — Atomic balance- & state-pinned settlement for Street Deeds.
/// @notice Closes StreetDeed's residual drain-before-sale window without modifying StreetDeed.sol.
///         Transfers ownership via canonical `safeTransferFrom` and advances TBA `ownerGeneration`
///         BEFORE paying the seller, then re-verifies TBA deployment state, `state()`, clean approvals
///         (including `!erc1271EverEnabled`), ETH floor, and ERC-20 balance floors AFTER seller payment.
/// @dev Zero admin, zero protocol custody, zero upgradeability, zero fees. Explicitly excludes restricted OMR
///      from payment tokens and balance floors so Market V2 fee enforcement cannot be bypassed via deed trades.
contract OmertaStreetDeedSettlementV2 is EIP712, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint256 public constant MAX_BALANCE_FLOORS = 16;
    address private constant CANONICAL_PERMIT2 = 0x000000000022D473030F116dDEE9F6B43aC78BA3;

    bytes32 public constant DEED_ASK_TYPEHASH = keccak256(
        "DeedAskOrder(address seller,address buyer,uint256 tokenId,address paymentToken,uint256 price,uint256 expectedTbaState,bytes32 balanceCommitment,bool requireCleanApprovals,bool requireUndeployed,uint256 nonce,uint64 deadline)"
    );

    struct BalanceFloor {
        address token;
        uint256 minAmount;
    }

    struct DeedAskOrder {
        address seller;
        address buyer;
        uint256 tokenId;
        address paymentToken;
        uint256 price;
        uint256 expectedTbaState;
        bytes32 balanceCommitment;
        bool requireCleanApprovals;
        bool requireUndeployed;
        uint256 nonce;
        uint64 deadline;
    }

    IERC721 public immutable STREET_DEED;
    IERC6551RegistryViewV2 public immutable ERC6551_REGISTRY;
    address public immutable ACCOUNT_IMPL;
    bytes32 public immutable ACCOUNT_SALT;
    address public immutable RESTRICTED_OMR;

    mapping(address seller => mapping(uint256 nonce => bool used)) public usedNonce;

    error InvalidConfiguration();
    error OrderExpired();
    error InvalidOrder();
    error UnauthorizedBuyer();
    error InvalidRecipient();
    error SelfLockRecipient();
    error RestrictedAsset();
    error NonceUsed();
    error BadSignature();
    error NotSellerOwned();
    error TooManyBalanceFloors();
    error InvalidBalanceFloor();
    error BalanceCommitmentMismatch();
    error TbaAlreadyDeployed();
    error TbaStateChanged();
    error ActiveApprovalsPresent();
    error Erc1271Used();
    error EthBalanceBelowFloor();
    error TokenBalanceBelowFloor();
    error InvalidPayment();
    error PaymentFailed();

    event NonceCancelled(address indexed seller, uint256 indexed nonce);
    event AskFilled(
        bytes32 indexed orderHash,
        address indexed seller,
        address indexed recipient,
        uint256 tokenId,
        address tba,
        address paymentToken,
        uint256 price,
        uint256 expectedTbaState
    );

    constructor(
        address streetDeed_,
        address erc6551Registry_,
        address accountImpl_,
        bytes32 accountSalt_,
        address restrictedOmr_
    ) EIP712("OmertaStreetDeedSettlementV2", "1") {
        if (
            streetDeed_ == address(0) || streetDeed_.code.length == 0 || erc6551Registry_ == address(0)
                || erc6551Registry_.code.length == 0 || accountImpl_ == address(0) || accountImpl_.code.length == 0
        ) revert InvalidConfiguration();
        if (restrictedOmr_ != address(0) && restrictedOmr_.code.length == 0) revert InvalidConfiguration();
        STREET_DEED = IERC721(streetDeed_);
        ERC6551_REGISTRY = IERC6551RegistryViewV2(erc6551Registry_);
        ACCOUNT_IMPL = accountImpl_;
        ACCOUNT_SALT = accountSalt_;
        RESTRICTED_OMR = restrictedOmr_;
    }

    function tbaOf(uint256 tokenId) public view returns (address) {
        bytes32 salt = ACCOUNT_SALT;
        (bool ok, bytes memory data) =
            address(STREET_DEED).staticcall(abi.encodeWithSignature("tbaSalt(uint256,bytes32)", tokenId, ACCOUNT_SALT));
        if (ok && data.length == 32) {
            salt = abi.decode(data, (bytes32));
        }
        return ERC6551_REGISTRY.account(ACCOUNT_IMPL, salt, block.chainid, address(STREET_DEED), tokenId);
    }

    function hashBalanceCommitment(uint256 minEthBalance, BalanceFloor[] calldata balanceFloors)
        public
        pure
        returns (bytes32)
    {
        return keccak256(abi.encode(minEthBalance, balanceFloors));
    }

    function hashAskOrder(DeedAskOrder calldata order) public view returns (bytes32) {
        return _hashTypedDataV4(
            keccak256(
                abi.encode(
                    DEED_ASK_TYPEHASH,
                    order.seller,
                    order.buyer,
                    order.tokenId,
                    order.paymentToken,
                    order.price,
                    order.expectedTbaState,
                    order.balanceCommitment,
                    order.requireCleanApprovals,
                    order.requireUndeployed,
                    order.nonce,
                    order.deadline
                )
            )
        );
    }

    function cancelNonce(uint256 nonce) external {
        if (usedNonce[msg.sender][nonce]) revert NonceUsed();
        usedNonce[msg.sender][nonce] = true;
        emit NonceCancelled(msg.sender, nonce);
    }

    /// @notice Atomically fills a seller-signed Street Deed ask while verifying TBA state and asset floors
    ///         both before ownership transfer and again after seller payment settlement.
    function fillAsk(
        DeedAskOrder calldata order,
        bytes calldata sellerSig,
        uint256 minEthBalance,
        BalanceFloor[] calldata balanceFloors,
        address recipient
    ) external payable nonReentrant {
        if (block.timestamp > order.deadline) revert OrderExpired();
        if (order.seller == address(0) || order.price == 0) revert InvalidOrder();
        if (order.requireUndeployed && order.expectedTbaState != 0) revert InvalidOrder();
        if (msg.sender == order.seller) revert UnauthorizedBuyer();
        if (order.buyer != address(0) && msg.sender != order.buyer) revert UnauthorizedBuyer();
        if (recipient == address(0) || recipient == order.seller || recipient == address(this)) {
            revert InvalidRecipient();
        }
        if (RESTRICTED_OMR != address(0) && order.paymentToken == RESTRICTED_OMR) revert RestrictedAsset();
        if (usedNonce[order.seller][order.nonce]) revert NonceUsed();

        _validateBalanceFloors(minEthBalance, balanceFloors, order.balanceCommitment);

        bytes32 orderHash = hashAskOrder(order);
        if (!SignatureChecker.isValidSignatureNow(order.seller, orderHash, sellerSig)) revert BadSignature();
        if (STREET_DEED.ownerOf(order.tokenId) != order.seller) revert NotSellerOwned();

        address tba = tbaOf(order.tokenId);
        if (recipient == tba) revert SelfLockRecipient();

        // Pre-transfer snapshot check.
        _verifyTbaInvariants(
            tba,
            order.seller,
            order.expectedTbaState,
            order.requireCleanApprovals,
            order.requireUndeployed,
            minEthBalance,
            balanceFloors
        );

        // Effect: consume nonce before any external interaction.
        usedNonce[order.seller][order.nonce] = true;

        // Transfer NFT and sync TBA ownerGeneration BEFORE paying seller so seller immediately loses
        // owner() authority, StreetDeed._update re-locks transferLocked on arrival, and canonical
        // safeTransferFrom invokes recipient.onERC721Received with msg.sender == STREET_DEED.
        STREET_DEED.safeTransferFrom(order.seller, recipient, order.tokenId);
        if (tba.code.length != 0) {
            IOmertaStreetDeedAccountV2(tba).syncOwner();
        }

        // Pay seller with exact amount verification.
        if (order.paymentToken == address(0)) {
            if (msg.value != order.price) revert InvalidPayment();
            (bool ok,) = payable(order.seller).call{value: order.price}("");
            if (!ok) revert PaymentFailed();
        } else {
            if (msg.value != 0) revert InvalidPayment();
            uint256 beforeBal = IERC20(order.paymentToken).balanceOf(order.seller);
            IERC20(order.paymentToken).safeTransferFrom(msg.sender, order.seller, order.price);
            uint256 afterBal = IERC20(order.paymentToken).balanceOf(order.seller);
            if (afterBal < beforeBal || afterBal - beforeBal != order.price) revert PaymentFailed();
        }

        // Post-payment re-check: blocks any callback-driven drain, deployment, or approval during payment receipt.
        _verifyTbaInvariants(
            tba,
            order.seller,
            order.expectedTbaState,
            order.requireCleanApprovals,
            order.requireUndeployed,
            minEthBalance,
            balanceFloors
        );

        emit AskFilled(
            orderHash,
            order.seller,
            recipient,
            order.tokenId,
            tba,
            order.paymentToken,
            order.price,
            order.expectedTbaState
        );
    }

    function _validateBalanceFloors(
        uint256 minEthBalance,
        BalanceFloor[] calldata balanceFloors,
        bytes32 expectedCommitment
    ) private view {
        uint256 len = balanceFloors.length;
        if (len > MAX_BALANCE_FLOORS) revert TooManyBalanceFloors();
        for (uint256 i; i < len; ++i) {
            address tok = balanceFloors[i].token;
            if (tok == address(0) || tok.code.length == 0) revert InvalidBalanceFloor();
            if (RESTRICTED_OMR != address(0) && tok == RESTRICTED_OMR) revert RestrictedAsset();
            for (uint256 j; j < i; ++j) {
                if (balanceFloors[j].token == tok) revert InvalidBalanceFloor();
            }
        }
        if (hashBalanceCommitment(minEthBalance, balanceFloors) != expectedCommitment) {
            revert BalanceCommitmentMismatch();
        }
    }

    function _verifyTbaInvariants(
        address tba,
        address seller,
        uint256 expectedTbaState,
        bool requireCleanApprovals,
        bool requireUndeployed,
        uint256 minEthBalance,
        BalanceFloor[] calldata balanceFloors
    ) private view {
        if (tba.code.length == 0) {
            if (expectedTbaState != 0) revert TbaStateChanged();
        } else {
            if (requireUndeployed) revert TbaAlreadyDeployed();
            IOmertaStreetDeedAccountV2 acct = IOmertaStreetDeedAccountV2(tba);
            if (acct.state() != expectedTbaState) revert TbaStateChanged();
            if (requireCleanApprovals) {
                if (acct.erc1271EverEnabled()) revert Erc1271Used();
                if (acct.activeTrackedApprovals() != 0) revert ActiveApprovalsPresent();
            }
        }
        if (tba.balance < minEthBalance) revert EthBalanceBelowFloor();
        bool checkPermit2 = requireCleanApprovals && CANONICAL_PERMIT2.code.length != 0;
        uint256 len = balanceFloors.length;
        for (uint256 i; i < len; ++i) {
            address tok = balanceFloors[i].token;
            if (IERC20(tok).balanceOf(tba) < balanceFloors[i].minAmount) {
                revert TokenBalanceBelowFloor();
            }
            if (requireCleanApprovals) {
                if (IERC20(tok).allowance(tba, seller) != 0) revert ActiveApprovalsPresent();
                if (checkPermit2) {
                    try ISettlementPermit2ViewV2(CANONICAL_PERMIT2).allowance(tba, tok, seller) returns (
                        uint160 amount, uint48 expiration, uint48
                    ) {
                        if (amount != 0 && expiration >= block.timestamp) {
                            revert ActiveApprovalsPresent();
                        }
                    } catch {}
                }
            }
        }
    }
}
