// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {Script, console2} from "forge-std/Script.sol";
import {stdJson} from "forge-std/StdJson.sol";
import {IPoolManager} from "v4-core/interfaces/IPoolManager.sol";
import {IHooks} from "v4-core/interfaces/IHooks.sol";
import {Hooks} from "v4-core/libraries/Hooks.sol";
import {PoolKey} from "v4-core/types/PoolKey.sol";
import {Currency} from "v4-core/types/Currency.sol";
import {IAllowanceTransfer} from "permit2/src/interfaces/IAllowanceTransfer.sol";
import {IPositionDescriptor} from "../lib/v4-periphery/src/interfaces/IPositionDescriptor.sol";
import {IWETH9} from "../lib/v4-periphery/src/interfaces/external/IWETH9.sol";
import {IOmertaRestrictedOMRV2} from "../src/market-v2/IOmertaRestrictedOMRV2.sol";
import {OmertaHookV2} from "../src/market-v2/OmertaHookV2.sol";
import {OmertaEthRewardsV2} from "../src/market-v2/OmertaEthRewardsV2.sol";

interface IRestrictedPoolPolicyCheck {
    function TRADE_FEE_BPS() external view returns (uint16);
    function MAX_HOOK_FEE_BPS() external view returns (uint16);
    function rewardsRecipient() external view returns (address);
}

interface IRestrictedOmrSetup {
    function bindSettlementManager(address manager, bytes32 expectedRuntimeHash) external;
    function setOperator(address operator, IOmertaRestrictedOMRV2.OperatorRole role, bytes32 expectedRuntimeHash)
        external;
    function setGuardianProtected(address operator, bool protected) external;
    function setContractHolder(address holder, bytes32 expectedRuntimeHash) external;
    function setGuardian(address next) external;
    function sealPolicy() external;
}

interface ISwapRouterSetup {
    function bindStakingVault(address vault) external;
}

interface ICreate1Anchor {
    function deploy(bytes memory creationCode) external returns (address);
}

interface IEthStakingSetup {
    function setDistributor(address distributor_, bytes32 runtimeHash) external;
    function setSwapRouter(address router_, bytes32 runtimeHash) external;
    function activate() external;
}

interface IEthRewardsSetup {
    function setGuardian(address next) external;
}

/// @notice Canonical Market V2 Foundry deployment & Safe-batch preflight script.
/// @dev Enforces chain ID, Safe contract code, strict role separation (governanceSafe != guardian != keeper),
///      and canonical 400 bps trade fee policy (350 base: 127/51/76/96 + 50 ETH staking) from config/market-v2-params.json.
///      Deploys compiled Market V2 artifacts via Foundry's artifact loader (respecting per-contract via-IR restrictions)
///      with deterministic counterfactual address resolution for OmertaEthRewardsV2 and CREATE2 mining for OmertaHookV2.
///      Dry-run by default; requires explicit `--broadcast` and reviewed env inputs to send transactions.
contract DeployMarketV2 is Script {
    using stdJson for string;

    address internal constant CANONICAL_CREATE2_FACTORY = 0x4e59b44847b379578588920cA78FbF26c0B4956C;
    address internal constant CANONICAL_PERMIT2 = 0x000000000022D473030F116dDEE9F6B43aC78BA3;
    address internal constant INK_MAINNET_WETH9 = 0x4200000000000000000000000000000000000006;
    address internal constant ROBINHOOD_MAINNET_WETH9 = 0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73;
    address internal constant ETHEREUM_MAINNET_WETH9 = 0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2;
    uint160 internal constant HOOK_FLAGS = uint160(
        Hooks.BEFORE_INITIALIZE_FLAG | Hooks.AFTER_INITIALIZE_FLAG | Hooks.AFTER_ADD_LIQUIDITY_FLAG
            | Hooks.AFTER_REMOVE_LIQUIDITY_FLAG | Hooks.BEFORE_SWAP_FLAG | Hooks.AFTER_SWAP_FLAG
            | Hooks.AFTER_SWAP_RETURNS_DELTA_FLAG
    );
    uint160 internal constant LABS_REVIEW_PREFIX = 0x91;
    uint256 internal constant MAX_SALT_ATTEMPTS = 250_000;

    error RoleSeparationViolation();
    error InvalidAddress();
    error InvalidSafeContract();
    error ChainIdMismatch();
    error FeePolicyDrift();
    error DelegatedEoaDisallowed();
    error HookMiningFailed();
    error CounterfactualAddressMismatch();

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

    struct FullDeploymentConfig {
        uint256 expectedChainId;
        bool requireSafeContract;
        address governanceSafe;
        address guardian;
        address keeper;
        address developerRecipient;
        address rwaRecipient;
        address communityRecipient;
        address permit2;
        address create2Factory;
        address poolInitializer;
        address weth9;
        address positionDescriptor;
        uint24 poolFee;
        int24 tickSpacing;
        uint24 surgeFullTicks;
        uint32 epochDuration;
        uint128 marketStateRequiredLiquidity;
        uint64 marketStateMaxAge;
        uint24 marketStateFullStressTicks;
        OmertaEthRewardsV2.Policy rewardsPolicy;
    }

    struct FullDeployment {
        address omr;
        address polFunding;
        address reserveFunding;
        address ethStaking;
        address rewardsAnchor;
        address poolManager;
        address positionDescriptor;
        address positionManager;
        address swapRouter;
        address hook;
        bytes32 hookSalt;
        address marketState;
        address ethRewards;
    }

    function verifyCanonicalParams() public view {
        string memory raw = vm.readFile("config/market-v2-params.json");
        if (
            raw.readUint(".tradeFeeBps") != 400 || raw.readUint(".minTradeFeeBps") != 50
                || raw.readUint(".baseFeeBps") != 350 || raw.readUint(".stakingRewardsBps") != 50
                || raw.readUint(".maxHookSurchargeBps") != 50 || raw.readUint(".maxProtocolChargeBps") != 450
                || raw.readUint(".lpFeeBps") != 30 || raw.readUint(".splits.developerBps") != 127
                || raw.readUint(".splits.rwaBps") != 51 || raw.readUint(".splits.communityBps") != 76
                || raw.readUint(".splits.polBps") != 96 || raw.readUint(".splits.stakingEthRewardsBps") != 50
                || raw.readUint(".router.sellLimitBps") != 3300 || raw.readUint(".router.sellWindowHours") != 24
        ) revert FeePolicyDrift();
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

    function validateFullConfig(FullDeploymentConfig memory cfg) public view {
        verifyCanonicalParams();
        if (block.chainid != cfg.expectedChainId) revert ChainIdMismatch();
        if (
            cfg.governanceSafe == address(0) || cfg.guardian == address(0) || cfg.keeper == address(0)
                || cfg.developerRecipient == address(0) || cfg.rwaRecipient == address(0)
                || cfg.communityRecipient == address(0) || cfg.permit2 == address(0)
                || cfg.create2Factory == address(0) || cfg.poolInitializer == address(0)
        ) revert InvalidAddress();
        if (
            cfg.guardian == cfg.keeper || cfg.guardian == cfg.governanceSafe || cfg.keeper == cfg.governanceSafe
                || cfg.poolInitializer == cfg.governanceSafe
        ) revert RoleSeparationViolation();
        if (cfg.requireSafeContract && (cfg.governanceSafe.code.length == 0 || _isEip7702Delegation(cfg.governanceSafe))) {
            revert InvalidSafeContract();
        }
        if (
            _isEip7702Delegation(cfg.developerRecipient) || _isEip7702Delegation(cfg.rwaRecipient)
                || _isEip7702Delegation(cfg.communityRecipient)
        ) revert DelegatedEoaDisallowed();
        if (cfg.permit2.code.length == 0 || cfg.create2Factory.code.length == 0) revert InvalidAddress();
        if (cfg.weth9 != address(0) && cfg.weth9.code.length == 0) revert InvalidAddress();
        if (cfg.positionDescriptor == address(0)) {
            if (cfg.weth9 == address(0)) revert InvalidAddress();
        } else if (cfg.positionDescriptor.code.length == 0) {
            revert InvalidAddress();
        }
        if (cfg.poolFee != 3000 || cfg.tickSpacing != 60) revert FeePolicyDrift();
    }

    function deployCore(DeploymentConfig memory cfg) public returns (CoreDeployment memory out) {
        validateConfig(cfg);
        verifyCanonicalParams();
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

    /// @notice Deploys the complete canonical Market V2 stack using deterministic counterfactual resolution.
    /// @param deployer The address whose CREATE nonce owns the deployments (`msg.sender` in broadcast, `address(this)` in tests).
    function deployFull(FullDeploymentConfig memory cfg, address deployer) public returns (FullDeployment memory out) {
        validateFullConfig(cfg);
        // Step 1-4: Deploy OMR, reserve funding lanes, and ETH staking vault.
        out.omr = deployCode("OmertaRestrictedOMRV2.sol:OmertaRestrictedOMRV2", abi.encode(cfg.governanceSafe));
        out.polFunding = deployCode(
            "OmertaReserveFundingV2.sol:OmertaReserveFundingV2", abi.encode(cfg.governanceSafe, out.omr, uint8(0))
        );
        out.reserveFunding = deployCode(
            "OmertaReserveFundingV2.sol:OmertaReserveFundingV2", abi.encode(cfg.governanceSafe, out.omr, uint8(5))
        );
        out.ethStaking = deployCode(
            "OmertaEthStakingV2.sol:OmertaEthStakingV2", abi.encode(IOmertaRestrictedOMRV2(out.omr), cfg.governanceSafe)
        );

        // Step 5: Deploy single-use nonce-1 CREATE anchor for OmertaEthRewardsV2.
        // Isolating CREATE nonce 1 inside OmertaCreate1AnchorV2 makes predictedEthRewards completely
        // immune to EOA nonce drift, RPC drops, retries, or concurrent deployer transactions.
        out.rewardsAnchor = deployCode("OmertaCreate1AnchorV2.sol:OmertaCreate1AnchorV2", abi.encode(deployer));
        address predictedEthRewards = vm.computeCreateAddress(out.rewardsAnchor, 1);

        address[4] memory managerRecipients = [
            cfg.developerRecipient,
            cfg.rwaRecipient,
            cfg.communityRecipient,
            out.polFunding
        ];
        out.poolManager = deployCode(
            "OmertaPoolManagerV2.sol:OmertaPoolManagerV2",
            abi.encode(out.omr, cfg.governanceSafe, managerRecipients, predictedEthRewards)
        );
        if (
            IRestrictedPoolPolicyCheck(out.poolManager).TRADE_FEE_BPS() != 400
                || IRestrictedPoolPolicyCheck(out.poolManager).MAX_HOOK_FEE_BPS() != 50
                || IRestrictedPoolPolicyCheck(out.poolManager).rewardsRecipient() != predictedEthRewards
        ) revert FeePolicyDrift();

        out.positionDescriptor = cfg.positionDescriptor != address(0)
            ? cfg.positionDescriptor
            : deployCode(
                "OmertaPositionDescriptorV2.sol:OmertaPositionDescriptorV2",
                abi.encode(IPoolManager(out.poolManager), cfg.weth9)
            );
        out.positionManager = deployCode(
            "OmertaPositionManagerV2.sol:OmertaPositionManagerV2",
            abi.encode(
                IPoolManager(out.poolManager),
                IAllowanceTransfer(cfg.permit2),
                uint256(100_000),
                IPositionDescriptor(out.positionDescriptor),
                IWETH9(cfg.weth9),
                IOmertaRestrictedOMRV2(out.omr)
            )
        );
        out.swapRouter = deployCode(
            "OmertaSwapRouterV2.sol:OmertaSwapRouterV2",
            abi.encode(IPoolManager(out.poolManager), IOmertaRestrictedOMRV2(out.omr))
        );

        // Mine and deploy OmertaHookV2 via salt-prefix CREATE2 factory.
        address[5] memory hookRecipients = [
            cfg.developerRecipient,
            cfg.rwaRecipient,
            cfg.communityRecipient,
            out.polFunding,
            out.reserveFunding
        ];
        bytes memory hookInit = abi.encodePacked(
            vm.getCode("OmertaHookV2.sol:OmertaHookV2"),
            abi.encode(
                IPoolManager(out.poolManager),
                out.omr,
                cfg.poolInitializer,
                cfg.poolFee,
                cfg.tickSpacing,
                hookRecipients,
                OmertaHookV2.OpeningConfig(0, 0, 0),
                cfg.surgeFullTicks,
                cfg.epochDuration,
                predictedEthRewards
            )
        );
        (address predictedHook, bytes32 salt) = _mineHookSalt(cfg.create2Factory, keccak256(hookInit));
        if (predictedHook.code.length == 0) {
            (bool okHook,) = cfg.create2Factory.call(abi.encodePacked(salt, hookInit));
            if (!okHook || predictedHook.code.length == 0) revert HookMiningFailed();
        }
        out.hook = predictedHook;
        out.hookSalt = salt;

        out.marketState = deployCode(
            "OmertaMarketStateV2.sol:OmertaMarketStateV2",
            abi.encode(
                out.hook, cfg.marketStateRequiredLiquidity, cfg.marketStateMaxAge, cfg.marketStateFullStressTicks
            )
        );
        PoolKey memory canonicalKey = PoolKey({
            currency0: Currency.wrap(address(0)),
            currency1: Currency.wrap(out.omr),
            fee: cfg.poolFee,
            tickSpacing: cfg.tickSpacing,
            hooks: IHooks(out.hook)
        });
        bytes memory ethRewardsInit = abi.encodePacked(
            vm.getCode("OmertaEthRewardsV2.sol:OmertaEthRewardsV2"),
            abi.encode(
                IOmertaRestrictedOMRV2(out.omr),
                cfg.governanceSafe,
                cfg.keeper,
                out.ethStaking,
                out.poolManager,
                out.swapRouter,
                out.marketState,
                canonicalKey,
                cfg.rewardsPolicy
            )
        );
        out.ethRewards = ICreate1Anchor(out.rewardsAnchor).deploy(ethRewardsInit);
        if (out.ethRewards != predictedEthRewards) revert CounterfactualAddressMismatch();
    }

    /// @notice Builds the complete atomic 18-call Safe setup batch for a FullDeployment (including core rail Guardian protection).
    function encodeFullSafeSetupBatch(FullDeployment memory dep, address permit2, address guardian)
        public
        view
        returns (address[] memory targets, bytes[] memory calldatas)
    {
        return _encodeFullSafeSetupBatch(dep, permit2, guardian, new address[](0));
    }

    /// @notice Builds the complete atomic Safe setup batch including any deployed-contract revenue recipients as ContractHolders.
    function encodeFullSafeSetupBatch(FullDeployment memory dep, FullDeploymentConfig memory cfg)
        public
        view
        returns (address[] memory targets, bytes[] memory calldatas)
    {
        address[3] memory candidates = [cfg.developerRecipient, cfg.rwaRecipient, cfg.communityRecipient];
        address[] memory extra = new address[](3);
        uint256 count;
        for (uint256 i; i < candidates.length; ++i) {
            address c = candidates[i];
            if (c == cfg.governanceSafe || c.code.length == 0 || _isEip7702Delegation(c)) continue;
            bool seen;
            for (uint256 j; j < count; ++j) {
                if (extra[j] == c) { seen = true; break; }
            }
            if (!seen) extra[count++] = c;
        }
        address[] memory trimmed = new address[](count);
        for (uint256 i; i < count; ++i) trimmed[i] = extra[i];
        return _encodeFullSafeSetupBatch(dep, cfg.permit2, cfg.guardian, trimmed);
    }

    function _encodeFullSafeSetupBatch(
        FullDeployment memory dep,
        address permit2,
        address guardian,
        address[] memory extraHolders
    ) private view returns (address[] memory targets, bytes[] memory calldatas) {
        targets = new address[](19 + extraHolders.length);
        calldatas = new bytes[](19 + extraHolders.length);
        uint256 idx;

        targets[idx] = dep.omr;
        calldatas[idx++] = abi.encodeCall(
            IRestrictedOmrSetup.bindSettlementManager, (dep.poolManager, dep.poolManager.codehash)
        );
        targets[idx] = dep.omr;
        calldatas[idx++] = abi.encodeCall(
            IRestrictedOmrSetup.setOperator,
            (dep.swapRouter, IOmertaRestrictedOMRV2.OperatorRole.SettlementInput, dep.swapRouter.codehash)
        );
        targets[idx] = dep.omr;
        calldatas[idx++] = abi.encodeCall(
            IRestrictedOmrSetup.setOperator,
            (dep.positionManager, IOmertaRestrictedOMRV2.OperatorRole.SettlementInput, dep.positionManager.codehash)
        );
        targets[idx] = dep.omr;
        calldatas[idx++] = abi.encodeCall(
            IRestrictedOmrSetup.setOperator,
            (permit2, IOmertaRestrictedOMRV2.OperatorRole.SettlementInput, permit2.codehash)
        );
        targets[idx] = dep.omr;
        calldatas[idx++] = abi.encodeCall(
            IRestrictedOmrSetup.setOperator,
            (dep.ethStaking, IOmertaRestrictedOMRV2.OperatorRole.ProtocolCustody, dep.ethStaking.codehash)
        );
        targets[idx] = dep.omr;
        calldatas[idx++] = abi.encodeCall(
            IRestrictedOmrSetup.setOperator,
            (dep.hook, IOmertaRestrictedOMRV2.OperatorRole.ProtocolCustody, dep.hook.codehash)
        );
        targets[idx] = dep.omr;
        calldatas[idx++] = abi.encodeCall(
            IRestrictedOmrSetup.setContractHolder, (dep.polFunding, dep.polFunding.codehash)
        );
        targets[idx] = dep.omr;
        calldatas[idx++] = abi.encodeCall(
            IRestrictedOmrSetup.setContractHolder, (dep.reserveFunding, dep.reserveFunding.codehash)
        );
        targets[idx] = dep.omr;
        calldatas[idx++] = abi.encodeCall(
            IRestrictedOmrSetup.setContractHolder, (dep.ethRewards, dep.ethRewards.codehash)
        );
        for (uint256 i; i < extraHolders.length; ++i) {
            targets[idx] = dep.omr;
            calldatas[idx++] = abi.encodeCall(
                IRestrictedOmrSetup.setContractHolder, (extraHolders[i], extraHolders[i].codehash)
            );
        }
        targets[idx] = dep.omr;
        calldatas[idx++] = abi.encodeCall(IRestrictedOmrSetup.setGuardian, (guardian));
        targets[idx] = dep.omr;
        calldatas[idx++] = abi.encodeCall(IRestrictedOmrSetup.setGuardianProtected, (dep.ethStaking, true));
        targets[idx] = dep.omr;
        calldatas[idx++] = abi.encodeCall(IRestrictedOmrSetup.setGuardianProtected, (dep.hook, true));
        targets[idx] = dep.omr;
        calldatas[idx++] = abi.encodeCall(IRestrictedOmrSetup.setGuardianProtected, (dep.positionManager, true));
        targets[idx] = dep.omr;
        calldatas[idx++] = abi.encodeCall(IRestrictedOmrSetup.setGuardianProtected, (permit2, true));
        targets[idx] = dep.swapRouter;
        calldatas[idx++] = abi.encodeCall(ISwapRouterSetup.bindStakingVault, (dep.ethStaking));
        targets[idx] = dep.ethStaking;
        calldatas[idx++] = abi.encodeCall(
            IEthStakingSetup.setSwapRouter, (dep.swapRouter, dep.swapRouter.codehash)
        );
        targets[idx] = dep.ethRewards;
        calldatas[idx++] = abi.encodeCall(IEthRewardsSetup.setGuardian, (guardian));
        targets[idx] = dep.ethStaking;
        calldatas[idx++] = abi.encodeCall(
            IEthStakingSetup.setDistributor, (dep.ethRewards, dep.ethRewards.codehash)
        );
        targets[idx] = dep.omr;
        calldatas[idx++] = abi.encodeCall(IRestrictedOmrSetup.sealPolicy, ());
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

    function _mineHookSalt(address factory, bytes32 initCodeHash)
        private
        view
        returns (address predicted, bytes32 salt)
    {
        for (uint256 i; i < MAX_SALT_ATTEMPTS; ++i) {
            salt = bytes32(i);
            predicted = address(
                uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), factory, salt, initCodeHash))))
            );
            if (
                (uint160(predicted) & Hooks.ALL_HOOK_MASK) == HOOK_FLAGS
                    && (uint160(predicted) >> 152) != LABS_REVIEW_PREFIX
                    && predicted.code.length == 0
            ) {
                return (predicted, salt);
            }
        }
        revert HookMiningFailed();
    }

    function run() external returns (FullDeployment memory dep) {
        address safe = vm.envAddress("MARKET_V2_SAFE");
        uint256 expectedChainId = vm.envOr("EXPECTED_CHAIN_ID", uint256(57073));
        address defaultWeth9 = expectedChainId == 57073
            ? INK_MAINNET_WETH9
            : (
                expectedChainId == 4663
                    ? ROBINHOOD_MAINNET_WETH9
                    : (expectedChainId == 1 ? ETHEREUM_MAINNET_WETH9 : address(0))
            );
        FullDeploymentConfig memory cfg = FullDeploymentConfig({
            expectedChainId: expectedChainId,
            requireSafeContract: vm.envOr("MARKET_V2_REQUIRE_SAFE_CONTRACT", true),
            governanceSafe: safe,
            guardian: vm.envAddress("MARKET_V2_GUARDIAN"),
            keeper: vm.envAddress("MARKET_V2_KEEPER"),
            developerRecipient: vm.envAddress("MARKET_V2_DEV_RECIPIENT"),
            rwaRecipient: vm.envAddress("MARKET_V2_RWA_RECIPIENT"),
            communityRecipient: vm.envAddress("MARKET_V2_COMMUNITY_RECIPIENT"),
            permit2: vm.envOr("MARKET_V2_PERMIT2", CANONICAL_PERMIT2),
            create2Factory: vm.envOr("MARKET_V2_CREATE2_FACTORY", CANONICAL_CREATE2_FACTORY),
            poolInitializer: vm.envAddress("MARKET_V2_POOL_INITIALIZER"),
            weth9: vm.envOr("MARKET_V2_WETH9", defaultWeth9),
            positionDescriptor: vm.envOr("MARKET_V2_POSITION_DESCRIPTOR", address(0)),
            poolFee: 3000,
            tickSpacing: 60,
            surgeFullTicks: uint24(vm.envOr("MARKET_V2_SURGE_FULL_TICKS", uint256(100))),
            epochDuration: uint32(vm.envOr("MARKET_V2_EPOCH_DURATION", uint256(3600))),
            marketStateRequiredLiquidity: uint128(vm.envOr("MARKET_V2_MIN_LIQUIDITY", uint256(1 ether))),
            marketStateMaxAge: uint64(vm.envOr("MARKET_V2_MARKET_MAX_AGE", uint256(1 days))),
            marketStateFullStressTicks: uint24(vm.envOr("MARKET_V2_STRESS_FULL_TICKS", uint256(1000))),
            rewardsPolicy: OmertaEthRewardsV2.Policy({
                maxOmrPerCall: vm.envOr("MARKET_V2_MAX_OMR_PER_CALL", uint256(50_000 ether)),
                maxOmrPerDay: vm.envOr("MARKET_V2_MAX_OMR_PER_DAY", uint256(250_000 ether)),
                maxNativePerCall: vm.envOr("MARKET_V2_MAX_NATIVE_PER_CALL", uint256(10 ether)),
                maxNativePerDay: vm.envOr("MARKET_V2_MAX_NATIVE_PER_DAY", uint256(50 ether)),
                maxSlippageBps: uint16(vm.envOr("MARKET_V2_MAX_SLIPPAGE_BPS", uint256(300))),
                maxStressBps: uint16(vm.envOr("MARKET_V2_MAX_STRESS_BPS", uint256(3500))),
                maxMarketAge: uint64(vm.envOr("MARKET_V2_REWARDS_MAX_MARKET_AGE", uint256(2 hours))),
                maxDeadlineDelay: uint64(vm.envOr("MARKET_V2_MAX_DEADLINE_DELAY", uint256(10 minutes))),
                maxHealthLease: uint64(vm.envOr("MARKET_V2_MAX_HEALTH_LEASE", uint256(14 days))),
                recoveryGrace: uint64(vm.envOr("MARKET_V2_RECOVERY_GRACE", uint256(10 minutes)))
            })
        });
        validateFullConfig(cfg);
        vm.startBroadcast();
        (, address broadcaster,) = vm.readCallers();
        dep = deployFull(cfg, broadcaster);
        vm.stopBroadcast();

        (address[] memory targets, bytes[] memory calldatas) = encodeFullSafeSetupBatch(dep, cfg);
        console2.log("OmertaRestrictedOMRV2:   ", dep.omr);
        console2.log("OmertaReserveFunding(0): ", dep.polFunding);
        console2.log("OmertaReserveFunding(5): ", dep.reserveFunding);
        console2.log("OmertaEthStakingV2:      ", dep.ethStaking);
        console2.log("OmertaPoolManagerV2:     ", dep.poolManager);
        console2.log("OmertaPositionDescriptor:", dep.positionDescriptor);
        console2.log("OmertaPositionManagerV2: ", dep.positionManager);
        console2.log("OmertaSwapRouterV2:      ", dep.swapRouter);
        console2.log("OmertaHookV2:            ", dep.hook);
        console2.logBytes32(dep.hookSalt);
        console2.log("OmertaMarketStateV2:     ", dep.marketState);
        console2.log("OmertaEthRewardsV2:      ", dep.ethRewards);
        console2.log("Safe setup calls:        ", targets.length);
        for (uint256 i; i < targets.length; ++i) {
            console2.log("  Call", i, "target:", targets[i]);
            console2.logBytes(calldatas[i]);
        }
        console2.log("Note: Add any additional launch contracts (AuctionCoordinator, CharacterGuardedAuction,");
        console2.log("      StabilityController, GameCustody) as ProtocolCustody BEFORE sealPolicy(),");
        console2.log("      then call ethStaking.activate() after sealPolicy().");
    }
}
