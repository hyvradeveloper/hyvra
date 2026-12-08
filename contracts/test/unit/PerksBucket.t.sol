// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IPerksBucket} from "../../src/interfaces/IPerksBucket.sol";
import {FeeFlowBase} from "./FeeSplitter.t.sol";

contract PerksBucketTest is FeeFlowBase {
    function _fill(uint256 total) internal {
        usdc.mint(address(splitter), total);
        splitter.split();
    }

    // ---------------------------------------------------------------- R4

    function test_CreditOnlySplitter() public {
        usdc.mint(address(bucket), 10e6);
        address[4] memory notSplitter = [admin, guardian, runner, stranger];
        for (uint256 i; i < 4; i++) {
            vm.prank(notSplitter[i]);
            vm.expectRevert(IPerksBucket.NotSplitter.selector);
            bucket.credit(1e6, 1e6);
        }
        vm.prank(address(splitter));
        vm.expectEmit(address(bucket));
        emit IPerksBucket.Credited(4e6, 6e6);
        bucket.credit(4e6, 6e6);
        assertEq(bucket.perksHeld(), 4e6);
        assertEq(bucket.burnHeld(), 6e6);
    }

    function test_CreditWithoutFundsReverts() public {
        vm.prank(address(splitter));
        vm.expectRevert(IPerksBucket.Unfunded.selector);
        bucket.credit(1, 0);

        // funded for exactly what was transferred, and not one unit more
        _fill(100e6); // 5e6 + 5e6 held, balance 10e6
        vm.prank(address(splitter));
        vm.expectRevert(IPerksBucket.Unfunded.selector);
        bucket.credit(0, 1);

        // a later transfer covers exactly the next credit
        usdc.mint(address(bucket), 3e6);
        vm.prank(address(splitter));
        vm.expectRevert(IPerksBucket.Unfunded.selector);
        bucket.credit(2e6, 1e6 + 1);
        vm.prank(address(splitter));
        bucket.credit(2e6, 1e6);
        assertEq(bucket.perksHeld() + bucket.burnHeld(), usdc.balanceOf(address(bucket)));

        // after a forward the freed balance cannot be counted again
        _setTargets();
        bucket.forwardPerks();
        vm.prank(address(splitter));
        vm.expectRevert(IPerksBucket.Unfunded.selector);
        bucket.credit(1, 0);
    }

    // ---------------------------------------------------------------- R5

    function test_SetStakingTargetOnce() public {
        vm.prank(admin);
        vm.expectEmit(address(bucket));
        emit IPerksBucket.StakingTargetSet(stakingT);
        bucket.setStakingTarget(stakingT);
        assertEq(bucket.stakingTarget(), stakingT);
        vm.prank(admin);
        vm.expectRevert(IPerksBucket.AlreadySet.selector);
        bucket.setStakingTarget(burnT);
        vm.prank(admin);
        vm.expectRevert(IPerksBucket.AlreadySet.selector);
        bucket.setStakingTarget(stakingT);
        assertEq(bucket.stakingTarget(), stakingT);
        assertEq(bucket.burnTarget(), address(0), "staking setter touched the burn target");
    }

    function test_SetBurnTargetOnce() public {
        vm.prank(admin);
        vm.expectEmit(address(bucket));
        emit IPerksBucket.BurnTargetSet(burnT);
        bucket.setBurnTarget(burnT);
        assertEq(bucket.burnTarget(), burnT);
        vm.prank(admin);
        vm.expectRevert(IPerksBucket.AlreadySet.selector);
        bucket.setBurnTarget(stakingT);
        assertEq(bucket.burnTarget(), burnT);
        assertEq(bucket.stakingTarget(), address(0), "burn setter touched the staking target");
    }

    function test_SetTargetNoCodeReverts() public {
        address eoa = makeAddr("eoa");
        vm.startPrank(admin);
        vm.expectRevert(IPerksBucket.NoCode.selector);
        bucket.setStakingTarget(eoa);
        vm.expectRevert(IPerksBucket.NoCode.selector);
        bucket.setBurnTarget(eoa);
        vm.expectRevert(IPerksBucket.ZeroAddress.selector);
        bucket.setStakingTarget(address(0));
        vm.expectRevert(IPerksBucket.ZeroAddress.selector);
        bucket.setBurnTarget(address(0));
        vm.stopPrank();
        assertEq(bucket.stakingTarget(), address(0));
        assertEq(bucket.burnTarget(), address(0));
    }

    function test_SetTargetOnlyAdmin() public {
        address[4] memory notAdmin = [guardian, runner, address(splitter), stranger];
        for (uint256 i; i < 4; i++) {
            vm.startPrank(notAdmin[i]);
            vm.expectRevert(IPerksBucket.NotAdmin.selector);
            bucket.setStakingTarget(stakingT);
            vm.expectRevert(IPerksBucket.NotAdmin.selector);
            bucket.setBurnTarget(burnT);
            vm.stopPrank();
        }
        assertEq(bucket.admin(), admin);
        assertEq(bucket.splitter(), address(splitter));
        assertEq(bucket.usdc(), address(usdc));
    }

    // ---------------------------------------------------------------- R6

    function test_ForwardBeforeSetReverts() public {
        _fill(100e6);
        vm.expectRevert(IPerksBucket.TargetUnset.selector);
        bucket.forwardPerks();
        vm.prank(admin);
        vm.expectRevert(IPerksBucket.TargetUnset.selector);
        bucket.forwardBurn();
        // only one target set: the other still reverts and its slice stays held
        vm.prank(admin);
        bucket.setStakingTarget(stakingT);
        vm.prank(admin);
        vm.expectRevert(IPerksBucket.TargetUnset.selector);
        bucket.forwardBurn();
        assertEq(bucket.forwardPerks(), 5e6);
        assertEq(bucket.burnHeld(), 5e6);
        assertEq(usdc.balanceOf(address(bucket)), 5e6);
    }

    function test_ForwardPerksMovesAll() public {
        _fill(100e6);
        _fill(33e6);
        _setTargets();
        uint256 held = bucket.perksHeld();
        assertEq(held, 5e6 + 1_650_000);
        vm.prank(stranger); // permissionless
        vm.expectEmit(address(bucket));
        emit IPerksBucket.Forwarded(stakingT, held, false);
        assertEq(bucket.forwardPerks(), held);
        assertEq(bucket.perksHeld(), 0);
        assertEq(usdc.balanceOf(stakingT), held);
        assertEq(usdc.balanceOf(stranger), 0);
        assertEq(bucket.burnHeld(), usdc.balanceOf(address(bucket)), "burn slice moved with perks");
        // nothing left: a second forward returns 0 and moves nothing
        vm.recordLogs();
        assertEq(bucket.forwardPerks(), 0);
        assertEq(vm.getRecordedLogs().length, 0);
    }

    function test_ForwardBurnMovesAll() public {
        _fill(100e6);
        _fill(33e6 + 7); // dust goes to the burn slice
        _setTargets();
        uint256 held = bucket.burnHeld();
        assertGt(held, bucket.perksHeld());
        vm.prank(admin);
        vm.expectEmit(address(bucket));
        emit IPerksBucket.Forwarded(burnT, held, true);
        assertEq(bucket.forwardBurn(), held);
        assertEq(bucket.burnHeld(), 0);
        assertEq(usdc.balanceOf(burnT), held);
        assertEq(bucket.perksHeld(), usdc.balanceOf(address(bucket)), "perks slice moved with burn");
        vm.prank(admin);
        assertEq(bucket.forwardBurn(), 0);
    }

    /// Audit rescore-1 L-7 (PoC AuditR1Poc.test_L7_StolenBurnKeeperForwardsAndDrains, inverted): with the burn target
    /// set and the slice held, nobody but the admin Safe can forward it, so a stolen burn keeper (or any stranger)
    /// cannot move the slice to the burner and swap it at a bad price; the counter and balance stay put.
    function test_L7_StrangerCannotForwardBurn() public {
        _fill(100e6);
        _setTargets();
        uint256 held = bucket.burnHeld();
        assertGt(held, 0);
        address[5] memory notAdmin = [guardian, runner, address(splitter), stranger, burnT];
        for (uint256 i; i < notAdmin.length; ++i) {
            vm.prank(notAdmin[i]);
            vm.expectRevert(IPerksBucket.NotAdmin.selector);
            bucket.forwardBurn();
        }
        assertEq(bucket.burnHeld(), held, "burn counter keeps holding");
        assertEq(usdc.balanceOf(burnT), 0, "nothing reached the burner");
        vm.prank(admin);
        assertEq(bucket.forwardBurn(), held);
    }
}
