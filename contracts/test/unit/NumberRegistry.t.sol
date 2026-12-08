// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {NumberRegistry} from "../../src/NumberRegistry.sol";
import {INumberRegistry} from "../../src/interfaces/INumberRegistry.sol";

contract NumberRegistryTest is Test {
    NumberRegistry reg;
    address alice = makeAddr("alice");
    address bob = makeAddr("bob");

    function setUp() public {
        reg = new NumberRegistry();
    }

    function test_Bounds() public view {
        assertEq(reg.MIN(), 10_000_000);
        assertEq(reg.MAX(), 99_999_999);
    }

    function test_Register() public {
        vm.expectEmit(true, true, true, true, address(reg));
        emit INumberRegistry.NumberRegistered(alice, 12_345_678);
        vm.prank(alice);
        reg.register(12_345_678);
        assertEq(reg.numberOf(alice), 12_345_678);
        assertEq(reg.accountOf(12_345_678), alice);
        assertEq(reg.numberOf(bob), 0);
        assertEq(reg.accountOf(12_345_679), address(0));
    }

    function test_NumberOutOfRange() public {
        uint32[4] memory bad = [uint32(0), 9_999_999, 100_000_000, type(uint32).max];
        for (uint256 i; i < bad.length; ++i) {
            vm.prank(alice);
            vm.expectRevert(INumberRegistry.OutOfRange.selector);
            reg.register(bad[i]);
        }
        assertEq(reg.numberOf(alice), 0);
    }

    function testFuzz_RangeBoundaries(uint32 number, address who) public {
        vm.assume(who != address(0));
        vm.prank(who);
        if (number < 10_000_000 || number > 99_999_999) {
            vm.expectRevert(INumberRegistry.OutOfRange.selector);
            reg.register(number);
            assertEq(reg.numberOf(who), 0);
        } else {
            reg.register(number);
            assertEq(reg.numberOf(who), number);
            assertEq(reg.accountOf(number), who);
        }
    }

    function test_EdgesAccepted() public {
        vm.prank(alice);
        reg.register(10_000_000);
        vm.prank(bob);
        reg.register(99_999_999);
        assertEq(reg.accountOf(10_000_000), alice);
        assertEq(reg.accountOf(99_999_999), bob);
    }

    function test_NumberTaken() public {
        vm.prank(alice);
        reg.register(55_555_555);
        vm.prank(bob);
        vm.expectRevert(INumberRegistry.NumberTaken.selector);
        reg.register(55_555_555);
        assertEq(reg.accountOf(55_555_555), alice);
        assertEq(reg.numberOf(bob), 0);
    }

    function test_OneNumberPerAccount() public {
        vm.prank(alice);
        reg.register(55_555_555);
        vm.prank(alice);
        vm.expectRevert(INumberRegistry.AlreadyRegistered.selector);
        reg.register(66_666_666);
        // re-registering the same number is also refused
        vm.prank(alice);
        vm.expectRevert(INumberRegistry.AlreadyRegistered.selector);
        reg.register(55_555_555);
        assertEq(reg.numberOf(alice), 55_555_555);
        assertEq(reg.accountOf(66_666_666), address(0));
    }
}
