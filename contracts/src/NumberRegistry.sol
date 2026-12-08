// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {INumberRegistry} from "./interfaces/INumberRegistry.sol";

/// @title NumberRegistry
/// @notice Owner-less map between accounts and 8-digit pay-a-user numbers. One number per account, permanent,
/// no transfer, no admin.
contract NumberRegistry is INumberRegistry {
    uint32 private constant _MIN = 10_000_000;
    uint32 private constant _MAX = 99_999_999;

    mapping(address account => uint32) private _numberOf;
    mapping(uint32 number => address) private _accountOf;

    /// @inheritdoc INumberRegistry
    function MIN() external pure returns (uint32) {
        return _MIN;
    }

    /// @inheritdoc INumberRegistry
    function MAX() external pure returns (uint32) {
        return _MAX;
    }

    /// @inheritdoc INumberRegistry
    function numberOf(address account) external view returns (uint32) {
        return _numberOf[account];
    }

    /// @inheritdoc INumberRegistry
    function accountOf(uint32 number) external view returns (address) {
        return _accountOf[number];
    }

    /// @inheritdoc INumberRegistry
    function register(uint32 number) external {
        if (number < _MIN || number > _MAX) revert OutOfRange();
        if (_numberOf[msg.sender] != 0) revert AlreadyRegistered();
        if (_accountOf[number] != address(0)) revert NumberTaken();
        _numberOf[msg.sender] = number;
        _accountOf[number] = msg.sender;
        emit NumberRegistered(msg.sender, number);
    }
}
