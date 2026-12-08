// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ReloadEscrow} from "../../src/ReloadEscrow.sol";
import {IReloadEscrow} from "../../src/interfaces/IReloadEscrow.sol";

/// @dev Real USDC on an Elysium (99901) fork. Skips when ELYSIUM_RPC_URL is not set. Nothing is broadcast.
contract ReloadEscrowForkTest is Test {
    // chain-facts.md: USDC on Elysium, 6 decimals, beacon proxy, no fee on transfer (F5).
    IERC20 internal constant USDC = IERC20(0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65);

    address internal filler = makeAddr("filler");
    address internal guardian = makeAddr("guardian");
    address internal settlement = makeAddr("settlement");
    address internal splitter = makeAddr("splitter");
    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");

    function testFork_OpenFillRefundRealUsdc() public {
        string memory url = vm.envOr("ELYSIUM_RPC_URL", string(""));
        if (bytes(url).length == 0) {
            vm.skip(true);
            return;
        }
        vm.createSelectFork(url);
        assertEq(block.chainid, 99901);

        ReloadEscrow escrow = new ReloadEscrow(
            USDC, filler, guardian, settlement, splitter, 150, 900, IReloadEscrow.Limits(1e6, 250e6, 250e6, 5_000e6)
        );
        vm.startPrank(filler);
        escrow.bindCard(keccak256("card-a"), alice);
        escrow.bindCard(keccak256("card-b"), bob);
        vm.stopPrank();

        deal(address(USDC), alice, 500e6);
        deal(address(USDC), bob, 500e6);
        vm.prank(alice);
        USDC.approve(address(escrow), type(uint256).max);
        vm.prank(bob);
        USDC.approve(address(escrow), type(uint256).max);

        vm.prank(alice);
        uint256 idA = escrow.open(keccak256("card-a"), 200e6, keccak256("ref-a"));
        vm.prank(bob);
        uint256 idB = escrow.open(keccak256("card-b"), 100e6, keccak256("ref-b"));
        assertEq(USDC.balanceOf(address(escrow)), 203e6 + 101.5e6);
        assertEq(USDC.balanceOf(address(escrow)), escrow.openTotal());

        vm.prank(filler);
        escrow.fill(idA, keccak256("provider-a"));
        assertEq(USDC.balanceOf(settlement), 200e6);
        assertEq(USDC.balanceOf(splitter), 3e6);

        vm.warp(block.timestamp + 900);
        escrow.refund(idB);
        assertEq(USDC.balanceOf(bob), 500e6);
        assertEq(USDC.balanceOf(alice), 500e6 - 203e6);
        assertEq(USDC.balanceOf(address(escrow)), 0);
        assertEq(escrow.openTotal(), 0);
    }
}
