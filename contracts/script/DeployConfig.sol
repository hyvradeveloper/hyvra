// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script} from "forge-std/Script.sol";
import {stdJson} from "forge-std/StdJson.sol";
import {VmSafe} from "forge-std/Vm.sol";
import {DeployGuard} from "./lib/DeployGuard.sol";

/// @notice Role addresses. They come from env (contracts/config/roles-<chainid>.env via the owner wrapper), never from
///         the config file. RUNNER is both the distributor's publisher and the vault's runner.
struct Roles {
    address filler;
    address runner;
    address swapExecutor;
    address reserveBridge;
    address burnKeeper; // phase 2 only
    address guardian; // team Safe
    address treasury;
    address settlement; // card float
    address admin; // Safe that sets the PerksBucket targets once
}

/// @notice contracts/config/<chainid>.json plus the env roles. One source for every external address and cap.
struct Config {
    uint256 chainId;
    bool deployMocks;
    address usdc;
    address khype;
    address kyberRouter;
    address entryPoint;
    address kernelFactory;
    uint16 feeBps;
    uint64 timeout;
    uint128 minReload;
    uint128 maxPerReload;
    uint128 maxPerAccountDay;
    uint128 maxGlobalDay;
    uint256 maxDrawPerDay;
    uint256 maxBridgePerDay;
    uint64 vetoWindow;
    uint64 claimWindow;
    uint256 capUsdc;
    uint256 capNative;
    uint256 capKhype;
    uint64 changeDelay;
    uint64 unstakeDelay;
    uint256[3] tiersBps;
    uint256 burnMaxPerCall;
    Roles roles;
}

/// @notice Phase 1 output. usdc, khype and kyberRouter are the resolved externals (mocks when deployMocks).
struct Deployed {
    address usdc;
    address khype;
    address kyberRouter;
    address perksBucket;
    address rewardDistributor;
    address rewardVault;
    address feeSplitter;
    address reloadEscrow;
    address hyperAddressRegistry;
    address numberRegistry;
    address autoReloadPolicy;
}

/// @notice Phase 2 output, with the token facts read on chain and the supply-scaled tier thresholds.
struct Phase2 {
    address hyvr;
    address hyvrStaking;
    address hyvrBurner;
    uint8 hyvrDecimals;
    uint256 hyvrSupply;
    uint256 t1;
    uint256 t2;
    uint256 t3;
}

abstract contract DeployConfig is Script {
    using stdJson for string;

    /// @notice contracts/config/<chainid>.json for the current chain, with roles left empty (each phase reads its own).
    function loadConfig() internal view returns (Config memory c) {
        string memory json =
            vm.readFile(string.concat(vm.projectRoot(), "/config/", vm.toString(block.chainid), ".json"));
        c = parseConfig(json);
        require(c.chainId == block.chainid, "config chainId differs from the RPC chain");
    }

    /// @notice parseConfig for tests and tooling (roles left empty).
    function parseConfigJson(string memory json) external view returns (Config memory) {
        return parseConfig(json);
    }

    function parseConfig(string memory json) internal view returns (Config memory c) {
        c.chainId = json.readUint(".chainId");
        c.deployMocks = json.keyExists(".deployMocks") && json.readBool(".deployMocks");
        if (!c.deployMocks) {
            c.usdc = json.readAddress(".external.usdc");
            c.khype = json.readAddress(".external.khype");
            c.kyberRouter = json.readAddress(".external.kyberRouter");
        }
        // Not constructor inputs: recorded for the backend and checked for code by the owner wrapper. Plain anvil
        // (31337) has neither, so its config leaves them out.
        if (json.keyExists(".external.entryPoint")) c.entryPoint = json.readAddress(".external.entryPoint");
        if (json.keyExists(".external.kernelFactory")) c.kernelFactory = json.readAddress(".external.kernelFactory");
        c.feeBps = uint16(json.readUint(".escrow.feeBps"));
        c.timeout = uint64(json.readUint(".escrow.timeout"));
        c.minReload = uint128(json.readUint(".escrow.minReload"));
        c.maxPerReload = uint128(json.readUint(".escrow.maxPerReload"));
        c.maxPerAccountDay = uint128(json.readUint(".escrow.maxPerAccountDay"));
        c.maxGlobalDay = uint128(json.readUint(".escrow.maxGlobalDay"));
        c.maxDrawPerDay = json.readUint(".vault.maxDrawPerDay");
        c.maxBridgePerDay = json.readUint(".vault.maxBridgePerDay");
        c.vetoWindow = uint64(json.readUint(".distributor.vetoWindow"));
        c.claimWindow = uint64(json.readUint(".distributor.claimWindow"));
        c.capUsdc = json.readUint(".distributor.caps.usdc");
        c.capNative = json.readUint(".distributor.caps.native");
        c.capKhype = json.readUint(".distributor.caps.khype");
        c.changeDelay = uint64(json.readUint(".registry.changeDelay"));
        c.unstakeDelay = uint64(json.readUint(".staking.unstakeDelay"));
        uint256[] memory tiers = json.readUintArray(".staking.tiersBpsOfSupply");
        require(tiers.length == 3, "staking.tiersBpsOfSupply needs 3 entries");
        c.tiersBps = [tiers[0], tiers[1], tiers[2]];
        c.burnMaxPerCall = json.readUint(".burner.maxPerCall");
    }

    /// @notice R2: mocks are refused on mainnet whatever the config says.
    function checkMocks(Config memory c) internal view {
        if (c.deployMocks && (DeployGuard.isMainnet(c.chainId) || DeployGuard.isMainnet(block.chainid))) {
            revert("deployMocks refused on mainnet");
        }
    }

    /// @notice The address the next CREATE from this script will get: the broadcaster when broadcasting, else this
    ///         contract (tests call deployAll directly).
    function creator() internal view returns (address) {
        (VmSafe.CallerMode mode, address sender,) = vm.readCallers();
        if (mode == VmSafe.CallerMode.Broadcast || mode == VmSafe.CallerMode.RecurrentBroadcast) return sender;
        return address(this);
    }

    function predictNext(uint256 offset) internal view returns (address) {
        address who = creator();
        return vm.computeCreateAddress(who, uint256(vm.getNonce(who)) + offset);
    }

    function recordPath() internal view returns (string memory) {
        string memory suffix = forkMode() ? "-fork.json" : ".json";
        return string.concat(vm.projectRoot(), "/../app/deployments/", vm.toString(block.chainid), suffix);
    }

    function forkMode() internal view returns (bool) {
        return keccak256(bytes(vm.envOr("FORK", string("")))) == keccak256("1");
    }

    /// @notice The record is written only by a real broadcast; a dry run (the wrapper's gas estimate) leaves no file.
    function broadcasting() internal view returns (bool) {
        return vm.isContext(VmSafe.ForgeContext.ScriptBroadcast) || vm.isContext(VmSafe.ForgeContext.ScriptResume);
    }

    function commitId() internal view returns (string memory) {
        return vm.envOr("DEPLOY_COMMIT", string("unknown"));
    }
}
