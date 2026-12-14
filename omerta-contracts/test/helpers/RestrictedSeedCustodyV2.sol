// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @dev Minimal ProtocolCustody helper for unit tests so genesisTreasury (the test contract)
///      remains a non-operator, matching production OmertaRestrictedOMRV2 invariants.
contract RestrictedSeedCustodyV2 {
    IERC20 public immutable omr;

    constructor(IERC20 omr_) {
        omr = omr_;
    }

    function distribute(address from, address to, uint256 amount) external {
        require(omr.transferFrom(from, address(this), amount), "pull failed");
        require(omr.transfer(to, amount), "push failed");
    }
}
