// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {MerkleProof} from "@openzeppelin/contracts/utils/cryptography/MerkleProof.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {IRewardDistributor} from "./interfaces/IRewardDistributor.sol";

/// @title RewardDistributor
/// @notice Owner-less, pause-less multi-asset Merkle payout. Each epoch's root covers (account, asset, amount)
///         leaves for that epoch only. An immutable publisher posts epochs, bounded per asset by a fixed cap and by
///         the distributor's own balance net of everything still owed. An immutable guardian may veto an epoch
///         inside the veto window and do nothing else. After the window anyone may submit a claim; funds go only to
///         the leaf's account. After the claim window the unclaimed remainder moves to the immutable vault.
/// @dev Ported from an earlier owner-less cumulative claims contract (poster/guardian immutables, consecutive epochs, veto during the
///      delay, insolvency check, OZ verifyCalldata, double-hash leaf). Changes: per-epoch leaves (not cumulative),
///      asset in the leaf, per-asset reserved accounting, claim pays `account`, sweep after expiry.
contract RewardDistributor is IRewardDistributor, ReentrancyGuardTransient {
    using SafeERC20 for IERC20;

    /// @notice Gas forwarded with a native HYPE payout to a claim account (enough for a smart-account receive).
    uint256 public constant NATIVE_GAS_CAP = 100_000;

    address public immutable publisher;
    address public immutable guardian;
    address public immutable vault;
    uint64 public immutable vetoWindow;
    uint64 public immutable claimWindow;
    /// @dev Deployment time: the idle clock for `sweepSurplus` before the first post.
    uint64 private immutable _deployedAt;

    address[] private _assets;
    /// @dev asset => index + 1 (0 = not allowed).
    mapping(address asset => uint256 indexPlusOne) private _assetSlot;
    mapping(address asset => uint256 cap) public capPerEpoch;
    mapping(address asset => uint256 amount) public reserved;

    mapping(uint64 epoch => Epoch) public epochs;
    mapping(uint64 epoch => mapping(address asset => uint256 amount)) public epochTotal;
    mapping(uint64 epoch => mapping(address asset => uint256 amount)) public epochClaimed;
    mapping(uint64 epoch => bool) public epochSwept;
    mapping(uint64 epoch => mapping(address account => mapping(address asset => bool))) private _claimed;

    uint64 public lastEpoch;

    /// @param publisher_ Reward runner key.
    /// @param guardian_ Team Safe (veto only).
    /// @param vault_ RewardVault, the only sweep destination.
    /// @param vetoWindow_ In [60, 1 days].
    /// @param claimWindow_ At least 1 days and longer than `vetoWindow_`.
    /// @param assets_ Allowlist in payout order; address(0) = native HYPE; ERC-20s must have code; no duplicates.
    /// @param caps_ Per-epoch cap for each asset, all > 0.
    constructor(
        address publisher_,
        address guardian_,
        address vault_,
        uint64 vetoWindow_,
        uint64 claimWindow_,
        address[] memory assets_,
        uint256[] memory caps_
    ) {
        if (publisher_ == address(0) || guardian_ == address(0) || vault_ == address(0)) {
            revert ZeroAddress();
        }
        if (vetoWindow_ < 60 || vetoWindow_ > 1 days || claimWindow_ < 1 days) revert BadConfig();
        // ind1-L4: claims open only after the veto window, so a claim window not longer than it leaves no claim time.
        if (claimWindow_ <= vetoWindow_) revert BadConfig();
        if (assets_.length == 0) revert BadConfig();
        if (assets_.length != caps_.length) revert BadTotalsLength();
        for (uint256 i = 0; i < assets_.length; ++i) {
            address a = assets_[i];
            if (_assetSlot[a] != 0) revert BadConfig();
            if (a != address(0) && a.code.length == 0) revert BadConfig();
            if (caps_[i] == 0) revert BadConfig();
            _assets.push(a);
            _assetSlot[a] = i + 1;
            capPerEpoch[a] = caps_[i];
        }
        publisher = publisher_;
        guardian = guardian_;
        vault = vault_;
        vetoWindow = vetoWindow_;
        claimWindow = claimWindow_;
        _deployedAt = uint64(block.timestamp);
    }

    /// @notice Kyber delivers native HYPE here (todo 14); donations only add to the surplus.
    receive() external payable {}

    function NATIVE() external pure returns (address) {
        return address(0);
    }

    function assetCount() external view returns (uint256) {
        return _assets.length;
    }

    function assetAt(uint256 i) external view returns (address) {
        return _assets[i];
    }

    function isClaimed(uint64 epoch, address account, address asset) external view returns (bool) {
        return _claimed[epoch][account][asset];
    }

    /// @notice Post one epoch's root. `totals[i]` is the sum of that epoch's leaves for `assetAt(i)`. Epochs are
    ///         consecutive: `epoch` must be `lastEpoch + 1` (so the first is 1), which stops a stolen publisher key
    ///         from jumping to `type(uint64).max` and blocking every later epoch (audit quick-1 L-2).
    /// @custom:privileged can: post the next epoch's root, with per-asset totals within the cap and backed by unreserved balance | cannot: edit or replace a posted epoch, skip epoch numbers, exceed a cap, reserve funds the contract does not hold, move funds
    function postEpoch(uint64 epoch, bytes32 root, uint256[] calldata totals) external {
        if (msg.sender != publisher) revert NotPublisher();
        if (epoch != lastEpoch + 1) revert EpochNotIncreasing();
        if (root == bytes32(0)) revert ZeroRoot();
        uint256 n = _assets.length;
        if (totals.length != n) revert BadTotalsLength();

        for (uint256 i = 0; i < n; ++i) {
            address a = _assets[i];
            uint256 t = totals[i];
            if (t == 0) continue;
            if (t > capPerEpoch[a]) revert OverCap(a);
            uint256 owed = reserved[a] + t;
            if (_balanceOf(a) < owed) revert Insolvent(a);
            reserved[a] = owed;
            epochTotal[epoch][a] = t;
        }
        epochs[epoch] = Epoch(root, uint64(block.timestamp), false);
        lastEpoch = epoch;
        emit EpochPosted(epoch, root, totals);
    }

    /// @notice Veto an epoch inside its veto window; releases its reserved amounts. The runner re-posts under the
    ///         next epoch number.
    /// @custom:privileged can: cancel a posted epoch before its veto window closes | cannot: edit a root, move funds, block claims after the window
    function veto(uint64 epoch) external {
        if (msg.sender != guardian) revert NotGuardian();
        Epoch storage e = epochs[epoch];
        if (e.postedAt == 0) revert UnknownEpoch();
        if (e.vetoed) revert EpochIsVetoed();
        if (block.timestamp >= uint256(e.postedAt) + vetoWindow) revert VetoWindowClosed();
        e.vetoed = true;
        uint256 n = _assets.length;
        for (uint256 i = 0; i < n; ++i) {
            address a = _assets[i];
            // no claim can happen inside the veto window, so epochClaimed is 0 here
            reserved[a] -= epochTotal[epoch][a] - epochClaimed[epoch][a];
        }
        emit EpochVetoed(epoch);
    }

    /// @notice Claim one leaf. Anyone may submit; the funds go to `account`.
    function claim(uint64 epoch, address account, address asset, uint256 amount, bytes32[] calldata proof)
        external
        nonReentrant
    {
        _claim(epoch, account, asset, amount, proof);
    }

    /// @notice Claim several leaves in order; any bad item reverts the whole call.
    function claimMany(ClaimArgs[] calldata items) external nonReentrant {
        for (uint256 i = 0; i < items.length; ++i) {
            ClaimArgs calldata c = items[i];
            _claim(c.epoch, c.account, c.asset, c.amount, c.proof);
        }
    }

    /// @notice After `postedAt + claimWindow`, move each asset's unclaimed remainder of `epoch` to the vault.
    function sweepExpired(uint64 epoch) external nonReentrant {
        Epoch storage e = epochs[epoch];
        if (e.postedAt == 0) revert UnknownEpoch();
        if (e.vetoed) revert EpochIsVetoed();
        if (epochSwept[epoch]) revert Expired();
        if (block.timestamp < uint256(e.postedAt) + claimWindow) revert NotExpired();
        epochSwept[epoch] = true;
        uint256 n = _assets.length;
        for (uint256 i = 0; i < n; ++i) {
            address a = _assets[i];
            uint256 rest = epochTotal[epoch][a] - epochClaimed[epoch][a];
            if (rest == 0) continue;
            reserved[a] -= rest;
            emit Swept(epoch, a, rest);
            if (a == address(0)) {
                _sendNative(vault, rest, gasleft());
            } else {
                IERC20(a).safeTransfer(vault, rest);
            }
        }
    }

    /// @inheritdoc IRewardDistributor
    function surplusSweepableAt() public view returns (uint64) {
        uint64 last = lastEpoch == 0 ? _deployedAt : epochs[lastEpoch].postedAt;
        return last + claimWindow;
    }

    /// @notice Exit for funds no epoch reserves (a swap output never posted, donations; audit quick-1 L-4).
    ///         Permissionless, but only once no epoch has been posted for a full claim window, so nobody can send
    ///         a run's funding back to the vault between the runner's draw and its post (that would waste the
    ///         vault's day cap). Only `balance - reserved` moves, so `reserved` stays covered (invariant R-6).
    function sweepSurplus(address asset) external nonReentrant {
        if (block.timestamp < surplusSweepableAt()) revert NotIdle();
        uint256 bal = _balanceOf(asset);
        uint256 owed = reserved[asset];
        if (bal <= owed) revert NoSurplus();
        uint256 surplus = bal - owed;
        emit SurplusSwept(asset, surplus);
        if (asset == address(0)) {
            _sendNative(vault, surplus, gasleft());
        } else {
            IERC20(asset).safeTransfer(vault, surplus);
        }
    }

    function _claim(uint64 epoch, address account, address asset, uint256 amount, bytes32[] calldata proof) private {
        if (amount == 0) revert ZeroAmount();
        if (account == address(0)) revert ZeroAddress();
        if (_assetSlot[asset] == 0) revert NotAllowed(asset);
        Epoch storage e = epochs[epoch];
        if (e.postedAt == 0) revert UnknownEpoch();
        if (e.vetoed) revert EpochIsVetoed();
        if (block.timestamp < uint256(e.postedAt) + vetoWindow) revert NotYetClaimable();
        if (epochSwept[epoch] || block.timestamp >= uint256(e.postedAt) + claimWindow) revert Expired();
        if (_claimed[epoch][account][asset]) revert AlreadyClaimed();

        bytes32 leaf = keccak256(bytes.concat(keccak256(abi.encode(account, asset, amount))));
        if (!MerkleProof.verifyCalldata(proof, e.root, leaf)) revert BadProof();

        // A root whose leaves sum above its posted total can never spend another epoch's reserve.
        uint256 newClaimed = epochClaimed[epoch][asset] + amount;
        if (newClaimed > epochTotal[epoch][asset]) revert Insolvent(asset);

        _claimed[epoch][account][asset] = true;
        epochClaimed[epoch][asset] = newClaimed;
        reserved[asset] -= amount;
        emit Claimed(epoch, account, asset, amount);

        if (asset == address(0)) {
            _sendNative(account, amount, NATIVE_GAS_CAP);
        } else {
            IERC20(asset).safeTransfer(account, amount);
        }
    }

    /// @dev Native send that copies no return data (no return-data bomb).
    function _sendNative(address to, uint256 amount, uint256 gasLimit) private {
        bool ok;
        assembly ("memory-safe") {
            ok := call(gasLimit, to, amount, 0, 0, 0, 0)
        }
        if (!ok) revert NativeSendFailed();
    }

    function _balanceOf(address asset) private view returns (uint256) {
        return asset == address(0) ? address(this).balance : IERC20(asset).balanceOf(address(this));
    }
}
