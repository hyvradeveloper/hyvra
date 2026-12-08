// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @title IFeeSplitter
/// @notice Splits reload fees 80/10/5/5: reward vault, treasury, staking tier perks, burn (spec 3.4, immutable).
interface IFeeSplitter {
    /// @notice One split of `total` USDC.
    event Split(uint256 total, uint256 toVault, uint256 toTreasury, uint256 toPerks, uint256 toBurn);

    error ZeroAddress();
    error BadDecimals();
    /// @notice The perks bucket does not name this splitter, or holds a different token.
    error BadWiring();

    /// @notice 8000: share of every split sent to the reward vault.
    function VAULT_BPS() external pure returns (uint16);
    /// @notice 1000: share sent to the treasury.
    function TREASURY_BPS() external pure returns (uint16);
    /// @notice 500: share held for staking tier perks.
    function PERKS_BPS() external pure returns (uint16);
    /// @notice 500: share held for the burn (the burn gets the rounding dust).
    function BURN_BPS() external pure returns (uint16);
    /// @notice The USDC token.
    function usdc() external view returns (address);
    /// @notice The reward vault (80%).
    function rewardVault() external view returns (address);
    /// @notice The treasury (10%).
    function treasury() external view returns (address);
    /// @notice The perks bucket that holds both 5% slices.
    function perksBucket() external view returns (address);
    /// @notice Permissionless. Splits the splitter's whole USDC balance; returns 0 early (no revert) when it is 0.
    function split() external returns (uint256 total);
}
