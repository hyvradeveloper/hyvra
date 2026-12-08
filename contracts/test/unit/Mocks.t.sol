// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {MockERC20} from "../../src/mocks/MockERC20.sol";
import {MockERC20FeeOnTransfer} from "../../src/mocks/MockERC20FeeOnTransfer.sol";
import {MockUSDC} from "../../src/mocks/MockUSDC.sol";

contract MocksTest is Test {
    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");

    function test_MockERC20_usesGivenDecimals() public {
        MockERC20 t = new MockERC20("Mock", "MCK", 18);
        t.mint(alice, 5);
        assertEq(t.decimals(), 18);
        assertEq(t.balanceOf(alice), 5);
    }

    function test_FeeOnTransfer_receiverGetsOnePercentLess() public {
        MockERC20FeeOnTransfer t = new MockERC20FeeOnTransfer("Fee", "FEE", 6);
        t.mint(alice, 1_000_000);
        vm.prank(alice);
        t.transfer(bob, 1_000_000);
        assertEq(t.balanceOf(bob), 990_000);
        assertEq(t.balanceOf(alice), 0);
        assertEq(t.totalSupply(), 990_000);
    }

    function testFuzz_FeeOnTransfer_neverDeliversTheFullAmount(uint96 amount) public {
        amount = uint96(bound(amount, 100, type(uint96).max));
        MockERC20FeeOnTransfer t = new MockERC20FeeOnTransfer("Fee", "FEE", 6);
        t.mint(alice, amount);
        vm.prank(alice);
        t.transfer(bob, amount);
        assertLt(t.balanceOf(bob), amount);
        assertEq(t.balanceOf(bob), amount - (uint256(amount) * 100) / 10_000);
    }

    function test_MockUSDC_sixDecimals() public {
        MockUSDC t = new MockUSDC();
        assertEq(t.decimals(), 6);
        assertEq(t.symbol(), "USDC");
    }

    function test_MockUSDC_blacklistBlocksBothDirections() public {
        MockUSDC t = new MockUSDC();
        t.mint(alice, 10e6);
        t.mint(bob, 10e6);
        t.blacklist(bob);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(MockUSDC.Blacklisted.selector, bob));
        t.transfer(bob, 1e6);
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(MockUSDC.Blacklisted.selector, bob));
        t.transfer(alice, 1e6);
        t.unBlacklist(bob);
        vm.prank(alice);
        t.transfer(bob, 1e6);
        assertEq(t.balanceOf(bob), 11e6);
    }
}
