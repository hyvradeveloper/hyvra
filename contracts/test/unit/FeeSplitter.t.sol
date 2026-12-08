// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {FeeSplitter} from "../../src/FeeSplitter.sol";
import {PerksBucket} from "../../src/PerksBucket.sol";
import {RewardVault} from "../../src/RewardVault.sol";
import {ReloadEscrow} from "../../src/ReloadEscrow.sol";
import {IFeeSplitter} from "../../src/interfaces/IFeeSplitter.sol";
import {IPerksBucket} from "../../src/interfaces/IPerksBucket.sol";
import {IRewardVault} from "../../src/interfaces/IRewardVault.sol";
import {IReloadEscrow} from "../../src/interfaces/IReloadEscrow.sol";
import {MockUSDC} from "../../src/mocks/MockUSDC.sol";
import {MockERC20} from "../../src/mocks/MockERC20.sol";

/// @dev A contract with code, standing in for HYVRStaking (06) and the burner (06) as forward targets.
contract FeeSink {}

/// @dev Deploys the fee flow the way todo 08 will: the bucket first with the splitter's predicted address, then the
/// splitter, with a real RewardVault as the 80% recipient.
abstract contract FeeFlowBase is Test {
    MockUSDC internal usdc;
    PerksBucket internal bucket;
    FeeSplitter internal splitter;
    RewardVault internal vault;
    address internal stakingT;
    address internal burnT;

    address internal admin = makeAddr("adminSafe");
    address internal guardian = makeAddr("guardianSafe");
    address internal runner = makeAddr("runner");
    address internal treasury = makeAddr("treasury");
    address internal distributor = makeAddr("distributor");
    address internal swapExecutor = makeAddr("swapExecutor");
    address internal reserveBridge = makeAddr("reserveBridge");
    address internal stranger = makeAddr("stranger");

    uint256 internal constant DAY_CAP = 2_000e6;
    uint256 internal constant BRIDGE_CAP = 500e6;

    function setUp() public virtual {
        vm.warp(1_765_000_000);
        usdc = new MockUSDC();
        vault = new RewardVault(
            IERC20(address(usdc)), runner, guardian, distributor, swapExecutor, reserveBridge, DAY_CAP, BRIDGE_CAP
        );
        address predicted = vm.computeCreateAddress(address(this), vm.getNonce(address(this)) + 1);
        bucket = new PerksBucket(IERC20(address(usdc)), predicted, admin);
        splitter = new FeeSplitter(IERC20(address(usdc)), address(vault), treasury, bucket);
        assertEq(address(splitter), predicted);
        stakingT = address(new FeeSink());
        burnT = address(new FeeSink());
    }

    function _setTargets() internal {
        vm.startPrank(admin);
        bucket.setStakingTarget(stakingT);
        bucket.setBurnTarget(burnT);
        vm.stopPrank();
    }
}

contract FeeSplitterTest is FeeFlowBase {
    // ---------------------------------------------------------------- R1

    function test_SplitsSumTo10000() public view {
        assertEq(splitter.VAULT_BPS(), 8000);
        assertEq(splitter.TREASURY_BPS(), 1000);
        assertEq(splitter.PERKS_BPS(), 500);
        assertEq(splitter.BURN_BPS(), 500);
        assertEq(
            uint256(splitter.VAULT_BPS()) + splitter.TREASURY_BPS() + splitter.PERKS_BPS() + splitter.BURN_BPS(), 10_000
        );
    }

    function test_SplitExactShares() public {
        uint256 total = 1_234_567; // 1.234567 USDC: every share rounds
        usdc.mint(address(splitter), total);
        uint256 v = total * 8000 / 10_000;
        uint256 t = total * 1000 / 10_000;
        uint256 p = total * 500 / 10_000;
        uint256 b = total - v - t - p;
        vm.expectEmit(address(splitter));
        emit IFeeSplitter.Split(total, v, t, p, b);
        vm.expectEmit(address(bucket));
        emit IPerksBucket.Credited(p, b);
        assertEq(splitter.split(), total);
        assertEq(usdc.balanceOf(address(vault)), v);
        assertEq(usdc.balanceOf(treasury), t);
        assertEq(bucket.perksHeld(), p);
        assertEq(bucket.burnHeld(), b);
        assertEq(usdc.balanceOf(address(bucket)), p + b);
        assertEq(usdc.balanceOf(address(splitter)), 0);
        assertEq(b - p, total - v - t - 2 * p); // burn gets the dust
        assertLe(b - p, 2);
    }

    function testFuzz_SplitConserves(uint256 total) public {
        total = bound(total, 0, 1e15);
        usdc.mint(address(splitter), total);
        assertEq(splitter.split(), total);
        uint256 v = usdc.balanceOf(address(vault));
        uint256 t = usdc.balanceOf(treasury);
        uint256 p = bucket.perksHeld();
        uint256 b = bucket.burnHeld();
        assertEq(v + t + p + b, total, "sum != total");
        assertEq(v, total * 8000 / 10_000);
        assertEq(t, total * 1000 / 10_000);
        assertEq(p, total * 500 / 10_000);
        assertGe(b, p);
        assertEq(usdc.balanceOf(address(bucket)), p + b);
        assertEq(usdc.balanceOf(address(splitter)), 0);
    }

    // ---------------------------------------------------------------- R2

    function test_SplitZeroIsNoop() public {
        vm.recordLogs();
        assertEq(splitter.split(), 0);
        assertEq(vm.getRecordedLogs().length, 0, "zero split emitted");
        assertEq(bucket.perksHeld() + bucket.burnHeld(), 0);
    }

    // ---------------------------------------------------------------- R3

    function test_SplitByStranger() public {
        usdc.mint(address(splitter), 100e6);
        vm.prank(stranger);
        assertEq(splitter.split(), 100e6);
        assertEq(usdc.balanceOf(stranger), 0);
        assertEq(usdc.balanceOf(address(vault)), 80e6);
        assertEq(usdc.balanceOf(treasury), 10e6);
        assertEq(bucket.perksHeld(), 5e6);
        assertEq(bucket.burnHeld(), 5e6);
        // recipients are immutable and there is no setter: the views still name the deploy-time addresses
        assertEq(splitter.rewardVault(), address(vault));
        assertEq(splitter.treasury(), treasury);
        assertEq(splitter.perksBucket(), address(bucket));
        assertEq(splitter.usdc(), address(usdc));
        // a second split by anyone splits the new balance only
        usdc.mint(address(splitter), 10e6);
        vm.prank(makeAddr("another"));
        assertEq(splitter.split(), 10e6);
        assertEq(usdc.balanceOf(address(vault)), 88e6);
    }

    // ---------------------------------------------------------------- R10

    /// Every external selector of the three contracts, called with fuzzed arguments by admin, guardian, runner,
    /// splitter and a stranger. USDC only ever moves along defined paths: the fuzzed `to` address (not one of the
    /// fixed recipients) never gains USDC, and the fixed recipients' gains equal what the defined paths pay.
    function test_NoCallerChosenDestination(uint8 callerSeed, uint8 sel, address to, uint256 x, uint64 epoch) public {
        address[6] memory known = [address(vault), treasury, distributor, swapExecutor, reserveBridge, address(bucket)];
        for (uint256 i; i < known.length; i++) {
            vm.assume(to != known[i]);
        }
        vm.assume(to != address(splitter) && to != stakingT && to != burnT && to != address(usdc));
        _setTargets();
        usdc.mint(address(splitter), 1_000e6);
        splitter.split();
        usdc.mint(address(vault), 5_000e6);
        usdc.mint(address(splitter), 300e6);

        address[5] memory callers = [admin, guardian, runner, address(splitter), stranger];
        address caller = callerSeed % 6 == 5 ? to : callers[callerSeed % 5];
        uint256 supply = usdc.totalSupply();
        uint256 toBefore = usdc.balanceOf(to);
        uint256 callerBefore = usdc.balanceOf(caller);

        bytes memory data;
        address target;
        uint256 s = sel % 11;
        if (s == 0) {
            (target, data) = (address(splitter), abi.encodeCall(FeeSplitter.split, ()));
        } else if (s == 1) {
            (target, data) = (address(bucket), abi.encodeCall(PerksBucket.credit, (x % 1e15, x % 7e14)));
        } else if (s == 2) {
            (target, data) = (address(bucket), abi.encodeCall(PerksBucket.setStakingTarget, (to)));
        } else if (s == 3) {
            (target, data) = (address(bucket), abi.encodeCall(PerksBucket.setBurnTarget, (to)));
        } else if (s == 4) {
            (target, data) = (address(bucket), abi.encodeCall(PerksBucket.forwardPerks, ()));
        } else if (s == 5) {
            (target, data) = (address(bucket), abi.encodeCall(PerksBucket.forwardBurn, ()));
        } else if (s == 6) {
            (target, data) = (address(vault), abi.encodeCall(RewardVault.pause, ()));
        } else if (s == 7) {
            (target, data) = (address(vault), abi.encodeCall(RewardVault.unpause, ()));
        } else if (s == 8) {
            (target, data) =
            (
                address(vault),
                abi.encodeCall(RewardVault.draw, (IRewardVault.Route(x % 4), epoch, x % 3_000e6, bytes32(x)))
            );
        } else if (s == 9) {
            // raw calldata with `to` in every word: no hidden selector takes a destination
            (target, data) = (address(vault), abi.encodePacked(bytes4(uint32(x)), abi.encode(to, to, x)));
        } else {
            (target, data) = (address(bucket), abi.encodePacked(bytes4(uint32(x)), abi.encode(to, x)));
        }
        vm.prank(caller);
        (bool ok,) = target.call(data);
        ok; // reverts are fine; only balance movements matter

        assertEq(usdc.totalSupply(), supply);
        assertEq(usdc.balanceOf(to), toBefore, "a call-time address gained USDC");
        if (caller != address(splitter)) assertEq(usdc.balanceOf(caller), callerBefore, "caller gained USDC");
        assertEq(bucket.stakingTarget(), stakingT);
        assertEq(bucket.burnTarget(), burnT);
        assertGe(usdc.balanceOf(address(bucket)), bucket.perksHeld() + bucket.burnHeld());
    }

    // ---------------------------------------------------------------- R11

    // One test per case (BACKLOG 30): after the first expected constructor revert the test ended as a pass, so the
    // later cases in the old single test never ran.
    function test_ConstructorsRejectBadConfig_PerksBucketZeroToken() public {
        address a = makeAddr("a");
        vm.expectRevert(IPerksBucket.ZeroAddress.selector);
        new PerksBucket(IERC20(address(0)), a, a);
    }

    function test_ConstructorsRejectBadConfig_PerksBucketZeroSplitter() public {
        IERC20 u = IERC20(address(usdc));
        address a = makeAddr("a");
        vm.expectRevert(IPerksBucket.ZeroAddress.selector);
        new PerksBucket(u, address(0), a);
    }

    function test_ConstructorsRejectBadConfig_PerksBucketZeroAdmin() public {
        IERC20 u = IERC20(address(usdc));
        address a = makeAddr("a");
        vm.expectRevert(IPerksBucket.ZeroAddress.selector);
        new PerksBucket(u, a, address(0));
    }

    function test_ConstructorsRejectBadConfig_PerksBucketBadDecimals() public {
        IERC20 u18 = IERC20(address(new MockERC20("Bad", "BAD", 18)));
        address a = makeAddr("a");
        vm.expectRevert(IPerksBucket.BadDecimals.selector);
        new PerksBucket(u18, a, a);
    }

    function test_ConstructorsRejectBadConfig_SplitterZeroToken() public {
        address a = makeAddr("a");
        vm.expectRevert(IFeeSplitter.ZeroAddress.selector);
        new FeeSplitter(IERC20(address(0)), a, a, bucket);
    }

    function test_ConstructorsRejectBadConfig_SplitterZeroFirst() public {
        IERC20 u = IERC20(address(usdc));
        address a = makeAddr("a");
        vm.expectRevert(IFeeSplitter.ZeroAddress.selector);
        new FeeSplitter(u, address(0), a, bucket);
    }

    function test_ConstructorsRejectBadConfig_SplitterZeroSecond() public {
        IERC20 u = IERC20(address(usdc));
        address a = makeAddr("a");
        vm.expectRevert(IFeeSplitter.ZeroAddress.selector);
        new FeeSplitter(u, a, address(0), bucket);
    }

    function test_ConstructorsRejectBadConfig_SplitterZeroBucket() public {
        IERC20 u = IERC20(address(usdc));
        address a = makeAddr("a");
        vm.expectRevert(IFeeSplitter.ZeroAddress.selector);
        new FeeSplitter(u, a, a, IPerksBucket(address(0)));
    }

    function test_ConstructorsRejectBadConfig_SplitterBadDecimals() public {
        IERC20 u18 = IERC20(address(new MockERC20("Bad", "BAD", 18)));
        address a = makeAddr("a");
        vm.expectRevert(IFeeSplitter.BadDecimals.selector);
        new FeeSplitter(u18, a, a, bucket);
    }

    function test_ConstructorsRejectBadConfig_SplitterBucketNamesOtherSplitter() public {
        IERC20 u = IERC20(address(usdc));
        address a = makeAddr("a");
        // the bucket names a different splitter
        vm.expectRevert(IFeeSplitter.BadWiring.selector);
        new FeeSplitter(u, a, a, bucket);
    }

    function test_ConstructorsRejectBadConfig_SplitterBucketOtherToken() public {
        IERC20 u = IERC20(address(usdc));
        address a = makeAddr("a");
        // the bucket holds a different token
        address next = vm.computeCreateAddress(address(this), vm.getNonce(address(this)) + 2);
        MockUSDC other = new MockUSDC();
        PerksBucket wrongToken = new PerksBucket(IERC20(address(other)), next, a);
        vm.expectRevert(IFeeSplitter.BadWiring.selector);
        new FeeSplitter(u, a, a, wrongToken);
    }

    function test_ConstructorsRejectBadConfig_VaultZeroToken() public {
        _vaultWithZero(0);
    }

    function test_ConstructorsRejectBadConfig_VaultZeroRunner() public {
        _vaultWithZero(1);
    }

    function test_ConstructorsRejectBadConfig_VaultZeroGuardian() public {
        _vaultWithZero(2);
    }

    function test_ConstructorsRejectBadConfig_VaultZeroDistributor() public {
        _vaultWithZero(3);
    }

    function test_ConstructorsRejectBadConfig_VaultZeroSwapExecutor() public {
        _vaultWithZero(4);
    }

    function test_ConstructorsRejectBadConfig_VaultZeroReserveBridge() public {
        _vaultWithZero(5);
    }

    function test_ConstructorsRejectBadConfig_VaultBadDecimals() public {
        IERC20 u18 = IERC20(address(new MockERC20("Bad", "BAD", 18)));
        vm.expectRevert(IRewardVault.BadDecimals.selector);
        new RewardVault(u18, runner, guardian, distributor, swapExecutor, reserveBridge, DAY_CAP, BRIDGE_CAP);
    }

    function test_ConstructorsRejectBadConfig_VaultZeroCaps() public {
        IERC20 u = IERC20(address(usdc));
        vm.expectRevert(IRewardVault.BadConfig.selector);
        new RewardVault(u, runner, guardian, distributor, swapExecutor, reserveBridge, 0, 0);
    }

    function test_ConstructorsRejectBadConfig_VaultBridgeOverDayCap() public {
        IERC20 u = IERC20(address(usdc));
        vm.expectRevert(IRewardVault.BadConfig.selector);
        new RewardVault(u, runner, guardian, distributor, swapExecutor, reserveBridge, DAY_CAP, DAY_CAP + 1);
    }

    function test_ConstructorsRejectBadConfig_VaultDayCapOver128Bits() public {
        IERC20 u = IERC20(address(usdc));
        vm.expectRevert(IRewardVault.BadConfig.selector);
        new RewardVault(
            u, runner, guardian, distributor, swapExecutor, reserveBridge, uint256(type(uint128).max) + 1, 0
        );
    }

    function test_ConstructorsRejectBadConfig_VaultZeroBridgeCapAllowed() public {
        IERC20 u = IERC20(address(usdc));
        // a zero bridge sub-cap is allowed (it turns the HypercoreUsdc route off)
        new RewardVault(u, runner, guardian, distributor, swapExecutor, reserveBridge, DAY_CAP, 0);
    }

    function _vaultWithZero(uint256 i) internal {
        address[6] memory c = [address(usdc), runner, guardian, distributor, swapExecutor, reserveBridge];
        c[i] = address(0);
        vm.expectRevert(IRewardVault.ZeroAddress.selector);
        new RewardVault(IERC20(c[0]), c[1], c[2], c[3], c[4], c[5], DAY_CAP, BRIDGE_CAP);
    }

    // ---------------------------------------------------------------- R12

    /// A real ReloadEscrow fill sends its fee here; `split()` then ends it 80/10/5/5.
    function test_EscrowFillFeedsSplit() public {
        address filler = makeAddr("filler");
        address settlement = makeAddr("settlement");
        address alice = makeAddr("alice");
        ReloadEscrow escrow = new ReloadEscrow(
            IERC20(address(usdc)),
            filler,
            guardian,
            settlement,
            address(splitter),
            100, // 1% fee
            15 minutes,
            IReloadEscrow.Limits(1e6, 500e6, 500e6, 2_000e6)
        );
        bytes32 card = keccak256("card-alice");
        vm.prank(filler);
        escrow.bindCard(card, alice);
        usdc.mint(alice, 1_000e6);
        vm.prank(alice);
        usdc.approve(address(escrow), type(uint256).max);

        vm.prank(alice);
        uint256 id = escrow.open(card, 200e6, keccak256("order-1"));
        (uint256 fee,) = escrow.quote(200e6);
        assertEq(fee, 2e6);
        vm.prank(filler);
        escrow.fill(id, keccak256("provider-ref"));
        assertEq(usdc.balanceOf(settlement), 200e6);
        assertEq(usdc.balanceOf(address(splitter)), fee);

        assertEq(splitter.split(), fee);
        assertEq(usdc.balanceOf(address(vault)), 1_600_000); // 80%
        assertEq(usdc.balanceOf(treasury), 200_000); // 10%
        assertEq(bucket.perksHeld(), 100_000); // 5%
        assertEq(bucket.burnHeld(), 100_000); // 5%
        assertEq(usdc.balanceOf(address(splitter)), 0);

        _setTargets();
        bucket.forwardPerks();
        vm.prank(admin); // the burn slice is forwarded by the admin Safe only (L-7)
        bucket.forwardBurn();
        assertEq(usdc.balanceOf(stakingT), 100_000);
        assertEq(usdc.balanceOf(burnT), 100_000);
    }
}
