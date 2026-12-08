// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IPaymaster} from "kernel/interfaces/IPaymaster.sol";
import {PackedUserOperation} from "kernel/interfaces/PackedUserOperation.sol";

/// @dev Test stand-in for the sponsor's verifying paymaster: pays for every op from its EntryPoint deposit. Session
/// ops must name the paymaster fixed in the AutoReloadPolicy config (ind1-M2), so the Kernel tests run sponsored.
contract AcceptAllPaymaster is IPaymaster {
    address public immutable entryPoint;

    constructor(address ep) {
        entryPoint = ep;
    }

    function validatePaymasterUserOp(PackedUserOperation calldata, bytes32, uint256)
        external
        view
        returns (bytes memory context, uint256 validationData)
    {
        require(msg.sender == entryPoint, "not entrypoint");
        return ("", 0);
    }

    function postOp(PostOpMode, bytes calldata, uint256, uint256) external view {
        require(msg.sender == entryPoint, "not entrypoint");
    }
}
