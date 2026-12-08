// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {RehearsalBase} from "../script/DeployRehearsal.t.sol";

/// @notice R6: the R5 rehearsal on an Elysium (99901) fork with the real USDC, kHYPE and native HYPE, deployed from
///         config/99901.json exactly as phase 1 would. The mock $HYVR has no Kyber pool, so the burn leg uses the
///         mock router (as on anvil). Skips without ELYSIUM_RPC_URL.
contract DeployRehearsalForkTest is RehearsalBase {
    function testFork_RehearsalOnElysium() public {
        string memory rpc = vm.envOr("ELYSIUM_RPC_URL", string(""));
        if (bytes(rpc).length == 0) {
            vm.skip(true);
            return;
        }
        vm.createSelectFork(rpc);
        assertEq(block.chainid, 99901, "fork is Elysium");
        _setUpScripts("99901.json");
        assertFalse(c.deployMocks, "mainnet config deploys no mocks");
        assertGt(c.usdc.code.length, 0, "USDC code");
        assertGt(c.khype.code.length, 0, "kHYPE code");
        assertGt(c.kyberRouter.code.length, 0, "Kyber router code");
        assertGt(c.entryPoint.code.length, 0, "EntryPoint code");
        assertGt(c.kernelFactory.code.length, 0, "Kernel factory code");

        _rehearse(18, true);
        _checkPhase1Wiring();
        assertEq(d.usdc, c.usdc, "real USDC");
        assertEq(d.khype, c.khype, "real kHYPE");
    }
}
