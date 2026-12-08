// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {HYVRStaking} from "../../src/HYVRStaking.sol";
import {MockERC20FeeOnTransfer} from "../../src/mocks/MockERC20FeeOnTransfer.sol";
import {MockUSDC} from "../../src/mocks/MockUSDC.sol";

contract StakingVaultStub {}

/// @dev 5 accounts; stake, beginUnstake, completeUnstake, warp, HYVR and USDC donations, perks release. The staked
/// token taxes 1% of every transfer, so credits must be the received delta.
contract HYVRStakingHandler is Test {
    HYVRStaking public immutable s;
    MockERC20FeeOnTransfer public immutable hyvr;
    MockUSDC public immutable usdc;
    address[5] internal actors;

    uint256 public ghostExitFailures;
    uint256 public ghostExits;
    uint256 public ghostStakes;

    constructor(HYVRStaking s_, MockERC20FeeOnTransfer hyvr_, MockUSDC usdc_) {
        s = s_;
        hyvr = hyvr_;
        usdc = usdc_;
        for (uint256 i; i < 5; i++) {
            actors[i] = address(uint160(0xA11CE0 + i));
        }
    }

    function actor(uint256 i) external view returns (address) {
        return actors[i];
    }

    function stake(uint256 seed, uint256 amount) external {
        address a = actors[seed % 5];
        amount = bound(amount, 1, 100_000e18);
        hyvr.mint(a, amount);
        vm.startPrank(a);
        hyvr.approve(address(s), amount);
        s.stake(amount);
        vm.stopPrank();
        ghostStakes++;
    }

    function beginUnstake(uint256 seed, uint256 amount) external {
        address a = actors[seed % 5];
        (uint256 active,,) = s.stakeOf(a);
        if (active == 0) return;
        amount = bound(amount, 1, active);
        vm.prank(a);
        s.beginUnstake(amount);
    }

    function completeUnstake(uint256 seed) external {
        _tryExit(actors[seed % 5]);
    }

    /// Every account whose pending has unlocked tries to leave; any failure is recorded.
    function exitAll() external {
        for (uint256 i; i < 5; i++) {
            _tryExit(actors[i]);
        }
    }

    function _tryExit(address a) internal {
        (, uint256 pending, uint64 unlockAt) = s.stakeOf(a);
        if (pending == 0 || block.timestamp < unlockAt) return;
        uint256 before = hyvr.balanceOf(address(s));
        vm.prank(a);
        try s.completeUnstake() {
            ghostExits++;
            if (before - hyvr.balanceOf(address(s)) != pending) ghostExitFailures++;
        } catch {
            ghostExitFailures++;
        }
    }

    function warp(uint256 dt) external {
        vm.warp(block.timestamp + bound(dt, 1, 2 hours));
    }

    function donateHyvr(uint256 amount) external {
        hyvr.mint(address(s), bound(amount, 1, 10_000e18));
    }

    function donateUsdc(uint256 amount) external {
        usdc.mint(address(s), bound(amount, 1, 1_000e6));
    }

    function releasePerks() external {
        s.releasePerksToVault();
    }
}

contract HYVRStakingInvariant is Test {
    HYVRStaking internal staking;
    MockERC20FeeOnTransfer internal hyvr;
    MockUSDC internal usdc;
    HYVRStakingHandler internal handler;

    uint256 internal constant T1 = 1_000e18;
    uint256 internal constant T2 = 10_000e18;
    uint256 internal constant T3 = 50_000e18;

    function setUp() public {
        vm.warp(1_765_000_000);
        hyvr = new MockERC20FeeOnTransfer("Hyvra", "HYVR", 18);
        usdc = new MockUSDC();
        staking = new HYVRStaking(
            IERC20(address(hyvr)), IERC20(address(usdc)), address(new StakingVaultStub()), 1 hours, T1, T2, T3
        );
        handler = new HYVRStakingHandler(staking, hyvr, usdc);
        targetContract(address(handler));
        bytes4[] memory sel = new bytes4[](8);
        sel[0] = HYVRStakingHandler.stake.selector;
        sel[1] = HYVRStakingHandler.beginUnstake.selector;
        sel[2] = HYVRStakingHandler.completeUnstake.selector;
        sel[3] = HYVRStakingHandler.exitAll.selector;
        sel[4] = HYVRStakingHandler.warp.selector;
        sel[5] = HYVRStakingHandler.donateHyvr.selector;
        sel[6] = HYVRStakingHandler.donateUsdc.selector;
        sel[7] = HYVRStakingHandler.releasePerks.selector;
        targetSelector(FuzzSelector({addr: address(handler), selectors: sel}));
    }

    function invariant_TokenBalanceCoversStakes() public view {
        assertGe(hyvr.balanceOf(address(staking)), staking.totalActive() + staking.totalPending());
    }

    function invariant_TotalsMatchAccounts() public view {
        uint256 a;
        uint256 p;
        for (uint256 i; i < 5; i++) {
            (uint256 active, uint256 pending,) = staking.stakeOf(handler.actor(i));
            a += active;
            p += pending;
        }
        assertEq(staking.totalActive(), a);
        assertEq(staking.totalPending(), p);
    }

    function invariant_TierMatchesThresholds() public view {
        for (uint256 i; i < 5; i++) {
            address who = handler.actor(i);
            (uint256 active,,) = staking.stakeOf(who);
            uint8 want = active >= T3 ? 3 : active >= T2 ? 2 : active >= T1 ? 1 : 0;
            assertEq(staking.tierOf(who), want);
        }
    }

    function invariant_UserCanAlwaysExit() public view {
        assertEq(handler.ghostExitFailures(), 0);
    }
}
