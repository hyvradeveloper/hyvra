// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {RehearsalBase} from "../script/DeployRehearsal.t.sol";
import {PerksBucket} from "../../src/PerksBucket.sol";
import {HYVRStaking} from "../../src/HYVRStaking.sol";
import {HyvrBurner} from "../../src/HyvrBurner.sol";
import {IPerksBucket} from "../../src/interfaces/IPerksBucket.sol";
import {IHyvrBurner} from "../../src/interfaces/IHyvrBurner.sol";
import {MockERC20} from "../../src/mocks/MockERC20.sol";
import {MockKyberRouter} from "../mocks/MockKyberRouter.sol";

/// @notice Todo 23 R2, R3, R5: the phase-2 wiring. The todo's `setTargets(staking, burnRouter)` ships in 03 as two
///         set-once calls in ONE Safe batch (script/owner/make-wiring-batch.sh): `setStakingTarget` and
///         `setBurnTarget`. Signatures are 03's, unchanged. Runs on anvil through the shipped deploy functions.
contract Phase2WiringTest is RehearsalBase {
    PerksBucket internal b;
    uint256 internal perks;
    uint256 internal burnSlice;
    MockERC20 internal hyvr;

    function setUp() public {
        vm.chainId(31337);
        _setUpScripts("31337.json");
        _phase1();
        (perks, burnSlice) = _reloadsFillSplit();
        (hyvr,) = _phase2(18);
        b = PerksBucket(d.perksBucket);
    }

    // ---------------- R2 ----------------

    function test_setTargets_onlyMultisig() public {
        address[4] memory notAdmin = [c.roles.runner, c.roles.burnKeeper, c.roles.guardian, address(this)];
        for (uint256 i = 0; i < notAdmin.length; ++i) {
            vm.startPrank(notAdmin[i]);
            vm.expectRevert(IPerksBucket.NotAdmin.selector);
            b.setStakingTarget(p2.hyvrStaking);
            vm.expectRevert(IPerksBucket.NotAdmin.selector);
            b.setBurnTarget(p2.hyvrBurner);
            vm.stopPrank();
        }
        assertEq(b.stakingTarget(), address(0));
        assertEq(b.burnTarget(), address(0));
        vm.startPrank(c.roles.admin);
        b.setStakingTarget(p2.hyvrStaking);
        b.setBurnTarget(p2.hyvrBurner);
        vm.stopPrank();
        assertEq(b.stakingTarget(), p2.hyvrStaking);
        assertEq(b.burnTarget(), p2.hyvrBurner);
    }

    function test_setTargets_onlyOnce() public {
        vm.startPrank(c.roles.admin);
        b.setStakingTarget(p2.hyvrStaking);
        b.setBurnTarget(p2.hyvrBurner);
        // a second batch, even to another contract with code, is refused: no undo, no redirect
        vm.expectRevert(IPerksBucket.AlreadySet.selector);
        b.setStakingTarget(p2.hyvrBurner);
        vm.expectRevert(IPerksBucket.AlreadySet.selector);
        b.setBurnTarget(p2.hyvrStaking);
        vm.expectRevert(IPerksBucket.AlreadySet.selector);
        b.setStakingTarget(p2.hyvrStaking);
        vm.stopPrank();
        assertEq(b.stakingTarget(), p2.hyvrStaking);
        assertEq(b.burnTarget(), p2.hyvrBurner);
    }

    function test_setTargets_emits() public {
        vm.startPrank(c.roles.admin);
        vm.expectEmit(address(b));
        emit IPerksBucket.StakingTargetSet(p2.hyvrStaking);
        b.setStakingTarget(p2.hyvrStaking);
        vm.expectEmit(address(b));
        emit IPerksBucket.BurnTargetSet(p2.hyvrBurner);
        b.setBurnTarget(p2.hyvrBurner);
        vm.stopPrank();
    }

    function test_setTargets_refusesZeroStaking() public {
        vm.startPrank(c.roles.admin);
        vm.expectRevert(IPerksBucket.ZeroAddress.selector);
        b.setStakingTarget(address(0));
        vm.expectRevert(IPerksBucket.ZeroAddress.selector);
        b.setBurnTarget(address(0));
        vm.expectRevert(IPerksBucket.NoCode.selector);
        b.setStakingTarget(makeAddr("eoa"));
        vm.stopPrank();
        assertEq(b.stakingTarget(), address(0), "a refused call sets nothing");
        // the refusal did not spend the one shot
        vm.prank(c.roles.admin);
        b.setStakingTarget(p2.hyvrStaking);
        assertEq(b.stakingTarget(), p2.hyvrStaking);
    }

    // ---------------- R3 ----------------

    /// @dev Any launch-token decimals 0..24: thresholds scale with the supply read on chain, tiers follow.
    function testFuzz_decimals(uint8 dRaw) public {
        uint8 dec = uint8(bound(dRaw, 0, 24));
        (MockERC20 tok, uint256 supply) = _phase2(dec); // asserts t = supply x bps / 10,000 and tokenDecimals == dec
        HYVRStaking st = HYVRStaking(p2.hyvrStaking);
        assertEq(st.tokenDecimals(), tok.decimals());
        (uint256 t1, uint256 t2, uint256 t3) = st.thresholds();
        assertEq(t1, supply / 10_000, "0.01% of supply");
        _stake(tok, alice, t1 - 1);
        assertEq(st.tierOf(alice), 0);
        _stake(tok, alice, 1);
        assertEq(st.tierOf(alice), 1);
        _stake(tok, bob, t2);
        assertEq(st.tierOf(bob), 2);
        _stake(tok, carol, t3 - 1);
        assertEq(st.tierOf(carol), 2);
        _stake(tok, carol, 1);
        assertEq(st.tierOf(carol), 3);
    }

    // ---------------- R5 ----------------

    /// @dev A $HYVR pool exists: the Safe forwards the burn slice, the keeper swaps with minOut at the 2% impact
    ///      bound (spec 3.4) and every HYVR goes to DEAD; a fill worse than 2% is refused.
    function test_burn_withPool() public {
        vm.startPrank(c.roles.admin);
        b.setStakingTarget(p2.hyvrStaking);
        b.setBurnTarget(p2.hyvrBurner);
        assertEq(b.forwardBurn(), burnSlice);
        vm.stopPrank();
        assertEq(b.burnHeld(), 0);
        HyvrBurner burner = HyvrBurner(p2.hyvrBurner);
        uint256 usdcIn = burnSlice <= burner.maxPerCall() ? burnSlice : burner.maxPerCall();

        uint256 quoted = 1_000e18; // the keeper's off-chain Kyber quote
        uint256 minOut = quoted * 9_800 / 10_000; // at most 2% impact
        bytes memory route = abi.encodeCall(MockKyberRouter.swap, (d.usdc, p2.hyvr, usdcIn));

        burnRouter.setPayOut(minOut - 1); // 2.0001% worse than the quote
        vm.prank(c.roles.burnKeeper);
        vm.expectRevert(IHyvrBurner.InsufficientOut.selector);
        burner.burn(usdcIn, route, minOut, keccak256("r"));

        burnRouter.setPayOut(minOut);
        vm.expectEmit(address(burner));
        emit IHyvrBurner.Burned(usdcIn, minOut, keccak256("r"));
        vm.prank(c.roles.burnKeeper);
        burner.burn(usdcIn, route, minOut, keccak256("r"));
        assertEq(IERC20(p2.hyvr).balanceOf(burner.DEAD()), minOut, "burned to DEAD");
        assertEq(IERC20(p2.hyvr).balanceOf(address(burner)), 0);
        assertEq(IERC20(d.usdc).balanceOf(address(burner)), burnSlice - usdcIn);
    }

    /// @dev No $HYVR pool on Elysium: the burn target is never set; the slice stays held, counted and readable, and
    ///      nobody (not even the Safe) can move it. Perks still flow to staking and back to the pool.
    function test_burn_noPool_held() public {
        vm.prank(c.roles.admin);
        b.setStakingTarget(p2.hyvrStaking);
        assertEq(b.forwardPerks(), perks);
        vm.prank(c.roles.admin);
        vm.expectRevert(IPerksBucket.TargetUnset.selector);
        b.forwardBurn();
        vm.prank(c.roles.burnKeeper);
        vm.expectRevert(IPerksBucket.NotAdmin.selector);
        b.forwardBurn();
        assertEq(b.burnHeld(), burnSlice, "burn slice held");
        assertEq(IERC20(d.usdc).balanceOf(address(b)), burnSlice, "only the burn slice remains in the bucket");
        // bound for SECURITY.md: the held slice is exactly 5% of the fees that passed the splitter
        uint256 fees = 300e6 * uint256(c.feeBps) / 10_000;
        assertEq(burnSlice, fees * 500 / 10_000, "5% of fees");
    }
}
