// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {stdJson} from "forge-std/StdJson.sol";
import {MerkleProof} from "@openzeppelin/contracts/utils/cryptography/MerkleProof.sol";
import {RewardDistributor} from "../../src/RewardDistributor.sol";
import {IRewardDistributor} from "../../src/interfaces/IRewardDistributor.sol";
import {MockUSDC} from "../../src/mocks/MockUSDC.sol";
import {MockERC20} from "../../src/mocks/MockERC20.sol";
import {RewardMerkle} from "../utils/RewardMerkle.sol";

/// @dev Has no receive or fallback: every native send to it fails.
contract RejectingReceiver {}

/// @dev Tries to claim the same leaf again from inside its native receive.
contract ReentrantReceiver {
    RewardDistributor public dist;
    uint64 public epoch;
    uint256 public amount;
    bytes32[] public proofCopy;
    bool public attempted;
    bool public reentryOk;

    function arm(RewardDistributor d, uint64 e, uint256 a, bytes32[] memory p) external {
        dist = d;
        epoch = e;
        amount = a;
        proofCopy = p;
    }

    receive() external payable {
        if (attempted) return;
        attempted = true;
        try dist.claim(epoch, address(this), address(0), amount, proofCopy) {
            reentryOk = true;
        } catch {}
    }
}

contract RewardDistributorTest is Test {
    using stdJson for string;

    uint64 internal constant VETO = 3600;
    uint64 internal constant CLAIM = 180 days;
    address internal constant NATIVE = address(0);

    RewardDistributor internal dist;
    MockUSDC internal usdc;
    MockERC20 internal khype;

    address internal publisher = makeAddr("publisher");
    address internal guardian = makeAddr("guardian");
    address internal vault = makeAddr("vault");
    address internal stranger = makeAddr("stranger");
    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");
    address internal carol = makeAddr("carol");

    RewardMerkle.Leaf[] internal leaves;
    bytes32[] internal hashes;
    bytes32 internal root;

    function setUp() public {
        usdc = new MockUSDC();
        khype = new MockERC20("Kinetiq Staked HYPE", "kHYPE", 18);
        dist = _deploy(publisher, guardian, vault, VETO, CLAIM, _assets(), _caps());
        vm.warp(1_000_000);
    }

    // ---------------------------------------------------------------- helpers

    function _assets() internal view returns (address[] memory a) {
        a = new address[](3);
        a[0] = address(usdc);
        a[1] = NATIVE;
        a[2] = address(khype);
    }

    function _caps() internal pure returns (uint256[] memory c) {
        c = new uint256[](3);
        c[0] = 2_000e6;
        c[1] = 100e18;
        c[2] = 100e18;
    }

    function _deploy(
        address p,
        address g,
        address v,
        uint64 vw,
        uint64 cw,
        address[] memory assets,
        uint256[] memory caps
    ) internal returns (RewardDistributor) {
        return new RewardDistributor(p, g, v, vw, cw, assets, caps);
    }

    /// @dev Standard epoch: alice USDC + HYPE, bob kHYPE + USDC, carol HYPE.
    function _standardLeaves() internal {
        delete leaves;
        leaves.push(RewardMerkle.Leaf(alice, address(usdc), 100e6));
        leaves.push(RewardMerkle.Leaf(alice, NATIVE, 1e18));
        leaves.push(RewardMerkle.Leaf(bob, address(khype), 2e18));
        leaves.push(RewardMerkle.Leaf(bob, address(usdc), 50e6));
        leaves.push(RewardMerkle.Leaf(carol, NATIVE, 3e17));
        _build();
    }

    function _build() internal {
        hashes = RewardMerkle.hashes(leaves);
        root = RewardMerkle.root(hashes);
    }

    function _totals() internal view returns (uint256[] memory t) {
        t = new uint256[](3);
        for (uint256 i = 0; i < leaves.length; ++i) {
            address a = leaves[i].asset;
            uint256 k = a == address(usdc) ? 0 : a == NATIVE ? 1 : 2;
            t[k] += leaves[i].amount;
        }
    }

    function _fund(uint256[] memory t) internal {
        usdc.mint(address(dist), t[0]);
        vm.deal(address(dist), address(dist).balance + t[1]);
        khype.mint(address(dist), t[2]);
    }

    function _postStandard(uint64 epoch) internal {
        _standardLeaves();
        uint256[] memory t = _totals();
        _fund(t);
        vm.prank(publisher);
        dist.postEpoch(epoch, root, t);
    }

    function _proof(uint256 i) internal view returns (bytes32[] memory) {
        return RewardMerkle.proof(hashes, i);
    }

    function _claimLeaf(uint64 epoch, uint256 i) internal {
        RewardMerkle.Leaf memory l = leaves[i];
        dist.claim(epoch, l.account, l.asset, l.amount, _proof(i));
    }

    function _bal(address asset, address who) internal view returns (uint256) {
        if (asset == NATIVE) return who.balance;
        return MockERC20(asset).balanceOf(who);
    }

    // ---------------------------------------------------------------- R1

    function test_PostOnlyPublisher() public {
        _standardLeaves();
        uint256[] memory t = _totals();
        _fund(t);
        vm.prank(stranger);
        vm.expectRevert(IRewardDistributor.NotPublisher.selector);
        dist.postEpoch(1, root, t);
        vm.prank(guardian);
        vm.expectRevert(IRewardDistributor.NotPublisher.selector);
        dist.postEpoch(1, root, t);
        vm.prank(publisher);
        dist.postEpoch(1, root, t);
        assertEq(dist.lastEpoch(), 1);
        (bytes32 r, uint64 at, bool v) = dist.epochs(1);
        assertEq(r, root);
        assertEq(at, block.timestamp);
        assertFalse(v);
    }

    function test_PostEpochMustIncrease() public {
        _postStandard(1);
        uint256[] memory zero = new uint256[](3);
        vm.startPrank(publisher);
        vm.expectRevert(IRewardDistributor.EpochNotIncreasing.selector);
        dist.postEpoch(1, bytes32(uint256(1)), zero);
        vm.expectRevert(IRewardDistributor.EpochNotIncreasing.selector);
        dist.postEpoch(0, bytes32(uint256(1)), zero);
        vm.stopPrank();
        // a vetoed epoch still counts
        vm.prank(guardian);
        dist.veto(1);
        vm.prank(publisher);
        vm.expectRevert(IRewardDistributor.EpochNotIncreasing.selector);
        dist.postEpoch(1, bytes32(uint256(1)), zero);
        vm.prank(publisher);
        dist.postEpoch(2, bytes32(uint256(1)), zero);
        assertEq(dist.lastEpoch(), 2);
        // epoch 0 is never valid; the first epoch is 1
        RewardDistributor fresh = _deploy(publisher, guardian, vault, VETO, CLAIM, _assets(), _caps());
        vm.prank(publisher);
        vm.expectRevert(IRewardDistributor.EpochNotIncreasing.selector);
        fresh.postEpoch(0, root, zero);
    }

    /// Regression for audit quick-1 L-2 (PoC test_L_MaxEpochBricksDistributor, inverted): a publisher key cannot
    /// jump ahead (to type(uint64).max or by any gap), so the next epoch stays postable.
    function test_L2_EpochJumpReverts() public {
        uint256[] memory zero = new uint256[](3);
        vm.startPrank(publisher);
        vm.expectRevert(IRewardDistributor.EpochNotIncreasing.selector);
        dist.postEpoch(type(uint64).max, bytes32(uint256(1)), zero);
        vm.expectRevert(IRewardDistributor.EpochNotIncreasing.selector);
        dist.postEpoch(2, bytes32(uint256(1)), zero);
        dist.postEpoch(1, bytes32(uint256(1)), zero);
        vm.expectRevert(IRewardDistributor.EpochNotIncreasing.selector);
        dist.postEpoch(3, bytes32(uint256(1)), zero);
        vm.expectRevert(IRewardDistributor.EpochNotIncreasing.selector);
        dist.postEpoch(type(uint64).max, bytes32(uint256(1)), zero);
        dist.postEpoch(2, bytes32(uint256(1)), zero);
        vm.stopPrank();
        assertEq(dist.lastEpoch(), 2);
    }

    function testFuzz_OnlyNextEpochAccepted(uint64 epoch) public {
        uint256[] memory zero = new uint256[](3);
        vm.prank(publisher);
        if (epoch != 1) vm.expectRevert(IRewardDistributor.EpochNotIncreasing.selector);
        dist.postEpoch(epoch, bytes32(uint256(1)), zero);
    }

    // ---------------------------------------------------------------- L-4 sweepSurplus

    /// Audit quick-1 L-4: funds no epoch reserves (donation, swap output never posted) leave to the vault, and only
    /// those; what live epochs owe stays.
    function test_L4_SweepSurplusMovesOnlyUnreserved() public {
        _postStandard(1);
        uint256[] memory t = _totals();
        usdc.mint(address(dist), 7e6);
        vm.deal(address(dist), address(dist).balance + 3 ether);
        khype.mint(address(dist), 5 ether);

        // not idle yet: a run's funding sitting here before its post cannot be sent back
        vm.prank(stranger);
        vm.expectRevert(IRewardDistributor.NotIdle.selector);
        dist.sweepSurplus(address(usdc));
        assertEq(dist.surplusSweepableAt(), uint64(block.timestamp) + CLAIM);

        vm.warp(block.timestamp + CLAIM);
        vm.expectEmit(true, true, true, true, address(dist));
        emit IRewardDistributor.SurplusSwept(address(usdc), 7e6);
        vm.prank(stranger);
        dist.sweepSurplus(address(usdc));
        vm.prank(stranger);
        dist.sweepSurplus(NATIVE);
        vm.prank(stranger);
        dist.sweepSurplus(address(khype));

        assertEq(usdc.balanceOf(vault), 7e6);
        assertEq(vault.balance, 3 ether);
        assertEq(khype.balanceOf(vault), 5 ether);
        assertEq(usdc.balanceOf(address(dist)), t[0]);
        assertEq(address(dist).balance, t[1]);
        assertEq(khype.balanceOf(address(dist)), t[2]);
        assertEq(dist.reserved(address(usdc)), t[0]);

        vm.expectRevert(IRewardDistributor.NoSurplus.selector);
        dist.sweepSurplus(address(usdc));
        // the epoch's own remainder still leaves only through sweepExpired
        dist.sweepExpired(1);
        assertEq(usdc.balanceOf(vault), 7e6 + t[0]);
        assertEq(dist.reserved(address(usdc)), 0);
    }

    function test_SweepSurplusIdleClockFromDeployThenLastPost() public {
        usdc.mint(address(dist), 1e6);
        // a fresh deployment's clock starts at its deployment
        RewardDistributor fresh = _deploy(publisher, guardian, vault, VETO, CLAIM, _assets(), _caps());
        assertEq(fresh.surplusSweepableAt(), uint64(block.timestamp) + CLAIM);
        uint64 at = dist.surplusSweepableAt();
        vm.warp(at - 1);
        vm.expectRevert(IRewardDistributor.NotIdle.selector);
        dist.sweepSurplus(address(usdc));
        // a post restarts the clock
        _postStandard(1);
        vm.warp(block.timestamp + 1);
        vm.expectRevert(IRewardDistributor.NotIdle.selector);
        dist.sweepSurplus(address(usdc));
        vm.warp(block.timestamp + CLAIM);
        dist.sweepSurplus(address(usdc));
        assertEq(usdc.balanceOf(vault), 1e6);
    }

    function testFuzz_SweepSurplusKeepsReservedCovered(uint256 extra, uint256 claimFirst) public {
        _postStandard(1);
        extra = bound(extra, 1, 1e30);
        usdc.mint(address(dist), extra);
        if (claimFirst % 2 == 1) {
            vm.warp(block.timestamp + VETO);
            dist.claim(1, alice, address(usdc), 100e6, _proof(0));
        }
        vm.warp(block.timestamp + CLAIM);
        dist.sweepSurplus(address(usdc));
        assertEq(usdc.balanceOf(vault), extra);
        assertEq(usdc.balanceOf(address(dist)), dist.reserved(address(usdc)));
    }

    function test_PostZeroRootReverts() public {
        vm.prank(publisher);
        vm.expectRevert(IRewardDistributor.ZeroRoot.selector);
        dist.postEpoch(1, bytes32(0), new uint256[](3));
    }

    function test_PostBadTotalsLength() public {
        vm.startPrank(publisher);
        vm.expectRevert(IRewardDistributor.BadTotalsLength.selector);
        dist.postEpoch(1, bytes32(uint256(1)), new uint256[](2));
        vm.expectRevert(IRewardDistributor.BadTotalsLength.selector);
        dist.postEpoch(1, bytes32(uint256(1)), new uint256[](4));
        vm.stopPrank();
    }

    // ---------------------------------------------------------------- R2

    function test_PostOverCapReverts() public {
        address[] memory a = _assets();
        uint256[] memory caps = _caps();
        for (uint256 i = 0; i < 3; ++i) {
            uint256[] memory t = new uint256[](3);
            t[i] = caps[i] + 1;
            _fund(t);
            vm.prank(publisher);
            vm.expectRevert(abi.encodeWithSelector(IRewardDistributor.OverCap.selector, a[i]));
            dist.postEpoch(uint64(1 + i), bytes32(uint256(1)), t);
            // exactly the cap is fine
            t[i] = caps[i];
            vm.prank(publisher);
            dist.postEpoch(uint64(1 + i), bytes32(uint256(1)), t);
            assertEq(dist.capPerEpoch(a[i]), caps[i]);
        }
    }

    // ---------------------------------------------------------------- R3

    function test_PostInsolventReverts() public {
        _standardLeaves();
        uint256[] memory t = _totals();
        address[] memory a = _assets();
        for (uint256 i = 0; i < 3; ++i) {
            uint256[] memory f = new uint256[](3);
            for (uint256 j = 0; j < 3; ++j) {
                f[j] = j == i ? t[j] - 1 : t[j];
            }
            RewardDistributor d = _deploy(publisher, guardian, vault, VETO, CLAIM, _assets(), _caps());
            usdc.mint(address(d), f[0]);
            vm.deal(address(d), f[1]);
            khype.mint(address(d), f[2]);
            vm.prank(publisher);
            vm.expectRevert(abi.encodeWithSelector(IRewardDistributor.Insolvent.selector, a[i]));
            d.postEpoch(1, root, t);
        }
    }

    function test_PostCountsEarlierReserved() public {
        _standardLeaves();
        uint256[] memory t = _totals();
        _fund(t); // funds for one epoch only
        vm.startPrank(publisher);
        dist.postEpoch(1, root, t);
        vm.expectRevert(abi.encodeWithSelector(IRewardDistributor.Insolvent.selector, address(usdc)));
        dist.postEpoch(2, root, t);
        vm.stopPrank();
        assertEq(dist.reserved(address(usdc)), t[0]);
        assertEq(dist.reserved(NATIVE), t[1]);
        assertEq(dist.reserved(address(khype)), t[2]);
        _fund(t);
        vm.prank(publisher);
        dist.postEpoch(2, root, t);
        assertEq(dist.reserved(address(usdc)), 2 * t[0]);
    }

    function test_NativeSolvencyUsesEthBalance() public {
        uint256[] memory t = new uint256[](3);
        t[1] = 5e18;
        vm.deal(address(dist), 5e18 - 1);
        vm.prank(publisher);
        vm.expectRevert(abi.encodeWithSelector(IRewardDistributor.Insolvent.selector, NATIVE));
        dist.postEpoch(1, bytes32(uint256(1)), t);
        // native HYPE arriving through receive() counts
        vm.deal(stranger, 1);
        vm.prank(stranger);
        (bool ok,) = address(dist).call{value: 1}("");
        assertTrue(ok);
        vm.prank(publisher);
        dist.postEpoch(1, bytes32(uint256(1)), t);
        assertEq(dist.reserved(NATIVE), 5e18);
    }

    // ---------------------------------------------------------------- R4

    function test_VetoOnlyGuardian() public {
        _postStandard(1);
        vm.prank(stranger);
        vm.expectRevert(IRewardDistributor.NotGuardian.selector);
        dist.veto(1);
        vm.prank(publisher);
        vm.expectRevert(IRewardDistributor.NotGuardian.selector);
        dist.veto(1);
        vm.prank(guardian);
        vm.expectRevert(IRewardDistributor.UnknownEpoch.selector);
        dist.veto(2);
        vm.prank(guardian);
        vm.expectEmit(address(dist));
        emit IRewardDistributor.EpochVetoed(1);
        dist.veto(1);
        vm.prank(guardian);
        vm.expectRevert(IRewardDistributor.EpochIsVetoed.selector);
        dist.veto(1);
        // veto cannot edit: root and postedAt are unchanged
        (bytes32 r,, bool v) = dist.epochs(1);
        assertEq(r, root);
        assertTrue(v);
    }

    function test_VetoAfterWindowReverts() public {
        _postStandard(1);
        vm.warp(block.timestamp + VETO - 1);
        vm.prank(guardian);
        dist.veto(1);
        _postStandard(2);
        vm.warp(block.timestamp + VETO);
        vm.prank(guardian);
        vm.expectRevert(IRewardDistributor.VetoWindowClosed.selector);
        dist.veto(2);
    }

    function test_VetoReleasesReserved() public {
        _postStandard(1);
        uint256[] memory t = _totals();
        assertEq(dist.reserved(address(usdc)), t[0]);
        vm.prank(guardian);
        dist.veto(1);
        assertEq(dist.reserved(address(usdc)), 0);
        assertEq(dist.reserved(NATIVE), 0);
        assertEq(dist.reserved(address(khype)), 0);
        // the same funds back a re-post under a higher epoch
        vm.prank(publisher);
        dist.postEpoch(2, root, t);
        assertEq(dist.reserved(NATIVE), t[1]);
    }

    function test_VetoedEpochUnclaimable() public {
        _postStandard(1);
        vm.prank(guardian);
        dist.veto(1);
        vm.warp(block.timestamp + VETO);
        vm.expectRevert(IRewardDistributor.EpochIsVetoed.selector);
        _claimLeaf(1, 0);
        vm.warp(block.timestamp + CLAIM);
        vm.expectRevert(IRewardDistributor.EpochIsVetoed.selector);
        dist.sweepExpired(1);
    }

    // ---------------------------------------------------------------- R5

    function test_ClaimBeforeWindowReverts() public {
        _postStandard(1);
        vm.expectRevert(IRewardDistributor.NotYetClaimable.selector);
        _claimLeaf(1, 0);
        vm.warp(block.timestamp + VETO - 1);
        vm.expectRevert(IRewardDistributor.NotYetClaimable.selector);
        _claimLeaf(1, 0);
        vm.warp(block.timestamp + 1);
        _claimLeaf(1, 0);
        vm.expectRevert(IRewardDistributor.UnknownEpoch.selector);
        dist.claim(9, alice, address(usdc), 100e6, _proof(0));
    }

    function test_ClaimBadProofReverts() public {
        _postStandard(1);
        vm.warp(block.timestamp + VETO);
        vm.expectRevert(IRewardDistributor.BadProof.selector);
        dist.claim(1, alice, address(usdc), 100e6, _proof(1));
        vm.expectRevert(IRewardDistributor.BadProof.selector);
        dist.claim(1, alice, address(usdc), 100e6, new bytes32[](0));
        vm.expectRevert(IRewardDistributor.ZeroAmount.selector);
        dist.claim(1, alice, address(usdc), 0, _proof(0));
        vm.expectRevert(IRewardDistributor.ZeroAddress.selector);
        dist.claim(1, address(0), address(usdc), 1, _proof(0));
        vm.expectRevert(abi.encodeWithSelector(IRewardDistributor.NotAllowed.selector, stranger));
        dist.claim(1, alice, stranger, 1, _proof(0));
    }

    function test_ClaimTwiceReverts() public {
        _postStandard(1);
        vm.warp(block.timestamp + VETO);
        _claimLeaf(1, 0);
        assertTrue(dist.isClaimed(1, alice, address(usdc)));
        assertFalse(dist.isClaimed(1, alice, NATIVE));
        vm.expectRevert(IRewardDistributor.AlreadyClaimed.selector);
        _claimLeaf(1, 0);
        // the account's other asset is a separate leaf
        _claimLeaf(1, 1);
    }

    function test_StrangerClaimPaysAccount() public {
        _postStandard(1);
        vm.warp(block.timestamp + VETO);
        vm.prank(stranger);
        vm.expectEmit(address(dist));
        emit IRewardDistributor.Claimed(1, bob, address(khype), 2e18);
        _claimLeaf(1, 2);
        assertEq(khype.balanceOf(bob), 2e18);
        assertEq(khype.balanceOf(stranger), 0);
        assertEq(dist.epochClaimed(1, address(khype)), 2e18);
        assertEq(dist.reserved(address(khype)), 0);
    }

    function test_ClaimNativeHype() public {
        _postStandard(1);
        vm.warp(block.timestamp + VETO);
        uint256 before = address(dist).balance;
        _claimLeaf(1, 1);
        _claimLeaf(1, 4);
        assertEq(alice.balance, 1e18);
        assertEq(carol.balance, 3e17);
        assertEq(address(dist).balance, before - 13e17);
        assertEq(dist.reserved(NATIVE), 0);
    }

    function test_ClaimKhype() public {
        _postStandard(1);
        vm.warp(block.timestamp + VETO);
        _claimLeaf(1, 2);
        assertEq(khype.balanceOf(bob), 2e18);
        assertEq(khype.balanceOf(address(dist)), 0);
    }

    function test_ClaimUsdc() public {
        _postStandard(1);
        vm.warp(block.timestamp + VETO);
        _claimLeaf(1, 0);
        _claimLeaf(1, 3);
        assertEq(usdc.balanceOf(alice), 100e6);
        assertEq(usdc.balanceOf(bob), 50e6);
        assertEq(dist.reserved(address(usdc)), 0);
        assertEq(dist.epochClaimed(1, address(usdc)), dist.epochTotal(1, address(usdc)));
    }

    /// @dev A root whose leaves sum above its posted total cannot spend another epoch's reserve.
    function test_ClaimAboveEpochTotalReverts() public {
        _postStandard(1); // fully funded and reserved
        _standardLeaves();
        uint256[] memory t = new uint256[](3);
        t[0] = 100e6 - 1; // under-declares alice's USDC leaf
        usdc.mint(address(dist), t[0]);
        vm.prank(publisher);
        dist.postEpoch(2, root, t);
        vm.warp(block.timestamp + VETO);
        vm.expectRevert(abi.encodeWithSelector(IRewardDistributor.Insolvent.selector, address(usdc)));
        _claimLeaf(2, 0);
        // an asset with a zero total is not claimable in that epoch
        vm.expectRevert(abi.encodeWithSelector(IRewardDistributor.Insolvent.selector, NATIVE));
        _claimLeaf(2, 1);
        _claimLeaf(1, 0);
    }

    // ---------------------------------------------------------------- R6

    function testFuzz_LeafBindsAccountAssetAmount(address otherAccount, uint8 assetPick, uint256 otherAmount, uint8 idx)
        public
    {
        _postStandard(1);
        vm.warp(block.timestamp + VETO);
        uint256 i = idx % leaves.length;
        RewardMerkle.Leaf memory l = leaves[i];
        address[] memory a = _assets();
        address otherAsset = a[assetPick % 3];
        bytes32[] memory p = _proof(i);

        if (otherAccount != l.account && otherAccount != address(0)) {
            vm.expectRevert(IRewardDistributor.BadProof.selector);
            dist.claim(1, otherAccount, l.asset, l.amount, p);
        }
        if (otherAsset != l.asset) {
            vm.expectRevert(IRewardDistributor.BadProof.selector);
            dist.claim(1, l.account, otherAsset, l.amount, p);
        }
        if (otherAmount != l.amount && otherAmount != 0) {
            vm.expectRevert(IRewardDistributor.BadProof.selector);
            dist.claim(1, l.account, l.asset, otherAmount, p);
        }
        uint256 before = _bal(l.asset, l.account);
        dist.claim(1, l.account, l.asset, l.amount, p);
        assertEq(_bal(l.asset, l.account) - before, l.amount);
    }

    // ---------------------------------------------------------------- R7

    function test_ClaimManyAllOrNothing() public {
        _postStandard(1);
        vm.warp(block.timestamp + VETO);
        IRewardDistributor.ClaimArgs[] memory items = new IRewardDistributor.ClaimArgs[](3);
        for (uint256 i = 0; i < 3; ++i) {
            RewardMerkle.Leaf memory l = leaves[i];
            items[i] = IRewardDistributor.ClaimArgs(1, l.account, l.asset, l.amount, _proof(i));
        }
        // last item bad: nothing is paid
        items[2].amount += 1;
        vm.expectRevert(IRewardDistributor.BadProof.selector);
        dist.claimMany(items);
        assertEq(usdc.balanceOf(alice), 0);
        assertEq(alice.balance, 0);
        assertFalse(dist.isClaimed(1, alice, address(usdc)));
        // duplicate item: reverts whole call
        items[2] = items[0];
        vm.expectRevert(IRewardDistributor.AlreadyClaimed.selector);
        dist.claimMany(items);
        // all good: paid in order
        items[2] = IRewardDistributor.ClaimArgs(1, bob, address(khype), 2e18, _proof(2));
        vm.prank(stranger);
        dist.claimMany(items);
        assertEq(usdc.balanceOf(alice), 100e6);
        assertEq(alice.balance, 1e18);
        assertEq(khype.balanceOf(bob), 2e18);
    }

    // ---------------------------------------------------------------- R8

    function test_SweepBeforeExpiryReverts() public {
        _postStandard(1);
        vm.warp(block.timestamp + CLAIM - 1);
        vm.expectRevert(IRewardDistributor.NotExpired.selector);
        dist.sweepExpired(1);
        vm.expectRevert(IRewardDistributor.UnknownEpoch.selector);
        dist.sweepExpired(2);
    }

    function test_SweepMovesRemainder() public {
        _postStandard(1);
        vm.warp(block.timestamp + VETO);
        _claimLeaf(1, 0); // alice USDC 100e6
        _claimLeaf(1, 4); // carol HYPE 3e17
        // a donation stays as surplus and is not swept
        usdc.mint(address(dist), 7);
        vm.warp(block.timestamp + CLAIM);
        vm.expectEmit(address(dist));
        emit IRewardDistributor.Swept(1, address(usdc), 50e6);
        vm.expectEmit(address(dist));
        emit IRewardDistributor.Swept(1, NATIVE, 1e18);
        vm.expectEmit(address(dist));
        emit IRewardDistributor.Swept(1, address(khype), 2e18);
        vm.prank(stranger);
        dist.sweepExpired(1);
        assertEq(usdc.balanceOf(vault), 50e6);
        assertEq(vault.balance, 1e18);
        assertEq(khype.balanceOf(vault), 2e18);
        assertEq(usdc.balanceOf(address(dist)), 7);
        assertEq(dist.reserved(address(usdc)), 0);
        assertEq(dist.reserved(NATIVE), 0);
        assertEq(dist.reserved(address(khype)), 0);
        assertTrue(dist.epochSwept(1));
        vm.expectRevert(IRewardDistributor.Expired.selector);
        dist.sweepExpired(1);
    }

    function test_ClaimAfterSweepReverts() public {
        _postStandard(1);
        vm.warp(block.timestamp + CLAIM);
        // expired but not swept yet: claims already closed
        vm.expectRevert(IRewardDistributor.Expired.selector);
        _claimLeaf(1, 0);
        dist.sweepExpired(1);
        vm.expectRevert(IRewardDistributor.Expired.selector);
        _claimLeaf(1, 0);
    }

    // ---------------------------------------------------------------- R9

    function test_RejectingReceiverOnlyBlocksItself() public {
        address rej = address(new RejectingReceiver());
        delete leaves;
        leaves.push(RewardMerkle.Leaf(rej, NATIVE, 1e18));
        leaves.push(RewardMerkle.Leaf(alice, NATIVE, 2e18));
        _build();
        uint256[] memory t = _totals();
        _fund(t);
        vm.prank(publisher);
        dist.postEpoch(1, root, t);
        vm.warp(block.timestamp + VETO);
        vm.expectRevert(IRewardDistributor.NativeSendFailed.selector);
        _claimLeaf(1, 0);
        _claimLeaf(1, 1);
        assertEq(alice.balance, 2e18);
        assertEq(dist.reserved(NATIVE), 1e18);
        // the stuck leaf goes to the vault at expiry
        vm.warp(block.timestamp + CLAIM);
        dist.sweepExpired(1);
        assertEq(vault.balance, 1e18);
    }

    function test_BlacklistedOnlyBlocksItself() public {
        _postStandard(1);
        usdc.blacklist(alice);
        vm.warp(block.timestamp + VETO);
        vm.expectRevert(abi.encodeWithSelector(MockUSDC.Blacklisted.selector, alice));
        _claimLeaf(1, 0);
        _claimLeaf(1, 3);
        _claimLeaf(1, 1); // alice's native leaf is unaffected
        assertEq(usdc.balanceOf(bob), 50e6);
        assertEq(alice.balance, 1e18);
        assertFalse(dist.isClaimed(1, alice, address(usdc)));
    }

    // ---------------------------------------------------------------- R10

    function test_MerkleVectorFromTs() public {
        string memory json = vm.readFile(string.concat(vm.projectRoot(), "/test/fixtures/reward-vector.json"));
        bytes32 vRoot = json.readBytes32(".root");
        address[] memory a = json.readAddressArray(".assets");
        uint256[] memory t = json.readUintArray(".totals");
        assertEq(a.length, 3);
        assertEq(a[0], 0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65);
        assertEq(a[1], NATIVE);
        assertEq(a[2], 0x248888D396A546A69A188f3Deb476964e581E9d0);

        // the launch assets at their real addresses (test tokens etched there)
        deployCodeTo("MockUSDC.sol:MockUSDC", a[0]);
        deployCodeTo("MockERC20.sol:MockERC20", abi.encode("Kinetiq Staked HYPE", "kHYPE", uint8(18)), a[2]);
        uint256[] memory caps = _caps();
        RewardDistributor d = _deploy(publisher, guardian, vault, VETO, CLAIM, a, caps);
        MockUSDC(a[0]).mint(address(d), t[0]);
        vm.deal(address(d), t[1]);
        MockERC20(a[2]).mint(address(d), t[2]);
        vm.prank(publisher);
        d.postEpoch(1, vRoot, t);
        vm.warp(block.timestamp + VETO);

        uint256 n;
        for (uint256 i = 0; i < 64; ++i) {
            string memory k = string.concat(".leaves[", vm.toString(i), "]");
            if (!vm.keyExistsJson(json, k)) break;
            address account = json.readAddress(string.concat(k, ".account"));
            address asset = json.readAddress(string.concat(k, ".asset"));
            uint256 amount = vm.parseUint(json.readString(string.concat(k, ".amount")));
            bytes32 leaf = json.readBytes32(string.concat(k, ".leaf"));
            bytes32[] memory p = json.readBytes32Array(string.concat(k, ".proof"));
            assertEq(RewardMerkle.leafHash(account, asset, amount), leaf, "leaf hash");
            assertTrue(MerkleProof.verify(p, vRoot, leaf), "proof");
            uint256 before = _bal(asset, account);
            d.claim(1, account, asset, amount, p);
            assertEq(_bal(asset, account) - before, amount);
            ++n;
        }
        assertEq(n, 7);
        assertEq(d.reserved(a[0]) + d.reserved(a[1]) + d.reserved(a[2]), 0);
    }

    // ---------------------------------------------------------------- R11

    /// @dev Every state-changing selector, called by publisher, guardian and a stranger with fuzzed arguments (and
    ///      with real proofs re-pointed at the caller), at a fuzzed time: no posted-leaf funds reach anyone but the
    ///      leaf's account or the vault.
    function testFuzz_NoFunctionRedirectsLeaf(bytes32 seed, uint64 warpBy) public {
        _redirectScan(seed, warpBy);
    }

    function test_NoFunctionRedirectsLeaf() public {
        for (uint256 s = 0; s < 8; ++s) {
            uint256 id = vm.snapshotState();
            _redirectScan(keccak256(abi.encode(s)), uint64(s * 30 days + s * 1800));
            vm.revertToState(id);
        }
    }

    function _redirectScan(bytes32 seed, uint64 warpBy) internal {
        _postStandard(1);
        address[] memory a = _assets();
        address[3] memory callers = [publisher, guardian, stranger];
        uint256[3] memory start;
        for (uint256 k = 0; k < 3; ++k) {
            start[k] = _bal(a[k], address(dist));
        }
        vm.warp(block.timestamp + (warpBy % (CLAIM + 30 days)));

        for (uint256 c = 0; c < 3; ++c) {
            for (uint256 f = 0; f < 6; ++f) {
                seed = keccak256(abi.encode(seed, c, f));
                uint256 li = uint256(seed) % leaves.length;
                RewardMerkle.Leaf memory l = leaves[li];
                address who = callers[c];
                bytes memory data;
                if (f == 0) {
                    uint256[] memory t = new uint256[](3);
                    t[uint256(seed) % 3] = uint256(seed) % 1e18;
                    data = abi.encodeCall(dist.postEpoch, (uint64(uint256(seed) % 4), seed, t));
                } else if (f == 1) {
                    data = abi.encodeCall(dist.veto, (1));
                } else if (f == 2) {
                    data = abi.encodeCall(dist.claim, (1, who, l.asset, l.amount, _proof(li)));
                } else if (f == 3) {
                    IRewardDistributor.ClaimArgs[] memory items = new IRewardDistributor.ClaimArgs[](1);
                    items[0] = IRewardDistributor.ClaimArgs(1, who, l.asset, l.amount, _proof(li));
                    data = abi.encodeCall(dist.claimMany, (items));
                } else if (f == 4) {
                    data = abi.encodeCall(dist.sweepExpired, (1));
                } else {
                    data = abi.encodeCall(dist.claim, (1, l.account, l.asset, l.amount, _proof(li)));
                }
                vm.prank(who);
                (bool ok,) = address(dist).call(data);
                ok;
            }
        }
        // conservation: the distributor's loss equals what leaf accounts and the vault gained; callers got nothing
        for (uint256 k = 0; k < 3; ++k) {
            uint256 outflow = start[k] - _bal(a[k], address(dist));
            uint256 toLeaves = _bal(a[k], alice) + _bal(a[k], bob) + _bal(a[k], carol);
            assertEq(outflow, toLeaves + _bal(a[k], vault), "outflow");
            for (uint256 c = 0; c < 3; ++c) {
                assertEq(_bal(a[k], callers[c]), 0, "caller gained");
            }
        }
    }

    // ---------------------------------------------------------------- R12

    function test_ReentrantReceiverCannotDoubleClaim() public {
        ReentrantReceiver r = new ReentrantReceiver();
        delete leaves;
        leaves.push(RewardMerkle.Leaf(address(r), NATIVE, 1e18));
        leaves.push(RewardMerkle.Leaf(alice, NATIVE, 1e18));
        _build();
        uint256[] memory t = _totals();
        _fund(t);
        vm.prank(publisher);
        dist.postEpoch(1, root, t);
        r.arm(dist, 1, 1e18, _proof(0));
        vm.warp(block.timestamp + VETO);
        _claimLeaf(1, 0);
        assertTrue(r.attempted());
        assertFalse(r.reentryOk());
        assertEq(address(r).balance, 1e18);
        assertEq(address(dist).balance, 1e18);
        assertEq(dist.reserved(NATIVE), 1e18);
    }

    // ---------------------------------------------------------------- R13

    function deployExt(uint64 vw, uint64 cw, address[] memory assets, uint256[] memory caps)
        external
        returns (RewardDistributor)
    {
        return new RewardDistributor(publisher, guardian, vault, vw, cw, assets, caps);
    }

    /// @dev ind1-L4: claims open at postedAt + vetoWindow and close at postedAt + claimWindow, so equal windows (1 day
    /// each was accepted before) leave no claim time at all.
    function test_ind1L4_ClaimWindowMustExceedVetoWindow() public {
        address[] memory a = _assets();
        uint256[] memory c = _caps();
        // Through an external self-call: with dynamic test linking `new` runs as a cheatcode, and a revert there ends
        // the test function itself (expectRevert would match it and skip every later line).
        vm.expectRevert(IRewardDistributor.BadConfig.selector);
        this.deployExt(1 days, 1 days, a, c);
        RewardDistributor d = this.deployExt(1 days, 1 days + 1, a, c); // one second of claim time is accepted
        assertEq(d.claimWindow(), 1 days + 1);
    }

    // One test per case (BACKLOG 30): after the first expected constructor revert the test ended as a pass, so the
    // later cases in the old single test never ran.
    function test_ConstructorRejectsBadConfig_ZeroPublisher() public {
        address[] memory a = _assets();
        uint256[] memory c = _caps();
        vm.expectRevert(IRewardDistributor.ZeroAddress.selector);
        _deploy(address(0), guardian, vault, VETO, CLAIM, a, c);
    }

    function test_ConstructorRejectsBadConfig_ZeroGuardian() public {
        address[] memory a = _assets();
        uint256[] memory c = _caps();
        vm.expectRevert(IRewardDistributor.ZeroAddress.selector);
        _deploy(publisher, address(0), vault, VETO, CLAIM, a, c);
    }

    function test_ConstructorRejectsBadConfig_ZeroVault() public {
        address[] memory a = _assets();
        uint256[] memory c = _caps();
        vm.expectRevert(IRewardDistributor.ZeroAddress.selector);
        _deploy(publisher, guardian, address(0), VETO, CLAIM, a, c);
    }

    function test_ConstructorRejectsBadConfig_VetoTooShort() public {
        address[] memory a = _assets();
        uint256[] memory c = _caps();
        vm.expectRevert(IRewardDistributor.BadConfig.selector);
        _deploy(publisher, guardian, vault, 59, CLAIM, a, c);
    }

    function test_ConstructorRejectsBadConfig_VetoTooLong() public {
        address[] memory a = _assets();
        uint256[] memory c = _caps();
        vm.expectRevert(IRewardDistributor.BadConfig.selector);
        _deploy(publisher, guardian, vault, 1 days + 1, CLAIM, a, c);
    }

    function test_ConstructorRejectsBadConfig_ClaimTooShort() public {
        address[] memory a = _assets();
        uint256[] memory c = _caps();
        vm.expectRevert(IRewardDistributor.BadConfig.selector);
        _deploy(publisher, guardian, vault, VETO, 1 days - 1, a, c);
    }

    function test_ConstructorRejectsBadConfig_NoAssets() public {
        address[] memory a = _assets();
        uint256[] memory c = _caps();
        vm.expectRevert(IRewardDistributor.BadConfig.selector);
        _deploy(publisher, guardian, vault, VETO, CLAIM, new address[](0), new uint256[](0));
    }

    function test_ConstructorRejectsBadConfig_TotalsLength() public {
        address[] memory a = _assets();
        uint256[] memory c = _caps();
        vm.expectRevert(IRewardDistributor.BadTotalsLength.selector);
        _deploy(publisher, guardian, vault, VETO, CLAIM, a, new uint256[](2));
    }

    function test_ConstructorRejectsBadConfig_DuplicateUsdc() public {
        address[] memory a = _assets();
        uint256[] memory c = _caps();
        a[2] = address(usdc);
        vm.expectRevert(IRewardDistributor.BadConfig.selector);
        _deploy(publisher, guardian, vault, VETO, CLAIM, a, c);
    }

    function test_ConstructorRejectsBadConfig_DuplicateNative() public {
        address[] memory a = _assets();
        uint256[] memory c = _caps();
        a[2] = NATIVE;
        vm.expectRevert(IRewardDistributor.BadConfig.selector);
        _deploy(publisher, guardian, vault, VETO, CLAIM, a, c);
    }

    function test_ConstructorRejectsBadConfig_AssetNoCode() public {
        address[] memory a = _assets();
        uint256[] memory c = _caps();
        a[2] = stranger;
        vm.expectRevert(IRewardDistributor.BadConfig.selector);
        _deploy(publisher, guardian, vault, VETO, CLAIM, a, c);
    }

    function test_ConstructorRejectsBadConfig_ZeroCap() public {
        address[] memory a = _assets();
        uint256[] memory c = _caps();
        c[1] = 0;
        vm.expectRevert(IRewardDistributor.BadConfig.selector);
        _deploy(publisher, guardian, vault, VETO, CLAIM, a, c);
    }

    function test_ConstructorBoundsInclusiveAndViews() public {
        _deploy(publisher, guardian, vault, 60, 1 days, _assets(), _caps()); // bounds are inclusive
        // views reflect the config
        assertEq(dist.NATIVE(), address(0));
        assertEq(dist.publisher(), publisher);
        assertEq(dist.guardian(), guardian);
        assertEq(dist.vault(), vault);
        assertEq(dist.vetoWindow(), VETO);
        assertEq(dist.claimWindow(), CLAIM);
        assertEq(dist.assetCount(), 3);
        assertEq(dist.assetAt(0), address(usdc));
        assertEq(dist.assetAt(1), NATIVE);
        assertEq(dist.assetAt(2), address(khype));
    }
}
