// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @title INumberRegistry
/// @notice Each account may claim one 8-digit pay-a-user number, first come first served, permanently.
interface INumberRegistry {
    event NumberRegistered(address indexed account, uint32 indexed number);

    error OutOfRange();
    error NumberTaken();
    error AlreadyRegistered();

    /// @notice Smallest number: 10_000_000 (8 digits, no leading zero).
    function MIN() external pure returns (uint32);

    /// @notice Largest number: 99_999_999.
    function MAX() external pure returns (uint32);

    /// @notice The account's number, 0 when it has none.
    function numberOf(address account) external view returns (uint32);

    /// @notice The number's account, address(0) when it is free.
    function accountOf(uint32 number) external view returns (address);

    /// @notice msg.sender claims `number`, once, permanently.
    function register(uint32 number) external;
}
