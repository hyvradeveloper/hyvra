// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {Vm} from "forge-std/Vm.sol";
import {DeployGuard} from "../../script/lib/DeployGuard.sol";
import {DeployPhase1} from "../../script/DeployPhase1.s.sol";
import {Config} from "../../script/DeployConfig.sol";

contract GuardHarness {
    function decide(uint256 chainId, string memory fork, string memory b, string memory m) external pure {
        DeployGuard.decide(chainId, fork, b, m);
    }

    function check() external view {
        DeployGuard.check(DeployGuardVm.vm());
    }
}

library DeployGuardVm {
    function vm() internal pure returns (Vm) {
        return Vm(address(uint160(uint256(keccak256("hevm cheat code")))));
    }
}

/// @notice R1, R2. The four named tests call the rule with explicit inputs (forge runs tests in parallel and the
///         process env is shared); test_CheckReadsEnvAndChainId is the only test that sets the env vars.
contract DeployGuardTest is Test {
    GuardHarness internal h;

    function setUp() public {
        h = new GuardHarness();
    }

    function test_RefusesMainnetUnarmed() public {
        for (uint256 i = 0; i < 2; ++i) {
            uint256 id = i == 0 ? 99901 : 999;
            vm.expectRevert(bytes("refused: set ALLOW_BROADCAST=1 to deploy to a real chain"));
            h.decide(id, "", "", "");
            vm.expectRevert(bytes("refused: set ALLOW_MAINNET=1 to deploy to mainnet"));
            h.decide(id, "", "1", "");
            vm.expectRevert(bytes("refused: set ALLOW_BROADCAST=1 to deploy to a real chain"));
            h.decide(id, "", "", "1");
            vm.expectRevert(bytes("refused: set ALLOW_MAINNET=1 to deploy to mainnet"));
            h.decide(id, "0", "1", "true"); // only the exact value "1" arms
            h.decide(id, "", "1", "1");
        }
    }

    function test_RefusesTestnetUnarmed() public {
        vm.expectRevert(bytes("refused: set ALLOW_BROADCAST=1 to deploy to a real chain"));
        h.decide(99801, "", "", "");
        vm.expectRevert(bytes("refused: set ALLOW_BROADCAST=1 to deploy to a real chain"));
        h.decide(99801, "", "yes", "1");
        h.decide(99801, "", "1", ""); // testnet needs no ALLOW_MAINNET
    }

    function test_AllowsAnvil() public view {
        h.decide(31337, "", "", "");
    }

    function test_AllowsFork() public view {
        h.decide(99901, "1", "", "");
        h.decide(99801, "1", "", "");
    }

    /// @dev check() reads block.chainid and the process env.
    function test_CheckReadsEnvAndChainId() public {
        vm.setEnv("FORK", "");
        vm.setEnv("ALLOW_BROADCAST", "");
        vm.setEnv("ALLOW_MAINNET", "");
        vm.chainId(31337);
        h.check();
        vm.chainId(99901);
        vm.expectRevert(bytes("refused: set ALLOW_BROADCAST=1 to deploy to a real chain"));
        h.check();
        vm.setEnv("ALLOW_BROADCAST", "1");
        vm.expectRevert(bytes("refused: set ALLOW_MAINNET=1 to deploy to mainnet"));
        h.check();
        vm.chainId(99801);
        h.check();
        vm.setEnv("ALLOW_BROADCAST", "");
        vm.setEnv("FORK", "1");
        vm.chainId(99901);
        h.check();
        vm.setEnv("FORK", "");
    }

    /// @dev R2: deployMocks is refused on 99901 and 999, whatever the config's chainId says.
    function test_MocksRefusedOnMainnet() public {
        DeployPhase1 s = new DeployPhase1();
        Config memory c;
        c.deployMocks = true;
        uint256[2] memory ids = [uint256(99901), 999];
        for (uint256 i = 0; i < 2; ++i) {
            vm.chainId(ids[i]);
            c.chainId = ids[i];
            vm.expectRevert(bytes("deployMocks refused on mainnet"));
            s.deployAll(c);
            c.chainId = 31337; // a config that lies about its chain is still refused
            vm.expectRevert(bytes("deployMocks refused on mainnet"));
            s.deployAll(c);
        }
    }
}
