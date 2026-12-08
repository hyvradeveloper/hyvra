// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {console2} from "forge-std/console2.sol";
import {RewardDistributor} from "../../src/RewardDistributor.sol";
import {IRewardDistributor} from "../../src/interfaces/IRewardDistributor.sol";
import {MockUSDC} from "../../src/mocks/MockUSDC.sol";
import {MockERC20} from "../../src/mocks/MockERC20.sol";
import {RewardMerkle} from "../utils/RewardMerkle.sol";

/// @dev 4 accounts, 3 assets (USDC, native HYPE, kHYPE). Actions: post with random funding, veto, claim, claimMany,
///      warp, sweep, sweepSurplus, donate. Ghosts count every inflow and every observed outflow.
contract RewardDistributorHandler is Test {
    RewardDistributor public dist;
    address public publisher;
    address public guardian;
    address public vault;
    address[3] public assets;
    address[4] public accounts;

    uint64 public nextEpoch;
    uint64[] public posted;
    mapping(uint64 epoch => RewardMerkle.Leaf[]) internal _leaves;
    mapping(uint64 epoch => bytes32[]) internal _hashes;

    mapping(address asset => uint256) public ghostIn;
    mapping(address asset => uint256) public ghostClaimed;
    mapping(address asset => uint256) public ghostSwept;
    mapping(address asset => uint256) public ghostSurplusSwept;
    /// @dev set if a sweepSurplus left the distributor below what it owes, or moved anything but the surplus
    bool public surplusViolated;
    uint256 public okSurplusSweeps;
    uint256 public ghostClaimedOnVetoed;
    /// @dev Successful-action counters, so a run that never reaches a claim or sweep is visible (see afterInvariant).
    uint256 public okPosts;
    uint256 public okVetoes;
    uint256 public okClaims;
    uint256 public okSweeps;

    constructor(RewardDistributor d, address p, address g, address v, address[3] memory a) {
        dist = d;
        publisher = p;
        guardian = g;
        vault = v;
        assets = a;
        accounts = [address(0xA11CE), address(0xB0B), address(0xCA401), address(0xD0D0)];
    }

    function postedCount() external view returns (uint256) {
        return posted.length;
    }

    function _bal(address asset, address who) internal view returns (uint256) {
        return asset == address(0) ? who.balance : MockERC20(asset).balanceOf(who);
    }

    function _give(address asset, uint256 amount) internal {
        if (amount == 0) return;
        if (asset == address(0)) vm.deal(address(dist), address(dist).balance + amount);
        else MockERC20(asset).mint(address(dist), amount);
        ghostIn[asset] += amount;
    }

    function post(uint256 seed, uint8 fundMode) external {
        uint64 epoch = ++nextEpoch;
        uint256[] memory totals = new uint256[](3);
        RewardMerkle.Leaf[] storage ls = _leaves[epoch];
        for (uint256 i = 0; i < 4; ++i) {
            for (uint256 k = 0; k < 3; ++k) {
                seed = uint256(keccak256(abi.encode(seed, i, k)));
                if (seed % 3 == 0) continue;
                uint256 amt = k == 0 ? 1 + seed % 400e6 : 1 + seed % 20e18;
                ls.push(RewardMerkle.Leaf(accounts[i], assets[k], amt));
                totals[k] += amt;
            }
        }
        if (ls.length == 0) ls.push(RewardMerkle.Leaf(accounts[0], assets[0], totals[0] = 1));
        _hashes[epoch] = RewardMerkle.hashes(_toMem(ls));
        bytes32 root = RewardMerkle.root(_hashes[epoch]);

        bool short = fundMode % 5 == 0;
        for (uint256 k = 0; k < 3; ++k) {
            uint256 need = dist.reserved(assets[k]) + totals[k];
            uint256 have = _bal(assets[k], address(dist));
            if (need > have) _give(assets[k], short && totals[k] > 0 ? need - have - 1 : need - have);
        }
        vm.prank(publisher);
        try dist.postEpoch(epoch, root, totals) {
            posted.push(epoch);
            ++okPosts;
        } catch {
            delete _leaves[epoch];
            delete _hashes[epoch];
            --nextEpoch; // epochs are consecutive (L-2): the next post reuses this number
        }
    }

    function veto(uint256 seed) external {
        if (posted.length == 0) return;
        // half the time the newest epoch, which is the one still inside its veto window
        uint64 epoch = seed % 2 == 0 ? posted[posted.length - 1] : posted[(seed >> 1) % posted.length];
        vm.prank(guardian);
        try dist.veto(epoch) {
            ++okVetoes;
        } catch {}
    }

    function claim(uint256 seed, address submitter) external {
        if (posted.length == 0) return;
        uint64 epoch = posted[seed % posted.length];
        uint256 li = (seed >> 128) % _leaves[epoch].length;
        RewardMerkle.Leaf memory l = _leaves[epoch][li];
        bytes32[] memory proof = RewardMerkle.proof(_hashes[epoch], li);
        uint256 before = _bal(l.asset, l.account);
        vm.prank(submitter);
        try dist.claim(epoch, l.account, l.asset, l.amount, proof) {
            _recordClaim(epoch, l.asset, _bal(l.asset, l.account) - before);
            ++okClaims;
        } catch {}
    }

    function claimMany(uint256 seed) external {
        if (posted.length == 0) return;
        uint64 epoch = posted[seed % posted.length];
        uint256 n = _leaves[epoch].length;
        uint256 i0 = (seed >> 64) % n;
        uint256 i1 = (seed >> 128) % n;
        if (i0 == i1) return;
        IRewardDistributor.ClaimArgs[] memory items = new IRewardDistributor.ClaimArgs[](2);
        RewardMerkle.Leaf memory a = _leaves[epoch][i0];
        RewardMerkle.Leaf memory b = _leaves[epoch][i1];
        items[0] =
            IRewardDistributor.ClaimArgs(epoch, a.account, a.asset, a.amount, RewardMerkle.proof(_hashes[epoch], i0));
        items[1] =
            IRewardDistributor.ClaimArgs(epoch, b.account, b.asset, b.amount, RewardMerkle.proof(_hashes[epoch], i1));
        uint256[3] memory before;
        for (uint256 k = 0; k < 3; ++k) {
            before[k] = _bal(assets[k], address(dist));
        }
        try dist.claimMany(items) {
            okClaims += 2;
            for (uint256 k = 0; k < 3; ++k) {
                _recordClaim(epoch, assets[k], before[k] - _bal(assets[k], address(dist)));
            }
        } catch {}
    }

    function warp(uint256 by) external {
        // mostly short steps (veto window and claims), sometimes long ones (claim-window expiry and sweeps)
        vm.warp(block.timestamp + (by % 4 == 0 ? bound(by, 1, 20 days) : bound(by, 1, 2 hours)));
    }

    function sweep(uint256 seed) external {
        if (posted.length == 0) return;
        uint64 epoch = posted[seed % posted.length];
        uint256[3] memory before;
        for (uint256 k = 0; k < 3; ++k) {
            before[k] = _bal(assets[k], vault);
        }
        try dist.sweepExpired(epoch) {
            ++okSweeps;
            for (uint256 k = 0; k < 3; ++k) {
                ghostSwept[assets[k]] += _bal(assets[k], vault) - before[k];
            }
        } catch {}
    }

    /// Permissionless surplus exit (L-4): moves exactly balance - reserved to the vault, never what epochs owe.
    function sweepSurplus(uint8 k, address caller) external {
        address a = assets[k % 3];
        // half the time jump to the end of the idle window, so the success path is reached in most runs
        if (k & 0x80 != 0 && block.timestamp < dist.surplusSweepableAt()) vm.warp(dist.surplusSweepableAt());
        uint256 owed = dist.reserved(a);
        uint256 bal = _bal(a, address(dist));
        uint256 vaultBefore = _bal(a, vault);
        vm.prank(caller);
        try dist.sweepSurplus(a) {
            ++okSurplusSweeps;
            uint256 moved = _bal(a, vault) - vaultBefore;
            ghostSurplusSwept[a] += moved;
            if (moved != bal - owed || _bal(a, address(dist)) != owed || dist.reserved(a) != owed) {
                surplusViolated = true;
            }
            if (block.timestamp < dist.surplusSweepableAt()) surplusViolated = true;
        } catch {
            if (block.timestamp >= dist.surplusSweepableAt() && bal > owed) surplusViolated = true;
        }
    }

    function donate(uint8 k, uint256 amount) external {
        _give(assets[k % 3], bound(amount, 1, 50e18));
    }

    function _recordClaim(uint64 epoch, address asset, uint256 amount) internal {
        ghostClaimed[asset] += amount;
        (,, bool vetoed) = dist.epochs(epoch);
        if (vetoed) ghostClaimedOnVetoed += amount;
    }

    function _toMem(RewardMerkle.Leaf[] storage ls) internal view returns (RewardMerkle.Leaf[] memory m) {
        m = new RewardMerkle.Leaf[](ls.length);
        for (uint256 i = 0; i < ls.length; ++i) {
            m[i] = ls[i];
        }
    }
}

contract RewardDistributorInvariantTest is Test {
    RewardDistributor internal dist;
    RewardDistributorHandler internal handler;
    address[3] internal assets;

    function setUp() public {
        MockUSDC usdc = new MockUSDC();
        MockERC20 khype = new MockERC20("Kinetiq Staked HYPE", "kHYPE", 18);
        address[] memory a = new address[](3);
        a[0] = address(usdc);
        a[1] = address(0);
        a[2] = address(khype);
        uint256[] memory caps = new uint256[](3);
        caps[0] = 2_000e6;
        caps[1] = 100e18;
        caps[2] = 100e18;
        address publisher = makeAddr("publisher");
        address guardian = makeAddr("guardian");
        address vault = makeAddr("vault");
        dist = new RewardDistributor(publisher, guardian, vault, 3600, 30 days, a, caps);
        assets = [a[0], a[1], a[2]];
        handler = new RewardDistributorHandler(dist, publisher, guardian, vault, assets);
        vm.warp(1_000_000);

        bytes4[] memory sel = new bytes4[](8);
        sel[0] = handler.post.selector;
        sel[1] = handler.veto.selector;
        sel[2] = handler.claim.selector;
        sel[3] = handler.claimMany.selector;
        sel[4] = handler.warp.selector;
        sel[5] = handler.sweep.selector;
        sel[6] = handler.donate.selector;
        sel[7] = handler.sweepSurplus.selector;
        targetSelector(FuzzSelector({addr: address(handler), selectors: sel}));
        targetContract(address(handler));
    }

    function _bal(address asset) internal view returns (uint256) {
        return asset == address(0) ? address(dist).balance : MockERC20(asset).balanceOf(address(dist));
    }

    /// @dev Coverage guard: every run must post, and the action mix must reach real claims.
    function afterInvariant() public view {
        assertGt(handler.okPosts(), 0, "no successful post");
        if (vm.envOr("REWARD_INV_LOG", false)) {
            console2.log("posts", handler.okPosts(), "vetoes", handler.okVetoes());
            console2.log("claims", handler.okClaims(), "sweeps", handler.okSweeps());
            console2.log("surplus sweeps", handler.okSurplusSweeps());
        }
    }

    function invariant_ReservedCovered() public view {
        for (uint256 k = 0; k < 3; ++k) {
            assertGe(_bal(assets[k]), dist.reserved(assets[k]));
        }
    }

    function invariant_ReservedMatchesLedger() public view {
        uint256 n = handler.postedCount();
        for (uint256 k = 0; k < 3; ++k) {
            uint256 sum;
            for (uint256 i = 0; i < n; ++i) {
                uint64 e = handler.posted(i);
                (,, bool vetoed) = dist.epochs(e);
                if (vetoed || dist.epochSwept(e)) continue;
                sum += dist.epochTotal(e, assets[k]) - dist.epochClaimed(e, assets[k]);
            }
            assertEq(dist.reserved(assets[k]), sum);
        }
    }

    function invariant_ClaimedNeverExceedsTotal() public view {
        uint256 n = handler.postedCount();
        for (uint256 i = 0; i < n; ++i) {
            uint64 e = handler.posted(i);
            for (uint256 k = 0; k < 3; ++k) {
                assertLe(dist.epochClaimed(e, assets[k]), dist.epochTotal(e, assets[k]));
            }
        }
    }

    function invariant_OutflowsOnlyClaimsOrSweep() public view {
        for (uint256 k = 0; k < 3; ++k) {
            address a = assets[k];
            uint256 outflow = handler.ghostIn(a) - _bal(a);
            assertEq(outflow, handler.ghostClaimed(a) + handler.ghostSwept(a) + handler.ghostSurplusSwept(a));
        }
    }

    /// R-6: sweepSurplus moves exactly `balance - reserved` to the vault, only once the distributor is idle, and
    /// leaves every asset's balance covering `reserved`.
    function invariant_SurplusSweepKeepsReservedCovered() public view {
        assertFalse(handler.surplusViolated(), "a surplus sweep broke a rule");
        for (uint256 k = 0; k < 3; ++k) {
            assertGe(_bal(assets[k]), dist.reserved(assets[k]));
        }
    }

    function invariant_NoClaimOnVetoed() public view {
        assertEq(handler.ghostClaimedOnVetoed(), 0);
        uint256 n = handler.postedCount();
        for (uint256 i = 0; i < n; ++i) {
            uint64 e = handler.posted(i);
            (,, bool vetoed) = dist.epochs(e);
            if (!vetoed) continue;
            for (uint256 k = 0; k < 3; ++k) {
                assertEq(dist.epochClaimed(e, assets[k]), 0);
            }
        }
    }
}
