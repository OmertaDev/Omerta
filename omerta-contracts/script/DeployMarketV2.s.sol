// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {Script, console2} from "forge-std/Script.sol";
import {IPoolManager} from "v4-core/interfaces/IPoolManager.sol";
import {IOmertaRestrictedOMRV2} from "../src/market-v2/IOmertaRestrictedOMRV2.sol";

interface IRestrictedPoolPolicyCheck {
    function TRADE_FEE_BPS() external view returns (uint16);
    function MAX_HOOK_FEE_BPS() external view returns (uint16);
}

interface IRestrictedOmrSetup {
    function bindSettlementManager(address manager, bytes32 expectedRuntimeHash) external;
    function setOperator(address operator, IOmertaRestrictedOMRV2.OperatorRole role, bytes32 expectedRuntimeHash)
        external;
}

/// @notice Canonical Market V2 Foundry deployment & Safe-batch preflight script.
/// @dev Enforces strict role separation (governanceSafe != guardian != keeper), deploys compiled
/// Market V2 artifacts using Foundry's artifact loader (respecting per-contract via-IR restrictions),
/// and verifies the canonical 400 bps trade fee policy (350 base + 50 ETH staking) from config/market-v2-params.json.
/// Dry-run by default; requires explicit `--broadcast` and pre-reviewed environment inputs to send transactions.
contract DeployMarketV2 is Script {
    error RoleSeparationViolation();
    error InvalidAddress();
    error FeePolicyDrift();

    struct DeploymentConfig {
        address governanceSafe;
        address guardian;
        address keeper;
        address developerRecipient;
        address rwaRecipient;
        address communityRecipient;
        address polRecipient;
        address rewardsRecipient;
    }

    struct CoreDeployment {
        address omr;
        address poolManager;
        address swapRouter;
        address ethStaking;
    }

    function validateConfig(DeploymentConfig memory cfg) public pure {
        if (
            cfg.governanceSafe == address(0) || cfg.guardian == address(0) || cfg.keeper == address(0)
                || cfg.developerRecipient == address(0) || cfg.rwaRecipient == address(0)
                || cfg.communityRecipient == address(0) || cfg.polRecipient == address(0)
                || cfg.rewardsRecipient == address(0)
        ) revert InvalidAddress();
        if (
            cfg.guardian == cfg.keeper || cfg.guardian == cfg.governanceSafe || cfg.keeper == cfg.governanceSafe
        ) revert RoleSeparationViolation();
    }

    function deployCore(DeploymentConfig memory cfg) public returns (CoreDeployment memory out) {
        validateConfig(cfg);
        out.omr = deployCode("OmertaRestrictedOMRV2.sol:OmertaRestrictedOMRV2", abi.encode(cfg.governanceSafe));
        address[4] memory recipients = [
            cfg.developerRecipient,
            cfg.rwaRecipient,
            cfg.communityRecipient,
            cfg.polRecipient
        ];
        out.poolManager = deployCode(
            "OmertaPoolManagerV2.sol:OmertaPoolManagerV2",
            abi.encode(out.omr, cfg.governanceSafe, recipients, cfg.rewardsRecipient)
        );
        if (
            IRestrictedPoolPolicyCheck(out.poolManager).TRADE_FEE_BPS() != 400
                || IRestrictedPoolPolicyCheck(out.poolManager).MAX_HOOK_FEE_BPS() != 50
        ) {
            revert FeePolicyDrift();
        }
        out.swapRouter = deployCode(
            "OmertaSwapRouterV2.sol:OmertaSwapRouterV2",
            abi.encode(IPoolManager(out.poolManager), IOmertaRestrictedOMRV2(out.omr))
        );
        out.ethStaking = deployCode(
            "OmertaEthStakingV2.sol:OmertaEthStakingV2",
            abi.encode(IOmertaRestrictedOMRV2(out.omr), cfg.governanceSafe)
        );
    }

    function encodeSafeSetupBatch(CoreDeployment memory dep)
        public
        view
        returns (address[] memory targets, bytes[] memory calldatas)
    {
        targets = new address[](3);
        calldatas = new bytes[](3);
        targets[0] = dep.omr;
        calldatas[0] = abi.encodeCall(
            IRestrictedOmrSetup.bindSettlementManager,
            (dep.poolManager, dep.poolManager.codehash)
        );
        targets[1] = dep.omr;
        calldatas[1] = abi.encodeCall(
            IRestrictedOmrSetup.setOperator,
            (
                dep.swapRouter,
                IOmertaRestrictedOMRV2.OperatorRole.SettlementInput,
                dep.swapRouter.codehash
            )
        );
        targets[2] = dep.omr;
        calldatas[2] = abi.encodeCall(
            IRestrictedOmrSetup.setOperator,
            (
                dep.ethStaking,
                IOmertaRestrictedOMRV2.OperatorRole.ProtocolCustody,
                dep.ethStaking.codehash
            )
        );
    }

    function run() external returns (CoreDeployment memory dep) {
        DeploymentConfig memory cfg = DeploymentConfig({
            governanceSafe: vm.envAddress("MARKET_V2_SAFE"),
            guardian: vm.envAddress("MARKET_V2_GUARDIAN"),
            keeper: vm.envAddress("MARKET_V2_KEEPER"),
            developerRecipient: vm.envAddress("MARKET_V2_DEV_RECIPIENT"),
            rwaRecipient: vm.envAddress("MARKET_V2_RWA_RECIPIENT"),
            communityRecipient: vm.envAddress("MARKET_V2_COMMUNITY_RECIPIENT"),
            polRecipient: vm.envAddress("MARKET_V2_POL_RECIPIENT"),
            rewardsRecipient: vm.envAddress("MARKET_V2_REWARDS_RECIPIENT")
        });
        validateConfig(cfg);
        vm.startBroadcast();
        dep = deployCore(cfg);
        vm.stopBroadcast();
        (address[] memory targets, bytes[] memory calldatas) = encodeSafeSetupBatch(dep);
        console2.log("OmertaRestrictedOMRV2:", dep.omr);
        console2.log("OmertaPoolManagerV2:", dep.poolManager);
        console2.log("OmertaSwapRouterV2:", dep.swapRouter);
        console2.log("OmertaEthStakingV2:", dep.ethStaking);
        console2.log("Safe setup calls prepared:", targets.length, calldatas.length);
    }
}
