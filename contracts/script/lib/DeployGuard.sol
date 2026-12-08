// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Vm} from "forge-std/Vm.sol";

/// @notice Real-deploy guard that lives in the script itself (a test agent once ran a production deploy).
///         Allowed without arming: chain 31337, or env FORK=1 (the owner wrapper checks the RPC is 127.0.0.1).
///         Any other chain needs env ALLOW_BROADCAST=1; chains 99901 and 999 also need env ALLOW_MAINNET=1.
library DeployGuard {
    uint256 internal constant ANVIL = 31337;
    uint256 internal constant ELYSIUM = 99901;
    uint256 internal constant HYPEREVM = 999;

    /// @notice Reverts with a message naming the missing flag.
    function check(Vm vm) internal view {
        decide(
            block.chainid,
            vm.envOr("FORK", string("")),
            vm.envOr("ALLOW_BROADCAST", string("")),
            vm.envOr("ALLOW_MAINNET", string(""))
        );
    }

    /// @notice The rule itself, with the inputs passed in (tests call it without touching the process env).
    function decide(uint256 chainId, string memory fork, string memory allowBroadcast, string memory allowMainnet)
        internal
        pure
    {
        if (chainId == ANVIL || _isOne(fork)) return;
        if (!_isOne(allowBroadcast)) revert("refused: set ALLOW_BROADCAST=1 to deploy to a real chain");
        if (isMainnet(chainId) && !_isOne(allowMainnet)) revert("refused: set ALLOW_MAINNET=1 to deploy to mainnet");
    }

    function isMainnet(uint256 chainId) internal pure returns (bool) {
        return chainId == ELYSIUM || chainId == HYPEREVM;
    }

    function _isOne(string memory v) private pure returns (bool) {
        return keccak256(bytes(v)) == keccak256("1");
    }
}
