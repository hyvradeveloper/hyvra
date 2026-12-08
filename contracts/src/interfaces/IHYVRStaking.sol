// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @title IHYVRStaking
/// @notice Per-account $HYVR staking that only answers `tierOf(account)` 0 to 3 and pays no fee share (spec 3.8).
/// The 5% perks slice the PerksBucket forwards here goes on to the RewardVault, where the reward engine spends it on
/// the tier uplift; stakers never receive USDC.
interface IHYVRStaking {
    /// @notice `account` staked; `received` is the balance delta actually credited (fee-on-transfer safe).
    event Staked(address indexed account, uint256 received);
    /// @notice `amount` moved from active to pending; the whole pending amount unlocks at `unlockAt`.
    event UnstakeStarted(address indexed account, uint256 amount, uint64 unlockAt);
    /// @notice `amount` of pending stake was paid back to `account`.
    event Unstaked(address indexed account, uint256 amount);
    /// @notice USDC moved to the RewardVault for tier uplift.
    event PerksFunded(uint256 amount);

    error ZeroAmount();
    error InsufficientStake();
    error NothingPending();
    error StillLocked();
    error BadThresholds();
    error ZeroAddress();
    error NoCode();
    /// @notice Constructor got an unstake delay above `MAX_UNSTAKE_DELAY` (7 days).
    error BadConfig();
    /// @notice Constructor got the same address for the staked token and USDC (perks release would move stakes).
    error SameToken();

    /// @notice $HYVR (launchpad CA), immutable.
    function token() external view returns (address);
    /// @notice Read from the token in the constructor, never assumed.
    function tokenDecimals() external view returns (uint8);
    /// @notice The USDC token (perks arrive in it).
    function usdc() external view returns (address);
    /// @notice Where `releasePerksToVault` sends USDC (immutable).
    function rewardVault() external view returns (address);
    /// @notice Immutable unstake delay; launch value 1 hour (fits a 2-day life).
    function unstakeDelay() external view returns (uint64);
    /// @notice Tier thresholds in token units, 0 < t1 < t2 < t3.
    function thresholds() external view returns (uint256 t1, uint256 t2, uint256 t3);
    /// @notice Stake state of `account`.
    function stakeOf(address account) external view returns (uint256 active, uint256 pending, uint64 unlockAt);
    /// @notice Sum of every account's active stake.
    function totalActive() external view returns (uint256);
    /// @notice Sum of every account's pending stake.
    function totalPending() external view returns (uint256);
    /// @notice 0..3 from ACTIVE stake only: 0 below t1, 1 in [t1, t2), 2 in [t2, t3), 3 at or above t3.
    function tierOf(address account) external view returns (uint8);
    /// @notice Pulls `amount` from the caller and credits the balance delta actually received.
    function stake(uint256 amount) external;
    /// @notice Always allowed for amount <= active; resets unlockAt to now + delay for the whole pending amount.
    function beginUnstake(uint256 amount) external;
    /// @notice After unlockAt; pays all pending stake to msg.sender.
    function completeUnstake() external;
    /// @notice Anyone: moves all USDC held here to the RewardVault. Returns the amount.
    function releasePerksToVault() external returns (uint256);
}
