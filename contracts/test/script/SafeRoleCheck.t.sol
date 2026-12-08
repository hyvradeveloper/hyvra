// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {Vm} from "forge-std/Vm.sol";
import {SafeRoleCheck} from "../../script/lib/SafeRoleCheck.sol";
import {DeployPhase2} from "../../script/DeployPhase2.s.sol";

/// @dev Answers the two Safe getters the check reads.
contract MockSafe {
    uint256 public getThreshold;
    address[] internal owners;

    constructor(uint256 t, address[] memory o) {
        getThreshold = t;
        owners = o;
    }

    function getOwners() external view returns (address[] memory) {
        return owners;
    }
}

contract SafeCheckHarness {
    function problem(address safe, address deployer, address[] memory hot) external view returns (string memory) {
        return SafeRoleCheck.problem(safe, deployer, hot);
    }

    function eoaAllowed(uint256 chainId, bool anvilFork) external pure returns (bool) {
        return SafeRoleCheck.eoaAllowed(chainId, anvilFork);
    }

    function check(address guardian, address admin, address deployer, address[] memory hot) external {
        SafeRoleCheck.check(Vm(address(uint160(uint256(keccak256("hevm cheat code"))))), guardian, admin, deployer, hot);
    }
}

/// @notice Audit ind2-L2: DeployPhase1 refuses GUARDIAN or ADMIN unless each is a Safe with threshold >= 2 and distinct
///         owners, none of them the deployer or a hot role. ALLOW_EOA_ROLES=1 only off mainnet.
contract SafeRoleCheckTest is Test {
    SafeCheckHarness internal h;
    address internal constant DEPLOYER = address(0xD3);
    address[] internal hot;

    function setUp() public {
        h = new SafeCheckHarness();
        hot.push(address(0xF1)); // filler
        hot.push(address(0xF2)); // runner
    }

    function _safe(uint256 t, address a, address b, address c) internal returns (address) {
        address[] memory o = new address[](c == address(0) ? 2 : 3);
        o[0] = a;
        o[1] = b;
        if (c != address(0)) o[2] = c;
        return address(new MockSafe(t, o));
    }

    function test_L2_TwoOfThreeColdSafePasses() public {
        assertEq(h.problem(_safe(2, address(0xA1), address(0xA2), address(0xA3)), DEPLOYER, hot), "");
    }

    function test_L2_RefusesEoaAndNonSafe() public view {
        assertEq(h.problem(address(0xBEEF), DEPLOYER, hot), "has no code (an EOA, not a Safe)");
        assertEq(h.problem(address(h), DEPLOYER, hot), "is not a Safe (getThreshold failed)");
        assertEq(h.problem(address(0), DEPLOYER, hot), "is the zero address");
        assertEq(h.problem(DEPLOYER, DEPLOYER, hot), "is the deployer");
        assertEq(h.problem(address(0xF2), DEPLOYER, hot), "is a hot role");
    }

    function test_L2_RefusesWeakSafes() public {
        address[] memory one = new address[](1);
        one[0] = address(0xA1);
        assertEq(h.problem(address(new MockSafe(1, one)), DEPLOYER, hot), "threshold is below 2");
        assertEq(
            h.problem(_safe(3, address(0xA1), address(0xA2), address(0)), DEPLOYER, hot),
            "has fewer owners than its threshold"
        );
        assertEq(h.problem(_safe(2, address(0xA1), address(0xA1), address(0)), DEPLOYER, hot), "has a repeated owner");
        assertEq(
            h.problem(_safe(2, address(0xA1), DEPLOYER, address(0)), DEPLOYER, hot), "has the deployer as an owner"
        );
        assertEq(
            h.problem(_safe(2, address(0xA1), address(0xF1), address(0)), DEPLOYER, hot), "has a hot role as an owner"
        );
    }

    function test_L2_EoaFlagNeverOnMainnet() public view {
        assertTrue(h.eoaAllowed(31337, false));
        assertTrue(h.eoaAllowed(99801, false));
        assertTrue(h.eoaAllowed(99901, true)); // FORK=1 on a local anvil fork of Elysium
        assertFalse(h.eoaAllowed(99901, false));
        assertFalse(h.eoaAllowed(999, false));
    }

    address internal constant KEEPER = address(0xB0);

    /// @dev A phase 1 record with the five hot roles and the two Safes.
    function _record(address guardian, address admin) internal returns (string memory) {
        string memory k = "p1args";
        vm.serializeAddress(k, "filler", address(0xF1));
        vm.serializeAddress(k, "runner", address(0xF2));
        vm.serializeAddress(k, "swapExecutor", address(0xF3));
        vm.serializeAddress(k, "reserveBridge", address(0xF4));
        vm.serializeAddress(k, "settlement", address(0xF5));
        vm.serializeAddress(k, "guardian", guardian);
        string memory args = vm.serializeAddress(k, "admin", admin);
        string memory p1 = vm.serializeString("p1", "args", args);
        return vm.serializeString("rec", "phase1", p1);
    }

    /// @notice Audit r2-L2 (BACKLOG 48): DeployPhase2 adds BURN_KEEPER to the hot list, so a Safe owned by it is refused.
    function test_R2L2_Phase2HotListHasBurnKeeper() public {
        DeployPhase2 s2 = new DeployPhase2();
        string memory json = _record(address(0x61), address(0xAD));
        address[] memory list = s2.hotRoles(json, KEEPER);
        assertEq(list.length, 6);
        assertEq(list[0], address(0xF1));
        assertEq(list[4], address(0xF5));
        assertEq(list[5], KEEPER);
        address keeperOwned = _safe(2, address(0xA1), KEEPER, address(0));
        assertEq(h.problem(keeperOwned, DEPLOYER, list), "has a hot role as an owner");
        assertEq(h.problem(KEEPER, DEPLOYER, list), "is a hot role");
        // without the keeper in the list (the old phase 1 list) the same Safe passed
        assertEq(h.problem(keeperOwned, DEPLOYER, hot), "");
    }

    /// @dev The only test that sets ALLOW_EOA_ROLES (the process env is shared by parallel tests).
    function test_L2_CheckReadsEnv() public {
        address good = _safe(2, address(0xA1), address(0xA2), address(0xA3));
        vm.setEnv("ALLOW_EOA_ROLES", "");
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
        vm.setEnv("FORK", "");
        vm.expectRevert(bytes("refused: ALLOW_EOA_ROLES=1 is for anvil and the testnet, never a mainnet chain"));
        h.check(address(0xBEEF), address(0xBEEF), DEPLOYER, hot);
        vm.chainId(31337);
        vm.setEnv("ALLOW_EOA_ROLES", "");
    }
}
