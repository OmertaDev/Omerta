// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {OmertaTurfV2} from "./OmertaTurfV2.sol";
import {OmertaTurfFeeBridgeV2} from "./OmertaTurfFeeBridgeV2.sol";

interface IMultiSlabTurfControllerV2 {
    function checkpointSlab(uint64 seasonId, uint32 turfId) external;
    function closeSlab(uint64 seasonId, uint32 turfId) external;
}

/// @notice Typed game settlement boundary: earned fees settle before future rights change.
/// @dev The adjudicator decides game outcomes. It cannot withdraw principal or create unbacked fees.
contract OmertaGameSettlementV2 is ReentrancyGuard {
    struct MultiSlabLane {
        uint64 seasonId;
        uint32 turfId;
    }

    uint256 public constant MAX_ACTIVE_LANES = 128;
    address public immutable safe;
    address public immutable adjudicator;
    OmertaTurfV2 public registry;
    mapping(uint64 => mapping(uint32 => OmertaTurfFeeBridgeV2)) public bridges;
    mapping(uint64 => mapping(uint32 => bool)) public multiSlabLanes;
    OmertaTurfFeeBridgeV2[] private _active;
    MultiSlabLane[] private _activeMulti;
    error Unauthorized();
    error InvalidBinding();
    event RegistryBound(address indexed registry);
    event LaneRegistered(uint64 indexed seasonId, uint32 indexed turfId, address bridge);
    event LaneArchived(address indexed bridge);
    event MultiSlabLaneRegistered(uint64 indexed seasonId, uint32 indexed turfId, address indexed controller);
    event MultiSlabLaneArchived(uint64 indexed seasonId, uint32 indexed turfId);

    constructor(address safe_, address adjudicator_) {
        if (safe_ == address(0) || adjudicator_ == address(0) || adjudicator_ == safe_) revert InvalidBinding();
        safe = safe_;
        adjudicator = adjudicator_;
    }
    modifier onlyGame() {
        if (msg.sender != adjudicator) revert Unauthorized();
        _;
    }

    function bindRegistry(OmertaTurfV2 registry_) external {
        if (msg.sender != safe) revert Unauthorized();
        if (
            address(registry) != address(0) || address(registry_).code.length == 0 || registry_.game() != address(this)
                || registry_.owner() != safe
        ) revert InvalidBinding();
        registry = registry_;
        emit RegistryBound(address(registry_));
    }

    function registerLane(OmertaTurfFeeBridgeV2 bridge) external {
        if (msg.sender != safe) revert Unauthorized();
        if (
            address(registry) == address(0) || address(bridge).code.length == 0
                || address(bridge.registry()) != address(registry) || bridge.safe() != safe
                || address(bridge.source()) == address(0) || bridge.closed() || _active.length >= MAX_ACTIVE_LANES
        ) revert InvalidBinding();
        uint64 season = bridge.seasonId();
        uint32 turf = bridge.turfId();
        (uint64 startsAt,,) = registry.seasons(season);
        if (block.timestamp >= startsAt) revert InvalidBinding();
        (uint64 laneSeason, uint32 laneTurf, bool bound) = registry.feeSources(address(bridge));
        if (
            !bound || laneSeason != season || laneTurf != turf || address(bridges[season][turf]) != address(0)
                || multiSlabLanes[season][turf] || _active.length + _activeMulti.length >= MAX_ACTIVE_LANES
        ) {
            revert InvalidBinding();
        }
        bridges[season][turf] = bridge;
        _active.push(bridge);
        emit LaneRegistered(season, turf, address(bridge));
    }

    function registerMultiSlabLane(uint64 season, uint32 turf) external {
        if (msg.sender != safe) revert Unauthorized();
        if (address(registry) == address(0) || _active.length + _activeMulti.length >= MAX_ACTIVE_LANES) {
            revert InvalidBinding();
        }
        address controller = registry.multiSlabController();
        (uint64 startsAt,,) = registry.seasons(season);
        if (
            controller == address(0) || block.timestamp >= startsAt || registry.laneSource(season, turf) != controller
                || address(bridges[season][turf]) != address(0) || multiSlabLanes[season][turf]
        ) revert InvalidBinding();
        multiSlabLanes[season][turf] = true;
        _activeMulti.push(MultiSlabLane(season, turf));
        emit MultiSlabLaneRegistered(season, turf, controller);
    }

    function activeLanes() external view returns (OmertaTurfFeeBridgeV2[] memory) {
        return _active;
    }

    function activeMultiSlabLanes() external view returns (MultiSlabLane[] memory) {
        return _activeMulti;
    }

    /// @dev Free capacity for later seasons only after all source fees and expired sieges have settled.
    function archiveLane(uint256 index) external nonReentrant {
        if (index >= _active.length) revert InvalidBinding();
        OmertaTurfFeeBridgeV2 bridge = _active[index];
        bridge.close();
        uint64 sId = bridge.seasonId();
        uint32 tId = bridge.turfId();
        OmertaTurfV2.Siege memory s = registry.siege(sId, tId);
        if (s.expiresAt != 0 && block.timestamp >= s.expiresAt) {
            registry.expireSiege(sId, tId);
        }
        _active[index] = _active[_active.length - 1];
        _active.pop();
        emit LaneArchived(address(bridge));
    }

    function archiveMultiSlabLane(uint256 index) external nonReentrant {
        if (index >= _activeMulti.length) revert InvalidBinding();
        MultiSlabLane memory lane = _activeMulti[index];
        IMultiSlabTurfControllerV2(registry.multiSlabController()).closeSlab(lane.seasonId, lane.turfId);
        // Finalize any expired siege atomically so escrowed ETH/OMR can never strand when pending fees == 0.
        OmertaTurfV2.Siege memory s = registry.siege(lane.seasonId, lane.turfId);
        if (s.expiresAt != 0 && block.timestamp >= s.expiresAt) {
            registry.expireSiege(lane.seasonId, lane.turfId);
        }
        // Keep multiSlabLanes[season][turf] == true (mirroring archiveLane's bridges mapping) so late
        // checkpoint/expireSiege calls never revert InvalidBinding and archived lanes cannot re-register.
        _activeMulti[index] = _activeMulti[_activeMulti.length - 1];
        _activeMulti.pop();
        emit MultiSlabLaneArchived(lane.seasonId, lane.turfId);
    }

    function setFamilyTreasury(uint64 family, address treasury, uint64 expectedRevision)
        external
        onlyGame
        nonReentrant
    {
        if (address(registry) == address(0)) revert InvalidBinding();
        // Checkpoint only active lanes where this family currently holds ownership or active siege participation
        // so unrelated lanes cannot cause gas blowup or cross-family treasury rotation DoS.
        for (uint256 i; i < _active.length; ++i) {
            OmertaTurfFeeBridgeV2 b = _active[i];
            uint64 sId = b.seasonId();
            uint32 tId = b.turfId();
            if (_laneInvolvesFamily(sId, tId, family)) {
                b.checkpointFees();
                OmertaTurfV2.Siege memory s = registry.siege(sId, tId);
                if (s.expiresAt != 0 && block.timestamp >= s.expiresAt) {
                    registry.expireSiege(sId, tId);
                }
            }
        }
        address controller = registry.multiSlabController();
        for (uint256 i; i < _activeMulti.length; ++i) {
            MultiSlabLane memory lane = _activeMulti[i];
            if (_laneInvolvesFamily(lane.seasonId, lane.turfId, family)) {
                IMultiSlabTurfControllerV2(controller).checkpointSlab(lane.seasonId, lane.turfId);
                OmertaTurfV2.Siege memory s = registry.siege(lane.seasonId, lane.turfId);
                if (s.expiresAt != 0 && block.timestamp >= s.expiresAt) {
                    registry.expireSiege(lane.seasonId, lane.turfId);
                }
            }
        }
        registry.setFamilyTreasury(family, treasury, expectedRevision);
    }

    function _laneInvolvesFamily(uint64 season, uint32 turf, uint64 family) private view returns (bool) {
        OmertaTurfV2.Turf memory t = registry.turf(season, turf);
        for (uint256 i; i < t.owners.count; ++i) {
            if (t.owners.families[i] == family) return true;
        }
        OmertaTurfV2.Siege memory s = registry.siege(season, turf);
        if (s.expiresAt != 0) {
            for (uint256 i; i < s.attacker.count; ++i) {
                if (s.attacker.families[i] == family) return true;
            }
        }
        return false;
    }

    function settleOwnership(
        uint64 season,
        uint32 turf,
        OmertaTurfV2.Split calldata owners,
        uint64 revision,
        uint64 epoch,
        bytes32 receipt
    ) external onlyGame nonReentrant {
        _checkpoint(season, turf);
        registry.settleOwnership(season, turf, owners, revision, epoch, receipt);
    }

    function settleStatus(
        uint64 season,
        uint32 turf,
        uint64 corridors,
        uint8 fortification,
        uint16 loyalty,
        uint64 revision,
        uint64 epoch,
        bytes32 receipt
    ) external onlyGame nonReentrant {
        registry.settleStatus(season, turf, corridors, fortification, loyalty, revision, epoch, receipt);
    }

    function startSiege(
        uint64 season,
        uint32 turf,
        OmertaTurfV2.Split calldata attacker,
        uint32 duration,
        uint16 victoryBps,
        uint64 revision,
        uint64 epoch,
        bytes32 receipt
    ) external onlyGame nonReentrant {
        _checkpoint(season, turf);
        registry.startSiege(season, turf, attacker, duration, victoryBps, revision, epoch, receipt);
    }

    function resolveSiege(uint64 season, uint32 turf, bool attackerWon, uint64 revision, uint64 epoch, bytes32 receipt)
        external
        onlyGame
        nonReentrant
    {
        _checkpoint(season, turf);
        registry.resolveSiege(season, turf, attackerWon, revision, epoch, receipt);
    }

    /// @notice Permissionless expiry still checkpoints the frozen fee recipients atomically.
    function expireSiege(uint64 season, uint32 turf) external nonReentrant {
        OmertaTurfV2.Siege memory siege = registry.siege(season, turf);
        if (siege.expiresAt == 0 || block.timestamp < siege.expiresAt) revert InvalidBinding();
        _checkpoint(season, turf);
        if (registry.siege(season, turf).expiresAt != 0) registry.expireSiege(season, turf);
    }

    function _checkpoint(uint64 season, uint32 turf) private {
        OmertaTurfFeeBridgeV2 bridge = bridges[season][turf];
        if (address(bridge) != address(0)) {
            bridge.checkpointFees();
            return;
        }
        if (multiSlabLanes[season][turf]) {
            IMultiSlabTurfControllerV2(registry.multiSlabController()).checkpointSlab(season, turf);
            return;
        }
        revert InvalidBinding();
    }
}
