// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {DeployPhase1} from "../../script/DeployPhase1.s.sol";
import {DeployPhase2} from "../../script/DeployPhase2.s.sol";
import {Config, Deployed, Phase2, Roles} from "../../script/DeployConfig.sol";
import {PerksBucket} from "../../src/PerksBucket.sol";
import {RewardDistributor} from "../../src/RewardDistributor.sol";
import {RewardVault} from "../../src/RewardVault.sol";
import {FeeSplitter} from "../../src/FeeSplitter.sol";
import {ReloadEscrow} from "../../src/ReloadEscrow.sol";
import {HyperAddressRegistry} from "../../src/HyperAddressRegistry.sol";
import {NumberRegistry} from "../../src/NumberRegistry.sol";
import {AutoReloadPolicy} from "../../src/AutoReloadPolicy.sol";
import {HYVRStaking} from "../../src/HYVRStaking.sol";
import {HyvrBurner} from "../../src/HyvrBurner.sol";
import {IReloadEscrow} from "../../src/interfaces/IReloadEscrow.sol";
import {IRewardVault} from "../../src/interfaces/IRewardVault.sol";
import {IPerksBucket} from "../../src/interfaces/IPerksBucket.sol";
import {MockERC20} from "../../src/mocks/MockERC20.sol";
import {MockKyberRouter} from "../mocks/MockKyberRouter.sol";
import {RewardMerkle} from "../utils/RewardMerkle.sol";

/// @notice The plans/03 rehearsal: phase 1 -> reloads -> fill -> split -> draws -> epoch (USDC, native, kHYPE) ->
///         claims -> mock HYVR -> phase 2 -> Safe sets both targets -> perks to staking to vault -> burn -> stake ->
///         tiers -> a second epoch. Shared by the anvil test below and the Elysium fork test.
abstract contract RehearsalBase is Test {
    DeployPhase1 internal s1;
    DeployPhase2 internal s2;
    Config internal c;
    Deployed internal d;
    Phase2 internal p2;
    MockKyberRouter internal burnRouter; // the HYVR pool stand-in
    bool internal burnWired;

    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");
    address internal carol = makeAddr("carol");
    address internal holder = makeAddr("hyvrHolder");

    function _setUpScripts(string memory configFile) internal {
        s1 = new DeployPhase1();
        s2 = new DeployPhase2();
        c = s1.parseConfigJson(vm.readFile(string.concat(vm.projectRoot(), "/config/", configFile)));
        Roles memory r;
        r.filler = makeAddr("filler");
        r.runner = makeAddr("runner");
        r.swapExecutor = makeAddr("swapExecutor");
        r.reserveBridge = makeAddr("reserveBridge");
        r.burnKeeper = makeAddr("burnKeeper");
        r.guardian = makeAddr("guardianSafe");
        r.treasury = makeAddr("treasury");
        r.settlement = makeAddr("settlement");
        r.admin = makeAddr("adminSafe");
        c.roles = r;
    }

    /// @dev Fund an account with an ERC20 (mint on mocks, storage write on the fork).
    function _fund(address token, address to, uint256 amount) internal virtual {
        deal(token, to, IERC20(token).balanceOf(to) + amount);
    }

    /// @dev Phase 2 burn router: the mock router (no $HYVR pool exists in a rehearsal, on anvil or on the fork).
    function _phase2Inputs() internal view virtual returns (Deployed memory p1) {
        p1 = d;
        p1.kyberRouter = address(burnRouter);
    }

    function _phase1() internal {
        d = s1.deployAll(c);
        burnRouter = new MockKyberRouter();
    }

    function _reloadsFillSplit() internal returns (uint256 perks, uint256 burnSlice) {
        ReloadEscrow e = ReloadEscrow(d.reloadEscrow);
        bytes32 cardA = keccak256("card-alice");
        bytes32 cardB = keccak256("card-bob");
        vm.startPrank(c.roles.filler);
        e.bindCard(cardA, alice);
        e.bindCard(cardB, bob);
        vm.stopPrank();

        uint256 settleBefore = IERC20(d.usdc).balanceOf(c.roles.settlement);
        uint256 idA = _open(e, alice, cardA, 100e6, "order-a");
        uint256 idB = _open(e, bob, cardB, 200e6, "order-b");
        vm.startPrank(c.roles.filler);
        e.fill(idA, keccak256("provider-a"));
        e.fill(idB, keccak256("provider-b"));
        vm.stopPrank();
        assertEq(IERC20(d.usdc).balanceOf(c.roles.settlement) - settleBefore, 300e6, "settlement got the reloads");

        uint256 fees = IERC20(d.usdc).balanceOf(d.feeSplitter);
        assertEq(fees, 300e6 * uint256(c.feeBps) / 10_000, "fees at the splitter");
        uint256 vaultBefore = IERC20(d.usdc).balanceOf(d.rewardVault);
        uint256 total = FeeSplitter(d.feeSplitter).split();
        assertEq(total, fees);
        assertEq(IERC20(d.usdc).balanceOf(d.rewardVault) - vaultBefore, fees * 8000 / 10_000, "80% to the pool");
        perks = PerksBucket(d.perksBucket).perksHeld();
        burnSlice = PerksBucket(d.perksBucket).burnHeld();
        assertGt(perks, 0);
        assertGt(burnSlice, 0);
    }

    function _open(ReloadEscrow e, address who, bytes32 card, uint256 amount, string memory ref)
        internal
        returns (uint256 id)
    {
        (, uint256 total) = e.quote(amount);
        _fund(d.usdc, who, total);
        vm.startPrank(who);
        IERC20(d.usdc).approve(address(e), total);
        id = e.open(card, amount, keccak256(bytes(ref)));
        vm.stopPrank();
    }

    /// @dev Runner draws the three routes, the swap executor's buys are simulated by funding the distributor, the
    ///      publisher posts one root with USDC, native and kHYPE leaves, and every leaf is claimed after the window.
    function _epochThreeAssets(uint64 epoch) internal {
        RewardVault v = RewardVault(payable(d.rewardVault));
        RewardDistributor dist = RewardDistributor(payable(d.rewardDistributor));
        uint256 pool = IERC20(d.usdc).balanceOf(d.rewardVault);
        uint256 each = pool / 3;
        vm.startPrank(c.roles.runner);
        v.draw(IRewardVault.Route.ElysiumUsdc, epoch, each, keccak256("draw-usdc"));
        v.draw(IRewardVault.Route.ElysiumHype, epoch, each, keccak256("draw-hype"));
        v.draw(IRewardVault.Route.ElysiumKhype, epoch, each, keccak256("draw-khype"));
        vm.stopPrank();
        assertEq(IERC20(d.usdc).balanceOf(c.roles.swapExecutor), 2 * each, "swap legs went to the executor");
        // The executor's Kyber buys deliver HYPE and kHYPE to the distributor (todo 14); simulated here.
        uint256 nativeOut = 0.01 ether;
        uint256 khypeOut = 0.01 ether;
        vm.deal(address(dist), address(dist).balance + nativeOut);
        _fund(d.khype, address(dist), khypeOut);

        RewardMerkle.Leaf[] memory leaves = new RewardMerkle.Leaf[](4);
        leaves[0] = RewardMerkle.Leaf(alice, d.usdc, each / 2);
        leaves[1] = RewardMerkle.Leaf(bob, d.usdc, each - each / 2);
        leaves[2] = RewardMerkle.Leaf(alice, address(0), nativeOut);
        leaves[3] = RewardMerkle.Leaf(bob, d.khype, khypeOut);
        uint256[] memory totals = new uint256[](3);
        totals[0] = each;
        totals[1] = nativeOut;
        totals[2] = khypeOut;
        _postAndClaim(epoch, leaves, totals);
    }

    function _postAndClaim(uint64 epoch, RewardMerkle.Leaf[] memory leaves, uint256[] memory totals) internal {
        RewardDistributor dist = RewardDistributor(payable(d.rewardDistributor));
        bytes32[] memory h = RewardMerkle.hashes(leaves);
        vm.prank(c.roles.runner);
        dist.postEpoch(epoch, RewardMerkle.root(h), totals);
        vm.warp(block.timestamp + c.vetoWindow + 1);
        for (uint256 i = 0; i < leaves.length; ++i) {
            RewardMerkle.Leaf memory l = leaves[i];
            uint256 before = l.asset == address(0) ? l.account.balance : IERC20(l.asset).balanceOf(l.account);
            dist.claim(epoch, l.account, l.asset, l.amount, RewardMerkle.proof(RewardMerkle.hashes(leaves), i));
            uint256 afterBal = l.asset == address(0) ? l.account.balance : IERC20(l.asset).balanceOf(l.account);
            assertEq(afterBal - before, l.amount, "claimed amount");
        }
    }

    function _phase2(uint8 decimals) internal returns (MockERC20 hyvr, uint256 supply) {
        hyvr = new MockERC20("Hyvra", "HYVR", decimals);
        supply = 1_000_000_000 * 10 ** uint256(decimals);
        hyvr.mint(holder, supply);
        p2 = s2.deployPhase2(c, _phase2Inputs(), address(hyvr));
        (uint256 t1, uint256 t2, uint256 t3) = HYVRStaking(p2.hyvrStaking).thresholds();
        assertEq(t1, supply * c.tiersBps[0] / 10_000, "t1 = 0.01% of supply");
        assertEq(t2, supply * c.tiersBps[1] / 10_000, "t2 = 0.1% of supply");
        assertEq(t3, supply * c.tiersBps[2] / 10_000, "t3 = 0.5% of supply");
        assertEq(HYVRStaking(p2.hyvrStaking).tokenDecimals(), decimals);
        assertEq(HYVRStaking(p2.hyvrStaking).rewardVault(), d.rewardVault);
        assertEq(HyvrBurner(p2.hyvrBurner).keeper(), c.roles.burnKeeper);
        assertEq(HyvrBurner(p2.hyvrBurner).maxPerCall(), c.burnMaxPerCall);
    }

    function _wireAndForward(bool withBurn, uint256 perks, uint256 burnSlice, uint8 decimals) internal {
        PerksBucket b = PerksBucket(d.perksBucket);
        vm.startPrank(c.roles.admin); // the team Safe signs the wiring batch
        b.setStakingTarget(p2.hyvrStaking);
        if (withBurn) b.setBurnTarget(p2.hyvrBurner);
        vm.stopPrank();
        burnWired = withBurn;

        uint256 vaultBefore = IERC20(d.usdc).balanceOf(d.rewardVault);
        assertEq(b.forwardPerks(), perks);
        assertEq(HYVRStaking(p2.hyvrStaking).releasePerksToVault(), perks);
        assertEq(IERC20(d.usdc).balanceOf(d.rewardVault) - vaultBefore, perks, "perks back in the reward pool");

        if (!withBurn) {
            vm.prank(c.roles.admin);
            vm.expectRevert(IPerksBucket.TargetUnset.selector);
            b.forwardBurn();
            assertEq(b.burnHeld(), burnSlice, "burn slice stays held and readable");
            assertGe(IERC20(d.usdc).balanceOf(d.perksBucket), burnSlice);
            return;
        }
        vm.prank(c.roles.admin); // the burn slice is forwarded by the admin Safe only (L-7)
        assertEq(b.forwardBurn(), burnSlice);
        uint256 out = 1000 * 10 ** uint256(decimals);
        burnRouter.setPayOut(out);
        bytes memory route = abi.encodeCall(MockKyberRouter.swap, (d.usdc, p2.hyvr, burnSlice));
        vm.prank(c.roles.burnKeeper);
        HyvrBurner(p2.hyvrBurner).burn(burnSlice, route, out, keccak256("route-1"));
        assertEq(IERC20(p2.hyvr).balanceOf(0x000000000000000000000000000000000000dEaD), out, "burned to DEAD");
        assertEq(IERC20(d.usdc).balanceOf(p2.hyvrBurner), 0);
    }

    function _stakeAndTiers(MockERC20 hyvr) internal {
        HYVRStaking st = HYVRStaking(p2.hyvrStaking);
        (uint256 t1, uint256 t2, uint256 t3) = st.thresholds();
        _stake(hyvr, alice, t2);
        _stake(hyvr, bob, t1 - 1);
        _stake(hyvr, carol, t3);
        assertEq(st.tierOf(alice), 2);
        assertEq(st.tierOf(bob), 0);
        assertEq(st.tierOf(carol), 3);
        _stake(hyvr, bob, 1);
        assertEq(st.tierOf(bob), 1);
    }

    function _stake(MockERC20 hyvr, address who, uint256 amount) internal {
        vm.prank(holder);
        hyvr.transfer(who, amount);
        vm.startPrank(who);
        hyvr.approve(p2.hyvrStaking, amount);
        HYVRStaking(p2.hyvrStaking).stake(amount);
        vm.stopPrank();
    }

    function _secondEpoch(uint64 epoch) internal {
        vm.warp(block.timestamp + 1 days); // a new draw day
        uint256 pool = IERC20(d.usdc).balanceOf(d.rewardVault);
        vm.prank(c.roles.runner);
        RewardVault(payable(d.rewardVault)).draw(IRewardVault.Route.ElysiumUsdc, epoch, pool, keccak256("draw-2"));
        RewardMerkle.Leaf[] memory leaves = new RewardMerkle.Leaf[](2);
        leaves[0] = RewardMerkle.Leaf(carol, d.usdc, pool / 2);
        leaves[1] = RewardMerkle.Leaf(alice, d.usdc, pool - pool / 2);
        uint256[] memory totals = new uint256[](3);
        totals[0] = pool;
        _postAndClaim(epoch, leaves, totals);
    }

    function _rehearse(uint8 decimals, bool withBurn) internal {
        _phase1();
        (uint256 perks, uint256 burnSlice) = _reloadsFillSplit();
        _epochThreeAssets(1);
        (MockERC20 hyvr,) = _phase2(decimals);
        _wireAndForward(withBurn, perks, burnSlice, decimals);
        _stakeAndTiers(hyvr);
        _secondEpoch(2);
    }

    /// @dev R3: every immutable equals config/env; every address was checked against its prediction in deployAll.
    function _checkPhase1Wiring() internal view {
        Roles memory r = c.roles;
        PerksBucket b = PerksBucket(d.perksBucket);
        assertEq(b.usdc(), d.usdc);
        assertEq(b.splitter(), d.feeSplitter);
        assertEq(b.admin(), r.admin);
        assertEq(b.stakingTarget(), p2.hyvrStaking); // zero until the wiring batch
        assertEq(b.burnTarget(), burnWired ? p2.hyvrBurner : address(0));

        RewardDistributor dist = RewardDistributor(payable(d.rewardDistributor));
        assertEq(dist.publisher(), r.runner);
        assertEq(dist.guardian(), r.guardian);
        assertEq(dist.vault(), d.rewardVault);
        assertEq(dist.vetoWindow(), c.vetoWindow);
        assertEq(dist.claimWindow(), c.claimWindow);
        assertEq(dist.assetCount(), 3);
        assertEq(dist.assetAt(0), d.usdc);
        assertEq(dist.assetAt(1), address(0));
        assertEq(dist.assetAt(2), d.khype);
        assertEq(dist.capPerEpoch(d.usdc), c.capUsdc);
        assertEq(dist.capPerEpoch(address(0)), c.capNative);
        assertEq(dist.capPerEpoch(d.khype), c.capKhype);

        RewardVault v = RewardVault(payable(d.rewardVault));
        assertEq(v.usdc(), d.usdc);
        assertEq(v.runner(), r.runner);
        assertEq(v.guardian(), r.guardian);
        assertEq(v.distributor(), d.rewardDistributor);
        assertEq(v.swapExecutor(), r.swapExecutor);
        assertEq(v.reserveBridge(), r.reserveBridge);
        assertEq(v.maxDrawPerDay(), c.maxDrawPerDay);
        assertEq(v.maxBridgePerDay(), c.maxBridgePerDay);

        FeeSplitter s = FeeSplitter(d.feeSplitter);
        assertEq(s.usdc(), d.usdc);
        assertEq(s.rewardVault(), d.rewardVault);
        assertEq(s.treasury(), r.treasury);
        assertEq(s.perksBucket(), d.perksBucket);

        ReloadEscrow e = ReloadEscrow(d.reloadEscrow);
        assertEq(e.usdc(), d.usdc);
        assertEq(e.filler(), r.filler);
        assertEq(e.guardian(), r.guardian);
        assertEq(e.settlement(), r.settlement);
        assertEq(e.feeSplitter(), d.feeSplitter);
        assertEq(e.feeBps(), c.feeBps);
        assertEq(e.timeout(), c.timeout);
        IReloadEscrow.Limits memory l = e.limits();
        assertEq(l.minReload, c.minReload);
        assertEq(l.maxPerReload, c.maxPerReload);
        assertEq(l.maxPerAccountDay, c.maxPerAccountDay);
        assertEq(l.maxGlobalDay, c.maxGlobalDay);

        assertEq(HyperAddressRegistry(d.hyperAddressRegistry).CHANGE_DELAY(), c.changeDelay);
        assertGt(d.numberRegistry.code.length, 0);
        assertGt(NumberRegistry(d.numberRegistry).MAX(), NumberRegistry(d.numberRegistry).MIN());
        assertEq(AutoReloadPolicy(payable(d.autoReloadPolicy)).escrow(), d.reloadEscrow);
    }
}

contract DeployRehearsalTest is RehearsalBase {
    function setUp() public {
        vm.chainId(31337);
        _setUpScripts("31337.json");
    }

    /// @dev R3.
    function test_Phase1WiresEverything() public {
        uint256 nonce = vm.getNonce(address(s1));
        _phase1();
        _checkPhase1Wiring();
        // 3 mocks, then the eight contracts at consecutive CREATE nonces in the documented order.
        address[8] memory order = [
            d.perksBucket,
            d.rewardDistributor,
            d.rewardVault,
            d.feeSplitter,
            d.reloadEscrow,
            d.hyperAddressRegistry,
            d.numberRegistry,
            d.autoReloadPolicy
        ];
        for (uint256 i = 0; i < 8; ++i) {
            assertEq(order[i], vm.computeCreateAddress(address(s1), nonce + 3 + i), "deploy order");
        }
    }

    /// @dev R5, fuzzed over the launch token's decimals (6, 9, 18).
    /// forge-config: default.fuzz.runs = 24
    function test_FullRehearsalPhase1ThenPhase2(uint8 pick) public {
        uint8[3] memory decs = [uint8(6), 9, 18];
        _rehearse(decs[pick % 3], true);
    }

    /// @dev R5 with no $HYVR pool on Elysium: the burn target is never set and the 5% burn slice stays held.
    function test_RehearsalNoBurnTarget() public {
        _rehearse(18, false);
    }

    function test_Phase2RefusesTokenWithoutCodeOrSupply() public {
        _phase1();
        Deployed memory p1 = _phase2Inputs();
        vm.expectRevert(bytes("HYVR_TOKEN has no code"));
        s2.deployPhase2(c, p1, makeAddr("eoa"));
        MockERC20 empty = new MockERC20("Hyvra", "HYVR", 18);
        vm.expectRevert(bytes("HYVR_TOKEN has zero supply"));
        s2.deployPhase2(c, p1, address(empty));
    }
}
