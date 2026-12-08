// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Vm} from "forge-std/Vm.sol";
import {DeployGuard} from "./DeployGuard.sol";

/// @notice The two Safe calls the check needs (Safe v1.4.1, chain-facts F8).
interface ISafeOwners {
    function getThreshold() external view returns (uint256);
    function getOwners() external view returns (address[] memory);
}

/// @notice GUARDIAN and ADMIN must be Safes (audit ind2-L2): code at the address, `getThreshold() >= 2`, distinct
///         owners, and neither the role nor any owner is the deployer or a hot role (filler, runner, swap executor,
///         reserve bridge, settlement). An EOA there puts veto, pause and every set-once wiring on one key.
///         Env ALLOW_EOA_ROLES=1 skips the check for anvil accounts and the testnet (no Safe on 99801): honoured on
///         chain 31337, a non-mainnet chain, or FORK=1 on a local anvil; refused on a mainnet chain id (99901, 999)
///         against a real RPC.
library SafeRoleCheck {
    /// @notice Reverts with "refused: <ROLE> ..." when a role fails. Not view: asks the RPC whether it is anvil.
    function check(Vm vm, address guardian, address admin, address deployer, address[] memory hot) internal {
        if (_isOne(vm.envOr("ALLOW_EOA_ROLES", string("")))) {
            bool fork = _isOne(vm.envOr("FORK", string("")));
            if (!eoaAllowed(block.chainid, fork && DeployGuard.rpcIsAnvil(vm))) {
                revert("refused: ALLOW_EOA_ROLES=1 is for anvil and the testnet, never a mainnet chain");
            }
            return;
        }
        requireSafe("GUARDIAN", guardian, deployer, hot);
        requireSafe("ADMIN", admin, deployer, hot);
    }

    /// @notice The flag rule with its inputs passed in (tests call it without the process env or an RPC).
    function eoaAllowed(uint256 chainId, bool anvilFork) internal pure returns (bool) {
        return chainId == DeployGuard.ANVIL || anvilFork || !DeployGuard.isMainnet(chainId);
    }

    function requireSafe(string memory role, address safe, address deployer, address[] memory hot) internal view {
        string memory why = problem(safe, deployer, hot);
        if (bytes(why).length != 0) revert(string.concat("refused: ", role, " ", why));
    }

    /// @notice "" when `safe` passes, else the reason.
    function problem(address safe, address deployer, address[] memory hot) internal view returns (string memory) {
        if (safe == address(0)) return "is the zero address";
        if (safe == deployer) return "is the deployer";
        if (_in(safe, hot)) return "is a hot role";
        if (safe.code.length == 0) return "has no code (an EOA, not a Safe)";
        uint256 threshold;
        try ISafeOwners(safe).getThreshold() returns (uint256 t) {
            threshold = t;
        } catch {
            return "is not a Safe (getThreshold failed)";
        }
        if (threshold < 2) return "threshold is below 2";
        address[] memory owners;
        try ISafeOwners(safe).getOwners() returns (address[] memory o) {
            owners = o;
        } catch {
            return "is not a Safe (getOwners failed)";
        }
        if (owners.length < threshold) return "has fewer owners than its threshold";
        for (uint256 i = 0; i < owners.length; ++i) {
            if (owners[i] == deployer) return "has the deployer as an owner";
            if (_in(owners[i], hot)) return "has a hot role as an owner";
            for (uint256 j = i + 1; j < owners.length; ++j) {
                if (owners[i] == owners[j]) return "has a repeated owner";
            }
        }
        return "";
    }

    function _in(address a, address[] memory list) private pure returns (bool) {
        for (uint256 i = 0; i < list.length; ++i) {
            if (list[i] == a) return true;
        }
        return false;
    }

    function _isOne(string memory v) private pure returns (bool) {
        return keccak256(bytes(v)) == keccak256("1");
    }
}
