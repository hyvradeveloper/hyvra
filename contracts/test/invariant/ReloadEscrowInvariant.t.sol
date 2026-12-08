// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ReloadEscrow} from "../../src/ReloadEscrow.sol";
import {IReloadEscrow} from "../../src/interfaces/IReloadEscrow.sol";
import {MockUSDC} from "../../src/mocks/MockUSDC.sol";

/// @dev Drives the escrow with 5 accounts: opens, fills, refunds, warps, pauses, card binds and (optionally) random
/// USDC donations straight to the escrow. Keeps ghost totals for conservation and per-account refunds.
contract ReloadEscrowHandler is Test {
    ReloadEscrow public immutable escrow;
    MockUSDC public immutable usdc;
    address public immutable filler;
    address public immutable guardian;
    address public immutable settlement;
    address public immutable splitter;
    bool public immutable donationsOn;

    address[5] public actors;
    mapping(address account => bytes32[] cards) internal cardsOf;
    uint256 internal cardSeq;
    uint256 internal refSeq;

    // ghosts
    uint256 public totalPulled;
    uint256 public toSettlement;
    uint256 public toSplitter;
    uint256 public refundedOut;
    uint256 public donated;
    mapping(address account => uint256 paid) public refundsPaid;
    uint32[] public days_;
    mapping(uint32 day => bool seen) internal daySeen;
    mapping(bytes4 action => uint256 n) public calls;

    constructor(ReloadEscrow e, MockUSDC u, address f, address g, address s, address sp, bool donations) {
        escrow = e;
        usdc = u;
        filler = f;
        guardian = g;
        settlement = s;
        splitter = sp;
        donationsOn = donations;
        for (uint256 i; i < 5; i++) {
            address a = makeAddr(string(abi.encodePacked("actor", vm.toString(i))));
            actors[i] = a;
            u.mint(a, 1e15);
            vm.prank(a);
            u.approve(address(e), type(uint256).max);
            _newCard(a);
        }
    }

    function _newCard(address a) internal {
        bytes32 card = keccak256(abi.encode("card", ++cardSeq));
        vm.prank(filler);
        escrow.bindCard(card, a);
        cardsOf[a].push(card);
    }

    function daysCount() external view returns (uint256) {
        return days_.length;
    }

    function actorCount() external pure returns (uint256) {
        return 5;
    }

    // ------------------------------------------------------------ actions

    function open(uint256 actorSeed, uint256 cardSeed, uint256 amount) external {
        calls[this.open.selector]++;
        address a = actors[actorSeed % 5];
        bytes32[] storage cards = cardsOf[a];
        bytes32 card = cards[cardSeed % cards.length];
        IReloadEscrow.Limits memory l = escrow.limits();
        amount = bound(amount, l.minReload, l.maxPerReload);
        uint32 day = uint32(block.timestamp / 1 days);
        (, uint256 total) = escrow.quote(amount);
        bool expectOk = !escrow.paused() && escrow.usedAccountDay(a, day) + amount <= l.maxPerAccountDay
            && escrow.usedGlobalDay(day) + amount <= l.maxGlobalDay;
        vm.prank(a);
        try escrow.open(card, amount, keccak256(abi.encode("ref", ++refSeq))) {
            assertTrue(expectOk, "open succeeded past a cap or pause");
            totalPulled += total;
            if (!daySeen[day]) {
                daySeen[day] = true;
                days_.push(day);
            }
        } catch {
            assertFalse(expectOk, "valid open reverted");
        }
    }

    function fill(uint256 idSeed) external {
        calls[this.fill.selector]++;
        uint256 n = escrow.nextId();
        if (n == 1) return;
        uint256 id = 1 + (idSeed % (n - 1));
        IReloadEscrow.Order memory o = escrow.orders(id);
        bool expectOk = o.status == IReloadEscrow.Status.Open && block.timestamp < o.deadline;
        vm.prank(filler);
        try escrow.fill(id, keccak256(abi.encode(id))) {
            assertTrue(expectOk, "bad fill succeeded");
            toSettlement += o.amount;
            toSplitter += o.fee;
        } catch {
            assertFalse(expectOk, "valid fill reverted");
        }
    }

    function refund(uint256 idSeed, uint256 callerSeed) external {
        calls[this.refund.selector]++;
        uint256 n = escrow.nextId();
        if (n == 1) return;
        uint256 id = 1 + (idSeed % (n - 1));
        IReloadEscrow.Order memory o = escrow.orders(id);
        bool expectOk = o.status == IReloadEscrow.Status.Open && block.timestamp >= o.deadline;
        address caller = callerSeed % 2 == 0 ? actors[callerSeed % 5] : address(uint160(callerSeed | 1));
        vm.prank(caller);
        try escrow.refund(id) {
            assertTrue(expectOk, "bad refund succeeded");
            uint256 total = uint256(o.amount) + o.fee;
            refundedOut += total;
            refundsPaid[o.account] += total;
        } catch {
            assertFalse(expectOk, "valid refund reverted");
        }
    }

    function warp(uint256 secs) external {
        calls[this.warp.selector]++;
        vm.warp(block.timestamp + bound(secs, 1, 6 hours));
    }

    function togglePause(uint256 seed) external {
        calls[this.togglePause.selector]++;
        // pause rarely, unpause often, so opens keep flowing
        if (escrow.paused()) {
            vm.prank(guardian);
            escrow.unpause();
        } else if (seed % 4 == 0) {
            vm.prank(guardian);
            escrow.pause();
        }
    }

    function bindCard(uint256 actorSeed) external {
        calls[this.bindCard.selector]++;
        _newCard(actors[actorSeed % 5]);
    }

    function donate(uint256 amount) external {
        calls[this.donate.selector]++;
        if (!donationsOn) return;
        amount = bound(amount, 1, 1_000e6);
        usdc.mint(address(this), amount);
        usdc.transfer(address(escrow), amount);
        donated += amount;
    }
}

abstract contract ReloadEscrowInvariantBase is Test {
    ReloadEscrow internal escrow;
    MockUSDC internal usdc;
    ReloadEscrowHandler internal handler;

    address internal filler = makeAddr("filler");
    address internal guardian = makeAddr("guardian");
    address internal settlement = makeAddr("settlement");
    address internal splitter = makeAddr("splitter");

    function _donations() internal pure virtual returns (bool);

    function setUp() public {
        vm.warp(1_765_000_000);
        usdc = new MockUSDC();
        escrow = new ReloadEscrow(
            IERC20(address(usdc)),
            filler,
            guardian,
            settlement,
            splitter,
            150,
            900,
            IReloadEscrow.Limits(1e6, 250e6, 250e6, 5_000e6)
        );
        handler = new ReloadEscrowHandler(escrow, usdc, filler, guardian, settlement, splitter, _donations());
        bytes4[] memory sels = new bytes4[](7);
        sels[0] = ReloadEscrowHandler.open.selector;
        sels[1] = ReloadEscrowHandler.fill.selector;
        sels[2] = ReloadEscrowHandler.refund.selector;
        sels[3] = ReloadEscrowHandler.warp.selector;
        sels[4] = ReloadEscrowHandler.togglePause.selector;
        sels[5] = ReloadEscrowHandler.bindCard.selector;
        sels[6] = ReloadEscrowHandler.donate.selector;
        targetSelector(FuzzSelector({addr: address(handler), selectors: sels}));
        targetContract(address(handler));
    }

    /// The run really exercised the money path (not only reverting calls).
    function afterInvariant() public view {
        assertGt(handler.totalPulled(), 0, "no open succeeded");
    }

    function _sumOpen() internal view returns (uint256 sum) {
        uint256 n = escrow.nextId();
        for (uint256 id = 1; id < n; id++) {
            IReloadEscrow.Order memory o = escrow.orders(id);
            if (o.status == IReloadEscrow.Status.Open) sum += uint256(o.amount) + o.fee;
        }
    }

    function invariant_StatusExclusive() public view {
        uint256 n = escrow.nextId();
        assertGe(n, 1);
        assertEq(uint8(escrow.orders(0).status), uint8(IReloadEscrow.Status.None));
        assertEq(uint8(escrow.orders(n).status), uint8(IReloadEscrow.Status.None));
        for (uint256 id = 1; id < n; id++) {
            IReloadEscrow.Status s = escrow.orders(id).status;
            assertTrue(
                s == IReloadEscrow.Status.Open || s == IReloadEscrow.Status.Filled
                    || s == IReloadEscrow.Status.Refunded,
                "status not exactly one of Open, Filled, Refunded"
            );
        }
    }

    function invariant_BalanceCoversOpen() public view {
        uint256 bal = usdc.balanceOf(address(escrow));
        assertEq(escrow.openTotal(), _sumOpen(), "openTotal != sum of open orders");
        assertGe(bal, escrow.openTotal(), "escrow balance below openTotal");
        assertEq(bal, escrow.openTotal() + handler.donated(), "balance != openTotal + donations");
        if (!_donations()) assertEq(bal, escrow.openTotal(), "balance != openTotal with no donations");
    }

    function invariant_Conservation() public view {
        assertEq(
            handler.totalPulled(),
            escrow.openTotal() + handler.toSettlement() + handler.toSplitter() + handler.refundedOut(),
            "pulled != open + settled + fees + refunded"
        );
        assertEq(usdc.balanceOf(settlement), handler.toSettlement());
        assertEq(usdc.balanceOf(splitter), handler.toSplitter());
    }

    function invariant_CapsNeverExceeded() public view {
        IReloadEscrow.Limits memory l = escrow.limits();
        uint256 nd = handler.daysCount();
        for (uint256 i; i < nd; i++) {
            uint32 d = handler.days_(i);
            assertLe(escrow.usedGlobalDay(d), l.maxGlobalDay);
            uint256 sumAccounts;
            for (uint256 k; k < 5; k++) {
                uint256 used = escrow.usedAccountDay(handler.actors(k), d);
                assertLe(used, l.maxPerAccountDay);
                sumAccounts += used;
            }
            assertEq(sumAccounts, escrow.usedGlobalDay(d), "account buckets do not add up to the global bucket");
        }
    }

    function invariant_RefundOnlyToOpener() public view {
        uint256 n = escrow.nextId();
        uint256[5] memory expected;
        for (uint256 id = 1; id < n; id++) {
            IReloadEscrow.Order memory o = escrow.orders(id);
            if (o.status != IReloadEscrow.Status.Refunded) continue;
            for (uint256 k; k < 5; k++) {
                if (handler.actors(k) == o.account) expected[k] += uint256(o.amount) + o.fee;
            }
        }
        for (uint256 k; k < 5; k++) {
            assertEq(handler.refundsPaid(handler.actors(k)), expected[k], "refunds paid != refunded orders of account");
        }
    }
}

/// With random donations to the escrow: balance >= openTotal.
contract ReloadEscrowInvariant is ReloadEscrowInvariantBase {
    function _donations() internal pure override returns (bool) {
        return true;
    }
}

/// NoDonationHandler: donations off, so balance == openTotal exactly (spec 3.2 wording).
contract ReloadEscrowInvariantNoDonation is ReloadEscrowInvariantBase {
    function _donations() internal pure override returns (bool) {
        return false;
    }
}
