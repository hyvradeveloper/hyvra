// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {IFeeSplitter} from "./interfaces/IFeeSplitter.sol";
import {IPerksBucket} from "./interfaces/IPerksBucket.sol";

/// @title FeeSplitter
/// @notice Reload fees land here (ReloadEscrow `fill` transfers them). Anyone calls `split()`, which divides the
/// whole USDC balance 80/10/5/5: reward vault, treasury, staking tier perks, burn (spec 3.4). Both 5% slices go to
/// the PerksBucket, which holds them until their phase-2 targets exist.
/// @dev No owner, no upgrade, no setters: shares are constants and recipients immutable. Vault, treasury and perks
/// round down; the burn slice is `total - others`, so a split never loses or creates a unit.
contract FeeSplitter is IFeeSplitter, ReentrancyGuardTransient {
    using SafeERC20 for IERC20;

    uint16 private constant BPS = 10_000;
    /// @inheritdoc IFeeSplitter
    uint16 public constant VAULT_BPS = 8000;
    /// @inheritdoc IFeeSplitter
    uint16 public constant TREASURY_BPS = 1000;
    /// @inheritdoc IFeeSplitter
    uint16 public constant PERKS_BPS = 500;
    /// @inheritdoc IFeeSplitter
    uint16 public constant BURN_BPS = 500;

    /// @inheritdoc IFeeSplitter
    address public immutable usdc;
    /// @inheritdoc IFeeSplitter
    address public immutable rewardVault;
    /// @inheritdoc IFeeSplitter
    address public immutable treasury;
    /// @inheritdoc IFeeSplitter
    address public immutable perksBucket;

    constructor(IERC20 usdc_, address rewardVault_, address treasury_, IPerksBucket perksBucket_) {
        if (
            address(usdc_) == address(0) || rewardVault_ == address(0) || treasury_ == address(0)
                || address(perksBucket_) == address(0)
        ) revert ZeroAddress();
        if (IERC20Metadata(address(usdc_)).decimals() != 6) revert BadDecimals();
        if (perksBucket_.splitter() != address(this) || perksBucket_.usdc() != address(usdc_)) revert BadWiring();
        usdc = address(usdc_);
        rewardVault = rewardVault_;
        treasury = treasury_;
        perksBucket = address(perksBucket_);
    }

    /// @inheritdoc IFeeSplitter
    function split() external nonReentrant returns (uint256 total) {
        IERC20 token = IERC20(usdc);
        total = token.balanceOf(address(this));
        // A zero balance is the only no-op case; a donation only makes the next split larger, never blocks it.
        // slither-disable-next-line incorrect-equality
        if (total == 0) return 0;

        uint256 toVault = total * VAULT_BPS / BPS;
        uint256 toTreasury = total * TREASURY_BPS / BPS;
        uint256 toPerks = total * PERKS_BPS / BPS;
        uint256 toBurn = total - toVault - toTreasury - toPerks;

        emit Split(total, toVault, toTreasury, toPerks, toBurn);
        token.safeTransfer(rewardVault, toVault);
        token.safeTransfer(treasury, toTreasury);
        token.safeTransfer(perksBucket, toPerks + toBurn);
        IPerksBucket(perksBucket).credit(toPerks, toBurn);
    }
}
