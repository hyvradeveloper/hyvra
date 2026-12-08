// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Vm} from "forge-std/Vm.sol";
import {IRewardVault} from "../../src/interfaces/IRewardVault.sol";
import {FeeFlowBase} from "./FeeSplitter.t.sol";

contract RewardVaultTest is FeeFlowBase {
    function setUp() public override {
        super.setUp();
        usdc.mint(address(vault), 100_000e6);
    }

    function _draw(IRewardVault.Route r, uint256 amount) internal {
        vm.prank(runner);
        vault.draw(r, 1, amount, keccak256(abi.encode(r, amount)));
    }

    function _dest(IRewardVault.Route r) internal view returns (address) {
        if (r == IRewardVault.Route.ElysiumUsdc) return distributor;
        if (r == IRewardVault.Route.HypercoreUsdc) return reserveBridge;
        return swapExecutor;
    }

    function _day() internal view returns (uint32) {
        return uint32(block.timestamp / 1 days);
    }

    // ---------------------------------------------------------------- R7

    function test_DrawRoutesToFixedDestination() public {
        address[3] memory dests = [distributor, swapExecutor, reserveBridge];
        for (uint8 r; r < 4; r++) {
            IRewardVault.Route route = IRewardVault.Route(r);
            uint256[3] memory before;
            for (uint256 k; k < 3; k++) {
                before[k] = usdc.balanceOf(dests[k]);
            }
            uint256 vaultBefore = usdc.balanceOf(address(vault));
            _draw(route, 100e6 + r);
            for (uint256 k; k < 3; k++) {
                uint256 expected = dests[k] == _dest(route) ? before[k] + 100e6 + r : before[k];
                assertEq(usdc.balanceOf(dests[k]), expected);
            }
            assertEq(usdc.balanceOf(address(vault)), vaultBefore - 100e6 - r);
        }
        assertEq(usdc.balanceOf(swapExecutor), 200e6 + 3); // ElysiumHype and ElysiumKhype
        assertEq(usdc.balanceOf(runner), 0);
        // an out-of-range route is rejected by the ABI decoder
        vm.prank(runner);
        (bool ok,) = address(vault)
            .call(abi.encodeWithSelector(vault.draw.selector, uint8(4), uint64(1), uint256(1e6), bytes32(0)));
        assertFalse(ok);
    }

    function test_DrawOnlyRunner() public {
        address[5] memory notRunner = [admin, guardian, address(splitter), stranger, distributor];
        for (uint256 i; i < 5; i++) {
            vm.prank(notRunner[i]);
            vm.expectRevert(IRewardVault.NotRunner.selector);
            vault.draw(IRewardVault.Route.ElysiumUsdc, 1, 1e6, bytes32(0));
        }
        vm.prank(runner);
        vm.expectRevert(IRewardVault.ZeroAmount.selector);
        vault.draw(IRewardVault.Route.ElysiumUsdc, 1, 0, bytes32(0));
    }

    function test_DrawEmitsSpecEvent() public {
        bytes32 txRef = keccak256("epoch-7-usdc-batch");
        vm.expectEmit(true, true, false, true, address(vault));
        emit IRewardVault.Draw(7, IRewardVault.Route.ElysiumKhype, 123_456_789, txRef);
        vm.prank(runner);
        vault.draw(IRewardVault.Route.ElysiumKhype, 7, 123_456_789, txRef);

        // exact layout: topics = signature, epoch, route; data = amount, txRef; one Draw per call
        vm.recordLogs();
        vm.prank(runner);
        vault.draw(IRewardVault.Route.HypercoreUsdc, type(uint64).max, 5e6, txRef);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bytes32 sig = keccak256("Draw(uint64,uint8,uint256,bytes32)");
        uint256 found;
        for (uint256 i; i < logs.length; i++) {
            if (logs[i].emitter != address(vault)) continue;
            assertEq(logs[i].topics[0], sig);
            assertEq(logs[i].topics.length, 3);
            assertEq(uint256(logs[i].topics[1]), type(uint64).max);
            assertEq(uint256(logs[i].topics[2]), uint256(IRewardVault.Route.HypercoreUsdc));
            (uint256 amount, bytes32 ref) = abi.decode(logs[i].data, (uint256, bytes32));
            assertEq(amount, 5e6);
            assertEq(ref, txRef);
            found++;
        }
        assertEq(found, 1);
    }

    // ---------------------------------------------------------------- R8

    function test_DrawDayCap() public {
        _draw(IRewardVault.Route.ElysiumUsdc, 1_000e6);
        _draw(IRewardVault.Route.ElysiumHype, 600e6);
        _draw(IRewardVault.Route.HypercoreUsdc, 300e6);
        vm.prank(runner);
        vm.expectRevert(IRewardVault.DayCap.selector);
        vault.draw(IRewardVault.Route.ElysiumKhype, 1, 100e6 + 1, bytes32(0));
        _draw(IRewardVault.Route.ElysiumKhype, 100e6); // exactly the cap
        (uint256 total, uint256 bridge) = vault.drawnOnDay(_day());
        assertEq(total, DAY_CAP);
        assertEq(bridge, 300e6);
        vm.prank(runner);
        vm.expectRevert(IRewardVault.DayCap.selector);
        vault.draw(IRewardVault.Route.ElysiumUsdc, 1, 1, bytes32(0));
        assertEq(vault.maxDrawPerDay(), DAY_CAP);
    }

    function test_BridgeSubCap() public {
        _draw(IRewardVault.Route.HypercoreUsdc, BRIDGE_CAP - 1);
        vm.prank(runner);
        vm.expectRevert(IRewardVault.DayCap.selector);
        vault.draw(IRewardVault.Route.HypercoreUsdc, 1, 2, bytes32(0));
        _draw(IRewardVault.Route.HypercoreUsdc, 1); // exactly the sub-cap
        // other routes still draw up to the total cap
        _draw(IRewardVault.Route.ElysiumUsdc, DAY_CAP - BRIDGE_CAP);
        (uint256 total, uint256 bridge) = vault.drawnOnDay(_day());
        assertEq(total, DAY_CAP);
        assertEq(bridge, BRIDGE_CAP);
        assertEq(vault.maxBridgePerDay(), BRIDGE_CAP);
    }

    function test_DrawCapResetsNextDay() public {
        uint32 d0 = _day();
        _draw(IRewardVault.Route.HypercoreUsdc, BRIDGE_CAP);
        _draw(IRewardVault.Route.ElysiumUsdc, DAY_CAP - BRIDGE_CAP);
        // still the same UTC day one second before midnight
        vm.warp((uint256(d0) + 1) * 1 days - 1);
        vm.prank(runner);
        vm.expectRevert(IRewardVault.DayCap.selector);
        vault.draw(IRewardVault.Route.ElysiumUsdc, 1, 1, bytes32(0));
        // next UTC day: both caps are fresh, the old day keeps its record
        vm.warp((uint256(d0) + 1) * 1 days);
        _draw(IRewardVault.Route.HypercoreUsdc, BRIDGE_CAP);
        _draw(IRewardVault.Route.ElysiumHype, DAY_CAP - BRIDGE_CAP);
        (uint256 t0, uint256 b0) = vault.drawnOnDay(d0);
        (uint256 t1, uint256 b1) = vault.drawnOnDay(d0 + 1);
        assertEq(t0, DAY_CAP);
        assertEq(b0, BRIDGE_CAP);
        assertEq(t1, DAY_CAP);
        assertEq(b1, BRIDGE_CAP);
    }

    function testFuzz_DrawNeverExceedsCaps(uint256[12] memory amounts, uint8[12] memory routes, uint8[12] memory warps)
        public
    {
        uint32 firstDay = _day();
        for (uint256 i; i < 12; i++) {
            if (warps[i] % 4 == 0) vm.warp(block.timestamp + uint256(warps[i]) * 1 hours);
            IRewardVault.Route r = IRewardVault.Route(routes[i] % 4);
            uint256 amount = bound(amounts[i], 1, DAY_CAP + 1);
            uint32 day = _day();
            (uint256 total, uint256 bridge) = vault.drawnOnDay(day);
            bool fits =
                total + amount <= DAY_CAP && (r != IRewardVault.Route.HypercoreUsdc || bridge + amount <= BRIDGE_CAP);
            vm.prank(runner);
            if (!fits) vm.expectRevert(IRewardVault.DayCap.selector);
            vault.draw(r, uint64(i), amount, bytes32(i));
        }
        for (uint32 d = firstDay; d <= _day(); d++) {
            (uint256 total, uint256 bridge) = vault.drawnOnDay(d);
            assertLe(total, DAY_CAP);
            assertLe(bridge, BRIDGE_CAP);
            assertLe(bridge, total);
        }
    }

    // ---------------------------------------------------------------- R9

    function test_PauseBlocksDraw() public {
        vm.prank(guardian);
        vm.expectEmit(address(vault));
        emit IRewardVault.Paused(guardian);
        vault.pause();
        assertTrue(vault.paused());
        for (uint8 r; r < 4; r++) {
            vm.prank(runner);
            vm.expectRevert(IRewardVault.IsPaused.selector);
            vault.draw(IRewardVault.Route(r), 1, 1e6, bytes32(0));
        }
        // pause blocks only draw: views, receipts of USDC and native HYPE still work
        usdc.mint(address(vault), 1e6);
        vm.deal(distributor, 1 ether);
        vm.prank(distributor);
        (bool ok,) = address(vault).call{value: 1 ether}("");
        assertTrue(ok);
        assertEq(address(vault).balance, 1 ether);
        (uint256 total,) = vault.drawnOnDay(_day());
        assertEq(total, 0);
    }

    function test_PauseOnlyGuardian() public {
        address[5] memory notGuardian = [admin, runner, address(splitter), stranger, distributor];
        for (uint256 i; i < 5; i++) {
            vm.startPrank(notGuardian[i]);
            vm.expectRevert(IRewardVault.NotGuardian.selector);
            vault.pause();
            vm.expectRevert(IRewardVault.NotGuardian.selector);
            vault.unpause();
            vm.stopPrank();
        }
        assertFalse(vault.paused());
        assertEq(vault.guardian(), guardian);
        assertEq(vault.runner(), runner);
    }

    function test_UnpauseRestoresDraw() public {
        vm.prank(guardian);
        vault.pause();
        vm.prank(guardian);
        vm.expectEmit(address(vault));
        emit IRewardVault.Unpaused(guardian);
        vault.unpause();
        assertFalse(vault.paused());
        _draw(IRewardVault.Route.ElysiumUsdc, 10e6); // same block: no delay
        assertEq(usdc.balanceOf(distributor), 10e6);
        assertEq(vault.distributor(), distributor);
        assertEq(vault.swapExecutor(), swapExecutor);
        assertEq(vault.reserveBridge(), reserveBridge);
        assertEq(vault.usdc(), address(usdc));
    }
}
