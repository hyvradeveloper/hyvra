// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {FeeSplitter} from "../../src/FeeSplitter.sol";
import {PerksBucket} from "../../src/PerksBucket.sol";
import {MockUSDC} from "../../src/mocks/MockUSDC.sol";

contract FeeFlowSink {}

/// @dev Drives the fee flow: fees arrive at the splitter, anyone splits, the admin sets each target once (at a
/// random point), anyone forwards, and strangers donate straight to the bucket or try to credit it.
contract FeeFlowHandler is Test {
    FeeSplitter public immutable splitter;
    PerksBucket public immutable bucket;
    MockUSDC public immutable usdc;
    address public immutable admin;
    address public immutable stakingT;
    address public immutable burnT;

    // ghosts
    uint256 public feesIn;
    uint256 public bucketDonations;
    uint256 public perksForwarded;
    uint256 public burnForwarded;
    uint256 public splits;
    mapping(bytes4 action => uint256 n) public calls;

    constructor(FeeSplitter s, PerksBucket b, MockUSDC u, address a, address st, address bt) {
        splitter = s;
        bucket = b;
        usdc = u;
        admin = a;
        stakingT = st;
        burnT = bt;
    }

    function fee(uint256 amount) external {
        calls[this.fee.selector]++;
        amount = bound(amount, 0, 1e12);
        usdc.mint(address(splitter), amount);
        feesIn += amount;
    }

    function split(uint256 callerSeed) external {
        calls[this.split.selector]++;
        vm.prank(address(uint160(bound(callerSeed, 1, type(uint160).max))));
        if (splitter.split() > 0) splits++;
    }

    function setStakingTarget() external {
        calls[this.setStakingTarget.selector]++;
        if (bucket.stakingTarget() != address(0)) return;
        vm.prank(admin);
        bucket.setStakingTarget(stakingT);
    }

    function setBurnTarget() external {
        calls[this.setBurnTarget.selector]++;
        if (bucket.burnTarget() != address(0)) return;
        vm.prank(admin);
        bucket.setBurnTarget(burnT);
    }

    function forwardPerks() external {
        calls[this.forwardPerks.selector]++;
        if (bucket.stakingTarget() == address(0)) {
            vm.expectRevert();
            bucket.forwardPerks();
            return;
        }
        perksForwarded += bucket.forwardPerks();
    }

    function forwardBurn() external {
        calls[this.forwardBurn.selector]++;
        if (bucket.burnTarget() == address(0)) {
            vm.prank(admin);
            vm.expectRevert();
            bucket.forwardBurn();
            return;
        }
        vm.prank(admin); // the burn slice is forwarded by the admin Safe only (L-7)
        burnForwarded += bucket.forwardBurn();
    }

    function donateToBucket(uint256 amount) external {
        calls[this.donateToBucket.selector]++;
        amount = bound(amount, 0, 1e9);
        usdc.mint(address(bucket), amount);
        bucketDonations += amount;
    }

    /// A stranger trying to credit (always reverts NotSplitter).
    function strangerCredit(uint256 perks, uint256 burn) external {
        calls[this.strangerCredit.selector]++;
        perks = bound(perks, 0, 1e12);
        burn = bound(burn, 0, 1e12);
        vm.expectRevert();
        bucket.credit(perks, burn);
    }
}

/// FeeFlowHandler: 200 runs x depth 500 = 100,000 calls.
contract FeeFlowInvariant is Test {
    MockUSDC internal usdc;
    PerksBucket internal bucket;
    FeeSplitter internal splitter;
    FeeFlowHandler internal handler;
    address internal vault = makeAddr("rewardVault");
    address internal treasury = makeAddr("treasury");
    address internal admin = makeAddr("adminSafe");

    function setUp() public {
        usdc = new MockUSDC();
        address predicted = vm.computeCreateAddress(address(this), vm.getNonce(address(this)) + 1);
        bucket = new PerksBucket(IERC20(address(usdc)), predicted, admin);
        splitter = new FeeSplitter(IERC20(address(usdc)), vault, treasury, bucket);
        address st = address(new FeeFlowSink());
        address bt = address(new FeeFlowSink());
        handler = new FeeFlowHandler(splitter, bucket, usdc, admin, st, bt);
        targetContract(address(handler));
    }

    function invariant_FeeConservation() public view {
        assertEq(
            handler.feesIn(),
            usdc.balanceOf(vault) + usdc.balanceOf(treasury) + handler.perksForwarded() + handler.burnForwarded()
                + bucket.perksHeld() + bucket.burnHeld() + usdc.balanceOf(address(splitter)),
            "fees in != vault + treasury + forwarded + held + unsplit"
        );
        assertEq(usdc.balanceOf(handler.stakingT()), handler.perksForwarded());
        assertEq(usdc.balanceOf(handler.burnT()), handler.burnForwarded());
        // every split was exact: per split floor(0.8t) is within [8*floor(0.1t), 8*floor(0.1t) + 7]
        uint256 v = usdc.balanceOf(vault);
        uint256 t8 = usdc.balanceOf(treasury) * 8;
        assertGe(v, t8);
        assertLe(v, t8 + 7 * handler.splits());
    }

    function invariant_BucketCovered() public view {
        uint256 bal = usdc.balanceOf(address(bucket));
        assertGe(bal, bucket.perksHeld() + bucket.burnHeld(), "bucket balance below its counters");
        assertEq(bal, bucket.perksHeld() + bucket.burnHeld() + handler.bucketDonations(), "uncounted USDC in bucket");
    }

    function afterInvariant() public view {
        assertGt(handler.calls(handler.fee.selector), 0);
    }
}
