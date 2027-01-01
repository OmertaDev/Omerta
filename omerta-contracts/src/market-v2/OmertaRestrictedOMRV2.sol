// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Permit.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {IOmertaRestrictedOMRV2} from "./IOmertaRestrictedOMRV2.sol";

interface IRestrictedSettlementPolicyV2 {
    function omr() external view returns (address);
    function TRADE_FEE_BPS() external view returns (uint16);
    function revenuePolicyId() external view returns (bytes32);
}

/// @notice Fixed-supply OMR with an immutable settlement policy and delayed, runtime-pinned module admissions.
/// @dev Custody operators must be reviewed typed contracts, with fixed runtime and no arbitrary forwarding.
///      Approvals and permits are standard ERC20 approvals; they never bypass the caller's transfer role.
contract OmertaRestrictedOMRV2 is ERC20Permit, Ownable2Step, IOmertaRestrictedOMRV2 {
    uint256 public constant SUPPLY = 100_000_000e18;
    bytes32 public constant REVENUE_POLICY_ID = keccak256("OMERTA_RESTRICTED_LP_REVENUE_V2_350_BASE_50_ETH_STAKERS_BOTH_DIRECTIONS");
    uint64 public constant override POLICY_UPDATE_DELAY = 7 days;
    uint64 public constant PROPOSAL_GRACE_PERIOD = 14 days;
    uint16 public constant MAX_TRADE_FEE_BPS = 400;
    uint16 public constant MIN_TRADE_FEE_BPS = 50;

    error PolicySealed();
    error InvalidOperator();
    error InvalidRuntimeHash();
    error InvalidSettlementManager();
    error SettlementManagerAlreadyBound();
    error UnauthorizedTransfer();
    error InvalidRecipient();
    error UnauthorizedWalletRegistration();
    error InvalidGenesisInventory();
    error PolicyNotSealed();
    error InvalidPolicyUpdate();
    error PolicyUpdateNotReady();
    error PolicyUpdateExpired();

    event OperatorSet(address indexed operator, OperatorRole role, bytes32 runtimeHash);
    event SettlementManagerBound(address indexed manager, bytes32 runtimeHash);
    event TransferPolicySealed();
    event ContractHolderSet(address indexed holder, bytes32 runtimeHash);
    event WalletRegistered(address indexed wallet);
    event OperatorProposed(address indexed operator, OperatorRole role, bytes32 runtimeHash, uint64 executableAt);
    event OperatorProposalCancelled(address indexed operator);
    event ContractHolderProposed(address indexed holder, bytes32 runtimeHash, uint64 executableAt);
    event ContractHolderProposalCancelled(address indexed holder);
    event GuardianSet(address indexed guardian);
    event OperatorGuardianProtectionSet(address indexed operator, bool protected);
    event OperatorFrozen(address indexed operator, address indexed caller);
    event OperatorUnfrozen(address indexed operator);
    event SmartWalletCodehashSet(bytes32 indexed codehash, bool allowed);
    event SmartWalletCodehashFrozen(bytes32 indexed codehash, address indexed actor);
    event SmartWalletCodehashUnfrozen(bytes32 indexed codehash);
    event SmartWalletCodehashProposed(bytes32 indexed codehash, uint64 executableAt);
    event SmartWalletCodehashProposalCancelled(bytes32 indexed codehash);
    event SmartWalletRegistered(address indexed wallet, bytes32 indexed codehash);
    event TradeFeeProposed(uint16 nextFeeBps, uint64 executableAt);
    event TradeFeeProposalCancelled(uint16 cancelledFeeBps);
    event TradeFeeUpdated(uint16 previousFeeBps, uint16 currentFeeBps);

    struct OperatorProposal {
        OperatorRole role;
        bytes32 runtimeHash;
        uint64 executableAt;
    }

    struct ContractHolderProposal {
        bytes32 runtimeHash;
        uint64 executableAt;
    }

    address public immutable genesisTreasury;
    bytes32 public immutable genesisTreasuryRuntimeHash;
    address public override settlementManager;
    bool public override policySealed;
    mapping(address => OperatorRole) public override operatorRole;
    mapping(address => bytes32) public operatorRuntimeHash;
    address[] private _operators;
    mapping(address => bool) private _operatorListed;
    mapping(address => bytes32) public contractHolderRuntimeHash;
    mapping(address => bool) public registeredWallet;
    address[] private _contractHolders;
    mapping(address => bool) private _contractHolderListed;
    mapping(address => OperatorProposal) public override operatorProposal;
    mapping(address => ContractHolderProposal) public override contractHolderProposal;
    uint256 public override pendingPolicyUpdates;
    address public guardian;
    mapping(address => bool) public operatorFrozen;
    mapping(address => bool) public guardianProtected;
    mapping(bytes32 => bool) public approvedSmartWalletCodehash;
    mapping(bytes32 => bool) public smartWalletCodehashFrozen;
    mapping(bytes32 => uint64) public smartWalletCodehashProposal;
    mapping(address => bool) public registeredSmartWallet;
    uint16 public currentTradeFeeBps = MAX_TRADE_FEE_BPS;
    uint16 public pendingTradeFeeBps;
    uint64 public tradeFeeExecutableAt;

    modifier onlyUnsealed() {
        if (policySealed) revert PolicySealed();
        _;
    }

    constructor(address treasurySafe) ERC20("OMERTA", "OMR") ERC20Permit("OMERTA") Ownable(treasurySafe) {
        genesisTreasury = treasurySafe;
        genesisTreasuryRuntimeHash = treasurySafe.code.length == 0 ? keccak256("") : treasurySafe.codehash;
        _mint(treasurySafe, SUPPLY);
    }

    /// @notice Configure receiving-only holders before sealing; later additions require the public delay.
    /// @dev A zero hash removes a holder before sealing; enumeration retains its historical entry.
    function setContractHolder(address holder, bytes32 expectedRuntimeHash) external onlyOwner onlyUnsealed {
        if (holder == address(0) || holder == genesisTreasury || operatorRole[holder] != OperatorRole.None) {
            revert InvalidRecipient();
        }
        if (expectedRuntimeHash != bytes32(0)) _checkRuntimeHash(holder, expectedRuntimeHash);
        if (!_contractHolderListed[holder]) {
            _contractHolderListed[holder] = true;
            _contractHolders.push(holder);
        }
        contractHolderRuntimeHash[holder] = expectedRuntimeHash;
        emit ContractHolderSet(holder, expectedRuntimeHash);
    }

    /// @notice An undelegated EOA proves its own recipient address directly or through a pinned input router.
    /// @dev Registration remains open after sealing for clean EOAs (`code.length == 0`) so EIP-7702 wrapper
    ///      delegations cannot self-enroll anew. Already-registered EOAs that later attach an EIP-7702 delegation
    ///      indicator (`0xef0100 || 20-byte delegate`) remain eligible recipients in `isRecipient()` so staked
    ///      principal and exit paths are never trapped; arbitrary deployed contract bytecode revokes EOA receipt.
    function registerWallet(address wallet) external override {
        if (
            wallet == address(0) || wallet != tx.origin || wallet.code.length != 0
                || (msg.sender != wallet
                    && (operatorRole[msg.sender] != OperatorRole.SettlementInput || !isOperator(msg.sender)))
        ) revert UnauthorizedWalletRegistration();
        if (!registeredWallet[wallet]) {
            registeredWallet[wallet] = true;
            emit WalletRegistered(wallet);
        }
    }

    /// @notice Set, rotate, or revoke (address(0)) the emergency Guardian authorized to freeze peripheral operators.
    function setGuardian(address next) external onlyOwner {
        if (next == genesisTreasury || next == owner() || (next != address(0) && next == pendingOwner())) {
            revert InvalidOperator();
        }
        guardian = next;
        emit GuardianSet(next);
    }

    /// @notice Pre-seal configuration shielding immutable core liveness rails (e.g., hook, ethStaking,
    ///         positionManager, permit2) from Guardian freeze while keeping Governance Safe break-glass authority.
    function setGuardianProtected(address operator, bool protected) external onlyOwner onlyUnsealed {
        if (operator == address(0) || operator == settlementManager || operatorRole[operator] == OperatorRole.None) {
            revert InvalidOperator();
        }
        guardianProtected[operator] = protected;
        emit OperatorGuardianProtectionSet(operator, protected);
    }

    /// @notice Post-seal monotone tightening: shield an already-admitted operator from Guardian freeze.
    function protectOperatorFromGuardian(address operator) external onlyOwner {
        if (
            !policySealed || operator == address(0) || operator == settlementManager
                || operatorRole[operator] == OperatorRole.None || guardianProtected[operator]
        ) revert InvalidOperator();
        guardianProtected[operator] = true;
        emit OperatorGuardianProtectionSet(operator, true);
    }

    /// @notice Emergency circuit-breaker: Guardian or Safe may freeze a peripheral operator post-seal.
    /// @dev Cannot freeze the bound settlementManager; Guardian also cannot freeze guardianProtected core rails.
    function freezeOperator(address operator) external {
        bool isOwner = msg.sender == owner();
        if (!isOwner && (guardian == address(0) || msg.sender != guardian)) revert UnauthorizedTransfer();
        if (!policySealed) revert PolicyNotSealed();
        if (
            operator == address(0) || operator == settlementManager || (!isOwner && guardianProtected[operator])
                || operatorRole[operator] == OperatorRole.None || operatorFrozen[operator]
        ) revert InvalidOperator();
        operatorFrozen[operator] = true;
        emit OperatorFrozen(operator, msg.sender);
    }

    /// @notice Only the Governance Safe may unfreeze a previously frozen peripheral operator.
    function unfreezeOperator(address operator) external onlyOwner {
        if (!operatorFrozen[operator]) revert InvalidOperator();
        operatorFrozen[operator] = false;
        emit OperatorUnfrozen(operator);
    }

    /// @notice Pre-seal configuration of reviewed non-delegating smart-wallet runtime codehashes.
    /// @dev SECURITY WARNING: NEVER approve generic storage-delegating proxy codehashes (e.g., SafeProxy,
    ///      ERC1967Proxy, TransparentUpgradeableProxy) whose implementation slot can point to arbitrary wrapper code.
    function setSmartWalletCodehash(bytes32 codehash, bool allowed) external onlyOwner onlyUnsealed {
        if (codehash == bytes32(0) || codehash == keccak256("")) revert InvalidRuntimeHash();
        approvedSmartWalletCodehash[codehash] = allowed;
        emit SmartWalletCodehashSet(codehash, allowed);
    }

    /// @notice Emergency reversible freeze of an approved smart-wallet codehash post-seal (Safe or Guardian).
    /// @dev Immediately halts new registrations and inbound OMR receipts; Safe can unfreeze with zero delay,
    ///      preventing a compromised Guardian from causing a 7-day DoS of smart-wallet OMR withdrawals.
    function freezeSmartWalletCodehash(bytes32 codehash) external {
        if (msg.sender != owner() && (guardian == address(0) || msg.sender != guardian)) revert UnauthorizedTransfer();
        if (!policySealed || !approvedSmartWalletCodehash[codehash] || smartWalletCodehashFrozen[codehash]) {
            revert InvalidPolicyUpdate();
        }
        smartWalletCodehashFrozen[codehash] = true;
        emit SmartWalletCodehashFrozen(codehash, msg.sender);
    }

    /// @notice Only the Governance Safe may immediately unfreeze a frozen smart-wallet codehash.
    function unfreezeSmartWalletCodehash(bytes32 codehash) external onlyOwner {
        if (!smartWalletCodehashFrozen[codehash]) revert InvalidPolicyUpdate();
        smartWalletCodehashFrozen[codehash] = false;
        emit SmartWalletCodehashUnfrozen(codehash);
    }

    /// @notice Permanent Governance Safe revocation of an approved smart-wallet codehash post-seal.
    /// @dev Re-admission requires the full 7-day timelock. Existing holders can still sell out (!zeroForOne).
    function revokeSmartWalletCodehash(bytes32 codehash) external onlyOwner {
        if (!policySealed || !approvedSmartWalletCodehash[codehash]) revert InvalidPolicyUpdate();
        approvedSmartWalletCodehash[codehash] = false;
        smartWalletCodehashFrozen[codehash] = false;
        emit SmartWalletCodehashSet(codehash, false);
    }

    /// @notice Post-seal 7-day timelocked admission of a reviewed smart-wallet proxy runtime codehash.
    function proposeSmartWalletCodehash(bytes32 codehash) external onlyOwner {
        _checkExtensionAuthority();
        if (codehash == bytes32(0) || codehash == keccak256("") || approvedSmartWalletCodehash[codehash]) {
            revert InvalidPolicyUpdate();
        }
        if (smartWalletCodehashProposal[codehash] == 0) ++pendingPolicyUpdates;
        uint64 executableAt = uint64(block.timestamp + POLICY_UPDATE_DELAY);
        smartWalletCodehashProposal[codehash] = executableAt;
        emit SmartWalletCodehashProposed(codehash, executableAt);
    }

    function cancelSmartWalletCodehashProposal(bytes32 codehash) external onlyOwner {
        if (smartWalletCodehashProposal[codehash] == 0) revert InvalidPolicyUpdate();
        delete smartWalletCodehashProposal[codehash];
        --pendingPolicyUpdates;
        emit SmartWalletCodehashProposalCancelled(codehash);
    }

    function executeSmartWalletCodehashProposal(bytes32 codehash) external onlyOwner {
        _checkExtensionAuthority();
        uint64 executableAt = smartWalletCodehashProposal[codehash];
        if (executableAt == 0 || block.timestamp < executableAt) revert PolicyUpdateNotReady();
        if (block.timestamp > uint256(executableAt) + PROPOSAL_GRACE_PERIOD) revert PolicyUpdateExpired();
        delete smartWalletCodehashProposal[codehash];
        --pendingPolicyUpdates;
        approvedSmartWalletCodehash[codehash] = true;
        emit SmartWalletCodehashSet(codehash, true);
    }

    /// @notice Allows an ERC-4337 or Safe smart wallet with a reviewed proxy codehash to self-enroll without tx.origin.
    function registerSmartWallet(address wallet) external {
        if (
            wallet == address(0) || wallet == genesisTreasury || wallet.code.length == 0
                || _isEip7702Delegation(wallet) || !approvedSmartWalletCodehash[wallet.codehash]
                || smartWalletCodehashFrozen[wallet.codehash]
                || (msg.sender != wallet
                    && (operatorRole[msg.sender] != OperatorRole.SettlementInput || !isOperator(msg.sender)))
        ) revert UnauthorizedWalletRegistration();
        if (!registeredSmartWallet[wallet]) {
            registeredSmartWallet[wallet] = true;
            emit SmartWalletRegistered(wallet, wallet.codehash);
        }
    }

    /// @notice Propose a bounded trade fee adjustment within [MIN_TRADE_FEE_BPS, MAX_TRADE_FEE_BPS] (7-day delay).
    function proposeTradeFee(uint16 nextFeeBps) external onlyOwner {
        _checkExtensionAuthority();
        if (nextFeeBps < MIN_TRADE_FEE_BPS || nextFeeBps > MAX_TRADE_FEE_BPS || nextFeeBps == currentTradeFeeBps) {
            revert InvalidPolicyUpdate();
        }
        if (tradeFeeExecutableAt == 0) ++pendingPolicyUpdates;
        uint64 executableAt = uint64(block.timestamp + POLICY_UPDATE_DELAY);
        pendingTradeFeeBps = nextFeeBps;
        tradeFeeExecutableAt = executableAt;
        emit TradeFeeProposed(nextFeeBps, executableAt);
    }

    function cancelTradeFeeProposal() external onlyOwner {
        if (tradeFeeExecutableAt == 0) revert InvalidPolicyUpdate();
        uint16 cancelled = pendingTradeFeeBps;
        pendingTradeFeeBps = 0;
        tradeFeeExecutableAt = 0;
        --pendingPolicyUpdates;
        emit TradeFeeProposalCancelled(cancelled);
    }

    function executeTradeFeeProposal() external onlyOwner {
        _checkExtensionAuthority();
        uint64 executableAt = tradeFeeExecutableAt;
        if (executableAt == 0 || block.timestamp < executableAt) revert PolicyUpdateNotReady();
        if (block.timestamp > uint256(executableAt) + PROPOSAL_GRACE_PERIOD) revert PolicyUpdateExpired();
        uint16 prev = currentTradeFeeBps;
        uint16 next = pendingTradeFeeBps;
        currentTradeFeeBps = next;
        pendingTradeFeeBps = 0;
        tradeFeeExecutableAt = 0;
        --pendingPolicyUpdates;
        emit TradeFeeUpdated(prev, next);
    }

    function contractHolderCount() external view returns (uint256) {
        return _contractHolders.length;
    }

    function contractHolderAt(uint256 index) external view returns (address) {
        return _contractHolders[index];
    }

    function setOperator(address operator, OperatorRole role, bytes32 expectedRuntimeHash)
        external
        onlyOwner
        onlyUnsealed
    {
        if (
            operator == address(0) || operator == genesisTreasury || role == OperatorRole.SettlementManager
                || operator == settlementManager || contractHolderRuntimeHash[operator] != bytes32(0)
        ) revert InvalidOperator();
        if (role == OperatorRole.None) {
            if (expectedRuntimeHash != bytes32(0)) revert InvalidRuntimeHash();
            guardianProtected[operator] = false;
        } else {
            _checkRuntimeHash(operator, expectedRuntimeHash);
        }
        _setOperator(operator, role, expectedRuntimeHash);
    }

    function bindSettlementManager(address manager, bytes32 expectedRuntimeHash) external onlyOwner onlyUnsealed {
        if (settlementManager != address(0)) revert SettlementManagerAlreadyBound();
        _checkRuntimeHash(manager, expectedRuntimeHash);
        IRestrictedSettlementPolicyV2 policy = IRestrictedSettlementPolicyV2(manager);
        try policy.omr() returns (address managerOmr) {
            if (managerOmr != address(this)) revert InvalidSettlementManager();
        } catch {
            revert InvalidSettlementManager();
        }
        try policy.TRADE_FEE_BPS() returns (uint16 feeBps) {
            if (feeBps != 400) revert InvalidSettlementManager();
        } catch {
            revert InvalidSettlementManager();
        }
        try policy.revenuePolicyId() returns (bytes32 policyId) {
            if (policyId != REVENUE_POLICY_ID) revert InvalidSettlementManager();
        } catch {
            revert InvalidSettlementManager();
        }
        settlementManager = manager;
        _setOperator(manager, OperatorRole.SettlementManager, expectedRuntimeHash);
        emit SettlementManagerBound(manager, expectedRuntimeHash);
    }

    function sealPolicy() external onlyOwner onlyUnsealed {
        if (settlementManager == address(0)) revert InvalidSettlementManager();
        // No native OMR may pre-fund an independent pool or claim ledger before enforcement.
        // Initial LP/protocol distribution follows sealing through the reviewed operators.
        if (owner() != genesisTreasury || balanceOf(genesisTreasury) != SUPPLY) revert InvalidGenesisInventory();
        if (!_validGenesisTreasury()) revert InvalidRuntimeHash();
        for (uint256 i; i < _operators.length; ++i) {
            address operator = _operators[i];
            if (operatorRole[operator] != OperatorRole.None) {
                _checkRuntimeHash(operator, operatorRuntimeHash[operator]);
            }
        }
        for (uint256 i; i < _contractHolders.length; ++i) {
            address holder = _contractHolders[i];
            bytes32 runtimeHash = contractHolderRuntimeHash[holder];
            if (runtimeHash != bytes32(0)) _checkRuntimeHash(holder, runtimeHash);
        }
        policySealed = true;
        emit TransferPolicySealed();
    }

    /// @notice Admit a new reviewed module after seven days. Existing roles and runtime pins never change.
    /// @dev Runtime pins do not establish that a contract is safe: governance must review its complete
    /// behavior, including proxies and delegation. Replacing a pending proposal restarts its full delay.
    function proposeOperator(address operator, OperatorRole role, bytes32 expectedRuntimeHash)
        external
        override
        onlyOwner
    {
        _checkExtensionAuthority();
        _checkNewOperator(operator, role);
        _checkRuntimeHash(operator, expectedRuntimeHash);
        if (operatorProposal[operator].executableAt == 0) ++pendingPolicyUpdates;
        uint64 executableAt = uint64(block.timestamp + POLICY_UPDATE_DELAY);
        operatorProposal[operator] = OperatorProposal(role, expectedRuntimeHash, executableAt);
        emit OperatorProposed(operator, role, expectedRuntimeHash, executableAt);
    }

    function cancelOperatorProposal(address operator) external override onlyOwner {
        if (operatorProposal[operator].executableAt == 0) revert InvalidPolicyUpdate();
        delete operatorProposal[operator];
        --pendingPolicyUpdates;
        emit OperatorProposalCancelled(operator);
    }

    /// @notice Only governance may execute the published proposal within its bounded grace window.
    function executeOperatorProposal(address operator) external override onlyOwner {
        _checkExtensionAuthority();
        OperatorProposal memory proposal = operatorProposal[operator];
        if (proposal.executableAt == 0 || block.timestamp < proposal.executableAt) revert PolicyUpdateNotReady();
        if (block.timestamp > uint256(proposal.executableAt) + PROPOSAL_GRACE_PERIOD) revert PolicyUpdateExpired();
        _checkNewOperator(operator, proposal.role);
        _checkRuntimeHash(operator, proposal.runtimeHash);
        delete operatorProposal[operator];
        --pendingPolicyUpdates;
        _setOperator(operator, proposal.role, proposal.runtimeHash);
    }

    function proposeContractHolder(address holder, bytes32 expectedRuntimeHash) external override onlyOwner {
        _checkExtensionAuthority();
        _checkNewHolder(holder);
        _checkRuntimeHash(holder, expectedRuntimeHash);
        if (contractHolderProposal[holder].executableAt == 0) ++pendingPolicyUpdates;
        uint64 executableAt = uint64(block.timestamp + POLICY_UPDATE_DELAY);
        contractHolderProposal[holder] = ContractHolderProposal(expectedRuntimeHash, executableAt);
        emit ContractHolderProposed(holder, expectedRuntimeHash, executableAt);
    }

    function cancelContractHolderProposal(address holder) external override onlyOwner {
        if (contractHolderProposal[holder].executableAt == 0) revert InvalidPolicyUpdate();
        delete contractHolderProposal[holder];
        --pendingPolicyUpdates;
        emit ContractHolderProposalCancelled(holder);
    }

    function executeContractHolderProposal(address holder) external override onlyOwner {
        _checkExtensionAuthority();
        ContractHolderProposal memory proposal = contractHolderProposal[holder];
        if (proposal.executableAt == 0 || block.timestamp < proposal.executableAt) revert PolicyUpdateNotReady();
        if (block.timestamp > uint256(proposal.executableAt) + PROPOSAL_GRACE_PERIOD) revert PolicyUpdateExpired();
        _checkNewHolder(holder);
        _checkRuntimeHash(holder, proposal.runtimeHash);
        delete contractHolderProposal[holder];
        --pendingPolicyUpdates;
        if (!_contractHolderListed[holder]) {
            _contractHolderListed[holder] = true;
            _contractHolders.push(holder);
        }
        contractHolderRuntimeHash[holder] = proposal.runtimeHash;
        emit ContractHolderSet(holder, proposal.runtimeHash);
    }

    function _checkExtensionAuthority() private view {
        if (!policySealed) revert PolicyNotSealed();
        if (owner() != genesisTreasury || !_validGenesisTreasury()) revert InvalidPolicyUpdate();
    }

    function _checkNewOperator(address operator, OperatorRole role) private view {
        if (
            operator == address(0) || operator == genesisTreasury || operator == settlementManager
                || (role != OperatorRole.SettlementInput && role != OperatorRole.ProtocolCustody)
                || operatorRole[operator] != OperatorRole.None || operatorRuntimeHash[operator] != bytes32(0)
                || contractHolderRuntimeHash[operator] != bytes32(0)
                || contractHolderProposal[operator].executableAt != 0
        ) revert InvalidPolicyUpdate();
    }

    function _checkNewHolder(address holder) private view {
        if (
            holder == address(0) || holder == genesisTreasury || operatorRole[holder] != OperatorRole.None
                || contractHolderRuntimeHash[holder] != bytes32(0) || operatorProposal[holder].executableAt != 0
        ) revert InvalidPolicyUpdate();
    }

    function isOperator(address operator) public view override returns (bool) {
        return !operatorFrozen[operator] && operatorRole[operator] != OperatorRole.None && operator.code.length != 0
            && operator.codehash == operatorRuntimeHash[operator];
    }

    function _isEip7702Delegation(address account) private view returns (bool) {
        if (account.code.length != 23) return false;
        bytes3 prefix;
        assembly ("memory-safe") {
            extcodecopy(account, 0, 0, 3)
            prefix := mload(0)
        }
        return prefix == 0xef0100;
    }

    function _isEoaOrEip7702(address account) private view returns (bool) {
        return account.code.length == 0 || _isEip7702Delegation(account);
    }

    function isRecipient(address recipient) public view override returns (bool) {
        if (recipient == genesisTreasury) return _validGenesisTreasury();
        if (isOperator(recipient) && operatorRole[recipient] != OperatorRole.SettlementInput) return true;
        if (_isEoaOrEip7702(recipient)) return registeredWallet[recipient];
        if (
            registeredSmartWallet[recipient] && recipient.code.length != 0
                && approvedSmartWalletCodehash[recipient.codehash] && !smartWalletCodehashFrozen[recipient.codehash]
        ) {
            return true;
        }
        bytes32 runtimeHash = contractHolderRuntimeHash[recipient];
        return runtimeHash != bytes32(0) && recipient.codehash == runtimeHash;
    }

    function _validGenesisTreasury() private view returns (bool) {
        bytes32 liveHash = genesisTreasury.code.length == 0 ? keccak256("") : genesisTreasury.codehash;
        return liveHash == genesisTreasuryRuntimeHash;
    }

    /// @notice Enumerates every configured address, including revoked entries, for pre-seal review.
    function operatorCount() external view returns (uint256) {
        return _operators.length;
    }

    function operatorAt(uint256 index) external view returns (address) {
        return _operators[index];
    }

    function _setOperator(address operator, OperatorRole role, bytes32 runtimeHash) private {
        if (!_operatorListed[operator]) {
            _operatorListed[operator] = true;
            _operators.push(operator);
        }
        operatorRole[operator] = role;
        operatorRuntimeHash[operator] = runtimeHash;
        emit OperatorSet(operator, role, runtimeHash);
    }

    function _checkRuntimeHash(address operator, bytes32 expectedRuntimeHash) private view {
        if (operator.code.length == 0 || expectedRuntimeHash == bytes32(0) || operator.codehash != expectedRuntimeHash)
        {
            revert InvalidRuntimeHash();
        }
    }

    /// @notice Preserve Ownable2Step Safe rotation while rejecting zero, self, and Guardian collisions.
    function transferOwnership(address newOwner) public override onlyOwner {
        if (newOwner == address(0) || newOwner == address(this) || (guardian != address(0) && newOwner == guardian)) {
            revert InvalidPolicyUpdate();
        }
        super.transferOwnership(newOwner);
    }

    function _transferOwnership(address newOwner) internal override {
        if (newOwner != address(0) && newOwner == guardian) revert InvalidPolicyUpdate();
        super._transferOwnership(newOwner);
    }

    function renounceOwnership() public view override onlyOwner {
        revert InvalidPolicyUpdate();
    }

    function _update(address from, address to, uint256 value) internal override {
        if (from != address(0)) {
            if (!policySealed) revert PolicyNotSealed();
            if (!isRecipient(to)) revert InvalidRecipient();
            address caller = _msgSender();
            if (!isOperator(caller)) revert UnauthorizedTransfer();
            OperatorRole role = operatorRole[caller];
            if (
                (role == OperatorRole.SettlementInput && to != settlementManager)
                    || (role == OperatorRole.ProtocolCustody && from != caller && to != caller)
                    || (role == OperatorRole.SettlementManager && from != settlementManager)
            ) revert UnauthorizedTransfer();
        }
        super._update(from, to, value);
    }
}
