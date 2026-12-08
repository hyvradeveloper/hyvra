// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {HYVRStaking} from "../../src/HYVRStaking.sol";
import {HyvrBurner} from "../../src/HyvrBurner.sol";
import {IHYVRStaking} from "../../src/interfaces/IHYVRStaking.sol";
import {IHyvrBurner} from "../../src/interfaces/IHyvrBurner.sol";
import {MockERC20} from "../../src/mocks/MockERC20.sol";
import {MockERC20FeeOnTransfer} from "../../src/mocks/MockERC20FeeOnTransfer.sol";
import {MockUSDC} from "../../src/mocks/MockUSDC.sol";
import {MockKyberRouter} from "../mocks/MockKyberRouter.sol";
import {FeeFlowBase} from "./FeeSplitter.t.sol";

contract VaultStub {}

abstract contract StakingBase is Test {
    MockERC20 internal hyvr;
    MockUSDC internal usdc;
    HYVRStaking internal staking;
    address internal vault;

    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");
    address internal stranger = makeAddr("stranger");

    uint64 internal constant DELAY = 1 hours;
    uint256 internal constant T1 = 1_000e18;
    uint256 internal constant T2 = 10_000e18;
    uint256 internal constant T3 = 50_000e18;

    function setUp() public virtual {
        vm.warp(1_765_000_000);
        hyvr = new MockERC20("Hyvra", "HYVR", 18);
        usdc = new MockUSDC();
        vault = address(new VaultStub());
        staking = new HYVRStaking(IERC20(address(hyvr)), IERC20(address(usdc)), vault, DELAY, T1, T2, T3);
    }

    function _stake(address who, uint256 amount) internal {
        hyvr.mint(who, amount);
        vm.startPrank(who);
        hyvr.approve(address(staking), amount);
        staking.stake(amount);
        vm.stopPrank();
    }

    function _active(address who) internal view returns (uint256 a) {
        (a,,) = staking.stakeOf(who);
    }

    function _expectedTier(uint256 a) internal pure returns (uint8) {
        if (a >= T3) return 3;
        if (a >= T2) return 2;
        if (a >= T1) return 1;
        return 0;
    }
}

contract HYVRStakingTest is StakingBase {
    // ---------------------------------------------------------------- R1

    function test_ReadsDecimals() public {
        uint8[3] memory ds = [6, 9, 18];
        for (uint256 i; i < 3; i++) {
            MockERC20 t = new MockERC20("T", "T", ds[i]);
            uint256 unit = 10 ** ds[i];
            HYVRStaking s =
                new HYVRStaking(IERC20(address(t)), IERC20(address(usdc)), vault, DELAY, unit, 10 * unit, 50 * unit);
            assertEq(s.tokenDecimals(), ds[i]);
            assertEq(s.token(), address(t));
            assertEq(s.usdc(), address(usdc));
            assertEq(s.rewardVault(), vault);
            assertEq(s.unstakeDelay(), DELAY);
            (uint256 a, uint256 b, uint256 c) = s.thresholds();
            assertEq(a, unit);
            assertEq(b, 10 * unit);
            assertEq(c, 50 * unit);
        }
    }

    /// Fuzz over decimals: thresholds scaled by the deploy script from the token's own decimals give the same tiers.
    function testFuzz_TierScalesWithDecimals(uint8 d, uint256 whole) public {
        d = uint8(bound(d, 0, 30));
        whole = bound(whole, 0, 100);
        MockERC20 t = new MockERC20("T", "T", d);
        uint256 unit = 10 ** d;
        HYVRStaking s =
            new HYVRStaking(IERC20(address(t)), IERC20(address(usdc)), vault, DELAY, unit, 10 * unit, 50 * unit);
        assertEq(s.tokenDecimals(), d);
        uint256 amount = whole * unit;
        if (amount != 0) {
            t.mint(alice, amount);
            vm.startPrank(alice);
            t.approve(address(s), amount);
            s.stake(amount);
            vm.stopPrank();
        }
        uint8 want = whole >= 50 ? 3 : whole >= 10 ? 2 : whole >= 1 ? 1 : 0;
        assertEq(s.tierOf(alice), want);
    }

    function test_ConstructorRejectsBadThresholds() public {
        uint256[3][6] memory bad = [
            [uint256(0), 1, 2],
            [uint256(2), 2, 3],
            [uint256(1), 3, 3],
            [uint256(3), 2, 4],
            [uint256(1), 2, 1],
            [uint256(0), 0, 0]
        ];
        for (uint256 i; i < bad.length; i++) {
            vm.expectRevert(IHYVRStaking.BadThresholds.selector);
            new HYVRStaking(IERC20(address(hyvr)), IERC20(address(usdc)), vault, DELAY, bad[i][0], bad[i][1], bad[i][2]);
        }
        // smallest valid set
        new HYVRStaking(IERC20(address(hyvr)), IERC20(address(usdc)), vault, DELAY, 1, 2, 3);
    }

    function test_ConstructorRejectsBadAddresses_Case01() public {
        IERC20 u = IERC20(address(usdc));
        vm.expectRevert(IHYVRStaking.ZeroAddress.selector);
        new HYVRStaking(IERC20(address(0)), u, vault, DELAY, T1, T2, T3);
    }

    function test_ConstructorRejectsBadAddresses_Case02() public {
        IERC20 h = IERC20(address(hyvr));
        vm.expectRevert(IHYVRStaking.ZeroAddress.selector);
        new HYVRStaking(h, IERC20(address(0)), vault, DELAY, T1, T2, T3);
    }

    function test_ConstructorRejectsBadAddresses_Case03() public {
        IERC20 h = IERC20(address(hyvr));
        IERC20 u = IERC20(address(usdc));
        vm.expectRevert(IHYVRStaking.ZeroAddress.selector);
        new HYVRStaking(h, u, address(0), DELAY, T1, T2, T3);
    }

    function test_ConstructorRejectsBadAddresses_Case04() public {
        IERC20 u = IERC20(address(usdc));
        vm.expectRevert(IHYVRStaking.NoCode.selector);
        new HYVRStaking(IERC20(stranger), u, vault, DELAY, T1, T2, T3);
    }

    function test_ConstructorRejectsBadAddresses_Case05() public {
        IERC20 h = IERC20(address(hyvr));
        vm.expectRevert(IHYVRStaking.NoCode.selector);
        new HYVRStaking(h, IERC20(stranger), vault, DELAY, T1, T2, T3);
    }

    function test_ConstructorRejectsBadAddresses_Case06() public {
        IERC20 h = IERC20(address(hyvr));
        IERC20 u = IERC20(address(usdc));
        vm.expectRevert(IHYVRStaking.NoCode.selector);
        new HYVRStaking(h, u, stranger, DELAY, T1, T2, T3);
    }

    function test_ConstructorRejectsBadAddresses_Case07() public {
        IERC20 u = IERC20(address(usdc));
        vm.expectRevert(IHYVRStaking.SameToken.selector);
        new HYVRStaking(u, u, vault, DELAY, T1, T2, T3);
    }

    /// Audit rescore-1 I-4: unstakeDelay is bounded to [0, 7 days]; both edges deploy, 7 days + 1 s reverts.
    function test_I4_UnstakeDelayBounded_Case01() public {
        IERC20 h = IERC20(address(hyvr));
        IERC20 u = IERC20(address(usdc));
        vm.expectRevert(IHYVRStaking.BadConfig.selector);
        new HYVRStaking(h, u, vault, 7 days + 1, T1, T2, T3);
    }

    function test_I4_UnstakeDelayBounded_Case02() public {
        IERC20 h = IERC20(address(hyvr));
        IERC20 u = IERC20(address(usdc));
        vm.expectRevert(IHYVRStaking.BadConfig.selector);
        new HYVRStaking(h, u, vault, type(uint64).max, T1, T2, T3);
    }

    function test_I4_UnstakeDelayBounded_Deploys() public {
        IERC20 h = IERC20(address(hyvr));
        IERC20 u = IERC20(address(usdc));
        HYVRStaking s0 = new HYVRStaking(h, u, vault, 0, T1, T2, T3);
        HYVRStaking s7 = new HYVRStaking(h, u, vault, 7 days, T1, T2, T3);
        assertEq(s0.unstakeDelay(), 0);
        assertEq(s7.unstakeDelay(), 7 days);
        assertEq(s7.MAX_UNSTAKE_DELAY(), 7 days);
    }

    // ---------------------------------------------------------------- R2

    function test_TierBoundaries() public {
        assertEq(staking.tierOf(alice), 0);
        _stake(alice, T1 - 1);
        assertEq(staking.tierOf(alice), 0);
        _stake(alice, 1); // exactly t1
        assertEq(staking.tierOf(alice), 1);
        _stake(alice, T2 - T1 - 1);
        assertEq(staking.tierOf(alice), 1);
        _stake(alice, 1); // exactly t2
        assertEq(staking.tierOf(alice), 2);
        _stake(alice, T3 - T2 - 1);
        assertEq(staking.tierOf(alice), 2);
        _stake(alice, 1); // exactly t3
        assertEq(staking.tierOf(alice), 3);
        _stake(alice, 1_000_000_000e18);
        assertEq(staking.tierOf(alice), 3);
        assertEq(staking.tierOf(bob), 0, "tiers are per account");
    }

    function testFuzz_TierMonotonic(uint256 a, uint256 b) public {
        a = bound(a, 1, 200_000e18);
        b = bound(b, a, 200_000e18);
        _stake(alice, a);
        _stake(bob, b);
        assertLe(staking.tierOf(alice), staking.tierOf(bob));
        assertEq(staking.tierOf(alice), _expectedTier(a));
        assertEq(staking.tierOf(bob), _expectedTier(b));
    }

    function test_PendingDoesNotCount() public {
        _stake(alice, T3);
        assertEq(staking.tierOf(alice), 3);
        vm.prank(alice);
        staking.beginUnstake(1);
        assertEq(staking.tierOf(alice), 2, "T3 - 1 active is tier 2 although T3 is still held");
        vm.prank(alice);
        staking.beginUnstake(T3 - 1);
        (uint256 active, uint256 pending,) = staking.stakeOf(alice);
        assertEq(active, 0);
        assertEq(pending, T3);
        assertEq(staking.tierOf(alice), 0);
    }

    // ---------------------------------------------------------------- R3

    function test_StakeFeeOnTransferCreditsReceived() public {
        MockERC20FeeOnTransfer fot = new MockERC20FeeOnTransfer("Hyvra", "HYVR", 18);
        HYVRStaking s = new HYVRStaking(IERC20(address(fot)), IERC20(address(usdc)), vault, DELAY, T1, T2, T3);
        fot.mint(alice, 1_000e18);
        vm.startPrank(alice);
        fot.approve(address(s), 1_000e18);
        vm.expectEmit(address(s));
        emit IHYVRStaking.Staked(alice, 990e18);
        s.stake(1_000e18);
        vm.stopPrank();
        (uint256 active,,) = s.stakeOf(alice);
        assertEq(active, 990e18);
        assertEq(s.totalActive(), 990e18);
        assertEq(fot.balanceOf(address(s)), 990e18);
        assertEq(s.tierOf(alice), 0, "990 received is below t1 = 1,000 although 1,000 was sent");

        // the exit pays the recorded amount; the token taxes it on the way out
        vm.prank(alice);
        s.beginUnstake(990e18);
        vm.warp(block.timestamp + DELAY);
        vm.prank(alice);
        s.completeUnstake();
        assertEq(fot.balanceOf(alice), 980.1e18);
        assertEq(fot.balanceOf(address(s)), 0);
        assertEq(s.totalPending(), 0);
    }

    function test_StakeZeroReverts() public {
        vm.prank(alice);
        vm.expectRevert(IHYVRStaking.ZeroAmount.selector);
        staking.stake(0);
    }

    function test_StakeCreditsCallerAndTotals() public {
        hyvr.mint(alice, 5e18);
        vm.startPrank(alice);
        hyvr.approve(address(staking), 5e18);
        vm.expectEmit(address(staking));
        emit IHYVRStaking.Staked(alice, 5e18);
        staking.stake(5e18);
        vm.stopPrank();
        assertEq(_active(alice), 5e18);
        assertEq(staking.totalActive(), 5e18);
        assertEq(hyvr.balanceOf(address(staking)), 5e18);
    }

    // ---------------------------------------------------------------- R4

    function test_BeginUnstake() public {
        _stake(alice, 100e18);
        uint64 expected = uint64(block.timestamp) + DELAY;
        vm.prank(alice);
        vm.expectEmit(address(staking));
        emit IHYVRStaking.UnstakeStarted(alice, 40e18, expected);
        staking.beginUnstake(40e18);
        (uint256 active, uint256 pending, uint64 unlockAt) = staking.stakeOf(alice);
        assertEq(active, 60e18);
        assertEq(pending, 40e18);
        assertEq(unlockAt, expected);
        assertEq(staking.totalActive(), 60e18);
        assertEq(staking.totalPending(), 40e18);
        assertEq(hyvr.balanceOf(address(staking)), 100e18, "nothing leaves on beginUnstake");
    }

    function test_BeginUnstakeOverActiveReverts() public {
        _stake(alice, 100e18);
        vm.startPrank(alice);
        vm.expectRevert(IHYVRStaking.InsufficientStake.selector);
        staking.beginUnstake(100e18 + 1);
        vm.expectRevert(IHYVRStaking.ZeroAmount.selector);
        staking.beginUnstake(0);
        staking.beginUnstake(100e18);
        vm.expectRevert(IHYVRStaking.InsufficientStake.selector);
        staking.beginUnstake(1); // pending is not active
        vm.stopPrank();
        vm.prank(bob);
        vm.expectRevert(IHYVRStaking.InsufficientStake.selector);
        staking.beginUnstake(1);
    }

    function test_BeginUnstakeResetsUnlock() public {
        _stake(alice, 100e18);
        vm.prank(alice);
        staking.beginUnstake(10e18);
        uint256 first = block.timestamp + DELAY;
        vm.warp(block.timestamp + 30 minutes);
        vm.prank(alice);
        staking.beginUnstake(5e18);
        (, uint256 pending, uint64 unlockAt) = staking.stakeOf(alice);
        assertEq(pending, 15e18);
        assertEq(unlockAt, block.timestamp + DELAY);
        vm.warp(first);
        vm.prank(alice);
        vm.expectRevert(IHYVRStaking.StillLocked.selector);
        staking.completeUnstake();
        vm.warp(unlockAt);
        vm.prank(alice);
        staking.completeUnstake();
        assertEq(hyvr.balanceOf(alice), 15e18);
    }

    // ---------------------------------------------------------------- R5

    function test_CompleteBeforeUnlockReverts() public {
        vm.prank(alice);
        vm.expectRevert(IHYVRStaking.NothingPending.selector);
        staking.completeUnstake();
        _stake(alice, 100e18);
        vm.prank(alice);
        staking.beginUnstake(100e18);
        vm.warp(block.timestamp + DELAY - 1);
        vm.prank(alice);
        vm.expectRevert(IHYVRStaking.StillLocked.selector);
        staking.completeUnstake();
    }

    function test_CompletePaysPending() public {
        _stake(alice, 100e18);
        _stake(bob, 7e18);
        vm.prank(alice);
        staking.beginUnstake(30e18);
        vm.warp(block.timestamp + DELAY);
        vm.prank(alice);
        vm.expectEmit(address(staking));
        emit IHYVRStaking.Unstaked(alice, 30e18);
        staking.completeUnstake();
        assertEq(hyvr.balanceOf(alice), 30e18);
        (uint256 active, uint256 pending, uint64 unlockAt) = staking.stakeOf(alice);
        assertEq(active, 70e18);
        assertEq(pending, 0);
        assertEq(unlockAt, 0);
        assertEq(staking.totalPending(), 0);
        assertEq(staking.totalActive(), 77e18);
        assertEq(hyvr.balanceOf(address(staking)), 77e18);
        vm.prank(alice);
        vm.expectRevert(IHYVRStaking.NothingPending.selector);
        staking.completeUnstake();
    }

    // ---------------------------------------------------------------- R6

    function test_ReleasePerksMovesAllUsdc() public {
        assertEq(staking.releasePerksToVault(), 0, "nothing held returns 0");
        usdc.mint(address(staking), 7_123_456);
        vm.prank(stranger);
        vm.expectEmit(address(staking));
        emit IHYVRStaking.PerksFunded(7_123_456);
        assertEq(staking.releasePerksToVault(), 7_123_456);
        assertEq(usdc.balanceOf(vault), 7_123_456);
        assertEq(usdc.balanceOf(address(staking)), 0);
    }

    function test_ReleasePerksNeverMovesHyvr() public {
        _stake(alice, 500e18);
        hyvr.mint(address(staking), 3e18); // donation
        usdc.mint(address(staking), 10e6);
        staking.releasePerksToVault();
        assertEq(hyvr.balanceOf(address(staking)), 503e18);
        assertEq(hyvr.balanceOf(vault), 0);
        assertEq(_active(alice), 500e18);
    }

    // ---------------------------------------------------------------- R7

    /// Every state-changing selector, called by a fuzzed stranger with fuzzed amounts and times, leaves the victim's
    /// stake untouched, and the victim can still withdraw exactly what it put in.
    function testFuzz_NoPathToOthersStake(address who, uint256 amount, uint256 dt, uint8 order) public {
        vm.assume(who != alice && who != address(0) && who != address(staking));
        amount = bound(amount, 0, 1e30);
        dt = bound(dt, 0, 3 hours);
        _stake(alice, 100e18);
        vm.prank(alice);
        staking.beginUnstake(40e18);
        (uint256 a0, uint256 p0, uint64 u0) = staking.stakeOf(alice);

        hyvr.mint(who, amount);
        usdc.mint(address(staking), amount % 1e12);
        vm.prank(who);
        hyvr.approve(address(staking), type(uint256).max);

        bytes[5] memory calls = [
            abi.encodeCall(IHYVRStaking.stake, (amount)),
            abi.encodeCall(IHYVRStaking.beginUnstake, (amount)),
            abi.encodeCall(IHYVRStaking.completeUnstake, ()),
            abi.encodeCall(IHYVRStaking.releasePerksToVault, ()),
            abi.encodeCall(IHYVRStaking.beginUnstake, (amount / 2))
        ];
        for (uint256 i; i < 5; i++) {
            uint256 k = (i + order) % 5;
            vm.prank(who);
            (bool ok,) = address(staking).call(calls[k]);
            ok; // reverts are fine; only the effect on alice matters
            if (k == 2) vm.warp(block.timestamp + dt);
        }
        vm.warp(block.timestamp + DELAY);
        vm.prank(who);
        (bool ok2,) = address(staking).call(abi.encodeCall(IHYVRStaking.completeUnstake, ()));
        ok2;

        (uint256 a1, uint256 p1, uint64 u1) = staking.stakeOf(alice);
        assertEq(a1, a0);
        assertEq(p1, p0);
        assertEq(u1, u0);
        assertGe(hyvr.balanceOf(address(staking)), staking.totalActive() + staking.totalPending());

        vm.startPrank(alice);
        staking.completeUnstake();
        staking.beginUnstake(60e18);
        vm.warp(block.timestamp + DELAY);
        staking.completeUnstake();
        vm.stopPrank();
        assertEq(hyvr.balanceOf(alice), 100e18);
    }

    function test_NoPathToOthersStake() public {
        testFuzz_NoPathToOthersStake(stranger, 1_000e18, 1 hours, 0);
    }
}

/// R10: end to end with todo 03's fee flow and both phase-2 contracts as PerksBucket targets.
contract PhaseTwoFeeFlowTest is FeeFlowBase {
    function test_PhaseTwoFeeFlow() public {
        MockERC20 hyvr = new MockERC20("Hyvra", "HYVR", 18);
        MockKyberRouter router = new MockKyberRouter();
        address keeper = makeAddr("burnKeeper");
        address alice = makeAddr("alice");
        HYVRStaking staking =
            new HYVRStaking(IERC20(address(hyvr)), IERC20(address(usdc)), address(vault), 1 hours, 1e18, 10e18, 50e18);
        HyvrBurner burner = new HyvrBurner(IERC20(address(hyvr)), IERC20(address(usdc)), address(router), keeper, 100e6);

        hyvr.mint(alice, 20e18);
        vm.startPrank(alice);
        hyvr.approve(address(staking), 20e18);
        staking.stake(20e18);
        vm.stopPrank();
        assertEq(staking.tierOf(alice), 2);

        usdc.mint(address(splitter), 1_000e6);
        splitter.split();
        assertEq(usdc.balanceOf(address(vault)), 800e6);
        assertEq(bucket.perksHeld(), 50e6);
        assertEq(bucket.burnHeld(), 50e6);

        vm.startPrank(admin);
        bucket.setStakingTarget(address(staking));
        bucket.setBurnTarget(address(burner));
        vm.stopPrank();

        assertEq(bucket.forwardPerks(), 50e6);
        assertEq(usdc.balanceOf(address(staking)), 50e6);
        assertEq(staking.releasePerksToVault(), 50e6);
        assertEq(usdc.balanceOf(address(vault)), 850e6);
        assertEq(usdc.balanceOf(address(staking)), 0);

        vm.prank(admin); // the burn slice is forwarded by the admin Safe only (L-7)
        assertEq(bucket.forwardBurn(), 50e6);
        assertEq(usdc.balanceOf(address(burner)), 50e6);
        router.setPayOut(2_900e18);
        bytes memory route = abi.encodeCall(MockKyberRouter.swap, (address(usdc), address(hyvr), 50e6));
        vm.prank(keeper);
        vm.expectEmit(address(burner));
        emit IHyvrBurner.Burned(50e6, 2_900e18, bytes32("q1"));
        burner.burn(50e6, route, 2_850e18, bytes32("q1"));
        assertEq(hyvr.balanceOf(burner.DEAD()), 2_900e18);
        assertEq(hyvr.balanceOf(address(burner)), 0);
        assertEq(usdc.balanceOf(address(burner)), 0);
        assertEq(usdc.balanceOf(address(router)), 50e6);
        assertEq(usdc.allowance(address(burner), address(router)), 0);

        // stakers never received USDC; their HYVR is untouched
        assertEq(usdc.balanceOf(alice), 0);
        assertEq(hyvr.balanceOf(address(staking)), 20e18);
        assertEq(bucket.perksHeld() + bucket.burnHeld(), 0);
    }
}
