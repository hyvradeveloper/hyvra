// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {HyvrBurner} from "../../src/HyvrBurner.sol";
import {IHyvrBurner} from "../../src/interfaces/IHyvrBurner.sol";
import {MockERC20} from "../../src/mocks/MockERC20.sol";
import {MockERC20FeeOnTransfer} from "../../src/mocks/MockERC20FeeOnTransfer.sol";
import {MockUSDC} from "../../src/mocks/MockUSDC.sol";
import {MockKyberRouter} from "../mocks/MockKyberRouter.sol";

contract HyvrBurnerTest is Test {
    MockERC20 internal hyvr;
    MockUSDC internal usdc;
    MockKyberRouter internal router;
    HyvrBurner internal burner;

    address internal keeper = makeAddr("burnKeeper");
    address internal stranger = makeAddr("stranger");
    address internal constant DEAD = 0x000000000000000000000000000000000000dEaD;

    uint256 internal constant MAX = 100e6;
    bytes32 internal constant REF = bytes32("quote-1");

    function setUp() public {
        hyvr = new MockERC20("Hyvra", "HYVR", 18);
        usdc = new MockUSDC();
        router = new MockKyberRouter();
        burner = new HyvrBurner(IERC20(address(hyvr)), IERC20(address(usdc)), address(router), keeper, MAX);
        usdc.mint(address(burner), 500e6);
        router.setPayOut(1_000e18);
    }

    function _route(uint256 amountIn) internal view returns (bytes memory) {
        return abi.encodeCall(MockKyberRouter.swap, (address(usdc), address(hyvr), amountIn));
    }

    function test_Config() public view {
        assertEq(burner.hyvr(), address(hyvr));
        assertEq(burner.usdc(), address(usdc));
        assertEq(burner.router(), address(router));
        assertEq(burner.keeper(), keeper);
        assertEq(burner.maxPerCall(), MAX);
        assertEq(burner.DEAD(), DEAD);
    }

    function test_ConstructorRejects_Case01() public {
        IERC20 u = IERC20(address(usdc));
        address r = address(router);
        vm.expectRevert(IHyvrBurner.ZeroAddress.selector);
        new HyvrBurner(IERC20(address(0)), u, r, keeper, MAX);
    }

    function test_ConstructorRejects_Case02() public {
        IERC20 h = IERC20(address(hyvr));
        address r = address(router);
        vm.expectRevert(IHyvrBurner.ZeroAddress.selector);
        new HyvrBurner(h, IERC20(address(0)), r, keeper, MAX);
    }

    function test_ConstructorRejects_Case03() public {
        IERC20 h = IERC20(address(hyvr));
        IERC20 u = IERC20(address(usdc));
        vm.expectRevert(IHyvrBurner.ZeroAddress.selector);
        new HyvrBurner(h, u, address(0), keeper, MAX);
    }

    function test_ConstructorRejects_Case04() public {
        IERC20 h = IERC20(address(hyvr));
        IERC20 u = IERC20(address(usdc));
        address r = address(router);
        vm.expectRevert(IHyvrBurner.ZeroAddress.selector);
        new HyvrBurner(h, u, r, address(0), MAX);
    }

    function test_ConstructorRejects_Case05() public {
        IERC20 u = IERC20(address(usdc));
        address r = address(router);
        vm.expectRevert(IHyvrBurner.NoCode.selector);
        new HyvrBurner(IERC20(stranger), u, r, keeper, MAX);
    }

    function test_ConstructorRejects_Case06() public {
        IERC20 h = IERC20(address(hyvr));
        address r = address(router);
        vm.expectRevert(IHyvrBurner.NoCode.selector);
        new HyvrBurner(h, IERC20(stranger), r, keeper, MAX);
    }

    function test_ConstructorRejects_Case07() public {
        IERC20 h = IERC20(address(hyvr));
        IERC20 u = IERC20(address(usdc));
        vm.expectRevert(IHyvrBurner.NoCode.selector);
        new HyvrBurner(h, u, stranger, keeper, MAX);
    }

    function test_ConstructorRejects_Case08() public {
        IERC20 h = IERC20(address(hyvr));
        IERC20 u = IERC20(address(usdc));
        address r = address(router);
        vm.expectRevert(IHyvrBurner.BadConfig.selector);
        new HyvrBurner(h, u, r, keeper, 0);
    }

    function test_ConstructorRejects_Case09() public {
        IERC20 u = IERC20(address(usdc));
        address r = address(router);
        vm.expectRevert(IHyvrBurner.BadConfig.selector);
        new HyvrBurner(u, u, r, keeper, MAX);
    }

    // ---------------------------------------------------------------- R8

    function test_BurnOnlyKeeper() public {
        address[3] memory notKeeper = [stranger, address(router), address(this)];
        for (uint256 i; i < 3; i++) {
            vm.prank(notKeeper[i]);
            vm.expectRevert(IHyvrBurner.NotKeeper.selector);
            burner.burn(10e6, _route(10e6), 1, REF);
        }
        vm.prank(keeper);
        burner.burn(10e6, _route(10e6), 1, REF);
        assertEq(hyvr.balanceOf(DEAD), 1_000e18);
    }

    function test_BurnZeroMinOutReverts() public {
        vm.prank(keeper);
        vm.expectRevert(IHyvrBurner.ZeroMinOut.selector);
        burner.burn(10e6, _route(10e6), 0, REF);
        vm.prank(keeper);
        vm.expectRevert(IHyvrBurner.ZeroAmount.selector);
        burner.burn(0, _route(0), 1, REF);
    }

    function test_BurnOverPerCallReverts() public {
        vm.prank(keeper);
        vm.expectRevert(IHyvrBurner.OverPerCall.selector);
        burner.burn(MAX + 1, _route(MAX + 1), 1, REF);
        vm.prank(keeper);
        burner.burn(MAX, _route(MAX), 1, REF);
        assertEq(usdc.balanceOf(address(burner)), 400e6);
    }

    function test_BurnInsufficientOutReverts() public {
        router.setPayOut(999e18);
        vm.prank(keeper);
        vm.expectRevert(IHyvrBurner.InsufficientOut.selector);
        burner.burn(10e6, _route(10e6), 1_000e18, REF);

        // HYVR paid to anyone but the burner does not count
        router.setPayOut(5_000e18);
        router.setPayTo(keeper);
        vm.prank(keeper);
        vm.expectRevert(IHyvrBurner.InsufficientOut.selector);
        burner.burn(10e6, _route(10e6), 1, REF);

        // HYVR already held (a donation) does not count toward minOut
        router.setPayTo(address(0));
        router.setPayOut(0);
        hyvr.mint(address(burner), 10_000e18);
        vm.prank(keeper);
        vm.expectRevert(IHyvrBurner.InsufficientOut.selector);
        burner.burn(10e6, _route(10e6), 1, REF);

        assertEq(usdc.balanceOf(address(burner)), 500e6, "every failed burn rolled back");
        assertEq(hyvr.balanceOf(DEAD), 0);
    }

    function test_BurnResetsApproval() public {
        router.setShortPull(4e6); // router takes only 6 of the 10 approved
        vm.prank(keeper);
        burner.burn(10e6, _route(10e6), 1, REF);
        assertEq(usdc.allowance(address(burner), address(router)), 0);
        assertEq(usdc.balanceOf(address(burner)), 494e6);
        assertEq(usdc.balanceOf(address(router)), 6e6);
    }

    function test_BurnRouterPullingMoreThanApprovedReverts() public {
        router.setExtraPull(1);
        vm.prank(keeper);
        vm.expectRevert(); // ERC20InsufficientAllowance, bubbled from the router call
        burner.burn(10e6, _route(10e6), 1, REF);
        assertEq(usdc.balanceOf(address(burner)), 500e6);
        assertEq(usdc.allowance(address(burner), address(router)), 0);
    }

    function test_BurnRouterRevertBubbles() public {
        vm.prank(keeper);
        vm.expectRevert(bytes("router says no"));
        burner.burn(10e6, abi.encodeCall(MockKyberRouter.fail, ()), 1, REF);
    }

    function test_BurnSendsAllToDead() public {
        hyvr.mint(address(burner), 7e18); // a donation is burned with the buy
        vm.prank(keeper);
        vm.expectEmit(address(burner));
        emit IHyvrBurner.Burned(10e6, 1_007e18, REF);
        burner.burn(10e6, _route(10e6), 1_000e18, REF);
        assertEq(hyvr.balanceOf(DEAD), 1_007e18);
        assertEq(hyvr.balanceOf(address(burner)), 0);
    }

    function test_BurnFeeOnTransferHyvrMeasuresReceived() public {
        MockERC20FeeOnTransfer fot = new MockERC20FeeOnTransfer("Hyvra", "HYVR", 18);
        HyvrBurner b = new HyvrBurner(IERC20(address(fot)), IERC20(address(usdc)), address(router), keeper, MAX);
        usdc.mint(address(b), 10e6);
        fot.mint(address(router), 1_000e18);
        router.setPayByTransfer(true);
        bytes memory route = abi.encodeCall(MockKyberRouter.swap, (address(usdc), address(fot), 10e6));
        vm.prank(keeper);
        vm.expectRevert(IHyvrBurner.InsufficientOut.selector);
        b.burn(10e6, route, 1_000e18, REF); // 990 arrive
        vm.prank(keeper);
        b.burn(10e6, route, 990e18, REF);
        assertEq(fot.balanceOf(address(b)), 0);
        assertEq(fot.balanceOf(DEAD), 980.1e18);
    }

    // ---------------------------------------------------------------- R9

    function testFuzz_BurnerNoOtherOutflow(uint256 usdcIn, uint256 shortPull, uint256 payOut, uint256 donation) public {
        usdcIn = bound(usdcIn, 1, MAX);
        shortPull = bound(shortPull, 0, usdcIn);
        payOut = bound(payOut, 1, 1e30);
        donation = bound(donation, 0, 1e24);
        router.setShortPull(shortPull);
        router.setPayOut(payOut);
        hyvr.mint(address(burner), donation);

        uint256 burnerUsdc = usdc.balanceOf(address(burner));
        vm.prank(keeper);
        burner.burn(usdcIn, _route(usdcIn), payOut, REF);

        uint256 spent = usdcIn - shortPull;
        assertEq(usdc.balanceOf(address(burner)), burnerUsdc - spent);
        assertEq(usdc.balanceOf(address(router)), spent, "USDC went only to the router");
        assertLe(spent, usdcIn);
        assertEq(usdc.balanceOf(keeper) + usdc.balanceOf(stranger) + usdc.balanceOf(DEAD), 0);
        assertEq(usdc.allowance(address(burner), address(router)), 0);
        assertEq(hyvr.balanceOf(address(burner)), 0);
        assertEq(hyvr.balanceOf(DEAD), payOut + donation, "HYVR went only to DEAD");
        assertEq(hyvr.balanceOf(keeper) + hyvr.balanceOf(address(router)), 0);
        assertEq(hyvr.totalSupply(), payOut + donation);
    }

    function test_BurnerNoOtherOutflow() public {
        testFuzz_BurnerNoOtherOutflow(MAX, 3e6, 4_200e18, 1e18);
    }
}
