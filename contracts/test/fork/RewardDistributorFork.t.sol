// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {RewardDistributor} from "../../src/RewardDistributor.sol";
import {RewardMerkle} from "../utils/RewardMerkle.sol";

/// @notice Elysium fork: real USDC and kHYPE (chain-facts F5, F6) plus native HYPE, post, warp past the veto window,
///         claim all three to a fresh address. Skips without ELYSIUM_RPC_URL. Nothing is broadcast.
contract RewardDistributorForkTest is Test {
    address internal constant USDC = 0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65;
    address internal constant KHYPE = 0x248888D396A546A69A188f3Deb476964e581E9d0;
    address internal constant NATIVE = address(0);

    function testFork_ClaimsRealAssets() public {
        string memory rpc = vm.envOr("ELYSIUM_RPC_URL", string(""));
        if (bytes(rpc).length == 0) {
            vm.skip(true);
            return;
        }
        vm.createSelectFork(rpc);
        assertGt(USDC.code.length, 0, "USDC code");
        assertGt(KHYPE.code.length, 0, "kHYPE code");

        address[] memory assets = new address[](3);
        assets[0] = USDC;
        assets[1] = NATIVE;
        assets[2] = KHYPE;
        uint256[] memory caps = new uint256[](3);
        caps[0] = 2_000e6;
        caps[1] = 120e18;
        caps[2] = 120e18;
        address vault = makeAddr("vault");
        address publisher = makeAddr("publisher");
        RewardDistributor dist =
            new RewardDistributor(publisher, makeAddr("guardian"), vault, 3600, 180 days, assets, caps);

        address user = makeAddr("fresh-user");
        RewardMerkle.Leaf[] memory ls = new RewardMerkle.Leaf[](3);
        ls[0] = RewardMerkle.Leaf(user, USDC, 12_340_000);
        ls[1] = RewardMerkle.Leaf(user, NATIVE, 0.2e18);
        ls[2] = RewardMerkle.Leaf(user, KHYPE, 0.15e18);
        bytes32[] memory h = RewardMerkle.hashes(ls);
        uint256[] memory totals = new uint256[](3);
        totals[0] = ls[0].amount;
        totals[1] = ls[1].amount;
        totals[2] = ls[2].amount;

        deal(USDC, address(dist), totals[0]);
        deal(KHYPE, address(dist), totals[2]);
        vm.deal(address(dist), totals[1]);
        assertEq(IERC20(USDC).balanceOf(address(dist)), totals[0]);
        assertEq(IERC20(KHYPE).balanceOf(address(dist)), totals[2]);

        vm.prank(publisher);
        dist.postEpoch(1, RewardMerkle.root(h), totals);
        vm.warp(block.timestamp + 3600);

        for (uint256 i = 0; i < 3; ++i) {
            dist.claim(1, user, ls[i].asset, ls[i].amount, RewardMerkle.proof(h, i));
        }
        assertEq(IERC20(USDC).balanceOf(user), totals[0]);
        assertEq(user.balance, totals[1]);
        assertEq(IERC20(KHYPE).balanceOf(user), totals[2]);
        assertEq(dist.reserved(USDC) + dist.reserved(NATIVE) + dist.reserved(KHYPE), 0);
    }
}
