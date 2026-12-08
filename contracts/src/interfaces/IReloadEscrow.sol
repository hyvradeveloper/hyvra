// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @title IReloadEscrow
/// @notice A card reload held in escrow: it is either filled to the fixed settlement address before its deadline or
/// refunded to the account that opened it. There is no third exit, no admin redirect and no setter.
interface IReloadEscrow {
    enum Status {
        None,
        Open,
        Filled,
        Refunded
    }

    struct Order {
        address account; // msg.sender of open; the ONLY refund destination, never changeable
        bytes32 cardRef;
        uint128 amount; // USDC 6 dec, goes to `settlement` on fill
        uint128 fee; // goes to `feeSplitter` on fill; refunded with amount
        uint64 deadline; // block.timestamp at open + timeout
        uint32 day; // block.timestamp / 1 days at open (UTC day bucket)
        Status status;
    }

    struct Limits {
        uint128 minReload;
        uint128 maxPerReload;
        uint128 maxPerAccountDay;
        uint128 maxGlobalDay;
    }

    event CardBound(bytes32 indexed cardRef, address indexed account);
    event Opened(
        uint256 indexed id,
        address indexed account,
        bytes32 indexed cardRef,
        uint256 amount,
        uint256 fee,
        bytes32 orderRef,
        uint64 deadline
    );
    event Filled(uint256 indexed id, bytes32 providerRefHash);
    event Refunded(uint256 indexed id, address indexed account, uint256 total);
    event Paused(address by);
    event Unpaused(address by);

    error NotFiller();
    error NotGuardian();
    error IsPaused();
    error CardNotBound();
    error CardAlreadyBound();
    error BelowMin();
    error AboveMaxPerReload();
    error AccountDayCap();
    error GlobalDayCap();
    error OrderRefUsed();
    error NotOpen();
    error DeadlinePassed();
    error DeadlineNotReached();
    error ZeroAddress();
    error BadDecimals();
    /// @dev Constructor bound check failed (fee, timeout or limits ordering).
    error BadConfig();
    /// @dev `open` received a different amount than `amount + fee` (fee-on-transfer or short-paying token).
    error TransferMismatch();

    // views
    function usdc() external view returns (address);
    function filler() external view returns (address);
    function guardian() external view returns (address);
    function settlement() external view returns (address);
    function feeSplitter() external view returns (address);
    function feeBps() external view returns (uint16);
    function timeout() external view returns (uint64);
    function limits() external view returns (Limits memory);
    function paused() external view returns (bool);
    function nextId() external view returns (uint256);
    function openTotal() external view returns (uint256);
    function cardOwner(bytes32 cardRef) external view returns (address);
    function orders(uint256 id) external view returns (Order memory);
    function usedAccountDay(address account, uint32 day) external view returns (uint256);
    function usedGlobalDay(uint32 day) external view returns (uint256);
    function quote(uint256 amount) external view returns (uint256 fee, uint256 total);

    // spec 3.2
    function open(bytes32 cardRef, uint256 amount, bytes32 orderRef) external returns (uint256 id);
    function fill(uint256 id, bytes32 providerRefHash) external;
    function refund(uint256 id) external;

    // added
    function bindCard(bytes32 cardRef, address account) external;
    function pause() external;
    function unpause() external;
}
