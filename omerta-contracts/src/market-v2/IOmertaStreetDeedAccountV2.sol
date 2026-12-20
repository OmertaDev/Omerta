// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

/// @notice Minimal canonical interface for OmertaStreetDeedAccountV2 clones.
interface IOmertaStreetDeedAccountV2 {
    struct OperatorPolicy {
        address grantedBy;
        uint8 permissions;
        bool restrictPayees;
        uint64 validUntil;
        uint64 epochDuration;
        uint64 epochStart;
        uint128 ethEpochCap;
        uint128 maxSingleEth;
        uint128 usdcEpochCap;
        uint128 maxSingleUsdc;
        uint128 ethSpentInEpoch;
        uint128 usdcSpentInEpoch;
    }

    function token() external view returns (uint256 chainId, address tokenContract, uint256 tokenId);
    function owner() external view returns (address);
    function state() external view returns (uint256);
    function ownerGeneration() external view returns (uint64);
    function lastOwner() external view returns (address);
    function activeTrackedApprovals() external view returns (uint256);
    function erc1271Enabled() external view returns (bool);
    function erc1271EverEnabled() external view returns (bool);
    function isValidSigner(address signer, bytes calldata context) external view returns (bytes4 magicValue);
    function execute(address to, uint256 value, bytes calldata data, uint8 operation)
        external
        payable
        returns (bytes memory);
    function syncOwner() external returns (uint64 generation);
    function operatorPolicy(address operator) external view returns (OperatorPolicy memory);
    function isOperatorPayeeAllowed(address operator, address payee) external view returns (bool);
}
