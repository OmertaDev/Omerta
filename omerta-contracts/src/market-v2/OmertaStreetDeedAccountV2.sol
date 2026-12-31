// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {IERC165} from "@openzeppelin/contracts/utils/introspection/IERC165.sol";
import {IERC1271} from "@openzeppelin/contracts/interfaces/IERC1271.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IERC721} from "@openzeppelin/contracts/token/ERC721/IERC721.sol";
import {IERC721Receiver} from "@openzeppelin/contracts/token/ERC721/IERC721Receiver.sol";
import {IERC1155Receiver} from "@openzeppelin/contracts/token/ERC1155/IERC1155Receiver.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
import {IOmertaStreetDeedAccountV2} from "./IOmertaStreetDeedAccountV2.sol";

interface IERC6551AccountV2 {
    receive() external payable;
    function token() external view returns (uint256 chainId, address tokenContract, uint256 tokenId);
    function state() external view returns (uint256);
    function isValidSigner(address signer, bytes calldata context) external view returns (bytes4 magicValue);
}

interface IERC6551ExecutableV2 {
    function execute(address to, uint256 value, bytes calldata data, uint8 operation)
        external
        payable
        returns (bytes memory);
}

interface IOmertaWorkEscrowV2 {
    function USDC() external view returns (address);
    function fund(uint256 nonce, address payee, address asset, uint256 amount, bytes32 workHash, uint64 deadline)
        external
        payable
        returns (bytes32 id);
    function accept(bytes32 id) external;
    function allocate(bytes32 id, bytes32 outcomeHash) external;
    function settle(bytes32 id) external;
    function recover(bytes32 id) external;
}

interface IPermit2AllowanceViewV2 {
    function allowance(address user, address token, address spender)
        external
        view
        returns (uint160 amount, uint48 expiration, uint48 nonce);
}

interface IERC6909AllowanceViewV2 {
    function allowance(address owner, address spender, uint256 id) external view returns (uint256);
    function isOperator(address owner, address spender) external view returns (bool);
}

interface IERC777OperatorViewV2 {
    function isOperatorFor(address operator, address tokenHolder) external view returns (bool);
}

/// @title OmertaStreetDeedAccountV2 — Scoped-delegation ERC-6551 TBA for OMERTÀ Street Deeds.
/// @notice Turns a Street Deed's token-bound account from a passive Stock Token mailbox into a bounded
///         onchain economic actor without breaking Market V2's restricted OMR fee moat or exposing
///         Stock Token principal to AI operator hot keys.
/// @dev Zero admin, zero upgradeability, zero delegatecall. All protocol pins are constructor immutables.
///      - Operators may ONLY invoke typed OmertaWorkEscrowV2 actions (`fund`, `accept`, `allocate`,
///        `settle`, `recover`) denominated in ETH or USDC under hard per-tx, per-epoch, and expiry caps.
///      - `allocateWorkEscrow` is scoped strictly to escrows funded by that same operator in the current
///        ownerGeneration; `settleTo` and `recoverTo` are NEVER exposed to operators.
///      - ERC-1271 `isValidSignature` is DISABLED by default to block off-chain EIP-1271 `USDC.permit`
///        drain-after-sale attacks; enabling it sets sticky `erc1271EverEnabled = true` and bumps `state`.
///      - Stock Tokens and restricted OMR are unreachable by operators; self-enrollment into
///        `OmertaRestrictedOMRV2` (`registerSmartWallet`/`registerWallet`) is blocked even for owners.
///      - Operator authority is bound to `(ownerGeneration, grantedBy)` and fails closed the exact block
///        `StreetDeed.ownerOf(tokenId)` changes or burns.
contract OmertaStreetDeedAccountV2 is
    IERC165,
    IERC1271,
    IERC6551AccountV2,
    IERC6551ExecutableV2,
    IERC721Receiver,
    IERC1155Receiver,
    IOmertaStreetDeedAccountV2
{
    using SafeERC20 for IERC20;

    uint256 private constant ERC6551_PROXY_RUNTIME_SIZE = 0xad;

    uint8 public constant PERM_FUND = 1 << 0;
    uint8 public constant PERM_ACCEPT = 1 << 1;
    uint8 public constant PERM_ALLOCATE = 1 << 2;
    uint8 public constant PERM_SETTLE = 1 << 3;
    uint8 public constant PERM_RECOVER = 1 << 4;
    uint8 public constant ALL_PERMS = PERM_FUND | PERM_ACCEPT | PERM_ALLOCATE | PERM_SETTLE | PERM_RECOVER;

    uint64 public constant MIN_EPOCH_DURATION = 1 hours;
    uint64 public constant MAX_EPOCH_DURATION = 30 days;
    uint64 public constant MAX_POLICY_DURATION = 30 days;

    bytes4 private constant SEL_APPROVE = 0x095ea7b3; // ERC20 approve(address,uint256) / ERC721 approve(address,uint256)
    bytes4 private constant SEL_ERC20_INCREASE_ALLOWANCE = 0x39509351; // increaseAllowance(address,uint256)
    bytes4 private constant SEL_ERC20_DECREASE_ALLOWANCE = 0xa457c2d7; // decreaseAllowance(address,uint256)
    bytes4 private constant SEL_ERC20_INCREASE_APPROVAL = 0xd73dd623; // Paxos USDG / legacy ERC20 increaseApproval(address,uint256)
    bytes4 private constant SEL_ERC20_DECREASE_APPROVAL = 0x66188463; // Paxos USDG / legacy ERC20 decreaseApproval(address,uint256)
    bytes4 private constant SEL_SET_APPROVAL_FOR_ALL = 0xa22cb465; // setApprovalForAll(address,bool)
    bytes4 private constant SEL_PERMIT2_APPROVE = 0x87517c45; // approve(address,address,uint160,uint48)
    bytes4 private constant SEL_ERC1363_APPROVE_AND_CALL_2 = 0x3177029f; // approveAndCall(address,uint256)
    bytes4 private constant SEL_ERC1363_APPROVE_AND_CALL_3 = 0xcae9ca51; // approveAndCall(address,uint256,bytes)
    bytes4 private constant SEL_ERC6909_APPROVE = 0x426a8493; // approve(address,uint256,uint256)
    bytes4 private constant SEL_ERC6909_SET_OPERATOR = 0x558a7297; // setOperator(address,bool)
    bytes4 private constant SEL_ERC777_AUTHORIZE_OPERATOR = 0x959b8c3f; // authorizeOperator(address)
    bytes4 private constant SEL_ERC777_REVOKE_OPERATOR = 0xfad8b32a; // revokeOperator(address)
    bytes4 private constant SEL_MULTICALL_1 = 0xac9650d8; // multicall(bytes[])
    bytes4 private constant SEL_MULTICALL_DEADLINE = 0x5ae401dc; // multicall(uint256,bytes[])
    bytes4 private constant SEL_MULTICALL_PREV_HASH = 0x1f0464d1; // multicall(bytes32,bytes[])
    bytes4 private constant SEL_REGISTER_SMART_WALLET = bytes4(keccak256("registerSmartWallet(address)"));
    bytes4 private constant SEL_REGISTER_WALLET = bytes4(keccak256("registerWallet(address)"));
    uint8 private constant MAX_MULTICALL_DEPTH = 3;

    address private immutable _SELF;
    address public immutable STREET_DEED;
    address public immutable RESTRICTED_OMR;
    address public immutable WORK_ESCROW;
    address public immutable USDC;

    uint256 public override(IERC6551AccountV2, IOmertaStreetDeedAccountV2) state;
    uint64 public override ownerGeneration;
    address public override lastOwner;
    uint256 public override activeTrackedApprovals;
    bool public override erc1271Enabled;
    bool public override erc1271EverEnabled;

    uint256 private _locked;
    mapping(bytes32 approvalKey => bool active) private _trackedApprovals;
    mapping(uint64 generation => mapping(address operator => OperatorPolicy)) private _policies;
    mapping(uint64 generation => mapping(address operator => uint64 version)) private _policyVersion;
    mapping(
        uint64 generation
            => mapping(address operator => mapping(uint64 version => mapping(address payee => bool allowed)))
    ) private _allowedPayees;
    mapping(uint64 generation => mapping(uint64 version => mapping(bytes32 escrowId => address creator)))
        private _escrowCreator;

    error InvalidConfiguration();
    error Reentrancy();
    error UnauthorizedOwner();
    error UnauthorizedOperator();
    error UnsupportedOperation();
    error RestrictedOmrTarget();
    error SelfCallForbidden();
    error StreetDeedNestingForbidden();
    error WorkEscrowDisabled();
    error InvalidPolicy();
    error InvalidAsset();
    error InvalidPayee();
    error InvalidAmount();
    error PayeeNotAllowed();
    error SpendLimitExceeded();
    error InsufficientBalance();
    error InexactTransfer();
    error ApprovalStillActive();
    error InvalidApprovalCalldata();

    event OwnerGenerationSynced(uint64 indexed generation, address indexed previousOwner, address indexed currentOwner);
    event Erc1271EnabledSet(bool enabled, bool everEnabled);
    event OperatorPolicySet(
        uint64 indexed generation,
        address indexed operator,
        uint64 indexed policyVersion,
        uint8 permissions,
        bool restrictPayees,
        uint64 validUntil,
        uint64 epochDuration,
        uint128 ethEpochCap,
        uint128 maxSingleEth,
        uint128 usdcEpochCap,
        uint128 maxSingleUsdc
    );
    event OperatorPayeeSet(
        uint64 indexed generation, address indexed operator, uint64 indexed policyVersion, address payee, bool allowed
    );
    event OperatorRevoked(uint64 indexed generation, address indexed operator, uint64 newPolicyVersion);
    event AllOperatorsRevoked(uint64 indexed newGeneration, address indexed owner);
    event TrackedApprovalUpdated(bytes32 indexed key, bool active, uint256 activeCount);
    event WorkEscrowFunded(
        address indexed operator, bytes32 indexed id, address indexed payee, address asset, uint256 amount
    );
    event WorkEscrowAccepted(address indexed operator, bytes32 indexed id);
    event WorkEscrowAllocated(address indexed operator, bytes32 indexed id, bytes32 outcomeHash);
    event WorkEscrowSettled(address indexed operator, bytes32 indexed id);
    event WorkEscrowRecovered(address indexed operator, bytes32 indexed id);

    modifier nonReentrant() {
        if (_locked != 0) revert Reentrancy();
        _locked = 1;
        _;
        _locked = 0;
    }

    constructor(address streetDeed_, address restrictedOmr_, address workEscrow_, address usdc_) {
        if (streetDeed_ == address(0) || streetDeed_.code.length == 0) revert InvalidConfiguration();
        if (restrictedOmr_ != address(0) && restrictedOmr_.code.length == 0) revert InvalidConfiguration();
        if (workEscrow_ != address(0)) {
            if (workEscrow_.code.length == 0) revert InvalidConfiguration();
            address escrowUsdc = IOmertaWorkEscrowV2(workEscrow_).USDC();
            if (escrowUsdc == address(0) || escrowUsdc.code.length == 0) revert InvalidConfiguration();
            if (usdc_ != address(0) && usdc_ != escrowUsdc) revert InvalidConfiguration();
            usdc_ = escrowUsdc;
        } else if (usdc_ != address(0) && usdc_.code.length == 0) {
            revert InvalidConfiguration();
        }
        if (restrictedOmr_ != address(0)) {
            if (restrictedOmr_ == streetDeed_ || restrictedOmr_ == workEscrow_ || restrictedOmr_ == usdc_) {
                revert InvalidConfiguration();
            }
        }
        _SELF = address(this);
        STREET_DEED = streetDeed_;
        RESTRICTED_OMR = restrictedOmr_;
        WORK_ESCROW = workEscrow_;
        USDC = usdc_;
    }

    receive() external payable override {}

    // ── ERC-6551 identity & ownership ────────────────────────────────────────────────────────────

    function token()
        public
        view
        override(IERC6551AccountV2, IOmertaStreetDeedAccountV2)
        returns (uint256 chainId, address tokenContract, uint256 tokenId)
    {
        if (address(this) == _SELF || address(this).code.length != ERC6551_PROXY_RUNTIME_SIZE) {
            return (0, address(0), 0);
        }
        bytes memory footer = new bytes(0x60);
        assembly ("memory-safe") {
            extcodecopy(address(), add(footer, 0x20), 0x4d, 0x60)
        }
        return abi.decode(footer, (uint256, address, uint256));
    }

    function owner() public view override returns (address) {
        (uint256 chainId, address tokenContract, uint256 tokenId) = token();
        if (chainId != block.chainid || tokenContract != STREET_DEED) return address(0);
        try IERC721(tokenContract).ownerOf(tokenId) returns (address deedOwner) {
            return deedOwner;
        } catch {
            return address(0);
        }
    }

    /// @notice Permissionlessly advance `ownerGeneration` when live NFT ownership has changed or burned.
    /// @dev Deliberately does NOT increment `state`, so atomic settlement may verify `state()` cleanly
    ///      before and after advancing `ownerGeneration` on transfer.
    function syncOwner() external override returns (uint64 generation) {
        return _syncOwnerGeneration(owner());
    }

    /// @notice Owner opt-in toggle for ERC-1271 signatures. Disabled by default so off-chain EIP-1271
    ///         `USDC.permit` approvals cannot silently bypass settlement balance/approval checks.
    /// @dev Enabling sets sticky `erc1271EverEnabled = true` and increments `state`.
    function setErc1271Enabled(bool enabled) external nonReentrant {
        address deedOwner = _requireOwner();
        _syncOwnerGeneration(deedOwner);
        ++state;
        erc1271Enabled = enabled;
        if (enabled) {
            erc1271EverEnabled = true;
        }
        emit Erc1271EnabledSet(enabled, erc1271EverEnabled);
    }

    /// @notice ERC-6551 signer check. Strictly owner-only; AI operators never receive generic signer power.
    function isValidSigner(address signer, bytes calldata)
        external
        view
        override(IERC6551AccountV2, IOmertaStreetDeedAccountV2)
        returns (bytes4)
    {
        address deedOwner = owner();
        if (deedOwner != address(0) && signer == deedOwner) {
            return IERC6551AccountV2.isValidSigner.selector;
        }
        return bytes4(0);
    }

    /// @notice ERC-1271 signature check. Disabled by default (opt-in via `setErc1271Enabled`), strictly
    ///         owner-only, and requires `owner() == lastOwner` so un-synced post-transfer signatures fail closed.
    function isValidSignature(bytes32 hash, bytes memory signature) external view override returns (bytes4) {
        if (!erc1271Enabled) return bytes4(0);
        address deedOwner = owner();
        if (
            deedOwner != address(0) && deedOwner == lastOwner
                && SignatureChecker.isValidSignatureNow(deedOwner, hash, signature)
        ) {
            return IERC1271.isValidSignature.selector;
        }
        return bytes4(0);
    }

    function supportsInterface(bytes4 interfaceId) public view override(IERC165) returns (bool) {
        return interfaceId == type(IERC165).interfaceId || interfaceId == type(IERC1271).interfaceId
            || interfaceId == type(IERC6551AccountV2).interfaceId
            || interfaceId == type(IERC6551ExecutableV2).interfaceId
            || interfaceId == type(IERC721Receiver).interfaceId
            || interfaceId == type(IERC1155Receiver).interfaceId;
    }

    // ── Token receiver safety ────────────────────────────────────────────────────────────────────

    /// @notice Rejects any StreetDeed deposit to prevent self-ownership and multi-hop deed nesting locks.
    function onERC721Received(address, address, uint256, bytes calldata) external view override returns (bytes4) {
        if (msg.sender == STREET_DEED) revert StreetDeedNestingForbidden();
        return IERC721Receiver.onERC721Received.selector;
    }

    function onERC1155Received(address, address, uint256, uint256, bytes calldata)
        external
        pure
        override
        returns (bytes4)
    {
        return IERC1155Receiver.onERC1155Received.selector;
    }

    function onERC1155BatchReceived(address, address, uint256[] calldata, uint256[] calldata, bytes calldata)
        external
        pure
        override
        returns (bytes4)
    {
        return IERC1155Receiver.onERC1155BatchReceived.selector;
    }

    // ── Owner execution & tracked-approval reconciliation ────────────────────────────────────────

    /// @notice Full call execution for the live Street Deed owner. CALL-only (no delegatecall/create).
    function execute(address to, uint256 value, bytes calldata data, uint8 operation)
        external
        payable
        override(IERC6551ExecutableV2, IOmertaStreetDeedAccountV2)
        nonReentrant
        returns (bytes memory result)
    {
        address deedOwner = _requireOwner();
        _syncOwnerGeneration(deedOwner);
        if (operation != 0) revert UnsupportedOperation();
        if (to == address(this)) revert SelfCallForbidden();
        if (RESTRICTED_OMR != address(0) && to == RESTRICTED_OMR && data.length >= 4) {
            bytes4 sel = bytes4(data[:4]);
            if (sel == SEL_REGISTER_SMART_WALLET || sel == SEL_REGISTER_WALLET) revert RestrictedOmrTarget();
        }

        ++state;

        bool success;
        (success, result) = to.call{value: value}(data);
        if (!success) {
            assembly ("memory-safe") {
                revert(add(result, 32), mload(result))
            }
        }

        _recordApprovalSideEffects(to, data);
    }

    /// @notice Clear a tracked ERC-20 allowance once live `allowance(this, spender) == 0`.
    function reconcileErc20Approval(address token_, address spender) external nonReentrant {
        address deedOwner = _requireOwner();
        _syncOwnerGeneration(deedOwner);
        if (IERC20(token_).allowance(address(this), spender) != 0) revert ApprovalStillActive();
        ++state;
        _setTrackedApproval(keccak256(abi.encode(uint8(1), token_, spender)), false);
    }

    /// @notice Clear a tracked ERC-721/1155 operator approval once `isApprovedForAll(this, op) == false`.
    function reconcileApprovalForAll(address token_, address operator) external nonReentrant {
        address deedOwner = _requireOwner();
        _syncOwnerGeneration(deedOwner);
        if (IERC721(token_).isApprovedForAll(address(this), operator)) revert ApprovalStillActive();
        ++state;
        _setTrackedApproval(keccak256(abi.encode(uint8(2), token_, operator)), false);
    }

    /// @notice Clear a tracked Permit2 allowance once zeroed or expired (`block.timestamp > expiration`).
    function reconcilePermit2Approval(address permit2, address token_, address spender) external nonReentrant {
        address deedOwner = _requireOwner();
        _syncOwnerGeneration(deedOwner);
        (uint160 amount, uint48 expiration,) = IPermit2AllowanceViewV2(permit2).allowance(address(this), token_, spender);
        if (amount != 0 && block.timestamp <= expiration) revert ApprovalStillActive();
        ++state;
        _setTrackedApproval(keccak256(abi.encode(uint8(3), permit2, token_, spender)), false);
    }

    /// @notice Clear a tracked single-token ERC-721 approval once revoked, burned, or transferred out.
    function reconcileErc721Approval(address token_, uint256 tokenId) external nonReentrant {
        address deedOwner = _requireOwner();
        _syncOwnerGeneration(deedOwner);
        (bool okOwner, address holder) = _tryOwnerOf(token_, tokenId);
        if (okOwner) {
            if (holder == address(this)) {
                (bool okApp, address approved) = _tryGetApproved(token_, tokenId);
                if (!okApp || approved != address(0)) revert ApprovalStillActive();
            }
        } else {
            // Do not blindly clear when ownerOf reverts on a hybrid/non-standard token with an active approval.
            (bool okApp, address approved) = _tryGetApproved(token_, tokenId);
            if (okApp && approved != address(0)) revert ApprovalStillActive();
        }
        ++state;
        _setTrackedApproval(keccak256(abi.encode(uint8(4), token_, tokenId)), false);
    }

    /// @notice Clear a tracked ERC-6909 token-id allowance once live `allowance(this, spender, id) == 0`.
    function reconcileErc6909Approval(address token_, address spender, uint256 id) external nonReentrant {
        address deedOwner = _requireOwner();
        _syncOwnerGeneration(deedOwner);
        if (IERC6909AllowanceViewV2(token_).allowance(address(this), spender, id) != 0) revert ApprovalStillActive();
        ++state;
        _setTrackedApproval(keccak256(abi.encode(uint8(5), token_, spender, id)), false);
    }

    /// @notice Clear a tracked ERC-6909 operator approval once `isOperator(this, operator) == false`.
    function reconcileErc6909Operator(address token_, address operator) external nonReentrant {
        address deedOwner = _requireOwner();
        _syncOwnerGeneration(deedOwner);
        if (IERC6909AllowanceViewV2(token_).isOperator(address(this), operator)) revert ApprovalStillActive();
        ++state;
        _setTrackedApproval(keccak256(abi.encode(uint8(6), token_, operator)), false);
    }

    /// @notice Clear a tracked ERC-777 operator authorization once `isOperatorFor(operator, this) == false`.
    function reconcileErc777Operator(address token_, address operator) external nonReentrant {
        address deedOwner = _requireOwner();
        _syncOwnerGeneration(deedOwner);
        if (IERC777OperatorViewV2(token_).isOperatorFor(operator, address(this))) revert ApprovalStillActive();
        ++state;
        _setTrackedApproval(keccak256(abi.encode(uint8(7), token_, operator)), false);
    }

    // ── Owner operator-policy management ─────────────────────────────────────────────────────────

    function setOperatorPolicy(
        address operator,
        uint8 permissions,
        bool restrictPayees,
        uint64 validUntil,
        uint64 epochDuration,
        uint128 ethEpochCap,
        uint128 maxSingleEth,
        uint128 usdcEpochCap,
        uint128 maxSingleUsdc
    ) external nonReentrant {
        address deedOwner = _requireOwner();
        uint64 gen = _syncOwnerGeneration(deedOwner);
        if (operator == address(0) || operator == address(this) || operator == deedOwner) revert InvalidPolicy();
        if (permissions == 0 || (permissions & ~ALL_PERMS) != 0) revert InvalidPolicy();
        if (validUntil <= block.timestamp || validUntil > uint64(block.timestamp) + MAX_POLICY_DURATION) {
            revert InvalidPolicy();
        }
        if (epochDuration < MIN_EPOCH_DURATION || epochDuration > MAX_EPOCH_DURATION) revert InvalidPolicy();
        if (maxSingleEth > ethEpochCap || maxSingleUsdc > usdcEpochCap) revert InvalidPolicy();

        ++state;
        // Advance per-operator policyVersion so prior payee allowlists never resurrect across re-grants.
        uint64 version = ++_policyVersion[gen][operator];
        _policies[gen][operator] = OperatorPolicy({
            grantedBy: deedOwner,
            permissions: permissions,
            restrictPayees: restrictPayees,
            validUntil: validUntil,
            epochDuration: epochDuration,
            epochStart: uint64(block.timestamp),
            ethEpochCap: ethEpochCap,
            maxSingleEth: maxSingleEth,
            usdcEpochCap: usdcEpochCap,
            maxSingleUsdc: maxSingleUsdc,
            ethSpentInEpoch: 0,
            usdcSpentInEpoch: 0
        });

        emit OperatorPolicySet(
            gen,
            operator,
            version,
            permissions,
            restrictPayees,
            validUntil,
            epochDuration,
            ethEpochCap,
            maxSingleEth,
            usdcEpochCap,
            maxSingleUsdc
        );
    }

    function setOperatorPayee(address operator, address payee, bool allowed) external nonReentrant {
        address deedOwner = _requireOwner();
        uint64 gen = _syncOwnerGeneration(deedOwner);
        if (operator == address(0) || payee == address(0) || payee == address(this)) revert InvalidPayee();
        if (_policies[gen][operator].grantedBy != deedOwner) revert InvalidPolicy();

        uint64 version = _policyVersion[gen][operator];
        ++state;
        _allowedPayees[gen][operator][version][payee] = allowed;
        emit OperatorPayeeSet(gen, operator, version, payee, allowed);
    }

    function revokeOperator(address operator) external nonReentrant {
        address deedOwner = _requireOwner();
        uint64 gen = _syncOwnerGeneration(deedOwner);
        ++state;
        delete _policies[gen][operator];
        uint64 nextVersion = ++_policyVersion[gen][operator];
        emit OperatorRevoked(gen, operator, nextVersion);
    }

    /// @notice O(1) kill-switch revoking every operator policy immediately.
    function revokeAllOperators() external nonReentrant {
        address deedOwner = _requireOwner();
        _syncOwnerGeneration(deedOwner);
        ++state;
        uint64 nextGen = ++ownerGeneration;
        lastOwner = deedOwner;
        emit AllOperatorsRevoked(nextGen, deedOwner);
    }

    function operatorPolicy(address operator) external view override returns (OperatorPolicy memory policy) {
        address deedOwner = owner();
        if (deedOwner == address(0) || deedOwner != lastOwner) {
            return policy;
        }
        OperatorPolicy memory p = _policies[ownerGeneration][operator];
        if (p.grantedBy != deedOwner) {
            return policy;
        }
        return p;
    }

    function isOperatorPayeeAllowed(address operator, address payee) external view override returns (bool) {
        if (payee == address(0) || payee == address(this)) return false;
        address deedOwner = owner();
        if (deedOwner == address(0) || deedOwner != lastOwner) return false;
        OperatorPolicy memory p = _policies[ownerGeneration][operator];
        if (p.grantedBy != deedOwner || (p.permissions & PERM_FUND) == 0 || block.timestamp > p.validUntil) {
            return false;
        }
        uint64 version = _policyVersion[ownerGeneration][operator];
        return !p.restrictPayees || _allowedPayees[ownerGeneration][operator][version][payee];
    }

    // ── Scoped operator actions (OmertaWorkEscrowV2 only, ETH/USDC only) ─────────────────────────

    function fundWorkEscrow(
        uint256 nonce,
        address payee,
        address asset,
        uint256 amount,
        bytes32 workHash,
        uint64 deadline
    ) external nonReentrant returns (bytes32 id) {
        if (WORK_ESCROW == address(0)) revert WorkEscrowDisabled();
        if (payee == address(0) || payee == address(this)) revert InvalidPayee();
        if (amount == 0) revert InvalidAmount();
        if (asset != address(0) && (USDC == address(0) || asset != USDC)) revert InvalidAsset();

        (uint64 gen, OperatorPolicy storage p) = _authorizeOperator(PERM_FUND);
        if (deadline > p.validUntil) revert InvalidPolicy();
        uint64 version = _policyVersion[gen][msg.sender];
        if (p.restrictPayees && !_allowedPayees[gen][msg.sender][version][payee]) revert PayeeNotAllowed();

        _rollEpochIfNeeded(p);
        if (amount > type(uint128).max) revert SpendLimitExceeded();

        if (asset == address(0)) {
            if (amount > p.maxSingleEth || uint256(p.ethSpentInEpoch) + amount > p.ethEpochCap) {
                revert SpendLimitExceeded();
            }
            if (address(this).balance < amount) revert InsufficientBalance();
            p.ethSpentInEpoch += uint128(amount);
            ++state;
            id = IOmertaWorkEscrowV2(WORK_ESCROW).fund{value: amount}(nonce, payee, address(0), amount, workHash, deadline);
        } else {
            if (amount > p.maxSingleUsdc || uint256(p.usdcSpentInEpoch) + amount > p.usdcEpochCap) {
                revert SpendLimitExceeded();
            }
            uint256 beforeBal = IERC20(USDC).balanceOf(address(this));
            if (beforeBal < amount) revert InsufficientBalance();
            p.usdcSpentInEpoch += uint128(amount);
            ++state;
            IERC20(USDC).forceApprove(WORK_ESCROW, amount);
            id = IOmertaWorkEscrowV2(WORK_ESCROW).fund(nonce, payee, USDC, amount, workHash, deadline);
            IERC20(USDC).forceApprove(WORK_ESCROW, 0);
            uint256 afterBal = IERC20(USDC).balanceOf(address(this));
            if (beforeBal < afterBal || beforeBal - afterBal != amount) revert InexactTransfer();
        }

        _escrowCreator[gen][version][id] = msg.sender;
        emit WorkEscrowFunded(msg.sender, id, payee, asset, amount);
    }

    function acceptWorkEscrow(bytes32 id) external nonReentrant {
        if (WORK_ESCROW == address(0)) revert WorkEscrowDisabled();
        _authorizeOperator(PERM_ACCEPT);
        ++state;
        IOmertaWorkEscrowV2(WORK_ESCROW).accept(id);
        emit WorkEscrowAccepted(msg.sender, id);
    }

    /// @notice Allocates ONLY escrows created by `msg.sender` under its current (ownerGeneration, policyVersion).
    ///         Prevents low-cap or re-granted operators from irrevocably releasing owner-funded or pre-revocation escrows.
    function allocateWorkEscrow(bytes32 id, bytes32 outcomeHash) external nonReentrant {
        if (WORK_ESCROW == address(0)) revert WorkEscrowDisabled();
        (uint64 gen,) = _authorizeOperator(PERM_ALLOCATE);
        uint64 version = _policyVersion[gen][msg.sender];
        if (_escrowCreator[gen][version][id] != msg.sender) revert UnauthorizedOperator();
        ++state;
        IOmertaWorkEscrowV2(WORK_ESCROW).allocate(id, outcomeHash);
        emit WorkEscrowAllocated(msg.sender, id, outcomeHash);
    }

    /// @notice Settles earned payout strictly back into `address(this)` (never `settleTo`).
    function settleWorkEscrow(bytes32 id) external nonReentrant {
        if (WORK_ESCROW == address(0)) revert WorkEscrowDisabled();
        _authorizeOperator(PERM_SETTLE);
        ++state;
        IOmertaWorkEscrowV2(WORK_ESCROW).settle(id);
        emit WorkEscrowSettled(msg.sender, id);
    }

    /// @notice Recovers ONLY expired escrows created by `msg.sender` under its current (ownerGeneration, policyVersion)
    ///         strictly back into `address(this)` (never `recoverTo`).
    function recoverWorkEscrow(bytes32 id) external nonReentrant {
        if (WORK_ESCROW == address(0)) revert WorkEscrowDisabled();
        (uint64 gen,) = _authorizeOperator(PERM_RECOVER);
        uint64 version = _policyVersion[gen][msg.sender];
        if (_escrowCreator[gen][version][id] != msg.sender) revert UnauthorizedOperator();
        ++state;
        IOmertaWorkEscrowV2(WORK_ESCROW).recover(id);
        emit WorkEscrowRecovered(msg.sender, id);
    }

    // ── Internals ────────────────────────────────────────────────────────────────────────────────

    function _requireOwner() private view returns (address deedOwner) {
        deedOwner = owner();
        if (deedOwner == address(0) || msg.sender != deedOwner) revert UnauthorizedOwner();
    }

    function _syncOwnerGeneration(address currentOwner) private returns (uint64 gen) {
        address prev = lastOwner;
        gen = ownerGeneration;
        if (currentOwner != prev) {
            gen = ++ownerGeneration;
            lastOwner = currentOwner;
            if (erc1271Enabled) erc1271Enabled = false;
            emit OwnerGenerationSynced(gen, prev, currentOwner);
        }
    }

    function _authorizeOperator(uint8 requiredPerm) private returns (uint64 gen, OperatorPolicy storage p) {
        address deedOwner = owner();
        if (deedOwner == address(0)) revert UnauthorizedOperator();
        gen = _syncOwnerGeneration(deedOwner);
        p = _policies[gen][msg.sender];
        if (p.grantedBy != deedOwner || (p.permissions & requiredPerm) == 0 || block.timestamp > p.validUntil) {
            revert UnauthorizedOperator();
        }
    }

    function _rollEpochIfNeeded(OperatorPolicy storage p) private {
        uint256 end = uint256(p.epochStart) + uint256(p.epochDuration);
        if (block.timestamp >= end) {
            uint256 epochs = (block.timestamp - p.epochStart) / p.epochDuration;
            p.epochStart = uint64(uint256(p.epochStart) + epochs * p.epochDuration);
            p.ethSpentInEpoch = 0;
            p.usdcSpentInEpoch = 0;
        }
    }

    function _isErc721(address target) private view returns (bool) {
        if (target.code.length == 0) return false;
        (bool ok, bytes memory ret) = target.staticcall(
            abi.encodeWithSelector(IERC165.supportsInterface.selector, type(IERC721).interfaceId)
        );
        return ok && ret.length >= 32 && abi.decode(ret, (uint256)) == 1;
    }

    function _tryAllowance(address target, address spender) private view returns (bool ok, uint256 value) {
        if (target.code.length == 0) return (false, 0);
        bytes memory ret;
        (ok, ret) = target.staticcall(abi.encodeCall(IERC20.allowance, (address(this), spender)));
        if (!ok || ret.length < 32) return (false, 0);
        return (true, abi.decode(ret, (uint256)));
    }

    function _tryOwnerOf(address target, uint256 tokenId) private view returns (bool ok, address holder) {
        if (target.code.length == 0) return (false, address(0));
        bytes memory ret;
        (ok, ret) = target.staticcall(abi.encodeCall(IERC721.ownerOf, (tokenId)));
        if (!ok || ret.length < 32) return (false, address(0));
        uint256 raw = abi.decode(ret, (uint256));
        if (raw > type(uint160).max) return (false, address(0));
        return (true, address(uint160(raw)));
    }

    function _tryGetApproved(address target, uint256 tokenId) private view returns (bool ok, address approved) {
        if (target.code.length == 0) return (false, address(0));
        bytes memory ret;
        (ok, ret) = target.staticcall(abi.encodeCall(IERC721.getApproved, (tokenId)));
        if (!ok || ret.length < 32) return (false, address(0));
        uint256 raw = abi.decode(ret, (uint256));
        if (raw > type(uint160).max) return (false, address(0));
        return (true, address(uint160(raw)));
    }

    function _recordApprovalSideEffects(address target, bytes calldata data) private {
        if (data.length < 4) return;
        _recordApprovalSideEffectsMem(target, data, 0);
    }

    function _slice(bytes memory data, uint256 offset, uint256 len) private pure returns (bytes memory out) {
        out = new bytes(len);
        for (uint256 i; i < len; ++i) {
            out[i] = data[offset + i];
        }
    }

    function _recordApprovalSideEffectsMem(address target, bytes memory data, uint8 depth) private {
        if (data.length < 4) return;
        bytes4 sel;
        assembly ("memory-safe") {
            sel := mload(add(data, 32))
        }

        if (sel == SEL_MULTICALL_1 || sel == SEL_MULTICALL_DEADLINE || sel == SEL_MULTICALL_PREV_HASH) {
            if (depth >= MAX_MULTICALL_DEPTH || data.length < 36) revert InvalidApprovalCalldata();
            bytes memory tail = _slice(data, 4, data.length - 4);
            bytes[] memory calls;
            if (sel == SEL_MULTICALL_1) {
                calls = abi.decode(tail, (bytes[]));
            } else if (sel == SEL_MULTICALL_DEADLINE) {
                (, calls) = abi.decode(tail, (uint256, bytes[]));
            } else {
                (, calls) = abi.decode(tail, (bytes32, bytes[]));
            }
            for (uint256 i; i < calls.length; ++i) {
                _recordApprovalSideEffectsMem(target, calls[i], depth + 1);
            }
            return;
        }

        if (sel == SEL_APPROVE) {
            if (data.length < 68) revert InvalidApprovalCalldata();
            (address spender, uint256 valueOrTokenId) = abi.decode(_slice(data, 4, 64), (address, uint256));
            if (_isErc721(target)) {
                (bool okOwner, address holder) = _tryOwnerOf(target, valueOrTokenId);
                (bool okApp, address approved) = _tryGetApproved(target, valueOrTokenId);
                if (okOwner && holder == address(this)) {
                    bool erc721Active = spender != address(0) && (!okApp || approved != address(0));
                    _setTrackedApproval(keccak256(abi.encode(uint8(4), target, valueOrTokenId)), erc721Active);
                } else if (spender == address(0) || (okApp && approved == address(0))) {
                    _setTrackedApproval(keccak256(abi.encode(uint8(4), target, valueOrTokenId)), false);
                } else if (okApp && approved != address(0)) {
                    _setTrackedApproval(keccak256(abi.encode(uint8(4), target, valueOrTokenId)), true);
                }
                if (spender != address(0)) {
                    // Hybrid ERC-404 tokens implement ERC-721 ERC165 AND ERC-20 allowance; probe live allowance too.
                    (bool okAllow, uint256 erc20Allow) = _tryAllowance(target, spender);
                    if (okAllow) {
                        _setTrackedApproval(keccak256(abi.encode(uint8(1), target, spender)), erc20Allow != 0);
                    }
                }
            } else {
                // Probe ownership before ERC-20 fallback so non-ERC165 ERC-721 approvals never create un-clearable ERC-20 keys.
                (bool okOwner, address holder) = _tryOwnerOf(target, valueOrTokenId);
                (bool okAllow, uint256 erc20Allow) = spender != address(0) ? _tryAllowance(target, spender) : (false, 0);
                if (okOwner && holder == address(this)) {
                    _setTrackedApproval(
                        keccak256(abi.encode(uint8(4), target, valueOrTokenId)), spender != address(0)
                    );
                    if (spender != address(0) && okAllow) {
                        _setTrackedApproval(keccak256(abi.encode(uint8(1), target, spender)), erc20Allow != 0);
                    }
                } else if (spender != address(0)) {
                    bool erc20Active = okAllow ? (erc20Allow != 0) : (valueOrTokenId != 0);
                    _setTrackedApproval(keccak256(abi.encode(uint8(1), target, spender)), erc20Active);
                }
            }
        } else if (sel == SEL_ERC20_INCREASE_ALLOWANCE || sel == SEL_ERC20_INCREASE_APPROVAL) {
            if (data.length < 68) revert InvalidApprovalCalldata();
            (address spender, uint256 addedValue) = abi.decode(_slice(data, 4, 64), (address, uint256));
            if (spender != address(0) && addedValue != 0) {
                _setTrackedApproval(keccak256(abi.encode(uint8(1), target, spender)), true);
            }
        } else if (sel == SEL_ERC20_DECREASE_ALLOWANCE || sel == SEL_ERC20_DECREASE_APPROVAL) {
            if (data.length < 68) revert InvalidApprovalCalldata();
            (address spender,) = abi.decode(_slice(data, 4, 64), (address, uint256));
            if (spender != address(0)) {
                (bool okAllow, uint256 remaining) = _tryAllowance(target, spender);
                if (okAllow && remaining == 0) {
                    _setTrackedApproval(keccak256(abi.encode(uint8(1), target, spender)), false);
                }
            }
        } else if (sel == SEL_ERC1363_APPROVE_AND_CALL_2 || sel == SEL_ERC1363_APPROVE_AND_CALL_3) {
            if (data.length < 68) revert InvalidApprovalCalldata();
            (address spender, uint256 value) = abi.decode(_slice(data, 4, 64), (address, uint256));
            if (spender != address(0)) {
                bool active = value != 0;
                (bool okAllow, uint256 remaining) = _tryAllowance(target, spender);
                if (okAllow) active = remaining != 0;
                _setTrackedApproval(keccak256(abi.encode(uint8(1), target, spender)), active);
            }
        } else if (sel == SEL_SET_APPROVAL_FOR_ALL) {
            if (data.length < 68) revert InvalidApprovalCalldata();
            (address op, bool approved) = abi.decode(_slice(data, 4, 64), (address, bool));
            if (op != address(0)) {
                _setTrackedApproval(keccak256(abi.encode(uint8(2), target, op)), approved);
            }
        } else if (sel == SEL_PERMIT2_APPROVE) {
            if (data.length < 132) revert InvalidApprovalCalldata();
            (address token_, address spender, uint160 amount, uint48 expiration) =
                abi.decode(_slice(data, 4, 128), (address, address, uint160, uint48));
            if (spender != address(0)) {
                bool active = amount != 0 && (expiration == 0 || expiration >= block.timestamp);
                _setTrackedApproval(keccak256(abi.encode(uint8(3), target, token_, spender)), active);
            }
        } else if (sel == SEL_ERC6909_APPROVE) {
            if (data.length < 100) revert InvalidApprovalCalldata();
            (address spender, uint256 id, uint256 amount) = abi.decode(_slice(data, 4, 96), (address, uint256, uint256));
            if (spender != address(0)) {
                _setTrackedApproval(keccak256(abi.encode(uint8(5), target, spender, id)), amount != 0);
            }
        } else if (sel == SEL_ERC6909_SET_OPERATOR) {
            if (data.length < 68) revert InvalidApprovalCalldata();
            (address op, bool approved) = abi.decode(_slice(data, 4, 64), (address, bool));
            if (op != address(0)) {
                _setTrackedApproval(keccak256(abi.encode(uint8(6), target, op)), approved);
            }
        } else if (sel == SEL_ERC777_AUTHORIZE_OPERATOR) {
            if (data.length < 36) revert InvalidApprovalCalldata();
            address op = abi.decode(_slice(data, 4, 32), (address));
            if (op != address(0)) {
                _setTrackedApproval(keccak256(abi.encode(uint8(7), target, op)), true);
            }
        } else if (sel == SEL_ERC777_REVOKE_OPERATOR) {
            if (data.length < 36) revert InvalidApprovalCalldata();
            address op = abi.decode(_slice(data, 4, 32), (address));
            if (op != address(0)) {
                _setTrackedApproval(keccak256(abi.encode(uint8(7), target, op)), false);
            }
        }
    }

    function _setTrackedApproval(bytes32 key, bool active) private {
        bool wasActive = _trackedApprovals[key];
        if (active && !wasActive) {
            _trackedApprovals[key] = true;
            ++activeTrackedApprovals;
            emit TrackedApprovalUpdated(key, true, activeTrackedApprovals);
        } else if (!active && wasActive) {
            _trackedApprovals[key] = false;
            --activeTrackedApprovals;
            emit TrackedApprovalUpdated(key, false, activeTrackedApprovals);
        }
    }
}
