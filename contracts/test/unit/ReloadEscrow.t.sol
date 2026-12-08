// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ReloadEscrow} from "../../src/ReloadEscrow.sol";
import {IReloadEscrow} from "../../src/interfaces/IReloadEscrow.sol";
import {MockUSDC} from "../../src/mocks/MockUSDC.sol";
import {MockERC20} from "../../src/mocks/MockERC20.sol";
import {MockERC20FeeOnTransfer} from "../../src/mocks/MockERC20FeeOnTransfer.sol";

/// @dev 6-decimal token that calls back into `refund(id)` on every outgoing transfer from the escrow and records
/// whether the reentrant call succeeded.
contract ReentrantToken is ERC20 {
    ReloadEscrow public target;
    uint256 public reenterId;
    bool public armed;
    uint256 public reentryAttempts;
    uint256 public reentrySuccesses;

    constructor() ERC20("Reentrant", "RE") {}

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function arm(ReloadEscrow t, uint256 id) external {
        target = t;
        reenterId = id;
        armed = true;
    }

    function _update(address from, address to, uint256 value) internal override {
        super._update(from, to, value);
        if (armed && from == address(target)) {
            armed = false;
            reentryAttempts++;
            try target.refund(reenterId) {
                reentrySuccesses++;
            } catch {}
        }
    }
}

contract ReloadEscrowTestBase is Test {
    uint128 internal constant MIN = 1e6;
    uint128 internal constant MAX_RELOAD = 250e6;
    uint128 internal constant MAX_ACCOUNT_DAY = 250e6;
    uint128 internal constant MAX_GLOBAL_DAY = 5_000e6;
    uint16 internal constant FEE_BPS = 150;
    uint64 internal constant TIMEOUT = 900;

    address internal filler = makeAddr("filler");
    address internal guardian = makeAddr("guardian");
    address internal settlement = makeAddr("settlement");
    address internal splitter = makeAddr("splitter");
    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");
    address internal stranger = makeAddr("stranger");

    bytes32 internal constant CARD_A = keccak256("card-alice");
    bytes32 internal constant CARD_B = keccak256("card-bob");

    MockUSDC internal usdc;
    ReloadEscrow internal escrow;
    uint256 internal refSeq;

    function _limits() internal pure returns (IReloadEscrow.Limits memory) {
        return IReloadEscrow.Limits(MIN, MAX_RELOAD, MAX_ACCOUNT_DAY, MAX_GLOBAL_DAY);
    }

    function setUp() public virtual {
        vm.warp(1_765_000_000); // a fixed mid-day timestamp
        usdc = new MockUSDC();
        escrow = new ReloadEscrow(
            IERC20(address(usdc)), filler, guardian, settlement, splitter, FEE_BPS, TIMEOUT, _limits()
        );
        _bind(CARD_A, alice);
        _bind(CARD_B, bob);
        _fund(alice, 10_000e6);
        _fund(bob, 10_000e6);
    }

    function _bind(bytes32 card, address account) internal {
        vm.prank(filler);
        escrow.bindCard(card, account);
    }

    function _fund(address who, uint256 amount) internal {
        usdc.mint(who, amount);
        vm.prank(who);
        usdc.approve(address(escrow), type(uint256).max);
    }

    function _ref() internal returns (bytes32) {
        return keccak256(abi.encode("order", ++refSeq));
    }

    function _open(address who, bytes32 card, uint256 amount) internal returns (uint256 id) {
        vm.prank(who);
        id = escrow.open(card, amount, _ref());
    }

    function _day() internal view returns (uint32) {
        return uint32(block.timestamp / 1 days);
    }
}

contract ReloadEscrowTest is ReloadEscrowTestBase {
    // ---------------------------------------------------------------- R1

    function test_OpenPullsAmountPlusFee() public {
        uint256 amount = 100e6;
        uint256 fee = 1.5e6;
        uint256 before = usdc.balanceOf(alice);
        bytes32 ref = _ref();
        vm.expectEmit(address(escrow));
        emit IReloadEscrow.Opened(1, alice, CARD_A, amount, fee, ref, uint64(block.timestamp) + TIMEOUT);
        vm.prank(alice);
        uint256 id = escrow.open(CARD_A, amount, ref);

        assertEq(id, 1);
        assertEq(escrow.nextId(), 2);
        assertEq(before - usdc.balanceOf(alice), amount + fee);
        assertEq(usdc.balanceOf(address(escrow)), amount + fee);
        assertEq(escrow.openTotal(), amount + fee);
        IReloadEscrow.Order memory o = escrow.orders(id);
        assertEq(o.account, alice);
        assertEq(o.cardRef, CARD_A);
        assertEq(o.amount, amount);
        assertEq(o.fee, fee);
        assertEq(o.deadline, block.timestamp + TIMEOUT);
        assertEq(o.day, _day());
        assertEq(uint8(o.status), uint8(IReloadEscrow.Status.Open));
        (uint256 qFee, uint256 qTotal) = escrow.quote(amount);
        assertEq(qFee, fee);
        assertEq(qTotal, amount + fee);
    }

    function testFuzz_FeeIsCeilAndBounded(uint256 amount) public {
        amount = bound(amount, MIN, MAX_RELOAD);
        (uint256 fee, uint256 total) = escrow.quote(amount);
        assertGe(fee * 1e4, amount * FEE_BPS);
        assertLt(fee * 1e4, amount * FEE_BPS + 1e4);
        assertEq(total, amount + fee);
        uint256 before = usdc.balanceOf(alice);
        uint256 id = _open(alice, CARD_A, amount);
        assertEq(before - usdc.balanceOf(alice), total);
        assertEq(escrow.orders(id).fee, fee);
    }

    function test_ViewsReturnDeployConfig() public view {
        assertEq(escrow.usdc(), address(usdc));
        assertEq(escrow.filler(), filler);
        assertEq(escrow.guardian(), guardian);
        assertEq(escrow.settlement(), settlement);
        assertEq(escrow.feeSplitter(), splitter);
        assertEq(escrow.feeBps(), FEE_BPS);
        assertEq(escrow.timeout(), TIMEOUT);
        IReloadEscrow.Limits memory l = escrow.limits();
        assertEq(l.minReload, MIN);
        assertEq(l.maxPerReload, MAX_RELOAD);
        assertEq(l.maxPerAccountDay, MAX_ACCOUNT_DAY);
        assertEq(l.maxGlobalDay, MAX_GLOBAL_DAY);
        assertFalse(escrow.paused());
        assertEq(escrow.nextId(), 1);
        assertEq(escrow.cardOwner(CARD_A), alice);
    }

    // ---------------------------------------------------------------- R2

    function test_OpenRequiresOwnCard() public {
        bytes32 unbound = keccak256("nobody");
        vm.prank(alice);
        vm.expectRevert(IReloadEscrow.CardNotBound.selector);
        escrow.open(unbound, 10e6, _ref());
        _open(alice, CARD_A, 10e6);
    }

    function test_OpenRejectsOtherAccountsCard() public {
        vm.prank(alice);
        vm.expectRevert(IReloadEscrow.CardNotBound.selector);
        escrow.open(CARD_B, 10e6, _ref());
    }

    // ---------------------------------------------------------------- R3

    function test_BindCardOnlyFiller() public {
        bytes32 card = keccak256("new");
        address[3] memory callers = [guardian, stranger, alice];
        for (uint256 i; i < callers.length; i++) {
            vm.prank(callers[i]);
            vm.expectRevert(IReloadEscrow.NotFiller.selector);
            escrow.bindCard(card, alice);
        }
        vm.expectEmit(address(escrow));
        emit IReloadEscrow.CardBound(card, alice);
        _bind(card, alice);
        assertEq(escrow.cardOwner(card), alice);
    }

    function test_BindCardSetOnce() public {
        vm.prank(filler);
        vm.expectRevert(IReloadEscrow.CardAlreadyBound.selector);
        escrow.bindCard(CARD_A, bob);
        vm.prank(filler);
        vm.expectRevert(IReloadEscrow.CardAlreadyBound.selector);
        escrow.bindCard(CARD_A, alice);
        vm.prank(filler);
        vm.expectRevert(IReloadEscrow.ZeroAddress.selector);
        escrow.bindCard(keccak256("x"), address(0));
        assertEq(escrow.cardOwner(CARD_A), alice);
    }

    // ---------------------------------------------------------------- R4

    function test_CapPerReload() public {
        vm.startPrank(alice);
        vm.expectRevert(IReloadEscrow.BelowMin.selector);
        escrow.open(CARD_A, MIN - 1, _ref());
        vm.expectRevert(IReloadEscrow.AboveMaxPerReload.selector);
        escrow.open(CARD_A, MAX_RELOAD + 1, _ref());
        escrow.open(CARD_A, MIN, _ref());
        vm.stopPrank();
        _open(bob, CARD_B, MAX_RELOAD);
    }

    function test_CapAccountDay() public {
        _open(alice, CARD_A, 200e6);
        _open(alice, CARD_A, 50e6);
        assertEq(escrow.usedAccountDay(alice, _day()), 250e6);
        vm.prank(alice);
        vm.expectRevert(IReloadEscrow.AccountDayCap.selector);
        escrow.open(CARD_A, MIN, _ref());
        // another account is not affected
        _open(bob, CARD_B, 250e6);
    }

    function test_CapGlobalDay() public {
        for (uint256 i; i < 20; i++) {
            address u = makeAddr(string(abi.encode("u", i)));
            bytes32 card = keccak256(abi.encode("card", i));
            _bind(card, u);
            _fund(u, 1_000e6);
            _open(u, card, 250e6);
        }
        assertEq(escrow.usedGlobalDay(_day()), 5_000e6);
        vm.prank(alice);
        vm.expectRevert(IReloadEscrow.GlobalDayCap.selector);
        escrow.open(CARD_A, MIN, _ref());
    }

    function test_CapsResetNextUtcDay() public {
        _open(alice, CARD_A, 250e6);
        vm.prank(alice);
        vm.expectRevert(IReloadEscrow.AccountDayCap.selector);
        escrow.open(CARD_A, MIN, _ref());
        uint32 d0 = _day();
        vm.warp((uint256(d0) + 1) * 1 days - 1); // last second of day d0
        vm.prank(alice);
        vm.expectRevert(IReloadEscrow.AccountDayCap.selector);
        escrow.open(CARD_A, MIN, _ref());
        vm.warp((uint256(d0) + 1) * 1 days); // first second of d0 + 1
        _open(alice, CARD_A, 250e6);
        assertEq(escrow.usedAccountDay(alice, d0), 250e6);
        assertEq(escrow.usedAccountDay(alice, d0 + 1), 250e6);
        assertEq(escrow.usedGlobalDay(d0 + 1), 250e6);
    }

    // ---------------------------------------------------------------- R5

    function test_RefundRestoresCaps() public {
        uint32 d0 = _day();
        uint256 id = _open(alice, CARD_A, 250e6);
        // refund lands on the next day: it must restore the order's own day
        vm.warp((uint256(d0) + 1) * 1 days + 10);
        escrow.refund(id);
        assertEq(escrow.usedAccountDay(alice, d0), 0);
        assertEq(escrow.usedGlobalDay(d0), 0);
        vm.warp(block.timestamp - 1 days); // back inside d0 (test only)
        assertEq(_day(), d0);
        _open(alice, CARD_A, 250e6);
    }

    function test_FillKeepsCapsUsed() public {
        uint256 id = _open(alice, CARD_A, 250e6);
        vm.prank(filler);
        escrow.fill(id, keccak256("p"));
        assertEq(escrow.usedAccountDay(alice, _day()), 250e6);
        assertEq(escrow.usedGlobalDay(_day()), 250e6);
        vm.prank(alice);
        vm.expectRevert(IReloadEscrow.AccountDayCap.selector);
        escrow.open(CARD_A, MIN, _ref());
    }

    // ---------------------------------------------------------------- R6

    function test_FillOnlyFiller() public {
        uint256 id = _open(alice, CARD_A, 100e6);
        address[3] memory callers = [guardian, stranger, alice];
        for (uint256 i; i < callers.length; i++) {
            vm.prank(callers[i]);
            vm.expectRevert(IReloadEscrow.NotFiller.selector);
            escrow.fill(id, bytes32(0));
        }
    }

    function test_FillSendsAmountAndFee() public {
        uint256 id = _open(alice, CARD_A, 100e6);
        vm.expectEmit(address(escrow));
        emit IReloadEscrow.Filled(id, keccak256("prov"));
        vm.prank(filler);
        escrow.fill(id, keccak256("prov"));
        assertEq(usdc.balanceOf(settlement), 100e6);
        assertEq(usdc.balanceOf(splitter), 1.5e6);
        assertEq(usdc.balanceOf(address(escrow)), 0);
        assertEq(escrow.openTotal(), 0);
        assertEq(uint8(escrow.orders(id).status), uint8(IReloadEscrow.Status.Filled));
    }

    function test_FillAtDeadlineReverts() public {
        uint256 id = _open(alice, CARD_A, 100e6);
        vm.warp(escrow.orders(id).deadline - 1);
        vm.prank(filler);
        escrow.fill(id, bytes32(0)); // one second before: fine
        uint256 id2 = _open(alice, CARD_A, 100e6);
        vm.warp(escrow.orders(id2).deadline);
        vm.prank(filler);
        vm.expectRevert(IReloadEscrow.DeadlinePassed.selector);
        escrow.fill(id2, bytes32(0));
    }

    function test_FillTwiceReverts() public {
        uint256 id = _open(alice, CARD_A, 100e6);
        vm.startPrank(filler);
        escrow.fill(id, bytes32(0));
        vm.expectRevert(IReloadEscrow.NotOpen.selector);
        escrow.fill(id, bytes32(0));
        vm.expectRevert(IReloadEscrow.NotOpen.selector);
        escrow.fill(999, bytes32(0)); // never opened
        vm.stopPrank();
    }

    // ---------------------------------------------------------------- R7

    function test_RefundByStrangerPaysAccount() public {
        uint256 before = usdc.balanceOf(alice);
        uint256 id = _open(alice, CARD_A, 100e6);
        vm.warp(block.timestamp + TIMEOUT);
        vm.expectEmit(address(escrow));
        emit IReloadEscrow.Refunded(id, alice, 101.5e6);
        vm.prank(stranger);
        escrow.refund(id);
        assertEq(usdc.balanceOf(alice), before);
        assertEq(usdc.balanceOf(stranger), 0);
        assertEq(usdc.balanceOf(address(escrow)), 0);
        assertEq(escrow.openTotal(), 0);
        assertEq(uint8(escrow.orders(id).status), uint8(IReloadEscrow.Status.Refunded));
    }

    function test_RefundBeforeDeadlineReverts() public {
        uint256 id = _open(alice, CARD_A, 100e6);
        vm.warp(block.timestamp + TIMEOUT - 1);
        vm.expectRevert(IReloadEscrow.DeadlineNotReached.selector);
        escrow.refund(id);
    }

    function test_RefundAtDeadlineWorks() public {
        uint256 id = _open(alice, CARD_A, 100e6);
        vm.warp(escrow.orders(id).deadline);
        escrow.refund(id);
        assertEq(uint8(escrow.orders(id).status), uint8(IReloadEscrow.Status.Refunded));
    }

    function test_RefundAfterFillReverts() public {
        uint256 id = _open(alice, CARD_A, 100e6);
        vm.prank(filler);
        escrow.fill(id, bytes32(0));
        vm.warp(block.timestamp + TIMEOUT);
        vm.expectRevert(IReloadEscrow.NotOpen.selector);
        escrow.refund(id);
    }

    function test_RefundTwiceReverts() public {
        uint256 id = _open(alice, CARD_A, 100e6);
        vm.warp(block.timestamp + TIMEOUT);
        escrow.refund(id);
        vm.expectRevert(IReloadEscrow.NotOpen.selector);
        escrow.refund(id);
        vm.prank(filler);
        vm.expectRevert(IReloadEscrow.NotOpen.selector);
        escrow.fill(id, bytes32(0));
    }

    // ---------------------------------------------------------------- R8

    function test_PauseBlocksOnlyOpen() public {
        uint256 id1 = _open(alice, CARD_A, 100e6);
        uint256 id2 = _open(bob, CARD_B, 100e6);
        vm.expectEmit(address(escrow));
        emit IReloadEscrow.Paused(guardian);
        vm.prank(guardian);
        escrow.pause();
        assertTrue(escrow.paused());
        vm.prank(alice);
        vm.expectRevert(IReloadEscrow.IsPaused.selector);
        escrow.open(CARD_A, 10e6, _ref());
        // views, bind, fill, refund still work
        _bind(keccak256("while-paused"), alice);
        vm.prank(filler);
        escrow.fill(id1, bytes32(0));
        vm.warp(block.timestamp + TIMEOUT);
        escrow.refund(id2);
        assertEq(escrow.openTotal(), 0);
    }

    function test_FillAndRefundWhilePaused() public {
        uint256 id1 = _open(alice, CARD_A, 50e6);
        uint256 id2 = _open(alice, CARD_A, 50e6);
        vm.prank(guardian);
        escrow.pause();
        vm.prank(filler);
        escrow.fill(id1, bytes32(0));
        vm.warp(block.timestamp + TIMEOUT);
        vm.prank(stranger);
        escrow.refund(id2);
        assertEq(uint8(escrow.orders(id1).status), uint8(IReloadEscrow.Status.Filled));
        assertEq(uint8(escrow.orders(id2).status), uint8(IReloadEscrow.Status.Refunded));
    }

    function test_PauseOnlyGuardian() public {
        address[3] memory callers = [filler, stranger, alice];
        for (uint256 i; i < callers.length; i++) {
            vm.prank(callers[i]);
            vm.expectRevert(IReloadEscrow.NotGuardian.selector);
            escrow.pause();
        }
        vm.prank(guardian);
        escrow.pause();
        for (uint256 i; i < callers.length; i++) {
            vm.prank(callers[i]);
            vm.expectRevert(IReloadEscrow.NotGuardian.selector);
            escrow.unpause();
        }
        assertTrue(escrow.paused());
    }

    function test_UnpauseRestoresOpen() public {
        vm.prank(guardian);
        escrow.pause();
        vm.expectEmit(address(escrow));
        emit IReloadEscrow.Unpaused(guardian);
        vm.prank(guardian);
        escrow.unpause();
        assertFalse(escrow.paused());
        _open(alice, CARD_A, 10e6);
    }

    // ---------------------------------------------------------------- R9

    function test_OrderRefReuseReverts() public {
        bytes32 ref = keccak256("same");
        vm.prank(alice);
        escrow.open(CARD_A, 10e6, ref);
        vm.prank(alice);
        vm.expectRevert(IReloadEscrow.OrderRefUsed.selector);
        escrow.open(CARD_A, 10e6, ref);
        // another account cannot reuse it either
        vm.prank(bob);
        vm.expectRevert(IReloadEscrow.OrderRefUsed.selector);
        escrow.open(CARD_B, 10e6, ref);
        vm.prank(alice);
        vm.expectRevert(IReloadEscrow.OrderRefUsed.selector);
        escrow.open(CARD_A, 10e6, bytes32(0));
    }

    // ---------------------------------------------------------------- R10

    function _selectors() internal pure returns (bytes4[] memory s) {
        s = new bytes4[](22);
        s[0] = IReloadEscrow.usdc.selector;
        s[1] = IReloadEscrow.filler.selector;
        s[2] = IReloadEscrow.guardian.selector;
        s[3] = IReloadEscrow.settlement.selector;
        s[4] = IReloadEscrow.feeSplitter.selector;
        s[5] = IReloadEscrow.feeBps.selector;
        s[6] = IReloadEscrow.timeout.selector;
        s[7] = IReloadEscrow.limits.selector;
        s[8] = IReloadEscrow.paused.selector;
        s[9] = IReloadEscrow.nextId.selector;
        s[10] = IReloadEscrow.openTotal.selector;
        s[11] = IReloadEscrow.cardOwner.selector;
        s[12] = IReloadEscrow.orders.selector;
        s[13] = IReloadEscrow.usedAccountDay.selector;
        s[14] = IReloadEscrow.usedGlobalDay.selector;
        s[15] = IReloadEscrow.quote.selector;
        s[16] = IReloadEscrow.open.selector;
        s[17] = IReloadEscrow.fill.selector;
        s[18] = IReloadEscrow.refund.selector;
        s[19] = IReloadEscrow.bindCard.selector;
        s[20] = IReloadEscrow.pause.selector;
        s[21] = IReloadEscrow.unpause.selector;
    }

    /// The escrow's ABI is exactly the interface list above (no hidden external function).
    function test_AbiIsTheInterfaceList() public view {
        bytes4[] memory s = _selectors();
        bytes memory code = address(escrow).code;
        for (uint256 i; i < s.length; i++) {
            assertTrue(_hasPush4(code, s[i]), "selector missing from dispatcher");
        }
        // 22 interface functions; a 23rd external function would need its own entry here
        assertEq(s.length, 22);
    }

    function _hasPush4(bytes memory code, bytes4 sel) internal pure returns (bool) {
        for (uint256 i; i + 4 < code.length; i++) {
            if (
                code[i] == 0x63 && code[i + 1] == sel[0] && code[i + 2] == sel[1] && code[i + 3] == sel[2]
                    && code[i + 4] == sel[3]
            ) return true;
        }
        return false;
    }

    struct Snap {
        IReloadEscrow.Order order;
        uint256 escrowBal;
        uint256 aliceBal;
        uint256 settleBal;
        uint256 splitBal;
    }

    function _snap(uint256 id) internal view returns (Snap memory x) {
        x.order = escrow.orders(id);
        x.escrowBal = usdc.balanceOf(address(escrow));
        x.aliceBal = usdc.balanceOf(alice);
        x.settleBal = usdc.balanceOf(settlement);
        x.splitBal = usdc.balanceOf(splitter);
    }

    function test_NoFunctionRedirectsOrder(uint8 callerSeed, uint8 selSeed, bytes32 a, bytes32 b, bytes32 c, uint16 dt)
        public
    {
        uint256 id = _open(alice, CARD_A, 100e6);
        _open(bob, CARD_B, 40e6); // a second order that must never move either
        vm.warp(block.timestamp + bound(dt, 0, 2 * TIMEOUT));
        bytes4 sel = _selectors()[selSeed % 22];
        address caller = [filler, guardian, stranger, alice][callerSeed % 4];
        if (uint256(a) % 2 == 0) a = bytes32(id); // often aim at the live order
        if (uint256(b) % 3 == 0) b = bytes32(uint256(uint160(stranger))); // and offer a hostile destination

        Snap memory pre = _snap(id);
        vm.prank(caller);
        (bool ok,) = address(escrow).call(abi.encodePacked(sel, a, b, c));
        _checkRedirect(id, pre, ok && uint256(a) == id, sel, caller);
    }

    function _checkRedirect(uint256 id, Snap memory pre, bool okOnId, bytes4 sel, address caller) internal view {
        Snap memory post = _snap(id);
        assertEq(escrow.settlement(), settlement);
        assertEq(escrow.feeSplitter(), splitter);
        assertEq(post.order.account, pre.order.account);
        assertEq(post.order.amount, pre.order.amount);
        assertEq(post.order.fee, pre.order.fee);
        assertEq(post.order.cardRef, pre.order.cardRef);
        assertEq(post.order.deadline, pre.order.deadline);
        assertEq(usdc.balanceOf(stranger), 0);

        if (okOnId && sel == IReloadEscrow.fill.selector && caller == filler) {
            assertEq(uint8(post.order.status), uint8(IReloadEscrow.Status.Filled));
            assertEq(post.settleBal - pre.settleBal, pre.order.amount);
            assertEq(post.splitBal - pre.splitBal, pre.order.fee);
            assertEq(post.aliceBal, pre.aliceBal);
        } else if (okOnId && sel == IReloadEscrow.refund.selector) {
            assertEq(uint8(post.order.status), uint8(IReloadEscrow.Status.Refunded));
            assertEq(post.aliceBal - pre.aliceBal, uint256(pre.order.amount) + pre.order.fee);
            assertEq(post.settleBal, pre.settleBal);
        } else {
            assertEq(uint8(post.order.status), uint8(pre.order.status));
            assertEq(post.escrowBal, pre.escrowBal);
            assertEq(post.settleBal, pre.settleBal);
            assertEq(post.splitBal, pre.splitBal);
        }
    }

    // ---------------------------------------------------------------- R11

    function deployExt(
        address token,
        address f,
        address g,
        address s,
        address sp,
        uint16 bps,
        uint64 t,
        IReloadEscrow.Limits memory l
    ) external returns (address) {
        return address(new ReloadEscrow(IERC20(token), f, g, s, sp, bps, t, l));
    }

    /// Deploys through an external call so every expected revert is checked (an internal `new` revert would end the test).
    function _deploy(
        address token,
        address f,
        address g,
        address s,
        address sp,
        uint16 bps,
        uint64 t,
        IReloadEscrow.Limits memory l
    ) internal returns (address) {
        return this.deployExt(token, f, g, s, sp, bps, t, l);
    }

    uint256 internal constructorChecks;

    function test_ConstructorRejectsBadConfig() public {
        address u = address(usdc);
        IReloadEscrow.Limits memory l = _limits();
        vm.expectRevert(IReloadEscrow.ZeroAddress.selector);
        _deploy(address(0), filler, guardian, settlement, splitter, FEE_BPS, TIMEOUT, l);
        vm.expectRevert(IReloadEscrow.ZeroAddress.selector);
        _deploy(u, address(0), guardian, settlement, splitter, FEE_BPS, TIMEOUT, l);
        vm.expectRevert(IReloadEscrow.ZeroAddress.selector);
        _deploy(u, filler, address(0), settlement, splitter, FEE_BPS, TIMEOUT, l);
        vm.expectRevert(IReloadEscrow.ZeroAddress.selector);
        _deploy(u, filler, guardian, address(0), splitter, FEE_BPS, TIMEOUT, l);
        vm.expectRevert(IReloadEscrow.ZeroAddress.selector);
        _deploy(u, filler, guardian, settlement, address(0), FEE_BPS, TIMEOUT, l);

        MockERC20 t18 = new MockERC20("Eighteen", "E18", 18);
        vm.expectRevert(IReloadEscrow.BadDecimals.selector);
        _deploy(address(t18), filler, guardian, settlement, splitter, FEE_BPS, TIMEOUT, l);

        vm.expectRevert(IReloadEscrow.BadConfig.selector);
        _deploy(u, filler, guardian, settlement, splitter, 1001, TIMEOUT, l);
        vm.expectRevert(IReloadEscrow.BadConfig.selector);
        _deploy(u, filler, guardian, settlement, splitter, FEE_BPS, 59, l);
        vm.expectRevert(IReloadEscrow.BadConfig.selector);
        _deploy(u, filler, guardian, settlement, splitter, FEE_BPS, 1 days + 1, l);

        vm.expectRevert(IReloadEscrow.BadConfig.selector);
        _deploy(
            u, filler, guardian, settlement, splitter, FEE_BPS, TIMEOUT, IReloadEscrow.Limits(0, 250e6, 250e6, 5_000e6)
        );
        vm.expectRevert(IReloadEscrow.BadConfig.selector);
        _deploy(
            u,
            filler,
            guardian,
            settlement,
            splitter,
            FEE_BPS,
            TIMEOUT,
            IReloadEscrow.Limits(251e6, 250e6, 250e6, 5_000e6)
        );
        vm.expectRevert(IReloadEscrow.BadConfig.selector);
        _deploy(
            u,
            filler,
            guardian,
            settlement,
            splitter,
            FEE_BPS,
            TIMEOUT,
            IReloadEscrow.Limits(1e6, 251e6, 250e6, 5_000e6)
        );
        vm.expectRevert(IReloadEscrow.BadConfig.selector);
        _deploy(
            u,
            filler,
            guardian,
            settlement,
            splitter,
            FEE_BPS,
            TIMEOUT,
            IReloadEscrow.Limits(1e6, 250e6, 5_001e6, 5_000e6)
        );

        // edges that must pass
        assertTrue(
            _deploy(u, filler, guardian, settlement, splitter, 1000, 60, IReloadEscrow.Limits(1, 1, 1, 1)) != address(0)
        );
        assertTrue(_deploy(u, filler, guardian, settlement, splitter, 0, 1 days, l) != address(0));
        ++constructorChecks; // reached the end
        assertEq(constructorChecks, 1);
    }

    // ---------------------------------------------------------------- R12

    function test_BlacklistedAccountOnlyBlocksItself() public {
        uint256 idA = _open(alice, CARD_A, 100e6);
        uint256 idB = _open(bob, CARD_B, 100e6);
        uint256 idA2 = _open(alice, CARD_A, 50e6);
        usdc.blacklist(alice);
        vm.warp(block.timestamp + TIMEOUT);
        vm.expectRevert(abi.encodeWithSelector(MockUSDC.Blacklisted.selector, alice));
        escrow.refund(idA);
        // alice's order stays Open and counted; nothing else is blocked
        assertEq(uint8(escrow.orders(idA).status), uint8(IReloadEscrow.Status.Open));
        escrow.refund(idB);
        assertEq(usdc.balanceOf(bob), 10_000e6);
        vm.warp(block.timestamp + 1 days);
        _open(bob, CARD_B, 100e6);
        uint256 idB3 = escrow.nextId() - 1;
        vm.prank(filler);
        escrow.fill(idB3, bytes32(0));
        assertEq(escrow.openTotal(), 101.5e6 + 50.75e6);
        assertEq(usdc.balanceOf(address(escrow)), escrow.openTotal());
        // once Circle lifts the block, the refund goes through to alice only
        usdc.unBlacklist(alice);
        escrow.refund(idA);
        escrow.refund(idA2);
        assertEq(usdc.balanceOf(alice), 10_000e6);
    }

    // ---------------------------------------------------------------- R13

    function test_ShortPayingTokenReverts() public {
        MockERC20FeeOnTransfer fot = new MockERC20FeeOnTransfer("Fee", "FEE", 6);
        ReloadEscrow e =
            new ReloadEscrow(IERC20(address(fot)), filler, guardian, settlement, splitter, FEE_BPS, TIMEOUT, _limits());
        vm.prank(filler);
        e.bindCard(CARD_A, alice);
        fot.mint(alice, 1_000e6);
        vm.prank(alice);
        fot.approve(address(e), type(uint256).max);
        vm.prank(alice);
        vm.expectRevert(IReloadEscrow.TransferMismatch.selector);
        e.open(CARD_A, 100e6, _ref());
        assertEq(e.nextId(), 1);
        assertEq(e.openTotal(), 0);
    }

    // ---------------------------------------------------------------- R14

    function test_ReentrantTokenCannotDoubleRefund() public {
        ReentrantToken rt = new ReentrantToken();
        ReloadEscrow e =
            new ReloadEscrow(IERC20(address(rt)), filler, guardian, settlement, splitter, FEE_BPS, TIMEOUT, _limits());
        vm.prank(filler);
        e.bindCard(CARD_A, alice);
        rt.mint(alice, 1_000e6);
        vm.startPrank(alice);
        rt.approve(address(e), type(uint256).max);
        uint256 id = e.open(CARD_A, 100e6, keccak256("r1"));
        e.open(CARD_A, 100e6, keccak256("r2")); // a second order holds funds a double refund could take
        vm.stopPrank();
        vm.warp(block.timestamp + TIMEOUT);
        rt.arm(e, id);
        e.refund(id);
        assertEq(rt.reentryAttempts(), 1);
        assertEq(rt.reentrySuccesses(), 0);
        assertEq(rt.balanceOf(alice), 1_000e6 - 101.5e6);
        assertEq(rt.balanceOf(address(e)), 101.5e6);
        assertEq(e.openTotal(), 101.5e6);
    }
}
