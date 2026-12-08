// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {IRewardVault} from "./interfaces/IRewardVault.sol";

/// @title RewardVault
/// @notice Holds the USDC reward pool (80% of fees). Only the runner key draws, the route fixes the destination
/// (ElysiumUsdc -> distributor, ElysiumHype and ElysiumKhype -> swap executor, HypercoreUsdc -> reserve bridge), and
/// every draw emits `Draw(epoch, route, amount, txRef)` so outflows reconcile to the epoch file (spec 3.5).
/// @dev No owner, no upgrade, no setters: roles, destinations and caps are fixed at deploy. Caps count per UTC day
/// (`block.timestamp / 1 days`). The guardian can pause draws if the runner key leaks; unpause is instant.
/// Native HYPE sent here (swept back by the distributor, todo 04) is accepted but has no outflow in this contract.
contract RewardVault is IRewardVault, ReentrancyGuardTransient {
    using SafeERC20 for IERC20;

    struct Drawn {
        uint128 total;
        uint128 bridge;
    }

    /// @inheritdoc IRewardVault
    address public immutable usdc;
    /// @inheritdoc IRewardVault
    address public immutable runner;
    /// @inheritdoc IRewardVault
    address public immutable guardian;
    /// @inheritdoc IRewardVault
    address public immutable distributor;
    /// @inheritdoc IRewardVault
    address public immutable swapExecutor;
    /// @inheritdoc IRewardVault
    address public immutable reserveBridge;
    /// @inheritdoc IRewardVault
    uint256 public immutable maxDrawPerDay;
    /// @inheritdoc IRewardVault
    uint256 public immutable maxBridgePerDay;

    /// @inheritdoc IRewardVault
    bool public paused;

    mapping(uint32 day => Drawn drawn) private _drawn;

    constructor(
        IERC20 usdc_,
        address runner_,
        address guardian_,
        address distributor_,
        address swapExecutor_,
        address reserveBridge_,
        uint256 maxDrawPerDay_,
        uint256 maxBridgePerDay_
    ) {
        if (
            address(usdc_) == address(0) || runner_ == address(0) || guardian_ == address(0)
                || distributor_ == address(0) || swapExecutor_ == address(0) || reserveBridge_ == address(0)
        ) revert ZeroAddress();
        if (IERC20Metadata(address(usdc_)).decimals() != 6) revert BadDecimals();
        if (maxDrawPerDay_ == 0 || maxDrawPerDay_ > type(uint128).max || maxBridgePerDay_ > maxDrawPerDay_) {
            revert BadConfig();
        }
        usdc = address(usdc_);
        runner = runner_;
        guardian = guardian_;
        distributor = distributor_;
        swapExecutor = swapExecutor_;
        reserveBridge = reserveBridge_;
        maxDrawPerDay = maxDrawPerDay_;
        maxBridgePerDay = maxBridgePerDay_;
    }

    /// @inheritdoc IRewardVault
    /// @dev Required by the interface (todo 04 sweeps native HYPE back here). This contract has no native outflow,
    /// so HYPE received here stays here for this run (SECURITY.md Accepted risks).
    // slither-disable-next-line locked-ether
    receive() external payable {}

    /// @inheritdoc IRewardVault
    function drawnOnDay(uint32 day) external view returns (uint256 total, uint256 bridge) {
        Drawn memory d = _drawn[day];
        return (d.total, d.bridge);
    }

    /// @inheritdoc IRewardVault
    /// @custom:privileged can: send up to the day caps of pool USDC to the destination fixed by the route, with a Draw event | cannot: choose a destination, exceed maxDrawPerDay or maxBridgePerDay, draw while paused, or move native HYPE
    function draw(Route route, uint64 epoch, uint256 amount, bytes32 txRef) external nonReentrant {
        if (msg.sender != runner) revert NotRunner();
        if (paused) revert IsPaused();
        if (amount == 0) revert ZeroAmount();

        uint32 day = uint32(block.timestamp / 1 days);
        Drawn memory d = _drawn[day];
        uint256 total = uint256(d.total) + amount;
        if (total > maxDrawPerDay) revert DayCap();
        uint256 bridge = d.bridge;
        address to;
        if (route == Route.ElysiumUsdc) {
            to = distributor;
        } else if (route == Route.HypercoreUsdc) {
            bridge += amount;
            if (bridge > maxBridgePerDay) revert DayCap();
            to = reserveBridge;
        } else {
            to = swapExecutor; // ElysiumHype, ElysiumKhype
        }
        // total <= maxDrawPerDay <= uint128 max and bridge <= total, so both casts are lossless.
        _drawn[day] = Drawn(uint128(total), uint128(bridge));

        emit Draw(epoch, route, amount, txRef);
        IERC20(usdc).safeTransfer(to, amount);
    }

    /// @inheritdoc IRewardVault
    /// @custom:privileged can: stop reward draws | cannot: move funds, change a cap or destination, or affect claims
    function pause() external {
        if (msg.sender != guardian) revert NotGuardian();
        paused = true;
        emit Paused(msg.sender);
    }

    /// @inheritdoc IRewardVault
    /// @custom:privileged can: allow reward draws again, instantly | cannot: move funds or change a cap or destination
    function unpause() external {
        if (msg.sender != guardian) revert NotGuardian();
        paused = false;
        emit Unpaused(msg.sender);
    }
}
