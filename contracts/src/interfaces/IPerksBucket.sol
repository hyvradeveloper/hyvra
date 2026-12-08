// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @title IPerksBucket
/// @notice Holds the two 5% fee slices (staking tier perks and burn) from the FeeSplitter until each phase-2 target
/// is set once by the admin Safe. Then anyone can forward the perks counter; only the admin Safe forwards the burn counter.
interface IPerksBucket {
    /// @notice The splitter credited `perks` to the perks counter and `burn` to the burn counter.
    event Credited(uint256 perks, uint256 burn);
    /// @notice The staking target was set (once, forever).
    event StakingTargetSet(address staking);
    /// @notice The burn target was set (once, forever).
    event BurnTargetSet(address burner);
    /// @notice A whole counter was sent to its target.
    event Forwarded(address indexed to, uint256 amount, bool isBurn);

    error NotSplitter();
    error NotAdmin();
    error AlreadySet();
    error ZeroAddress();
    error NoCode();
    error TargetUnset();
    /// @notice Constructor got a token that does not have 6 decimals.
    error BadDecimals();
    /// @notice `credit` would leave the counters above the bucket's USDC balance (the splitter did not transfer).
    error Unfunded();

    /// @notice The USDC token.
    function usdc() external view returns (address);
    /// @notice The only caller of `credit` (set in the constructor from a predicted address, immutable).
    function splitter() external view returns (address);
    /// @notice The team Safe that sets each target once (immutable).
    function admin() external view returns (address);
    /// @notice USDC held for staking tier perks, not yet forwarded.
    function perksHeld() external view returns (uint256);
    /// @notice USDC held for the burn, not yet forwarded.
    function burnHeld() external view returns (uint256);
    /// @notice Where `forwardPerks` sends the perks counter (zero until set).
    function stakingTarget() external view returns (address);
    /// @notice Where `forwardBurn` sends the burn counter (zero until set).
    function burnTarget() external view returns (address);

    /// @notice Splitter only, after it transferred `perks + burn` USDC here.
    function credit(uint256 perks, uint256 burn) external;
    /// @notice Admin only, once, nonzero, must be a contract.
    function setStakingTarget(address staking) external;
    /// @notice Admin only, once, nonzero, must be a contract.
    function setBurnTarget(address burner) external;
    /// @notice Anyone, after the staking target is set: sends all of `perksHeld` to it. Returns the amount.
    function forwardPerks() external returns (uint256);
    /// @notice Admin only, after the burn target is set: sends all of `burnHeld` to it. Returns the amount. Admin only so
    /// a stolen burn keeper is stopped by the Safe no longer forwarding (audit rescore-1 L-7).
    function forwardBurn() external returns (uint256);
}
