// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {RehearsalBase} from "../script/DeployRehearsal.t.sol";
import {HYVRStaking} from "../../src/HYVRStaking.sol";
import {RewardVault} from "../../src/RewardVault.sol";
import {IRewardVault} from "../../src/interfaces/IRewardVault.sol";
import {MockERC20} from "../../src/mocks/MockERC20.sol";
import {RewardMerkle} from "../utils/RewardMerkle.sol";

/// @notice Todo 23 R1: plans/03 "one fork test runs phase 1, a mock token with the real decimals, phase 2, then a
///         tiered reward run", on an Elysium fork (real USDC, kHYPE, Kyber), through the shipped DeployPhase1.deployAll
///         and DeployPhase2.deployPhase2. The mock $HYVR's decimals are read at run time (env HYVR_DECIMALS, default
///         18: the launchpad's decimals are unknown until /token sends the CA). Logs gas and transaction count per
///         phase for docs/reports/phase2-rehearsal-<date>.md. Skips without ELYSIUM_RPC.
contract Phase2RehearsalTest is RehearsalBase {
    /// @dev Mirror of app config REWARD_BASE_RATE_BPS (100) and REWARD_TIER_MULTIPLIER_BPS (1.0x, 1.25x, 1.5x, 2.0x).
    uint256 internal constant BASE_RATE_BPS = 100;
    uint256[4] internal multBps = [uint256(10_000), 12_500, 15_000, 20_000];

    address internal dave = makeAddr("dave"); // tier 0 control

    function test_phase1_then_phase2_then_tieredRun() public {
        string memory rpc = vm.envOr("ELYSIUM_RPC", string(""));
        if (bytes(rpc).length == 0) {
            vm.skip(true);
            return;
        }
        vm.createSelectFork(rpc);
        // A raw Elysium RPC (99901) or a local anvil fork of it (31337, scripts/fork/up.sh).
        assertTrue(block.chainid == 99901 || block.chainid == 31337, "fork of Elysium");
        _setUpScripts("99901.json");
        assertGt(c.usdc.code.length, 0, "real USDC on the fork");
        assertGt(c.kyberRouter.code.length, 0, "Kyber router on the fork");

        // ---- phase 1 (shipped deployAll) ----
        uint256 n0 = vm.getNonce(address(s1));
        uint256 g0 = gasleft();
        _phase1();
        uint256 gas1 = g0 - gasleft();
        uint256 tx1 = vm.getNonce(address(s1)) - n0;
        _checkPhase1Wiring();
        emit log_named_uint("phase1.gas", gas1);
        emit log_named_uint("phase1.creates", tx1);

        // ---- fees accrue: reloads, fills, split (80/10/5/5) ----
        (uint256 perks, uint256 burnSlice) = _reloadsFillSplit();

        // ---- mock $HYVR with the launch token's decimals, read at run time ----
        uint8 decimals = uint8(vm.envOr("HYVR_DECIMALS", uint256(18)));
        uint256 n2 = vm.getNonce(address(s2));
        uint256 g2 = gasleft();
        (MockERC20 hyvr,) = _phase2(decimals);
        uint256 gas2 = g2 - gasleft();
        emit log_named_uint("phase2.gas", gas2);
        emit log_named_uint("phase2.creates", vm.getNonce(address(s2)) - n2);
        assertEq(HYVRStaking(p2.hyvrStaking).tokenDecimals(), hyvr.decimals(), "decimals read, not assumed");

        // ---- the Safe's one wiring batch (2 calls, set once), then the held slices move ----
        uint256 g3 = gasleft();
        _wireAndForward(true, perks, burnSlice, decimals);
        emit log_named_uint("wiring+forward.gas", g3 - gasleft());
        emit log_named_uint("wiring.safeCalls", 2);

        // ---- three accounts stake to tiers 1, 2, 3 (dave stays tier 0) ----
        HYVRStaking st = HYVRStaking(p2.hyvrStaking);
        (uint256 t1, uint256 t2, uint256 t3) = st.thresholds();
        _stake(hyvr, alice, t1);
        _stake(hyvr, bob, t2);
        _stake(hyvr, carol, t3);
        assertEq(st.tierOf(alice), 1);
        assertEq(st.tierOf(bob), 2);
        assertEq(st.tierOf(carol), 3);
        assertEq(st.tierOf(dave), 0);

        // ---- tiered reward run: equal spend, owed = spend x base rate x tier multiplier (engine rule, todo 13) ----
        uint256 g4 = gasleft();
        _tieredRun(1);
        emit log_named_uint("tieredRun.gas", g4 - gasleft());
    }

    function _tieredRun(uint64 epoch) internal {
        HYVRStaking st = HYVRStaking(p2.hyvrStaking);
        address[4] memory who = [dave, alice, bob, carol];
        uint256 spend = 50e6; // 50 USDC each
        RewardMerkle.Leaf[] memory leaves = new RewardMerkle.Leaf[](4);
        uint256 total;
        for (uint256 i = 0; i < 4; ++i) {
            uint8 tier = st.tierOf(who[i]);
            assertEq(tier, i, "tier read from staking");
            uint256 owed = spend * BASE_RATE_BPS * multBps[tier] / 1e8;
            leaves[i] = RewardMerkle.Leaf(who[i], d.usdc, owed);
            total += owed;
        }
        // 0.50 + 0.625 + 0.75 + 1.00 USDC: reconciles to the micro-dollar
        assertEq(total, 500_000 + 625_000 + 750_000 + 1_000_000, "tiered totals");
        assertEq(leaves[3].amount, 2 * leaves[0].amount, "tier 3 is 2.0x tier 0");

        vm.warp(block.timestamp + 1 days); // a new draw day
        uint256 pool = IERC20(d.usdc).balanceOf(d.rewardVault);
        assertGe(pool, total, "pool covers the run");
        vm.prank(c.roles.runner);
        RewardVault(payable(d.rewardVault)).draw(IRewardVault.Route.ElysiumUsdc, epoch, total, keccak256("draw-tiered"));
        uint256[] memory totals = new uint256[](3);
        totals[0] = total;
        _postAndClaim(epoch, leaves, totals);
    }
}
