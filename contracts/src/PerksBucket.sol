// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {IPerksBucket} from "./interfaces/IPerksBucket.sol";

/// @title PerksBucket
/// @notice Holds the FeeSplitter's two 5% slices in two counters: staking tier perks and burn. $HYVR only exists on
/// launch day, so each target (HYVRStaking, the burner) is set once by the admin Safe in phase 2; after that anyone
/// can forward the perks counter to its target, and only the admin Safe can forward the burn counter (so a stolen
/// burn keeper is stopped by the Safe no longer forwarding). Until a target is set its slice stays here and is reported.
/// @dev No owner, no upgrade. `splitter` and `admin` are immutable; each target is write-once. USDC sent here outside
/// `credit` is not counted and stays here (no function sends it anywhere).
contract PerksBucket is IPerksBucket, ReentrancyGuardTransient {
    using SafeERC20 for IERC20;

    /// @inheritdoc IPerksBucket
    address public immutable usdc;
    /// @inheritdoc IPerksBucket
    address public immutable splitter;
    /// @inheritdoc IPerksBucket
    address public immutable admin;

    /// @inheritdoc IPerksBucket
    uint256 public perksHeld;
    /// @inheritdoc IPerksBucket
    uint256 public burnHeld;
    /// @inheritdoc IPerksBucket
    address public stakingTarget;
    /// @inheritdoc IPerksBucket
    address public burnTarget;

    /// @param splitter_ the FeeSplitter's address, predicted before it is deployed (todo 08).
    constructor(IERC20 usdc_, address splitter_, address admin_) {
        if (address(usdc_) == address(0) || splitter_ == address(0) || admin_ == address(0)) revert ZeroAddress();
        if (IERC20Metadata(address(usdc_)).decimals() != 6) revert BadDecimals();
        usdc = address(usdc_);
        splitter = splitter_;
        admin = admin_;
    }

    /// @inheritdoc IPerksBucket
    /// @custom:privileged can: add to the perks and burn counters, only up to USDC already held here | cannot: move funds, count USDC the bucket does not hold, or change a target
    function credit(uint256 perks, uint256 burn) external {
        if (msg.sender != splitter) revert NotSplitter();
        uint256 p = perksHeld + perks;
        uint256 b = burnHeld + burn;
        if (IERC20(usdc).balanceOf(address(this)) < p + b) revert Unfunded();
        perksHeld = p;
        burnHeld = b;
        emit Credited(perks, burn);
    }

    /// @inheritdoc IPerksBucket
    /// @custom:privileged can: set the staking target once, to a contract | cannot: change it after, set zero or an address without code, or move funds
    function setStakingTarget(address staking) external {
        if (msg.sender != admin) revert NotAdmin();
        if (stakingTarget != address(0)) revert AlreadySet();
        if (staking == address(0)) revert ZeroAddress();
        if (staking.code.length == 0) revert NoCode();
        stakingTarget = staking;
        emit StakingTargetSet(staking);
    }

    /// @inheritdoc IPerksBucket
    /// @custom:privileged can: set the burn target once, to a contract | cannot: change it after, set zero or an address without code, or move funds
    function setBurnTarget(address burner) external {
        if (msg.sender != admin) revert NotAdmin();
        if (burnTarget != address(0)) revert AlreadySet();
        if (burner == address(0)) revert ZeroAddress();
        if (burner.code.length == 0) revert NoCode();
        burnTarget = burner;
        emit BurnTargetSet(burner);
    }

    /// @inheritdoc IPerksBucket
    function forwardPerks() external nonReentrant returns (uint256 amount) {
        address to = stakingTarget;
        if (to == address(0)) revert TargetUnset();
        amount = perksHeld;
        if (amount == 0) return 0;
        perksHeld = 0;
        emit Forwarded(to, amount, false);
        IERC20(usdc).safeTransfer(to, amount);
    }

    /// @inheritdoc IPerksBucket
    /// @custom:privileged can: send the whole burn counter to the burn target set once in phase 2 | cannot: send it anywhere else, send part of it, touch the perks counter, or move USDC that `credit` did not count
    function forwardBurn() external nonReentrant returns (uint256 amount) {
        // Admin only (audit rescore-1 L-7): the burn keeper's key is hot, so the stop for a stolen keeper is the Safe
        // not forwarding; if anyone could forward, the key holder would forward and swap the slice at any price.
        if (msg.sender != admin) revert NotAdmin();
        address to = burnTarget;
        if (to == address(0)) revert TargetUnset();
        amount = burnHeld;
        if (amount == 0) return 0;
        burnHeld = 0;
        emit Forwarded(to, amount, true);
        IERC20(usdc).safeTransfer(to, amount);
    }
}
