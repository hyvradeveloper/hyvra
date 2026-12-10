// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {GuardHarness} from "./DeployGuard.t.sol";
import {SafeRoleFixtures} from "./SafeRoleCheck.t.sol";
import {DeployPhase2} from "../../script/DeployPhase2.s.sol";

/// @notice BACKLOG 88: the only test that sets the process env (FORK, ALLOW_BROADCAST, ALLOW_MAINNET,
///         ALLOW_EOA_ROLES). forge runs suites and tests in parallel in one process, so two tests that each set FORK
///         raced (DeployGuard and SafeRoleCheck, 1 failure in 60 stress runs). One contract, one test, in order:
///         nothing else writes these vars and every other test passes its inputs in.
contract ScriptEnvTest is SafeRoleFixtures {
    function _clear() internal {
        vm.setEnv("FORK", "");
        vm.setEnv("ALLOW_BROADCAST", "");
        vm.setEnv("ALLOW_MAINNET", "");
        vm.setEnv("ALLOW_EOA_ROLES", "");
    }

    function test_EnvReadingChecks() public {
        _clear();
        _deployGuardReadsEnvAndChainId();
        _clear();
        _safeRoleCheckReadsEnv();
        _clear();
    }

    /// @dev DeployGuard.check() reads block.chainid and the process env.
    function _deployGuardReadsEnvAndChainId() internal {
        GuardHarness g = new GuardHarness();
        vm.chainId(31337);
        g.check();
        vm.chainId(99901);
        vm.expectRevert(bytes("refused: set ALLOW_BROADCAST=1 to deploy to a real chain"));
        g.check();
        vm.setEnv("ALLOW_BROADCAST", "1");
        vm.expectRevert(bytes("refused: set ALLOW_MAINNET=1 to deploy to mainnet"));
        g.check();
        vm.chainId(99801);
        g.check();
        vm.setEnv("ALLOW_BROADCAST", "");
        vm.setEnv("FORK", "1");
        vm.chainId(99901);
        // I-3: this test has no RPC, so anvil_nodeInfo fails and FORK=1 on 99901 is refused
        vm.expectRevert(bytes("refused: FORK=1 needs chain 31337 or a local anvil RPC"));
        g.check();
        vm.setEnv("ALLOW_BROADCAST", "1");
        vm.setEnv("ALLOW_MAINNET", "1");
        vm.expectRevert(bytes("refused: FORK=1 needs chain 31337 or a local anvil RPC"));
        g.check();
        vm.setEnv("ALLOW_BROADCAST", "");
        vm.setEnv("ALLOW_MAINNET", "");
        vm.chainId(31337);
        g.check(); // FORK=1 on 31337 needs no RPC check
    }

    /// @dev SafeRoleCheck.check() reads ALLOW_EOA_ROLES and FORK (audit ind2-L2, r2-L2).
    function _safeRoleCheckReadsEnv() internal {
        address good = _safe(2, address(0xA1), address(0xA2), address(0xA3));
        vm.expectRevert(bytes("refused: GUARDIAN has no code (an EOA, not a Safe)"));
        h.check(address(0xBEEF), good, DEPLOYER, hot);
        address weak = _safe(1, address(0xA1), address(0xA2), address(0));
        vm.expectRevert(bytes("refused: ADMIN threshold is below 2"));
        h.check(good, weak, DEPLOYER, hot);
        h.check(good, good, DEPLOYER, hot);
        // r2-L2: DeployPhase2 runs the same check with BURN_KEEPER as a hot role
        DeployPhase2 s2 = new DeployPhase2();
        address keeperOwned = _safe(2, address(0xA1), KEEPER, address(0));
        vm.expectRevert(bytes("refused: ADMIN has a hot role as an owner"));
        s2.checkRoleSafes(_record(good, keeperOwned), KEEPER);
        s2.checkRoleSafes(_record(good, good), KEEPER);
        vm.setEnv("ALLOW_EOA_ROLES", "1");
        h.check(address(0xBEEF), address(0xBEEF), DEPLOYER, hot); // chain 31337
        vm.chainId(99901);
        vm.expectRevert(bytes("refused: ALLOW_EOA_ROLES=1 is for anvil and the testnet, never a mainnet chain"));
        h.check(address(0xBEEF), address(0xBEEF), DEPLOYER, hot);
        vm.chainId(31337);
    }
}
