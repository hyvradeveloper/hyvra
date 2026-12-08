// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {RewardVault} from "../../src/RewardVault.sol";
import {IRewardVault} from "../../src/interfaces/IRewardVault.sol";
import {MockUSDC} from "../../src/mocks/MockUSDC.sol";

/// @dev Drives the vault: funding, runner draws on every route, stranger draws, pause and unpause, time warps.
/// Ghosts: per-day totals of successful draws and the sum of Draw amounts.
contract RewardVaultHandler is Test {
    RewardVault public immutable vault;
    MockUSDC public immutable usdc;

    uint256 public funded;
    uint256 public drawnSum; // sum of amounts in Draw events
    uint256 public draws;
    uint32[] public days_;
    mapping(uint32 day => bool seen) internal daySeen;
    mapping(uint32 day => uint256 total) public ghostDay;
    mapping(uint32 day => uint256 bridge) public ghostBridge;
    mapping(bytes4 action => uint256 n) public calls;

    constructor(RewardVault v, MockUSDC u) {
        vault = v;
        usdc = u;
    }

    function daysCount() external view returns (uint256) {
        return days_.length;
    }

    function fund(uint256 amount) external {
        calls[this.fund.selector]++;
        amount = bound(amount, 0, 5_000e6);
        usdc.mint(address(vault), amount);
        funded += amount;
    }

    function draw(uint8 routeSeed, uint64 epoch, uint256 amount, bytes32 txRef) external {
        calls[this.draw.selector]++;
        IRewardVault.Route r = IRewardVault.Route(routeSeed % 4);
        amount = bound(amount, 0, vault.maxDrawPerDay() + 1);
        uint32 day = uint32(block.timestamp / 1 days);
        (uint256 total, uint256 bridge) = vault.drawnOnDay(day);
        bool ok = !vault.paused() && amount > 0 && total + amount <= vault.maxDrawPerDay()
            && (r != IRewardVault.Route.HypercoreUsdc || bridge + amount <= vault.maxBridgePerDay())
            && amount <= usdc.balanceOf(address(vault));
        vm.prank(vault.runner());
        if (!ok) {
            vm.expectRevert();
            vault.draw(r, epoch, amount, txRef);
            return;
        }
        vm.expectEmit(true, true, false, true, address(vault));
        emit IRewardVault.Draw(epoch, r, amount, txRef);
        vault.draw(r, epoch, amount, txRef);
        if (!daySeen[day]) {
            daySeen[day] = true;
            days_.push(day);
        }
        ghostDay[day] += amount;
        if (r == IRewardVault.Route.HypercoreUsdc) ghostBridge[day] += amount;
        drawnSum += amount;
        draws++;
    }

    function strangerDraw(address who, uint8 routeSeed, uint256 amount) external {
        calls[this.strangerDraw.selector]++;
        vm.assume(who != vault.runner());
        vm.prank(who);
        vm.expectRevert();
        vault.draw(IRewardVault.Route(routeSeed % 4), 0, bound(amount, 1, 1e9), bytes32(0));
    }

    function pause(bool on) external {
        calls[this.pause.selector]++;
        vm.prank(vault.guardian());
        if (on) vault.pause();
        else vault.unpause();
    }

    function warp(uint256 secs) external {
        calls[this.warp.selector]++;
        vm.warp(block.timestamp + bound(secs, 0, 2 days));
    }
}

/// RewardVaultHandler: 200 runs x depth 500 = 100,000 calls.
contract RewardVaultInvariant is Test {
    MockUSDC internal usdc;
    RewardVault internal vault;
    RewardVaultHandler internal handler;
    address internal runner = makeAddr("runner");
    address internal guardian = makeAddr("guardianSafe");
    address internal distributor = makeAddr("distributor");
    address internal swapExecutor = makeAddr("swapExecutor");
    address internal reserveBridge = makeAddr("reserveBridge");

    function setUp() public {
        vm.warp(1_765_000_000);
        usdc = new MockUSDC();
        vault = new RewardVault(
            IERC20(address(usdc)), runner, guardian, distributor, swapExecutor, reserveBridge, 2_000e6, 500e6
        );
        handler = new RewardVaultHandler(vault, usdc);
        usdc.mint(address(vault), 10_000e6);
        targetContract(address(handler));
    }

    function invariant_DrawsWithinCaps() public view {
        uint256 nd = handler.daysCount();
        for (uint256 i; i < nd; i++) {
            uint32 d = handler.days_(i);
            (uint256 total, uint256 bridge) = vault.drawnOnDay(d);
            assertEq(total, handler.ghostDay(d), "vault day total != ghost");
            assertEq(bridge, handler.ghostBridge(d), "vault bridge total != ghost");
            assertLe(total, vault.maxDrawPerDay());
            assertLe(bridge, vault.maxBridgePerDay());
        }
    }

    function invariant_VaultOutflowsOnlyToRouteDestinations() public view {
        uint256 outflow = 10_000e6 + handler.funded() - usdc.balanceOf(address(vault));
        assertEq(outflow, handler.drawnSum(), "vault outflow != sum of Draw events");
        assertEq(
            usdc.balanceOf(distributor) + usdc.balanceOf(swapExecutor) + usdc.balanceOf(reserveBridge),
            handler.drawnSum(),
            "destinations did not receive exactly the draws"
        );
        assertEq(usdc.totalSupply(), 10_000e6 + handler.funded(), "USDC went somewhere else");
        assertEq(usdc.balanceOf(runner), 0);
        assertEq(usdc.balanceOf(guardian), 0);
        assertEq(usdc.balanceOf(address(handler)), 0);
    }

    function afterInvariant() public view {
        assertGt(handler.calls(handler.draw.selector), 0);
    }
}
