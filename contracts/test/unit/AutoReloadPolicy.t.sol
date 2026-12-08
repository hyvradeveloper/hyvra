// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

// Kernel facts this policy relies on (zerodevapp/kernel tag v3.3, commit cd697c7e21715d015e0643af22310a99aa17433b,
// vendored at lib/kernel; line numbers are of that tree):
// - src/core/ValidationManager.sol:259-289 `_installPermission`: each policy gets
//   `onInstall(bytes32(permissionId) ++ data[i][22:])`; the last entry is the signer (module type 6).
// - src/core/ValidationManager.sol:192-221 `_uninstallPermission`: each policy gets
//   `onUninstall(bytes32(permissionId) ++ disableData[i])`, then the signer; Kernel.sol:405-424 also sets the
//   validation's hook to 0, so Kernel.sol:254-255 rejects any later op for that permission (InvalidValidator).
// - src/core/ValidationManager.sol:542-579 `_checkUserOpPolicy`: `userOp.signature` is split per policy as
//   `uint8 index ++ uint64 length ++ bytes`, the signer's part is prefixed 0xff; the policy sees only its own slice
//   in `userOp.signature`, the full `callData`. A policy return with a non-zero authorizer reverts
//   `PolicyFailed(i)` (line 567-568); otherwise its data is intersected (line 570).
// - src/core/ValidationManager.sol:320-336 + src/utils/KernelValidationResult.sol:7-37 `_intersectValidationData`:
//   the result keeps the LATEST validAfter and the EARLIEST validUntil, so the policy's day window reaches the
//   EntryPoint unchanged (this is why the day-bound design works; no hook needed).
// - src/Kernel.sol:229-280 `validateUserOp`: without a hook a permission may only call selectors granted with
//   `grantAccess`, checked on `callData[0:4]`; `executeUserOp` is required only when a hook is installed.
// - src/Kernel.sol:330 `execute(ExecMode, bytes)` -> src/utils/ExecLib.sol:24-40: mode byte 0 = call type
//   (0x00 single, 0x01 batch, 0xff delegatecall), byte 1 = exec type (0x00 default, 0x01 try) (ExecLib.sol:144-155,
//   types/Constants.sol:11-25); single = `abi.encodePacked(target, value, callData)` (ExecLib.sol:177-193).
// - src/types/Constants.sol:75 SIG_VALIDATION_FAILED_UINT = 1; :87 MODULE_TYPE_POLICY = 5.
// - ERC-7562: no TIMESTAMP (0x42) / NUMBER (0x43) in validation; storage only `keccak(sender ++ x) + n`.

import {Test, Vm} from "forge-std/Test.sol";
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

/// @dev Reads block.timestamp; the positive control for the opcode recorder.
contract TimeReader {
    function nowTs() external view returns (uint256) {
        return block.timestamp;
    }
}

abstract contract AutoReloadBase is Test {
    uint256 internal constant T0 = 1_765_000_000; // mid-day, 2025-12-06 UTC
    uint32 internal constant DAY = uint32(T0 / 1 days);
    bytes32 internal constant PID = bytes32(bytes4(0xa1b2c3d4)); // Kernel passes bytes32(bytes4 permissionId)
    bytes32 internal constant CARD = keccak256("card-acct");
    bytes1 internal constant SINGLE = 0x00;
    bytes1 internal constant BATCH = 0x01;
    bytes1 internal constant DELEGATE = 0xff;
    bytes1 internal constant DEFAULT = 0x00;
    bytes1 internal constant TRY = 0x01;
    address internal constant PAYMASTER = address(0x9a7A);

    MockUSDC internal usdc;
    ReloadEscrow internal escrow;
    AutoReloadPolicy internal policy;
    address internal filler = makeAddr("filler");
    address internal acct = makeAddr("kernel-account");
    uint256 internal refSeq;

    function _limits() internal pure returns (IReloadEscrow.Limits memory) {
        return IReloadEscrow.Limits(1e6, 250e6, 250e6, 5_000e6);
    }

    function _deployBase() internal {
        vm.warp(T0);
        usdc = new MockUSDC();
        escrow = new ReloadEscrow(
            IERC20(address(usdc)),
            filler,
            makeAddr("guardian"),
            makeAddr("settlement"),
            makeAddr("splitter"),
            150,
            900,
            _limits()
        );
        policy = new AutoReloadPolicy(address(escrow));
    }

    function _cfg() internal view returns (IAutoReloadPolicy.Config memory) {
        return IAutoReloadPolicy.Config({
            cardRef: CARD,
            floor: 20e6,
            target: 100e6,
            dailyCap: 200e6,
            maxPerReload: 150e6,
            minReload: 1e6,
            expiry: uint48(block.timestamp + 30 days),
            paymaster: PAYMASTER
        });
    }

    function _install(address who, bytes32 id, IAutoReloadPolicy.Config memory c) internal {
        vm.prank(who);
        policy.onInstall(abi.encodePacked(id, abi.encode(c)));
    }

    function _ref() internal returns (bytes32) {
        return keccak256(abi.encode("order", ++refSeq));
    }

    function _mode(bytes1 callType, bytes1 execType) internal pure returns (ExecMode) {
        return ExecMode.wrap(bytes32(abi.encodePacked(callType, execType, bytes30(0))));
    }

    /// @dev Built independently of the policy, from Kernel's own interface and ExecLib's single encoding.
    function _openCall(bytes32 card, uint256 amount, bytes32 ref) internal view returns (bytes memory) {
        return _exec(address(escrow), 0, abi.encodeCall(IReloadEscrow.open, (card, amount, ref)));
    }

    function _exec(address target, uint256 value, bytes memory inner) internal pure returns (bytes memory) {
        return abi.encodeCall(IERC7579Account.execute, (_mode(SINGLE, DEFAULT), abi.encodePacked(target, value, inner)));
    }

    function _op(address sender, bytes memory callData, uint32 day)
        internal
        pure
        returns (PackedUserOperation memory op)
    {
        op.sender = sender;
        op.callData = callData;
        op.paymasterAndData = abi.encodePacked(PAYMASTER, uint128(100_000), uint128(50_000));
        op.signature = abi.encodePacked(day);
    }

    function _check(address who, bytes32 id, bytes memory callData, uint32 day) internal returns (uint256) {
        vm.prank(who);
        return policy.checkUserOpPolicy(id, _op(who, callData, day));
    }

    function _vd(uint256 validAfter, uint256 validUntil) internal pure returns (uint256) {
        return (validUntil << 160) | (validAfter << 208);
    }

    function _dayVd(uint32 day) internal pure returns (uint256) {
        return _vd(uint256(day) * 1 days, uint256(day) * 1 days + 1 days - 1);
    }
}

contract AutoReloadPolicyTest is AutoReloadBase {
    function setUp() public {
        _deployBase();
        _install(acct, PID, _cfg());
    }

    // ---------------------------------------------------------------- R1
    function test_ValidReloadPasses() public {
        uint256 vd = _check(acct, PID, _openCall(CARD, 100e6, _ref()), DAY);
        assertEq(vd, _dayVd(DAY), "time-bounded data");
        assertEq(uint160(vd), 0, "no failure bit");
        assertEq(policy.spentOnDay(PID, acct, DAY), 100e6);
    }

    /// @dev ind1-M2: amounts under minReload fail (a zero amount never counted toward dailyCap, so it was free to
    /// repeat); minReload itself passes.
    function test_ind1M2_AmountUnderMinReloadFails() public {
        assertEq(_check(acct, PID, _openCall(CARD, 0, _ref()), DAY), 1);
        assertEq(_check(acct, PID, _openCall(CARD, 1e6 - 1, _ref()), DAY), 1);
        assertEq(policy.spentOnDay(PID, acct, DAY), 0);
        assertEq(_check(acct, PID, _openCall(CARD, 1e6, _ref()), DAY), _dayVd(DAY));
        assertEq(policy.spentOnDay(PID, acct, DAY), 1e6);
    }

    function _checkPmd(bytes memory pmd) internal returns (uint256) {
        PackedUserOperation memory op = _op(acct, _openCall(CARD, 10e6, _ref()), DAY);
        op.paymasterAndData = pmd;
        vm.prank(acct);
        return policy.checkUserOpPolicy(PID, op);
    }

    /// @dev ind1-M2: only ops whose paymasterAndData starts with the configured paymaster pass, so the session key
    /// can never make the account pay gas from its own native balance.
    function test_ind1M2_UnsponsoredOpFails() public {
        assertEq(_checkPmd(hex""), 1, "no paymaster: the account would pay");
        assertEq(_checkPmd(abi.encodePacked(bytes19(bytes20(PAYMASTER)))), 1, "truncated address");
        assertEq(_checkPmd(abi.encodePacked(makeAddr("other-pm"), uint128(1), uint128(1))), 1, "another paymaster");
        assertEq(policy.spentOnDay(PID, acct, DAY), 0);
        assertEq(_checkPmd(abi.encodePacked(PAYMASTER)), _dayVd(DAY), "exactly the 20-byte address passes");
        assertEq(_checkPmd(abi.encodePacked(PAYMASTER, uint128(1), uint128(1), hex"beef")), _dayVd(DAY));
        assertEq(policy.spentOnDay(PID, acct, DAY), 20e6);
    }

    function testFuzz_ind1M2_OnlyConfiguredPaymasterPasses(bytes memory pmd) public {
        bool ok = pmd.length >= 20 && address(bytes20(pmd)) == PAYMASTER;
        assertEq(_checkPmd(pmd) == 1, !ok);
    }

    // ---------------------------------------------------------------- R2
    struct Shape {
        bytes4 outerSel;
        bytes1 callType;
        bytes1 execType;
        bytes30 modeTail;
        address target;
        uint256 value;
        bytes4 innerSel;
        bytes32 card;
        uint256 amount;
        bytes extra;
    }

    /// forge-config: default.fuzz.runs = 10000
    function testFuzz_RejectsAnyOtherCall(uint16 mask, Shape memory r, bytes memory raw) public {
        // Each mask bit keeps one field at its good value or replaces it with the fuzzed one.
        Shape memory s = Shape({
            outerSel: (mask & 1) != 0 ? r.outerSel : IERC7579Account.execute.selector,
            callType: (mask & 2) != 0 ? r.callType : SINGLE,
            execType: (mask & 4) != 0 ? r.execType : DEFAULT,
            modeTail: (mask & 8) != 0 ? r.modeTail : bytes30(0),
            target: (mask & 16) != 0 ? r.target : address(escrow),
            value: (mask & 32) != 0 ? r.value : 0,
            innerSel: (mask & 64) != 0 ? r.innerSel : IReloadEscrow.open.selector,
            card: (mask & 128) != 0 ? r.card : CARD,
            amount: (mask & 256) != 0 ? r.amount : bound(r.amount, 0, 100e6),
            extra: (mask & 512) != 0 ? r.extra : bytes("")
        });
        bytes memory cd = (mask & 1024) != 0
            ? raw
            : abi.encodePacked(
                abi.encodeWithSelector(
                    s.outerSel,
                    bytes32(abi.encodePacked(s.callType, s.execType, s.modeTail)),
                    abi.encodePacked(s.target, s.value, abi.encodeWithSelector(s.innerSel, s.card, s.amount, _ref()))
                ),
                s.extra
            );
        bool good = (mask & 1024) == 0 && s.outerSel == IERC7579Account.execute.selector && s.callType == SINGLE
            && s.execType == DEFAULT && s.modeTail == bytes30(0) && s.target == address(escrow) && s.value == 0
            && s.innerSel == IReloadEscrow.open.selector && s.card == CARD && s.amount >= 1e6 && s.amount <= 100e6
            && s.extra.length == 0;
        uint256 vd = _check(acct, PID, cd, DAY);
        if (good) assertEq(vd, _dayVd(DAY), "R1 shape must pass");
        else assertEq(vd, 1, "any other call must fail");
    }

    // ---------------------------------------------------------------- R3
    function _assertRejected(bytes memory cd) internal {
        assertEq(_check(acct, PID, cd, DAY), 1);
        assertEq(policy.spentOnDay(PID, acct, DAY), 0, "a rejected op spends nothing");
    }

    function test_RejectsBatch() public {
        Execution[] memory ex = new Execution[](1);
        ex[0] = Execution(address(escrow), 0, abi.encodeCall(IReloadEscrow.open, (CARD, 50e6, _ref())));
        _assertRejected(abi.encodeCall(IERC7579Account.execute, (_mode(BATCH, DEFAULT), abi.encode(ex))));
    }

    function test_RejectsDelegatecall() public {
        bytes memory inner = abi.encodeCall(IReloadEscrow.open, (CARD, 50e6, _ref()));
        _assertRejected(
            abi.encodeCall(
                IERC7579Account.execute, (_mode(DELEGATE, DEFAULT), abi.encodePacked(address(escrow), inner))
            )
        );
        // Same bytes as a valid single call, only the call type changed.
        _assertRejected(
            abi.encodeCall(
                IERC7579Account.execute,
                (_mode(DELEGATE, DEFAULT), abi.encodePacked(address(escrow), uint256(0), inner))
            )
        );
    }

    function test_RejectsTryMode() public {
        bytes memory inner = abi.encodeCall(IReloadEscrow.open, (CARD, 50e6, _ref()));
        _assertRejected(
            abi.encodeCall(
                IERC7579Account.execute, (_mode(SINGLE, TRY), abi.encodePacked(address(escrow), uint256(0), inner))
            )
        );
    }

    function test_RejectsExecuteUserOpPrefix() public {
        bytes memory valid = _openCall(CARD, 50e6, _ref());
        _assertRejected(abi.encodePacked(IAccountExecute.executeUserOp.selector, valid));
        PackedUserOperation memory inner = _op(acct, valid, DAY);
        _assertRejected(abi.encodeCall(IAccountExecute.executeUserOp, (inner, bytes32(0))));
    }

    function test_RejectsInstallModule() public {
        _assertRejected(abi.encodeCall(IERC7579Account.installModule, (1, makeAddr("evil-validator"), hex"")));
        _assertRejected(abi.encodeCall(IERC7579Account.uninstallModule, (5, address(policy), abi.encode(PID))));
    }

    function test_RejectsUsdcApprove() public {
        _assertRejected(_exec(address(usdc), 0, abi.encodeCall(IERC20.approve, (makeAddr("thief"), type(uint256).max))));
        _assertRejected(_exec(address(usdc), 0, abi.encodeCall(IERC20.transfer, (makeAddr("thief"), 1e6))));
        // open's exact bytes, but aimed at USDC
        _assertRejected(_exec(address(usdc), 0, abi.encodeCall(IReloadEscrow.open, (CARD, 50e6, _ref()))));
    }

    function test_RejectsValue() public {
        _assertRejected(_exec(address(escrow), 1, abi.encodeCall(IReloadEscrow.open, (CARD, 50e6, _ref()))));
    }

    function test_RejectsTrailingBytes() public {
        bytes memory valid = _openCall(CARD, 50e6, _ref());
        _assertRejected(abi.encodePacked(valid, hex"00"));
        _assertRejected(abi.encodePacked(valid, bytes32(0)));
        // Extra bytes inside the executionCalldata (passed through to open as trailing calldata).
        bytes memory inner = abi.encodePacked(abi.encodeCall(IReloadEscrow.open, (CARD, 50e6, _ref())), hex"01");
        _assertRejected(_exec(address(escrow), 0, inner));
        // Same length, non-zero ABI padding.
        bytes memory dirty = _openCall(CARD, 50e6, _ref());
        dirty[dirty.length - 1] = 0x01;
        _assertRejected(dirty);
    }

    function test_RejectsOtherCardRef() public {
        _assertRejected(_openCall(keccak256("someone-else"), 50e6, _ref()));
    }

    function test_RejectsOverMaxPerReload() public {
        IAutoReloadPolicy.Config memory c = _cfg();
        c.target = 200e6; // per-reload cap is then maxPerReload (150e6)
        bytes32 id = bytes32(bytes4(0x00000002));
        _install(acct, id, c);
        assertEq(_check(acct, id, _openCall(CARD, 150e6 + 1, _ref()), DAY), 1);
        assertEq(_check(acct, id, _openCall(CARD, 150e6, _ref()), DAY), _dayVd(DAY));
    }

    function test_RejectsOverTarget() public {
        // target 100e6 < maxPerReload 150e6
        _assertRejected(_openCall(CARD, 100e6 + 1, _ref()));
        assertEq(_check(acct, PID, _openCall(CARD, 100e6, _ref()), DAY), _dayVd(DAY));
    }

    function test_RejectsBadSignatureSlice() public {
        PackedUserOperation memory op = _op(acct, _openCall(CARD, 50e6, _ref()), DAY);
        op.signature = abi.encode(DAY); // 32 bytes, not 4
        vm.prank(acct);
        assertEq(policy.checkUserOpPolicy(PID, op), 1);
        op.signature = "";
        vm.prank(acct);
        assertEq(policy.checkUserOpPolicy(PID, op), 1);
    }

    function test_RejectsMsgValue() public {
        PackedUserOperation memory op = _op(acct, _openCall(CARD, 50e6, _ref()), DAY);
        vm.deal(acct, 1);
        vm.prank(acct);
        assertEq(policy.checkUserOpPolicy{value: 1}(PID, op), 1);
    }

    // ---------------------------------------------------------------- R4
    function test_DailyCapEnforced() public {
        assertEq(_check(acct, PID, _openCall(CARD, 100e6, _ref()), DAY), _dayVd(DAY));
        assertEq(_check(acct, PID, _openCall(CARD, 100e6, _ref()), DAY), _dayVd(DAY));
        assertEq(_check(acct, PID, _openCall(CARD, 1, _ref()), DAY), 1, "201st USDC over the 200 cap");
        assertEq(policy.spentOnDay(PID, acct, DAY), 200e6);
    }

    function test_NextDayFreshCap() public {
        _check(acct, PID, _openCall(CARD, 100e6, _ref()), DAY);
        _check(acct, PID, _openCall(CARD, 100e6, _ref()), DAY);
        assertEq(_check(acct, PID, _openCall(CARD, 100e6, _ref()), DAY + 1), _dayVd(DAY + 1));
        assertEq(policy.spentOnDay(PID, acct, DAY + 1), 100e6);
        assertEq(policy.spentOnDay(PID, acct, DAY), 0, "only the latest day is kept");
        // An older day than one already used is never valid now (and the EntryPoint would reject it anyway).
        assertEq(_check(acct, PID, _openCall(CARD, 1e6, _ref()), DAY), 1);
    }

    function test_ValidationDataTimeBounds() public {
        uint256 vd = _check(acct, PID, _openCall(CARD, 10e6, _ref()), DAY);
        assertEq(vd >> 208, uint256(DAY) * 1 days, "validAfter = day start");
        assertEq(uint48(vd >> 160), uint256(DAY) * 1 days + 1 days - 1, "validUntil = day end");

        // Expiry inside the day: validUntil is cut to expiry.
        IAutoReloadPolicy.Config memory c = _cfg();
        c.expiry = uint48(uint256(DAY + 2) * 1 days + 3600);
        bytes32 id = bytes32(bytes4(0x00000003));
        _install(acct, id, c);
        vd = _check(acct, id, _openCall(CARD, 10e6, _ref()), DAY + 2);
        assertEq(vd, _vd(uint256(DAY + 2) * 1 days, c.expiry));
        // A day starting after expiry fails outright.
        assertEq(_check(acct, id, _openCall(CARD, 10e6, _ref()), DAY + 3), 1);
    }

    function testFuzz_SpendNeverExceedsDailyCap(uint64[12] memory amounts, uint8 dayStep) public {
        uint256 passed;
        uint32 day = DAY + uint32(dayStep % 3);
        for (uint256 i = 0; i < amounts.length; i++) {
            uint256 a = bound(amounts[i], 0, 120e6);
            uint256 vd = _check(acct, PID, _openCall(CARD, a, _ref()), day);
            if (vd != 1) passed += a;
            assertLe(passed, 200e6);
            assertEq(policy.spentOnDay(PID, acct, day), passed);
        }
    }

    // ---------------------------------------------------------------- R5
    /// @dev Two layers. (1) Opcode recorder: Foundry's debug trace recorder lists every opcode executed, tagged with
    /// the running contract; a positive control proves it sees TIMESTAMP. The recorder needs a tracer, which forge
    /// only starts at -vvv, so CI runs this test once more with -vvv (ci-local.sh); at lower verbosity layer (1) is
    /// skipped with a log line. (2) Always on: the same op validated at different timestamps and block numbers
    /// (fuzzed, different days) returns identical data and leaves identical storage, and validation makes no
    /// external call (state diff), so nothing in the path can depend on time.
    function test_NoTimeOpcodesInValidation() public {
        PackedUserOperation memory op = _op(acct, _openCall(CARD, 100e6, _ref()), DAY);
        try vm.startDebugTraceRecording() {
            vm.prank(acct);
            uint256 vd = policy.checkUserOpPolicy(PID, op);
            Vm.DebugStep[] memory steps = vm.stopAndReturnDebugTraceRecording();
            assertEq(vd, _dayVd(DAY));
            assertTrue(_sawOpcode(steps, address(policy), 0x55), "recorder saw the policy's SSTORE");
            for (uint256 i = 0; i < steps.length; i++) {
                assertTrue(steps[i].opcode != 0x42 && steps[i].opcode != 0x43, "TIMESTAMP/NUMBER in validation");
            }
            TimeReader reader = new TimeReader();
            vm.startDebugTraceRecording();
            reader.nowTs();
            Vm.DebugStep[] memory control = vm.stopAndReturnDebugTraceRecording();
            assertTrue(_sawOpcode(control, address(reader), 0x42), "recorder must see TIMESTAMP");
            emit log("R5 opcode recorder: ran");
        } catch {
            emit log("R5 opcode recorder: skipped (needs -vvv); differential check below still runs");
        }
        _timeDifferential(op, T0 + 3 days + 123, 1, T0 - 200 days, 99_999_999);
    }

    function testFuzz_ValidationIgnoresTime(uint64 tsA, uint64 tsB, uint64 nA, uint64 nB) public {
        PackedUserOperation memory op = _op(acct, _openCall(CARD, 100e6, _ref()), DAY);
        _timeDifferential(op, tsA, nA, tsB, nB);
    }

    function _timeDifferential(PackedUserOperation memory op, uint256 tsA, uint256 nA, uint256 tsB, uint256 nB)
        internal
    {
        bytes32 base = keccak256(abi.encode(acct, keccak256(abi.encode(PID, uint256(0)))));
        uint256 snap = vm.snapshotState();
        vm.warp(tsA);
        vm.roll(nA);
        vm.prank(acct);
        vm.startStateDiffRecording();
        uint256 vdA = policy.checkUserOpPolicy(PID, op);
        Vm.AccountAccess[] memory acc = vm.stopAndReturnStateDiff();
        assertGt(acc.length, 0, "recorder saw the validation call");
        for (uint256 i = 0; i < acc.length; i++) {
            assertEq(acc[i].account, address(policy), "validation makes no external call");
        }
        bytes32[8] memory stA;
        for (uint256 i = 0; i < 8; i++) {
            stA[i] = vm.load(address(policy), bytes32(uint256(base) + i));
        }
        vm.revertToState(snap);
        vm.warp(tsB);
        vm.roll(nB);
        vm.prank(acct);
        uint256 vdB = policy.checkUserOpPolicy(PID, op);
        assertEq(vdA, vdB, "same result at any time");
        assertEq(vdA, _dayVd(DAY));
        for (uint256 i = 0; i < 8; i++) {
            assertEq(vm.load(address(policy), bytes32(uint256(base) + i)), stA[i], "same storage at any time");
        }
    }

    function test_ValidationStorageAssociatedWithSender() public {
        // ERC-7562: every slot touched in validation is keccak(sender ++ x) + n, n < 128.
        bytes32 base = keccak256(abi.encode(acct, keccak256(abi.encode(PID, uint256(0)))));
        PackedUserOperation memory op = _op(acct, _openCall(CARD, 100e6, _ref()), DAY);
        vm.record();
        vm.prank(acct);
        policy.checkUserOpPolicy(PID, op);
        (bytes32[] memory reads, bytes32[] memory writes) = vm.accesses(address(policy));
        assertGt(reads.length, 0);
        assertGt(writes.length, 0);
        for (uint256 i = 0; i < reads.length; i++) {
            assertLt(uint256(reads[i]) - uint256(base), 128, "read not associated");
        }
        for (uint256 i = 0; i < writes.length; i++) {
            assertLt(uint256(writes[i]) - uint256(base), 128, "write not associated");
        }
    }

    function _sawOpcode(Vm.DebugStep[] memory steps, address where, uint8 opcode) internal pure returns (bool) {
        for (uint256 i = 0; i < steps.length; i++) {
            if (steps[i].contractAddr == where && steps[i].opcode == opcode) return true;
        }
        return false;
    }

    // ---------------------------------------------------------------- R6
    function _expectInstallRevert(IAutoReloadPolicy.Config memory c, bytes4 err) internal {
        address who = makeAddr("fresh");
        vm.prank(who);
        vm.expectRevert(err);
        policy.onInstall(abi.encodePacked(PID, abi.encode(c)));
    }

    function test_InstallRejectsBadConfig() public {
        IAutoReloadPolicy.Config memory c = _cfg();
        c.cardRef = bytes32(0);
        _expectInstallRevert(c, IAutoReloadPolicy.BadConfig.selector);
        c = _cfg();
        c.dailyCap = 0;
        _expectInstallRevert(c, IAutoReloadPolicy.BadConfig.selector);
        c = _cfg();
        c.maxPerReload = 0;
        _expectInstallRevert(c, IAutoReloadPolicy.BadConfig.selector);
        c = _cfg();
        c.maxPerReload = c.dailyCap + 1;
        _expectInstallRevert(c, IAutoReloadPolicy.BadConfig.selector);
        c = _cfg();
        c.dailyCap = 250e6 + 1; // over escrow maxPerAccountDay
        c.maxPerReload = 100e6;
        _expectInstallRevert(c, IAutoReloadPolicy.BadConfig.selector);
        c = _cfg();
        c.dailyCap = 260e6;
        c.maxPerReload = 250e6 + 1; // over escrow maxPerReload (dailyCap check first trips too)
        _expectInstallRevert(c, IAutoReloadPolicy.BadConfig.selector);
        c = _cfg();
        c.expiry = uint48(block.timestamp); // already expired
        _expectInstallRevert(c, IAutoReloadPolicy.BadConfig.selector);
        // ind1-M2: minReload > 0, >= escrow minReload, <= min(maxPerReload, target); a paymaster is required.
        c = _cfg();
        c.minReload = 0;
        _expectInstallRevert(c, IAutoReloadPolicy.BadConfig.selector);
        c = _cfg();
        c.minReload = 1e6 - 1; // under escrow minReload
        _expectInstallRevert(c, IAutoReloadPolicy.BadConfig.selector);
        c = _cfg();
        c.target = 200e6;
        c.minReload = c.maxPerReload + 1;
        _expectInstallRevert(c, IAutoReloadPolicy.BadConfig.selector);
        c = _cfg();
        c.minReload = c.target + 1; // target 100 < maxPerReload 150
        _expectInstallRevert(c, IAutoReloadPolicy.BadConfig.selector);
        c = _cfg();
        c.paymaster = address(0);
        _expectInstallRevert(c, IAutoReloadPolicy.BadConfig.selector);

        // Wrong data length (short and long).
        vm.startPrank(makeAddr("fresh"));
        vm.expectRevert(IAutoReloadPolicy.BadConfig.selector);
        policy.onInstall(abi.encodePacked(PID));
        vm.expectRevert(IAutoReloadPolicy.BadConfig.selector);
        policy.onInstall(abi.encodePacked(PID, abi.encode(_cfg()), hex"00"));
        // Value sent.
        vm.deal(makeAddr("fresh"), 1);
        vm.expectRevert(IAutoReloadPolicy.BadConfig.selector);
        policy.onInstall{value: 1}(abi.encodePacked(PID, abi.encode(_cfg())));
        vm.stopPrank();

        // Reinstall over a live config.
        vm.prank(acct);
        vm.expectRevert(IAutoReloadPolicy.AlreadyInstalled.selector);
        policy.onInstall(abi.encodePacked(PID, abi.encode(_cfg())));
    }

    function test_InstallRejectsOverEscrowMaxPerReload() public {
        IAutoReloadPolicy.Config memory c = _cfg();
        c.dailyCap = 250e6;
        c.maxPerReload = 250e6;
        address who = makeAddr("ok");
        _install(who, PID, c); // exactly at the escrow limits passes
        assertEq(policy.configOf(PID, who).maxPerReload, 250e6);
        // An escrow with a lower per-reload limit than its per-day limit isolates the maxPerReload check.
        ReloadEscrow e2 = new ReloadEscrow(
            IERC20(address(usdc)),
            filler,
            makeAddr("g"),
            makeAddr("s"),
            makeAddr("sp"),
            150,
            900,
            IReloadEscrow.Limits(1e6, 100e6, 250e6, 5_000e6)
        );
        AutoReloadPolicy p2 = new AutoReloadPolicy(address(e2));
        c.maxPerReload = 100e6 + 1;
        vm.prank(who);
        vm.expectRevert(IAutoReloadPolicy.BadConfig.selector);
        p2.onInstall(abi.encodePacked(PID, abi.encode(c)));
    }

    function test_InstallExpiryCap() public {
        IAutoReloadPolicy.Config memory c = _cfg();
        c.expiry = uint48(block.timestamp + 90 days + 1);
        _expectInstallRevert(c, IAutoReloadPolicy.ExpiryTooFar.selector);
        c.expiry = uint48(block.timestamp + 90 days);
        _install(makeAddr("max"), PID, c);
        assertEq(policy.MAX_EXPIRY(), 90 days);
    }

    function test_ConstructorRejectsZeroEscrow() public {
        vm.expectRevert(IAutoReloadPolicy.BadConfig.selector);
        new AutoReloadPolicy(address(0));
    }

    function test_InstallEmitsAndStores() public {
        IAutoReloadPolicy.Config memory c = _cfg();
        address who = makeAddr("emitter");
        vm.expectEmit(true, true, false, true, address(policy));
        emit IAutoReloadPolicy.PolicyInstalled(who, PID, c);
        _install(who, PID, c);
        assertEq(keccak256(abi.encode(policy.configOf(PID, who))), keccak256(abi.encode(c)));
        assertTrue(policy.isInitialized(who));
        assertEq(policy.escrow(), address(escrow));
    }

    // ---------------------------------------------------------------- R7
    function test_UninstallRevokes() public {
        _check(acct, PID, _openCall(CARD, 100e6, _ref()), DAY);
        vm.expectEmit(true, true, false, false, address(policy));
        emit IAutoReloadPolicy.PolicyUninstalled(acct, PID);
        vm.prank(acct);
        policy.onUninstall(abi.encodePacked(PID, hex"")); // Kernel appends the per-policy disable data
        assertEq(policy.configOf(PID, acct).dailyCap, 0);
        assertEq(policy.spentOnDay(PID, acct, DAY), 0);
        assertFalse(policy.isInitialized(acct));
        assertEq(_check(acct, PID, _openCall(CARD, 10e6, _ref()), DAY), 1);
        // Uninstalling again is harmless and keeps the count at zero.
        vm.prank(acct);
        policy.onUninstall(abi.encodePacked(PID));
        assertFalse(policy.isInitialized(acct));
        // Fresh install after revocation works again.
        _install(acct, PID, _cfg());
        assertTrue(policy.isInitialized(acct));
    }

    function test_UninstallRejectsShortDataAndValue() public {
        vm.prank(acct);
        vm.expectRevert(IAutoReloadPolicy.BadConfig.selector);
        policy.onUninstall(hex"0102");
        vm.deal(acct, 1);
        vm.prank(acct);
        vm.expectRevert(IAutoReloadPolicy.BadConfig.selector);
        policy.onUninstall{value: 1}(abi.encodePacked(PID));
        assertTrue(policy.isInitialized(acct));
    }

    // ---------------------------------------------------------------- R8
    function test_SignaturePolicyAlwaysFails() public view {
        assertEq(policy.checkSignaturePolicy(PID, acct, keccak256("anything"), hex""), 1);
        assertEq(policy.checkSignaturePolicy(PID, acct, bytes32(0), abi.encodePacked(DAY)), 1);
    }

    function test_ModuleType() public {
        assertTrue(policy.isModuleType(5));
        assertFalse(policy.isModuleType(1));
        assertFalse(policy.isModuleType(6));
        assertFalse(policy.isInitialized(makeAddr("nobody")));
    }

    // ---------------------------------------------------------------- R9
    function test_IsolatedPerAccount() public {
        address other = makeAddr("other-account");
        _install(other, PID, _cfg());
        _check(acct, PID, _openCall(CARD, 100e6, _ref()), DAY);
        _check(acct, PID, _openCall(CARD, 100e6, _ref()), DAY);
        assertEq(_check(acct, PID, _openCall(CARD, 1e6, _ref()), DAY), 1);
        // The other account's full cap is untouched.
        assertEq(policy.spentOnDay(PID, other, DAY), 0);
        assertEq(_check(other, PID, _openCall(CARD, 100e6, _ref()), DAY), _dayVd(DAY));
        // An account with no config passes nothing, even with someone else's permission id.
        assertEq(_check(makeAddr("stranger"), PID, _openCall(CARD, 1e6, _ref()), DAY), 1);
        // Uninstalling one account leaves the other live.
        vm.prank(other);
        policy.onUninstall(abi.encodePacked(PID));
        assertEq(_check(acct, PID, _openCall(CARD, 1e6, _ref()), DAY + 1), _dayVd(DAY + 1));
        // Another permission id on the same account is separate too.
        assertEq(_check(acct, bytes32(bytes4(0xdeadbeef)), _openCall(CARD, 1e6, _ref()), DAY + 1), 1);
    }
}
