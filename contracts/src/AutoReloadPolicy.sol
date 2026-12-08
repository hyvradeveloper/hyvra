// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IPolicy, IModule} from "kernel/interfaces/IERC7579Modules.sol";
import {PackedUserOperation} from "kernel/interfaces/PackedUserOperation.sol";
import {IAutoReloadPolicy} from "./interfaces/IAutoReloadPolicy.sol";
import {IReloadEscrow} from "./interfaces/IReloadEscrow.sol";

/// @title AutoReloadPolicy
/// @notice Kernel v3.3 policy module for the auto-reload session key. A UserOp passes only if its callData is exactly
/// `Kernel.execute(mode = 0 (single call, default exec), escrow ++ 0 ++ open(config.cardRef, amount, orderRef))` with
/// `minReload <= amount <= min(maxPerReload, target)`, the day's total within `dailyCap`, and `paymasterAndData`
/// starting with the configured paymaster (ind1-M2: the session key never spends the account's own native balance as
/// gas, and a zero amount can never be replayed for free). Everything else returns 1.
/// @dev Validation never reads TIMESTAMP or NUMBER (ERC-7562): the day index comes from the policy's signature slice
/// and is turned into a validAfter/validUntil window that the EntryPoint enforces. Storage is keyed
/// `[permissionId][account]`, so every slot read or written during validation is associated with the sender.
/// No owner, no admin, no setter, no upgrade.
contract AutoReloadPolicy is IAutoReloadPolicy, IPolicy {
    /// @dev ERC-4337 validation failure value (SIG_VALIDATION_FAILED in Kernel types/Constants.sol).
    uint256 private constant FAIL = 1;
    uint256 private constant MODULE_TYPE_POLICY = 5;
    uint48 private constant _MAX_EXPIRY = 90 days;
    /// @dev Kernel v3.3 `execute(bytes32 mode, bytes executionCalldata)` (ExecMode is a bytes32 user type).
    bytes4 internal constant EXECUTE_SELECTOR = bytes4(keccak256("execute(bytes32,bytes)"));
    /// @dev 4 selector + 32 mode + 32 offset + 32 length + 160 (152 bytes = 20 target + 32 value + 4 + 3 * 32, padded).
    uint256 internal constant CALLDATA_LENGTH = 260;
    /// @dev Config encodes as 8 static words.
    uint256 private constant INSTALL_DATA_LENGTH = 32 + 8 * 32;

    struct Slot {
        Config config;
        uint32 spendDay; // day of the last validated reload
        uint128 spent; // total validated on spendDay
    }

    /// @inheritdoc IAutoReloadPolicy
    address public immutable escrow;

    mapping(bytes32 permissionId => mapping(address account => Slot)) private _slots;
    mapping(address account => uint256 count) private _installed;

    constructor(address escrow_) {
        if (escrow_ == address(0)) revert BadConfig();
        escrow = escrow_;
    }

    /// @inheritdoc IAutoReloadPolicy
    function MAX_EXPIRY() external pure returns (uint48) {
        return _MAX_EXPIRY;
    }

    /// @inheritdoc IAutoReloadPolicy
    function configOf(bytes32 permissionId, address account) external view returns (Config memory) {
        return _slots[permissionId][account].config;
    }

    /// @inheritdoc IAutoReloadPolicy
    function spentOnDay(bytes32 permissionId, address account, uint32 day) external view returns (uint256) {
        Slot storage s = _slots[permissionId][account];
        return s.spendDay == day ? s.spent : 0;
    }

    /// @inheritdoc IAutoReloadPolicy
    function onInstall(bytes calldata data) external payable override(IAutoReloadPolicy, IModule) {
        if (msg.value != 0 || data.length != INSTALL_DATA_LENGTH) revert BadConfig();
        bytes32 id = bytes32(data[0:32]);
        Config memory c = abi.decode(data[32:], (Config));
        Slot storage s = _slots[id][msg.sender];
        if (s.config.dailyCap != 0) revert AlreadyInstalled();

        IReloadEscrow.Limits memory lim = IReloadEscrow(escrow).limits();
        if (
            c.cardRef == bytes32(0) || c.dailyCap == 0 || c.maxPerReload == 0 || c.maxPerReload > c.dailyCap
                || c.dailyCap > lim.maxPerAccountDay || c.maxPerReload > lim.maxPerReload || c.expiry <= block.timestamp
                || c.minReload == 0 || c.minReload < lim.minReload || c.minReload > c.maxPerReload
                || c.minReload > c.target || c.paymaster == address(0)
        ) revert BadConfig();
        if (c.expiry > block.timestamp + _MAX_EXPIRY) revert ExpiryTooFar();

        s.config = c;
        s.spendDay = 0;
        s.spent = 0;
        ++_installed[msg.sender];
        emit PolicyInstalled(msg.sender, id, c);
    }

    /// @inheritdoc IAutoReloadPolicy
    function onUninstall(bytes calldata data) external payable override(IAutoReloadPolicy, IModule) {
        if (msg.value != 0 || data.length < 32) revert BadConfig();
        bytes32 id = bytes32(data[0:32]);
        if (_slots[id][msg.sender].config.dailyCap != 0) --_installed[msg.sender];
        delete _slots[id][msg.sender];
        emit PolicyUninstalled(msg.sender, id);
    }

    /// @inheritdoc IAutoReloadPolicy
    function isModuleType(uint256 typeId) external pure override(IAutoReloadPolicy, IModule) returns (bool) {
        return typeId == MODULE_TYPE_POLICY;
    }

    /// @inheritdoc IAutoReloadPolicy
    function isInitialized(address account) external view override(IAutoReloadPolicy, IModule) returns (bool) {
        return _installed[account] != 0;
    }

    /// @inheritdoc IAutoReloadPolicy
    function checkUserOpPolicy(bytes32 id, PackedUserOperation calldata userOp)
        external
        payable
        override(IAutoReloadPolicy, IPolicy)
        returns (uint256)
    {
        Slot storage s = _slots[id][msg.sender];
        Config memory c = s.config;
        if (c.dailyCap == 0 || msg.value != 0) return FAIL; // not installed or uninstalled; Kernel never sends value

        bytes calldata sig = userOp.signature;
        if (sig.length != 4) return FAIL;
        uint32 day = uint32(bytes4(sig));
        uint256 dayStart = uint256(day) * 1 days;
        if (dayStart > c.expiry) return FAIL;

        // ind1-M2: only ops sponsored by the configured paymaster pass. Without one the EntryPoint takes the gas from
        // the account's native balance, so a leaked key could burn it as fees paid to its own bundler.
        if (!_sponsoredBy(userOp.paymasterAndData, c.paymaster)) return FAIL;

        bytes calldata cd = userOp.callData;
        if (cd.length != CALLDATA_LENGTH) return FAIL;
        uint256 amount = uint256(bytes32(cd[188:220]));
        bytes32 orderRef = bytes32(cd[220:252]);
        // Rebuild the only accepted callData from the config and compare every byte: this pins the outer selector,
        // the mode word (single call, default exec, zero selector and payload), the ABI offset and length, the target,
        // value 0, the inner selector, the card, and zero padding, so no other shape can pass.
        bytes memory expected = abi.encodeWithSelector(
            EXECUTE_SELECTOR,
            bytes32(0),
            abi.encodePacked(escrow, uint256(0), abi.encodeCall(IReloadEscrow.open, (c.cardRef, amount, orderRef)))
        );
        if (keccak256(cd) != keccak256(expected)) return FAIL;

        uint256 perReload = c.maxPerReload < c.target ? c.maxPerReload : c.target;
        if (amount < c.minReload || amount > perReload) return FAIL;

        uint256 spent = 0;
        if (s.spendDay == day) spent = s.spent;
        else if (s.spendDay > day) return FAIL; // an older day than one already used: never valid now
        spent += amount;
        if (spent > c.dailyCap) return FAIL;
        s.spendDay = day;
        s.spent = uint128(spent);

        uint256 validUntil = dayStart + 1 days - 1;
        if (validUntil > c.expiry) validUntil = c.expiry;
        // ERC-4337 v0.7 packing: authorizer (160 bits, 0 = ok) | validUntil << 160 | validAfter << 208.
        return (validUntil << 160) | (dayStart << 208);
    }

    /// @dev True when `paymasterAndData` starts with `paymaster` (ERC-4337 v0.7: the first 20 bytes name the paymaster).
    function _sponsoredBy(bytes calldata pmd, address paymaster) private pure returns (bool) {
        return pmd.length >= 20 && address(bytes20(pmd[0:20])) == paymaster;
    }

    /// @inheritdoc IAutoReloadPolicy
    function checkSignaturePolicy(bytes32, address, bytes32, bytes calldata)
        external
        pure
        override(IAutoReloadPolicy, IPolicy)
        returns (uint256)
    {
        return FAIL;
    }
}
