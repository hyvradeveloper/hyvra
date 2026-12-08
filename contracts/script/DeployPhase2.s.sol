// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {stdJson} from "forge-std/StdJson.sol";
import {DeployConfig, Config, Deployed, Phase2} from "./DeployConfig.sol";
import {DeployGuard} from "./lib/DeployGuard.sol";
import {SafeRoleCheck} from "./lib/SafeRoleCheck.sol";
import {HYVRStaking} from "../src/HYVRStaking.sol";
import {HyvrBurner} from "../src/HyvrBurner.sol";

/// @notice Phase 2 (the hour /token sends the $HYVR CA, 2026-12-14): HYVRStaking and HyvrBurner, which take the token
///         as an immutable. Wiring is NOT done here: script/owner/make-wiring-batch.sh writes the one Safe batch
///         (PerksBucket.setStakingTarget and setBurnTarget, set once).
contract DeployPhase2 is DeployConfig {
    using stdJson for string;

    uint256 internal constant BPS = 10_000;

    /// @notice env HYVR_TOKEN (the /token CA) and BURN_KEEPER; reads and extends the phase 1 record.
    function run() external {
        DeployGuard.check(vm);
        Config memory c = loadConfig();
        c.roles.burnKeeper = vm.envAddress("BURN_KEEPER");
        address hyvr = vm.envAddress("HYVR_TOKEN");

        string memory path = recordPath();
        require(vm.exists(path), "no phase 1 record: run phase 1 first");
        string memory json = vm.readFile(path);
        require(json.readUint(".chainId") == block.chainid, "record chainId differs from the RPC chain");
        require(!json.keyExists(".phase2.addresses"), "record exists");
        Deployed memory p1 = readPhase1(json);
        checkRoleSafes(json, c.roles.burnKeeper);

        vm.startBroadcast();
        Phase2 memory d = deployPhase2(c, p1, hyvr);
        vm.stopBroadcast();

        if (broadcasting()) vm.writeJson(phase2Json(c, p1, d), path, ".phase2");
    }

    /// @notice The phase 1 hot roles from the record plus BURN_KEEPER (audit r2-L2, BACKLOG 48): the burn keeper signs
    ///         from a server, so it must never be a GUARDIAN or ADMIN Safe owner either.
    function hotRoles(string memory json, address burnKeeper) public pure returns (address[] memory hot) {
        hot = new address[](6);
        hot[0] = json.readAddress(".phase1.args.filler");
        hot[1] = json.readAddress(".phase1.args.runner");
        hot[2] = json.readAddress(".phase1.args.swapExecutor");
        hot[3] = json.readAddress(".phase1.args.reserveBridge");
        hot[4] = json.readAddress(".phase1.args.settlement");
        hot[5] = burnKeeper;
    }

    /// @notice Re-runs the phase 1 Safe check (ind2-L2) on the recorded GUARDIAN and ADMIN with BURN_KEEPER in the hot
    ///         list. ALLOW_EOA_ROLES=1 skips it on anvil and the testnet only (SafeRoleCheck).
    function checkRoleSafes(string memory json, address burnKeeper) public {
        SafeRoleCheck.check(
            vm,
            json.readAddress(".phase1.args.guardian"),
            json.readAddress(".phase1.args.admin"),
            vm.envOr("DEPLOYER", msg.sender),
            hotRoles(json, burnKeeper)
        );
    }

    function readPhase1(string memory json) internal pure returns (Deployed memory p1) {
        p1.usdc = json.readAddress(".phase1.args.usdc");
        p1.khype = json.readAddress(".phase1.args.khype");
        p1.kyberRouter = json.readAddress(".phase1.args.kyberRouter");
        p1.perksBucket = json.readAddress(".phase1.addresses.perksBucket");
        p1.rewardDistributor = json.readAddress(".phase1.addresses.rewardDistributor");
        p1.rewardVault = json.readAddress(".phase1.addresses.rewardVault");
        p1.feeSplitter = json.readAddress(".phase1.addresses.feeSplitter");
        p1.reloadEscrow = json.readAddress(".phase1.addresses.reloadEscrow");
        p1.hyperAddressRegistry = json.readAddress(".phase1.addresses.hyperAddressRegistry");
        p1.numberRegistry = json.readAddress(".phase1.addresses.numberRegistry");
        p1.autoReloadPolicy = json.readAddress(".phase1.addresses.autoReloadPolicy");
    }

    /// @notice Reads the token's decimals and supply on chain, sets t1/t2/t3 = supply x tiersBps / 10,000 and
    ///         deploys both contracts. Refuses a token with no code or zero supply.
    function deployPhase2(Config memory c, Deployed memory p1, address hyvr) public returns (Phase2 memory d) {
        require(hyvr != address(0) && hyvr.code.length > 0, "HYVR_TOKEN has no code");
        d.hyvr = hyvr;
        d.hyvrDecimals = IERC20Metadata(hyvr).decimals();
        d.hyvrSupply = IERC20(hyvr).totalSupply();
        require(d.hyvrSupply > 0, "HYVR_TOKEN has zero supply");
        d.t1 = d.hyvrSupply * c.tiersBps[0] / BPS;
        d.t2 = d.hyvrSupply * c.tiersBps[1] / BPS;
        d.t3 = d.hyvrSupply * c.tiersBps[2] / BPS;
        require(d.t1 > 0 && d.t1 < d.t2 && d.t2 < d.t3, "tier thresholds not increasing for this supply");

        d.hyvrStaking =
            address(new HYVRStaking(IERC20(hyvr), IERC20(p1.usdc), p1.rewardVault, c.unstakeDelay, d.t1, d.t2, d.t3));
        d.hyvrBurner = address(
            new HyvrBurner(IERC20(hyvr), IERC20(p1.usdc), p1.kyberRouter, c.roles.burnKeeper, c.burnMaxPerCall)
        );
    }

    function phase2Json(Config memory c, Deployed memory p1, Phase2 memory d) internal returns (string memory) {
        string memory a = "p2addresses";
        vm.serializeAddress(a, "hyvrStaking", d.hyvrStaking);
        string memory addresses = vm.serializeAddress(a, "hyvrBurner", d.hyvrBurner);

        string memory k = "p2args";
        vm.serializeAddress(k, "hyvr", d.hyvr);
        vm.serializeString(k, "hyvrDecimals", vm.toString(d.hyvrDecimals));
        vm.serializeString(k, "hyvrSupply", vm.toString(d.hyvrSupply));
        vm.serializeString(k, "t1", vm.toString(d.t1));
        vm.serializeString(k, "t2", vm.toString(d.t2));
        vm.serializeString(k, "t3", vm.toString(d.t3));
        vm.serializeString(k, "unstakeDelay", vm.toString(c.unstakeDelay));
        vm.serializeAddress(k, "usdc", p1.usdc);
        vm.serializeAddress(k, "rewardVault", p1.rewardVault);
        vm.serializeAddress(k, "router", p1.kyberRouter);
        vm.serializeAddress(k, "keeper", c.roles.burnKeeper);
        string memory args = vm.serializeString(k, "maxPerCall", vm.toString(c.burnMaxPerCall));

        string memory p = "phase2";
        vm.serializeString(p, "addresses", addresses);
        return vm.serializeString(p, "args", args);
    }
}
