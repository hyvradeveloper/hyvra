// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @title IRewardVault
/// @notice Holds the USDC reward pool. Only the runner key draws, the route fixes the destination, every draw emits
/// `Draw(epoch, route, amount, txRef)` (spec 3.5) and draws are capped per UTC day.
interface IRewardVault {
    /// @notice ElysiumUsdc -> distributor; ElysiumHype and ElysiumKhype -> swap executor; HypercoreUsdc -> reserve bridge.
    enum Route {
        ElysiumUsdc,
        ElysiumHype,
        ElysiumKhype,
        HypercoreUsdc
    }

    /// @notice A draw of `amount` USDC for `epoch` along `route`; `txRef` ties it to the epoch file.
    event Draw(uint64 indexed epoch, Route indexed route, uint256 amount, bytes32 txRef);
    event Paused(address by);
    event Unpaused(address by);

    error NotRunner();
    error NotGuardian();
    error IsPaused();
    error DayCap();
    error ZeroAmount();
    error ZeroAddress();
    /// @notice Constructor got a token that does not have 6 decimals.
    error BadDecimals();
    /// @notice Constructor got a zero day cap or a bridge sub-cap above the day cap.
    error BadConfig();

    /// @notice The USDC token.
    function usdc() external view returns (address);
    /// @notice The reward runner key (todo 14), the only caller of `draw`.
    function runner() external view returns (address);
    /// @notice The team Safe: pause and unpause only.
    function guardian() external view returns (address);
    /// @notice Destination for ElysiumUsdc.
    function distributor() external view returns (address);
    /// @notice Destination for ElysiumHype and ElysiumKhype.
    function swapExecutor() external view returns (address);
    /// @notice Destination for HypercoreUsdc (float refills).
    function reserveBridge() external view returns (address);
    /// @notice Cap on all routes together per UTC day.
    function maxDrawPerDay() external view returns (uint256);
    /// @notice Cap on HypercoreUsdc per UTC day (inside `maxDrawPerDay`).
    function maxBridgePerDay() external view returns (uint256);
    /// @notice USDC drawn on `day` (block.timestamp / 1 days): all routes, and the HypercoreUsdc part.
    function drawnOnDay(uint32 day) external view returns (uint256 total, uint256 bridge);
    /// @notice True while draws are paused.
    function paused() external view returns (bool);
    /// @notice Runner only; destination fixed by `route`.
    function draw(Route route, uint64 epoch, uint256 amount, bytes32 txRef) external;
    /// @notice Guardian only; blocks `draw` only.
    function pause() external;
    /// @notice Guardian only; instant.
    function unpause() external;
    /// @notice Accepts native HYPE swept back by the distributor (04).
    receive() external payable;
}
