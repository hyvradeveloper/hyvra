// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {IHYVRStaking} from "./interfaces/IHYVRStaking.sol";

/// @title HYVRStaking
/// @notice Per-account $HYVR staking. Answers `tierOf(account)` 0 to 3 from active stake only and pays no fee share.
/// USDC perks forwarded here by the PerksBucket go on to the RewardVault (anyone may call `releasePerksToVault`).
/// @dev Active / pending / unlockAt per account, beginUnstake always allowed; no nodes, registry, slasher or
/// slashing. No owner, no pause, no upgrade: exits are never gated. Deployed in phase 2,
/// the hour the launchpad token's address arrives; thresholds are computed from its supply by the deploy script.
contract HYVRStaking is IHYVRStaking, ReentrancyGuardTransient {
    using SafeERC20 for IERC20;

    /// @notice Upper bound on `unstakeDelay` (audit rescore-1 I-4): a typo cannot lock exits for longer than a week.
    uint64 public constant MAX_UNSTAKE_DELAY = 7 days;

    struct Stake {
        uint256 active;
        uint256 pending;
        uint64 unlockAt;
    }

    /// @dev The launchpad $HYVR (named so the deploy-phase scan files it under phase 2); read through `token()`.
    address private immutable _hyvrToken;
    /// @inheritdoc IHYVRStaking
    uint8 public immutable tokenDecimals;
    /// @inheritdoc IHYVRStaking
    address public immutable usdc;
    /// @inheritdoc IHYVRStaking
    address public immutable rewardVault;
    /// @inheritdoc IHYVRStaking
    uint64 public immutable unstakeDelay;

    uint256 private immutable _t1;
    uint256 private immutable _t2;
    uint256 private immutable _t3;

    /// @inheritdoc IHYVRStaking
    uint256 public totalActive;
    /// @inheritdoc IHYVRStaking
    uint256 public totalPending;

    mapping(address => Stake) private _stakes;

    /// @param t1 tier 1 threshold in token units (deploy script: 0.01% of supply)
    /// @param t2 tier 2 threshold in token units (0.1% of supply)
    /// @param t3 tier 3 threshold in token units (0.5% of supply)
    constructor(
        IERC20 hyvrToken_,
        IERC20 usdc_,
        address rewardVault_,
        uint64 unstakeDelay_,
        uint256 t1,
        uint256 t2,
        uint256 t3
    ) {
        if (address(hyvrToken_) == address(0) || address(usdc_) == address(0) || rewardVault_ == address(0)) {
            revert ZeroAddress();
        }
        if (address(hyvrToken_).code.length == 0 || address(usdc_).code.length == 0 || rewardVault_.code.length == 0) {
            revert NoCode();
        }
        // releasePerksToVault moves the whole USDC balance: if the staked token were USDC it would move the stakes.
        if (address(hyvrToken_) == address(usdc_)) revert SameToken();
        if (t1 == 0 || t1 >= t2 || t2 >= t3) revert BadThresholds();
        // [0, 7 days]: 0 lets exits complete at once; the config sets 1 h. The bound stops a typo (say seconds read as
        // ms) from trapping stakes past the 2-day life with no owner to fix it.
        if (unstakeDelay_ > MAX_UNSTAKE_DELAY) revert BadConfig();
        _hyvrToken = address(hyvrToken_);
        tokenDecimals = IERC20Metadata(address(hyvrToken_)).decimals();
        usdc = address(usdc_);
        rewardVault = rewardVault_;
        unstakeDelay = unstakeDelay_;
        _t1 = t1;
        _t2 = t2;
        _t3 = t3;
    }

    /// @inheritdoc IHYVRStaking
    function token() external view returns (address) {
        return _hyvrToken;
    }

    /// @inheritdoc IHYVRStaking
    function thresholds() external view returns (uint256 t1, uint256 t2, uint256 t3) {
        return (_t1, _t2, _t3);
    }

    /// @inheritdoc IHYVRStaking
    function stakeOf(address account) external view returns (uint256 active, uint256 pending, uint64 unlockAt) {
        Stake storage s = _stakes[account];
        return (s.active, s.pending, s.unlockAt);
    }

    /// @inheritdoc IHYVRStaking
    function tierOf(address account) external view returns (uint8) {
        uint256 a = _stakes[account].active;
        if (a >= _t3) return 3;
        if (a >= _t2) return 2;
        if (a >= _t1) return 1;
        return 0;
    }

    /// @inheritdoc IHYVRStaking
    function stake(uint256 amount) external nonReentrant {
        if (amount == 0) revert ZeroAmount();
        IERC20 t = IERC20(_hyvrToken);
        uint256 before = t.balanceOf(address(this));
        t.safeTransferFrom(msg.sender, address(this), amount);
        uint256 received = t.balanceOf(address(this)) - before;
        // slither-disable-next-line incorrect-equality
        if (received == 0) revert ZeroAmount(); // a balance delta, not an attacker-set balance
        _stakes[msg.sender].active += received;
        totalActive += received;
        emit Staked(msg.sender, received);
    }

    /// @inheritdoc IHYVRStaking
    function beginUnstake(uint256 amount) external {
        if (amount == 0) revert ZeroAmount();
        Stake storage s = _stakes[msg.sender];
        if (amount > s.active) revert InsufficientStake();
        s.active -= amount;
        s.pending += amount;
        totalActive -= amount;
        totalPending += amount;
        uint64 unlockAt = uint64(block.timestamp) + unstakeDelay;
        s.unlockAt = unlockAt;
        emit UnstakeStarted(msg.sender, amount, unlockAt);
    }

    /// @inheritdoc IHYVRStaking
    /// @dev Pays the recorded amount; a token that taxes outbound transfers makes the user receive less (the token's rule).
    function completeUnstake() external nonReentrant {
        Stake storage s = _stakes[msg.sender];
        uint256 amount = s.pending;
        if (amount == 0) revert NothingPending();
        if (block.timestamp < s.unlockAt) revert StillLocked();
        s.pending = 0;
        s.unlockAt = 0;
        totalPending -= amount;
        emit Unstaked(msg.sender, amount);
        IERC20(_hyvrToken).safeTransfer(msg.sender, amount);
    }

    /// @inheritdoc IHYVRStaking
    function releasePerksToVault() external nonReentrant returns (uint256 amount) {
        amount = IERC20(usdc).balanceOf(address(this));
        // slither-disable-next-line incorrect-equality
        if (amount == 0) return 0; // nothing to move; donations only make it larger
        emit PerksFunded(amount);
        IERC20(usdc).safeTransfer(rewardVault, amount);
    }
}
