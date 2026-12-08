// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {PackedUserOperation} from "kernel/interfaces/PackedUserOperation.sol";

/// @title IAutoReloadPolicy
/// @notice Kernel v3.3 ERC-7579 policy (module type 5) for the auto-reload session key: the key may call only
/// `ReloadEscrow.open` for the account's own configured card, within a per-reload amount, a daily cap and an expiry.
/// @dev Everything else (batch, delegatecall, try mode, executeUserOp prefix, module changes, any other target or
/// selector, value, extra bytes) returns validation failure (1), as does an amount under `minReload` or an op that is
/// not sponsored by the configured paymaster (so the key can never spend the account's own native balance as gas).
/// The policy has no owner and no privileged function.
interface IAutoReloadPolicy {
    struct Config {
        bytes32 cardRef;
        uint128 floor; // informational on chain (the keeper reads it); event-logged
        uint128 target; // amount per reload is capped by min(maxPerReload, target)
        uint128 dailyCap; // user's own cap, <= escrow maxPerAccountDay
        uint128 maxPerReload; // <= escrow maxPerReload
        uint128 minReload; // > 0, >= escrow minReload, <= min(maxPerReload, target); smaller amounts fail validation
        uint48 expiry; // <= install time + 90 days
        address paymaster; // != 0; every session op's paymasterAndData must start with it (the account never pays gas)
    }

    event PolicyInstalled(address indexed account, bytes32 indexed permissionId, Config config);
    event PolicyUninstalled(address indexed account, bytes32 indexed permissionId);

    error BadConfig();
    error ExpiryTooFar();
    error AlreadyInstalled();

    /// @notice The ReloadEscrow (todo 02) the session key may call. Immutable.
    function escrow() external view returns (address);
    /// @notice Longest allowed lifetime of a config: 90 days from install.
    function MAX_EXPIRY() external pure returns (uint48);
    function configOf(bytes32 permissionId, address account) external view returns (Config memory);
    /// @notice Amount already validated for `day` (UTC day index, `timestamp / 1 days`).
    function spentOnDay(bytes32 permissionId, address account, uint32 day) external view returns (uint256);

    // ERC-7579 module
    /// @param data permissionId (bytes32) ++ abi.encode(Config)
    function onInstall(bytes calldata data) external payable;
    /// @param data permissionId (bytes32) ++ anything (ignored); clears config and spend
    function onUninstall(bytes calldata data) external payable;
    function isModuleType(uint256 typeId) external pure returns (bool);
    function isInitialized(address account) external view returns (bool);

    // IPolicy (Kernel v3.3)
    /// @dev `userOp.signature` is this policy's slice: exactly 4 bytes, the big-endian uint32 UTC day index.
    function checkUserOpPolicy(bytes32 id, PackedUserOperation calldata userOp)
        external
        payable
        returns (uint256 validationData);
    /// @dev Always 1 (failure): the session key signs nothing but reload UserOps.
    function checkSignaturePolicy(bytes32 id, address sender, bytes32 hash, bytes calldata sig)
        external
        view
        returns (uint256);
}
