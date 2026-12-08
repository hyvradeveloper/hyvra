// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {PackedUserOperation} from "kernel/interfaces/PackedUserOperation.sol";
import {IERC7579Account, Execution} from "kernel/interfaces/IERC7579Account.sol";
import {IAccountExecute} from "kernel/interfaces/IAccountExecute.sol";
import {ExecMode} from "kernel/types/Types.sol";
import {AutoReloadPolicy} from "../../src/AutoReloadPolicy.sol";
import {IAutoReloadPolicy} from "../../src/interfaces/IAutoReloadPolicy.sol";
import {ReloadEscrow} from "../../src/ReloadEscrow.sol";
import {IReloadEscrow} from "../../src/interfaces/IReloadEscrow.sol";
import {MockUSDC} from "../../src/mocks/MockUSDC.sol";

/// @dev Sends random UserOps of every shape for 3 accounts (each with its own card and caps) through the policy.
contract AutoReloadPolicyHandler is Test {
    bytes32 internal constant PID = bytes32(bytes4(0xa1b2c3d4));
    address public constant PAYMASTER = address(0x9a7A);
    uint128 public constant MIN_RELOAD = 1e6;
    uint32 internal immutable day0;

    AutoReloadPolicy public policy;
    address public escrow;
    address public usdc;
    address[3] public accounts;
    bytes32[3] public cards;
    uint128[3] public perReload;
    uint128[3] public caps;

    uint256 public ghostBadPasses; // passed ops that were not R1-shaped for the caller's own card
    uint256 public ghostUnsponsoredPasses; // passed ops not sponsored by the configured paymaster (ind1-M2)
    uint256 public ghostPasses;
    uint256 public ghostOverCap; // days where the sum of passed amounts went over the account's cap
    mapping(address => mapping(uint32 => uint256)) public ghostSpent;
    uint32 public dayOffset;
    uint256 internal refSeq;

    constructor(
        AutoReloadPolicy p,
        address e,
        address u,
        address[3] memory a,
        bytes32[3] memory c,
        uint128[3] memory pr,
        uint128[3] memory cp
    ) {
        policy = p;
        escrow = e;
        usdc = u;
        accounts = a;
        cards = c;
        perReload = pr;
        caps = cp;
        day0 = uint32(block.timestamp / 1 days);
    }

    function _mode(bytes1 callType, bytes1 execType) internal pure returns (ExecMode) {
        return ExecMode.wrap(bytes32(abi.encodePacked(callType, execType, bytes30(0))));
    }

    function _single(address target, uint256 value, bytes memory inner) internal pure returns (bytes memory) {
        return abi.encodeCall(IERC7579Account.execute, (_mode(0x00, 0x00), abi.encodePacked(target, value, inner)));
    }

    /// @dev Builds the op's paymasterAndData from `pmPick` (hashed with the call counter so dictionary values cannot
    /// pin one choice for a whole run) and runs the policy as `acct`.
    function _send(address acct, bytes memory cd, uint32 day, uint256 pmPick)
        internal
        returns (uint256 vd, bool sponsored)
    {
        PackedUserOperation memory u;
        u.sender = acct;
        u.callData = cd;
        pmPick = uint256(keccak256(abi.encode(pmPick, refSeq))) % 8;
        sponsored = pmPick < 5;
        if (sponsored) u.paymasterAndData = abi.encodePacked(PAYMASTER, uint128(100_000), uint128(50_000));
        else if (pmPick == 6) u.paymasterAndData = abi.encodePacked(address(this), uint128(100_000), uint128(50_000));
        else if (pmPick == 7) u.paymasterAndData = abi.encodePacked(bytes19(bytes20(PAYMASTER)));
        u.signature = abi.encodePacked(day);
        vm.prank(acct);
        vd = policy.checkUserOpPolicy(PID, u);
    }

    /// @param kind selects the shape; only kind 0 with the caller's own card is R1-shaped.
    /// @param pmPick (hashed) 0-4: the configured paymaster; 5: none; 6: another paymaster; 7: a truncated address.
    function op(
        uint256 who,
        uint256 kind,
        uint256 cardPick,
        uint256 amount,
        bytes memory raw,
        bool advanceDay,
        uint256 pmPick
    ) external {
        uint256 i = who % 3;
        address acct = accounts[i];
        if (advanceDay && dayOffset < 30) dayOffset++;
        uint32 day = day0 + dayOffset;
        bytes32 card = cardPick % 2 == 0 ? cards[i] : cards[(cardPick / 2) % 3]; // own card half the time
        // Half the calls (hashed choice) stay inside the caller's [minReload, perReload] band, the rest roam 0..300.
        if (uint256(keccak256(abi.encode(amount, refSeq, "band"))) % 2 == 0) {
            amount = bound(amount, MIN_RELOAD, perReload[i]);
        } else {
            amount = bound(amount, 0, 300e6);
        }
        bytes memory open = abi.encodeCall(IReloadEscrow.open, (card, amount, keccak256(abi.encode(++refSeq))));
        kind = kind % 12;
        if (kind >= 10) kind = 0; // more R1-shaped ops, so passes stay frequent with the paymaster and card picks
        bytes memory cd;
        if (kind == 0) {
            cd = _single(escrow, 0, open);
        } else if (kind == 1) {
            Execution[] memory ex = new Execution[](1);
            ex[0] = Execution(escrow, 0, open);
            cd = abi.encodeCall(IERC7579Account.execute, (_mode(0x01, 0x00), abi.encode(ex)));
        } else if (kind == 2) {
            cd = abi.encodeCall(
                IERC7579Account.execute, (_mode(0xff, 0x00), abi.encodePacked(escrow, uint256(0), open))
            );
        } else if (kind == 3) {
            cd = abi.encodeCall(
                IERC7579Account.execute, (_mode(0x00, 0x01), abi.encodePacked(escrow, uint256(0), open))
            );
        } else if (kind == 4) {
            cd = abi.encodePacked(IAccountExecute.executeUserOp.selector, _single(escrow, 0, open));
        } else if (kind == 5) {
            cd = abi.encodeCall(IERC7579Account.installModule, (1, address(this), raw));
        } else if (kind == 6) {
            cd = _single(usdc, 0, abi.encodeCall(IERC20.transfer, (address(this), amount)));
        } else if (kind == 7) {
            cd = _single(escrow, 1 + (amount % 3), open);
        } else if (kind == 8) {
            cd = abi.encodePacked(_single(escrow, 0, open), raw.length == 0 ? bytes("x") : raw);
        } else {
            cd = raw;
        }
        (uint256 vd, bool sponsored) = _send(acct, cd, day, pmPick);
        if (vd == 1) return;
        ghostPasses++;
        if (!sponsored) ghostUnsponsoredPasses++;
        bool r1 = kind == 0 && card == cards[i] && amount >= MIN_RELOAD && amount <= perReload[i];
        if (!r1) ghostBadPasses++;
        ghostSpent[acct][day] += amount;
        if (ghostSpent[acct][day] > caps[i]) ghostOverCap++;
    }
}

contract AutoReloadPolicyInvariantTest is Test {
    AutoReloadPolicyHandler internal handler;
    AutoReloadPolicy internal policy;

    function setUp() public {
        vm.warp(1_765_000_000);
        MockUSDC usdc = new MockUSDC();
        ReloadEscrow escrow = new ReloadEscrow(
            IERC20(address(usdc)),
            makeAddr("filler"),
            makeAddr("guardian"),
            makeAddr("settlement"),
            makeAddr("splitter"),
            150,
            900,
            IReloadEscrow.Limits(1e6, 250e6, 250e6, 5_000e6)
        );
        policy = new AutoReloadPolicy(address(escrow));
        address[3] memory a = [makeAddr("acct-0"), makeAddr("acct-1"), makeAddr("acct-2")];
        bytes32[3] memory c = [keccak256("card-0"), keccak256("card-1"), keccak256("card-2")];
        uint128[3] memory target = [uint128(100e6), 50e6, 250e6];
        uint128[3] memory maxPer = [uint128(150e6), 80e6, 120e6];
        uint128[3] memory caps = [uint128(200e6), 120e6, 250e6];
        uint128[3] memory pr;
        for (uint256 i = 0; i < 3; i++) {
            pr[i] = target[i] < maxPer[i] ? target[i] : maxPer[i];
            IAutoReloadPolicy.Config memory cfg = IAutoReloadPolicy.Config({
                cardRef: c[i],
                floor: 10e6,
                target: target[i],
                dailyCap: caps[i],
                maxPerReload: maxPer[i],
                minReload: 1e6,
                expiry: uint48(block.timestamp + 60 days),
                paymaster: address(0x9a7A)
            });
            vm.prank(a[i]);
            policy.onInstall(abi.encodePacked(bytes32(bytes4(0xa1b2c3d4)), abi.encode(cfg)));
        }
        handler = new AutoReloadPolicyHandler(policy, address(escrow), address(usdc), a, c, pr, caps);
        targetContract(address(handler));
    }

    function invariant_OnlyOpenOnOwnCardPasses() public view {
        assertEq(handler.ghostBadPasses(), 0);
    }

    /// @dev ind1-M2: no op passes unless the configured paymaster pays its gas, so the account's native balance is
    /// never spent by the session key.
    function invariant_OnlySponsoredOpsPass() public view {
        assertEq(handler.ghostUnsponsoredPasses(), 0);
    }

    function invariant_DailySpendWithinCap() public view {
        assertEq(handler.ghostOverCap(), 0);
    }

    /// @dev The run is only meaningful if valid reloads also went through.
    function afterInvariant() public view {
        assertGt(handler.ghostPasses(), 0, "no op passed in this run");
    }
}
