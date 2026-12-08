// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {IReloadEscrow} from "./interfaces/IReloadEscrow.sol";

/// @title ReloadEscrow
/// @notice Holds a card reload until the filler key fills it (amount to `settlement`, fee to `feeSplitter`) before the
/// deadline, or anyone refunds it (amount + fee to the opener) at or after the deadline. Two exits only.
/// @dev No owner, no upgrade, no setters: every role, limit, fee and timeout is fixed at deploy.
/// Caps count `amount` only, per UTC day bucket (`block.timestamp / 1 days`); a refund gives the amount back.
/// `block.number` is never used (on Elysium it is the HyperEVM number).
contract ReloadEscrow is IReloadEscrow, ReentrancyGuardTransient {
    using SafeERC20 for IERC20;

    uint256 private constant BPS = 10_000;
    uint16 private constant MAX_FEE_BPS = 1000;
    uint64 private constant MIN_TIMEOUT = 60;
    uint64 private constant MAX_TIMEOUT = 1 days;

    /// @inheritdoc IReloadEscrow
    address public immutable usdc;
    /// @inheritdoc IReloadEscrow
    address public immutable filler;
    /// @inheritdoc IReloadEscrow
    address public immutable guardian;
    /// @inheritdoc IReloadEscrow
    address public immutable settlement;
    /// @inheritdoc IReloadEscrow
    address public immutable feeSplitter;
    /// @inheritdoc IReloadEscrow
    uint16 public immutable feeBps;
    /// @inheritdoc IReloadEscrow
    uint64 public immutable timeout;

    uint128 private immutable _minReload;
    uint128 private immutable _maxPerReload;
    uint128 private immutable _maxPerAccountDay;
    uint128 private immutable _maxGlobalDay;

    /// @inheritdoc IReloadEscrow
    bool public paused;
    /// @inheritdoc IReloadEscrow
    uint256 public nextId = 1;
    /// @inheritdoc IReloadEscrow
    uint256 public openTotal;

    /// @inheritdoc IReloadEscrow
    mapping(bytes32 cardRef => address account) public cardOwner;
    /// @inheritdoc IReloadEscrow
    mapping(address account => mapping(uint32 day => uint256 used)) public usedAccountDay;
    /// @inheritdoc IReloadEscrow
    mapping(uint32 day => uint256 used) public usedGlobalDay;

    mapping(uint256 id => Order order) private _orders;
    mapping(bytes32 orderRef => bool used) private _orderRefUsed;

    constructor(
        IERC20 usdc_,
        address filler_,
        address guardian_,
        address settlement_,
        address feeSplitter_,
        uint16 feeBps_,
        uint64 timeout_,
        Limits memory limits_
    ) {
        if (
            address(usdc_) == address(0) || filler_ == address(0) || guardian_ == address(0)
                || settlement_ == address(0) || feeSplitter_ == address(0)
        ) revert ZeroAddress();
        if (IERC20Metadata(address(usdc_)).decimals() != 6) revert BadDecimals();
        if (feeBps_ > MAX_FEE_BPS) revert BadConfig();
        if (timeout_ < MIN_TIMEOUT || timeout_ > MAX_TIMEOUT) revert BadConfig();
        if (
            limits_.minReload == 0 || limits_.minReload > limits_.maxPerReload
                || limits_.maxPerReload > limits_.maxPerAccountDay || limits_.maxPerAccountDay > limits_.maxGlobalDay
        ) revert BadConfig();

        usdc = address(usdc_);
        filler = filler_;
        guardian = guardian_;
        settlement = settlement_;
        feeSplitter = feeSplitter_;
        feeBps = feeBps_;
        timeout = timeout_;
        _minReload = limits_.minReload;
        _maxPerReload = limits_.maxPerReload;
        _maxPerAccountDay = limits_.maxPerAccountDay;
        _maxGlobalDay = limits_.maxGlobalDay;
    }

    // ------------------------------------------------------------------ views

    /// @inheritdoc IReloadEscrow
    function limits() external view returns (Limits memory) {
        return Limits(_minReload, _maxPerReload, _maxPerAccountDay, _maxGlobalDay);
    }

    /// @inheritdoc IReloadEscrow
    function orders(uint256 id) external view returns (Order memory) {
        return _orders[id];
    }

    /// @inheritdoc IReloadEscrow
    function quote(uint256 amount) public view returns (uint256 fee, uint256 total) {
        fee = (amount * feeBps + (BPS - 1)) / BPS; // ceil(amount * feeBps / 1e4)
        total = amount + fee;
    }

    // ------------------------------------------------------------------ user

    /// @inheritdoc IReloadEscrow
    /// @dev Pulls `amount + fee` from msg.sender only. The order's refund destination is msg.sender, forever.
    function open(bytes32 cardRef, uint256 amount, bytes32 orderRef) external nonReentrant returns (uint256 id) {
        if (paused) revert IsPaused();
        if (orderRef == bytes32(0) || _orderRefUsed[orderRef]) revert OrderRefUsed();
        if (cardOwner[cardRef] != msg.sender) revert CardNotBound();
        if (amount < _minReload) revert BelowMin();
        if (amount > _maxPerReload) revert AboveMaxPerReload();

        uint32 day = uint32(block.timestamp / 1 days);
        uint256 accountUsed = usedAccountDay[msg.sender][day] + amount;
        if (accountUsed > _maxPerAccountDay) revert AccountDayCap();
        uint256 globalUsed = usedGlobalDay[day] + amount;
        if (globalUsed > _maxGlobalDay) revert GlobalDayCap();

        (uint256 fee, uint256 total) = quote(amount);
        uint64 deadline = uint64(block.timestamp) + timeout;

        _orderRefUsed[orderRef] = true;
        usedAccountDay[msg.sender][day] = accountUsed;
        usedGlobalDay[day] = globalUsed;
        id = nextId++;
        // amount <= maxPerReload (uint128) and fee <= amount / 10, so both casts are lossless.
        _orders[id] = Order({
            account: msg.sender,
            cardRef: cardRef,
            amount: uint128(amount),
            fee: uint128(fee),
            deadline: deadline,
            day: day,
            status: Status.Open
        });
        openTotal += total;

        IERC20 token = IERC20(usdc);
        uint256 before = token.balanceOf(address(this));
        token.safeTransferFrom(msg.sender, address(this), total);
        if (token.balanceOf(address(this)) - before != total) revert TransferMismatch();

        emit Opened(id, msg.sender, cardRef, amount, fee, orderRef, deadline);
    }

    /// @inheritdoc IReloadEscrow
    /// @dev Anyone may call; the money always goes to `order.account`.
    function refund(uint256 id) external nonReentrant {
        Order storage o = _orders[id];
        if (o.status != Status.Open) revert NotOpen();
        if (block.timestamp < o.deadline) revert DeadlineNotReached();

        address account = o.account;
        uint256 amount = o.amount;
        uint256 total = amount + o.fee;
        uint32 day = o.day;

        o.status = Status.Refunded;
        openTotal -= total;
        usedAccountDay[account][day] -= amount;
        usedGlobalDay[day] -= amount;

        emit Refunded(id, account, total);
        IERC20(usdc).safeTransfer(account, total);
    }

    // ------------------------------------------------------------------ filler

    /// @inheritdoc IReloadEscrow
    /// @custom:privileged can: complete an Open order before its deadline, sending amount to the fixed settlement address and fee to the fixed fee splitter | cannot: choose a recipient, fill after the deadline, touch a filled or refunded order, or block a refund
    function fill(uint256 id, bytes32 providerRefHash) external nonReentrant {
        if (msg.sender != filler) revert NotFiller();
        Order storage o = _orders[id];
        if (o.status != Status.Open) revert NotOpen();
        if (block.timestamp >= o.deadline) revert DeadlinePassed();

        uint256 amount = o.amount;
        uint256 fee = o.fee;
        o.status = Status.Filled;
        openTotal -= amount + fee;

        emit Filled(id, providerRefHash);
        IERC20 token = IERC20(usdc);
        token.safeTransfer(settlement, amount);
        token.safeTransfer(feeSplitter, fee);
    }

    /// @inheritdoc IReloadEscrow
    /// @custom:privileged can: bind an unbound cardRef to one account, once | cannot: rebind a cardRef, bind to the zero address, or move any funds
    function bindCard(bytes32 cardRef, address account) external {
        if (msg.sender != filler) revert NotFiller();
        if (account == address(0)) revert ZeroAddress();
        if (cardOwner[cardRef] != address(0)) revert CardAlreadyBound();
        cardOwner[cardRef] = account;
        emit CardBound(cardRef, account);
    }

    // ------------------------------------------------------------------ guardian

    /// @inheritdoc IReloadEscrow
    /// @custom:privileged can: stop new reloads (open) | cannot: stop fill, refund or bindCard, move funds, or change any limit
    function pause() external {
        if (msg.sender != guardian) revert NotGuardian();
        paused = true;
        emit Paused(msg.sender);
    }

    /// @inheritdoc IReloadEscrow
    /// @custom:privileged can: allow new reloads again, instantly | cannot: move funds or change any limit
    function unpause() external {
        if (msg.sender != guardian) revert NotGuardian();
        paused = false;
        emit Unpaused(msg.sender);
    }
}
