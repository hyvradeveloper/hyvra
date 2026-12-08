// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {DeployGuard} from "../../script/lib/DeployGuard.sol";

contract ForkGuardHarness is Test {
    /// @dev What DeployGuard.check does for FORK=1, without touching the shared process env (tests run in parallel).
    function forkModeOnThisRpc() external returns (bool anvilRpc) {
        anvilRpc = DeployGuard.rpcIsAnvil(vm);
        DeployGuard.decide(block.chainid, "1", anvilRpc, "1", "1");
    }
}

/// @dev Audit rescore-1 I-3 against real RPCs. The Elysium test skips when ELYSIUM_RPC_URL is unset; the anvil test
/// skips when HYVRA_ANVIL_URL (a local `anvil --fork-url <elysium>`) is unset. Nothing is broadcast.
contract DeployGuardForkTest is Test {
    function testFork_I3_ForkModeRefusedOnElysiumRpc() public {
        string memory url = vm.envOr("ELYSIUM_RPC_URL", string(""));
        if (bytes(url).length == 0) {
            vm.skip(true);
            return;
        }
        vm.createSelectFork(url);
        assertEq(block.chainid, 99901);
        ForkGuardHarness h = new ForkGuardHarness();
        vm.makePersistent(address(h));
        assertFalse(DeployGuard.rpcIsAnvil(vm), "the public Elysium RPC is not anvil");
        // armed with ALLOW_BROADCAST and ALLOW_MAINNET, FORK=1 on the real RPC is still refused
        vm.expectRevert(bytes("refused: FORK=1 needs chain 31337 or a local anvil RPC"));
        h.forkModeOnThisRpc();
    }

    function testFork_I3_ForkModeAllowedOnLocalAnvil() public {
        string memory url = vm.envOr("HYVRA_ANVIL_URL", string(""));
        if (bytes(url).length == 0) {
            vm.skip(true);
            return;
        }
        vm.createSelectFork(url);
        ForkGuardHarness h = new ForkGuardHarness();
        assertTrue(h.forkModeOnThisRpc(), "a local anvil answers anvil_nodeInfo");
    }
}
