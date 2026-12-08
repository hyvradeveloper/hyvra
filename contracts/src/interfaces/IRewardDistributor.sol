// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @title IRewardDistributor
/// @notice Multi-asset per-epoch Merkle payout of user rewards (spec 3.6, todo 04).
///         Leaf = keccak256(bytes.concat(keccak256(abi.encode(account, asset, amount)))) (OZ StandardMerkleTree,
///         types ["address","address","uint256"]). Asset address(0) is native HYPE.
interface IRewardDistributor {
    struct Epoch {
        bytes32 root;
        uint64 postedAt;
        bool vetoed;
    }

    struct ClaimArgs {
        uint64 epoch;
        address account;
        address asset;
        uint256 amount;
        bytes32[] proof;
    }

    event EpochPosted(uint64 indexed epoch, bytes32 root, uint256[] totals);
    event EpochVetoed(uint64 indexed epoch);
    event Claimed(uint64 indexed epoch, address indexed account, address indexed asset, uint256 amount);
    event Swept(uint64 indexed epoch, address indexed asset, uint256 amount);
    event SurplusSwept(address indexed asset, uint256 amount);

    error NotPublisher();
    error NotGuardian();
    /// @notice `postEpoch` got an epoch other than `lastEpoch + 1`.
    error EpochNotIncreasing();
    error ZeroRoot();
    error BadTotalsLength();
    error OverCap(address asset);
    error Insolvent(address asset);
    error UnknownEpoch();
    error EpochIsVetoed();
    error NotYetClaimable();
    error VetoWindowClosed();
    error BadProof();
    error AlreadyClaimed();
    error ZeroAmount();
    error NotAllowed(address asset);
    error NotExpired();
    error Expired();
    error NativeSendFailed();
    error ZeroAddress();
    /// @notice Constructor input out of range (duplicate asset, zero cap, window out of range, ERC-20 without code).
    error BadConfig();
    /// @notice `sweepSurplus` before the distributor has been idle (no post) for a full claim window.
    error NotIdle();
    /// @notice `sweepSurplus` found nothing above `reserved`.
    error NoSurplus();

    /// @notice address(0): native HYPE.
    function NATIVE() external pure returns (address);
    /// @notice Reward runner key (todo 14): posts epochs.
    function publisher() external view returns (address);
    /// @notice Team Safe: may veto inside the veto window, nothing else.
    function guardian() external view returns (address);
    /// @notice RewardVault (todo 03): the only sweep destination.
    function vault() external view returns (address);
    /// @notice Seconds after posting during which the guardian may veto and claims are closed (3600, Rule zero).
    function vetoWindow() external view returns (uint64);
    /// @notice Seconds after posting after which unclaimed amounts may be swept to the vault (180 days, spec 3.6).
    function claimWindow() external view returns (uint64);
    function assetCount() external view returns (uint256);
    /// @notice Fixed order set at deploy: [USDC, NATIVE, kHYPE, ...].
    function assetAt(uint256 i) external view returns (address);
    function capPerEpoch(address asset) external view returns (uint256);
    /// @notice Unclaimed, non-vetoed, unswept amounts owed for `asset` over all epochs.
    function reserved(address asset) external view returns (uint256);
    function epochTotal(uint64 epoch, address asset) external view returns (uint256);
    function epochClaimed(uint64 epoch, address asset) external view returns (uint256);
    function epochs(uint64 epoch) external view returns (bytes32 root, uint64 postedAt, bool vetoed);
    /// @notice Highest epoch number ever posted, vetoed included (0 before the first post).
    function lastEpoch() external view returns (uint64);
    /// @notice True once `sweepExpired(epoch)` has run.
    function epochSwept(uint64 epoch) external view returns (bool);
    function isClaimed(uint64 epoch, address account, address asset) external view returns (bool);

    function postEpoch(uint64 epoch, bytes32 root, uint256[] calldata totals) external;
    function veto(uint64 epoch) external;
    function claim(uint64 epoch, address account, address asset, uint256 amount, bytes32[] calldata proof) external;
    function claimMany(ClaimArgs[] calldata items) external;
    function sweepExpired(uint64 epoch) external;
    /// @notice Time from which `sweepSurplus` works: the last post (or deployment, before any post) plus
    ///         `claimWindow`.
    function surplusSweepableAt() external view returns (uint64);
    /// @notice Anyone, once the distributor has been idle for a full claim window: move `balance - reserved` of
    ///         `asset` (address(0) = native HYPE) to the vault. What earlier epochs still owe never moves.
    function sweepSurplus(address asset) external;
    receive() external payable;
}
