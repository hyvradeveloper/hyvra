// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {DeployPhase1} from "./DeployPhase1.s.sol";
import {Config, Deployed} from "./DeployConfig.sol";
import {VerifyingPaymaster} from "account-abstraction/samples/VerifyingPaymaster.sol";
import {IEntryPoint} from "account-abstraction/interfaces/IEntryPoint.sol";

/// @notice Todo 20a: the phase-1 deploy on a local anvil fork of Elysium 99901 (chain id 31337), with the REAL USDC,
///         kHYPE and Kyber router from contracts/config/99901.json instead of 31337.json's mocks. It calls the same
///         `deployAll` the phase-1 script ships (no copy of its logic), writes app/deployments/31337-fork.json
///         (gitignored), then deploys the eth-infinitism v0.7 VerifyingPaymaster that the fork's sponsor proxy signs
///         for and deposits PAYMASTER_DEPOSIT wei of fork HYPE for it at the EntryPoint.
///         Refuses unless block.chainid == 31337 and the RPC is a local anvil (it answers anvil_nodeInfo).
///         Env: the role addresses of contracts/config/roles-31337.env, FORK=1, ALLOW_EOA_ROLES=1,
///         PAYMASTER_SIGNER (address), PAYMASTER_DEPOSIT (wei, default 100 ether).
///         Run (scripts/fork/up.sh does it): forge script script/ForkDeploy.s.sol --rpc-url <fork> --broadcast
///           --sig "runFork()" --unlocked --sender $DEPLOYER
contract ForkDeploy is DeployPhase1 {
    /// @notice Entry point (`--sig "runFork()"`); the inherited run() is the plain-anvil mock deploy.
    function runFork() external {
        require(block.chainid == 31337, "ForkDeploy: chain id must be 31337");
        require(rpcAnvil(), "ForkDeploy: RPC is not a local anvil");
        require(forkMode(), "ForkDeploy: set FORK=1");

        Config memory c = parseConfig(vm.readFile(string.concat(vm.projectRoot(), "/config/99901.json")));
        require(!c.deployMocks, "ForkDeploy: the 99901 config must not deploy mocks");
        require(c.usdc.code.length > 0 && c.khype.code.length > 0, "ForkDeploy: fork has no USDC/kHYPE code");
        require(c.kyberRouter.code.length > 0 && c.entryPoint.code.length > 0, "ForkDeploy: fork lacks Kyber/EP");
        c.chainId = 31337;
        c.roles = phase1Roles();
        checkRoleSafes(c.roles);
        string memory path = recordPath();
        if (vm.exists(path)) require(replaceAllowed(), "record exists");

        address signer = vm.envAddress("PAYMASTER_SIGNER");
        uint256 deposit = vm.envOr("PAYMASTER_DEPOSIT", uint256(100 ether));

        vm.startBroadcast();
        Deployed memory d = deployAll(c);
        VerifyingPaymaster pm = new VerifyingPaymaster(IEntryPoint(c.entryPoint), signer);
        pm.deposit{value: deposit}();
        vm.stopBroadcast();

        if (broadcasting()) {
            writeRecord(path, c, d);
            vm.writeJson(string.concat("\"", vm.toString(address(pm)), "\""), path, ".forkVerifyingPaymaster");
        }
    }

    function rpcAnvil() internal returns (bool) {
        try vm.rpc("anvil_nodeInfo", "[]") returns (bytes memory) {
            return true;
        } catch {
            return false;
        }
    }
}
