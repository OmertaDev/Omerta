// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

/// @notice Single-use nonce-1 CREATE anchor for deterministic counterfactual deployment of OmertaEthRewardsV2.
/// @dev Eliminates EOA nonce-drift fragility during multi-transaction live broadcasts: once deployed, this
///      anchor's CREATE nonce 1 is isolated from any concurrent deployer transactions, RPC retries, or drops.
contract OmertaCreate1AnchorV2 {
    address public immutable deployer;
    bool public used;
    address public deployed;

    error Unauthorized();
    error AlreadyUsed();
    error DeploymentFailed();

    event Deployed(address indexed instance);

    constructor(address deployer_) {
        if (deployer_ == address(0)) revert Unauthorized();
        deployer = deployer_;
    }

    function deploy(bytes memory creationCode) external returns (address instance) {
        if (msg.sender != deployer) revert Unauthorized();
        if (used) revert AlreadyUsed();
        used = true;
        assembly ("memory-safe") {
            instance := create(0, add(creationCode, 0x20), mload(creationCode))
        }
        if (instance == address(0) || instance.code.length == 0) revert DeploymentFailed();
        deployed = instance;
        emit Deployed(instance);
    }
}
