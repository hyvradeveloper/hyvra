// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Vm} from "forge-std/Vm.sol";

/// @notice Real-deploy guard that lives in the script itself (a test agent once ran a production deploy).
///         Allowed without arming: chain 31337, or env FORK=1 when the RPC is a local anvil (it answers
///         `anvil_nodeInfo`). FORK=1 against any other RPC is refused, armed or not (audit rescore-1 I-3: a direct
///         `forge script` run with FORK=1 and a mainnet RPC used to skip ALLOW_MAINNET; only the owner wrapper
///         checked for 127.0.0.1). Any other chain needs env ALLOW_BROADCAST=1; chains 99901 and 999 also need env
///         ALLOW_MAINNET=1.
library DeployGuard {
    uint256 internal constant ANVIL = 31337;
    uint256 internal constant ELYSIUM = 99901;
    uint256 internal constant HYPEREVM = 999;

    /// @notice Reverts with a message naming the missing flag. Not view: asks the RPC whether it is anvil, and only
    ///         when FORK=1 on a chain other than 31337.
    function check(Vm vm) internal {
        string memory fork = vm.envOr("FORK", string(""));
        bool anvilRpc = block.chainid != ANVIL && _isOne(fork) && rpcIsAnvil(vm);
        decide(
            block.chainid,
            fork,
            anvilRpc,
            vm.envOr("ALLOW_BROADCAST", string("")),
            vm.envOr("ALLOW_MAINNET", string(""))
        );
    }

    /// @notice The rule itself, with the inputs passed in (tests call it without touching the process env or an RPC).
    /// @param anvilRpc the script's RPC answered `anvil_nodeInfo` (only anvil does; a public node rejects the method).
    function decide(
        uint256 chainId,
        string memory fork,
        bool anvilRpc,
        string memory allowBroadcast,
        string memory allowMainnet
    ) internal pure {
        if (chainId == ANVIL) return;
        if (_isOne(fork)) {
            if (!anvilRpc) revert("refused: FORK=1 needs chain 31337 or a local anvil RPC");
            return;
        }
        if (!_isOne(allowBroadcast)) revert("refused: set ALLOW_BROADCAST=1 to deploy to a real chain");
        if (isMainnet(chainId) && !_isOne(allowMainnet)) revert("refused: set ALLOW_MAINNET=1 to deploy to mainnet");
    }

    /// @notice True when the script's RPC answers the anvil-only `anvil_nodeInfo` method; false on any error (a real
    ///         node, or no RPC at all).
    function rpcIsAnvil(Vm vm) internal returns (bool) {
        try vm.rpc("anvil_nodeInfo", "[]") returns (bytes memory) {
            return true;
        } catch {
            return false;
        }
    }

    function isMainnet(uint256 chainId) internal pure returns (bool) {
        return chainId == ELYSIUM || chainId == HYPEREVM;
    }

    function _isOne(string memory v) private pure returns (bool) {
        return keccak256(bytes(v)) == keccak256("1");
    }
}
