// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

// R10: the policy inside a real Kernel v3.3 account, driven through a real EntryPoint v0.7 `handleOps`, against the
// real ReloadEscrow (02). No RPC: EntryPoint v0.7 is deployed from the creation code vendored with Kernel
// (lib/kernel/test/base/erc4337Util.sol, through the deterministic deployer, to 0x0000000071727De22E5E9d8BAf0edAc6f37da032);
// Kernel, KernelFactory, the ECDSA root validator and the ECDSA signer (MultiChainSigner, plain 65-byte path) are
// compiled from lib/kernel (zerodevapp/kernel v3.3, cd697c7e). Kernel facts: see test/unit/AutoReloadPolicy.t.sol.

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Kernel} from "kernel/Kernel.sol";
import {KernelFactory} from "kernel/factory/KernelFactory.sol";
import {ValidationManager} from "kernel/core/ValidationManager.sol";
import {ECDSAValidator} from "kernel/validator/ECDSAValidator.sol";
import {MultiChainSigner} from "kernel/signer/MultiChainSigner.sol";
import {IEntryPoint} from "kernel/interfaces/IEntryPoint.sol";
import {PackedUserOperation} from "kernel/interfaces/PackedUserOperation.sol";
import {IERC7579Account} from "kernel/interfaces/IERC7579Account.sol";
import {IValidator, IHook} from "kernel/interfaces/IERC7579Modules.sol";
import {ValidatorLib} from "kernel/utils/ValidationTypeLib.sol";
import {ValidationId, PermissionId, ExecMode} from "kernel/types/Types.sol";
import {EntryPointLib} from "kernel-test/base/erc4337Util.sol";
import {AutoReloadPolicy} from "../../src/AutoReloadPolicy.sol";
import {IAutoReloadPolicy} from "../../src/interfaces/IAutoReloadPolicy.sol";
import {ReloadEscrow} from "../../src/ReloadEscrow.sol";
import {IReloadEscrow} from "../../src/interfaces/IReloadEscrow.sol";
import {MockUSDC} from "../../src/mocks/MockUSDC.sol";

/// @dev Shared Kernel plumbing for the local integration test and the Elysium fork test.
abstract contract KernelHarness is Test {
    bytes4 internal constant PERM = 0x0a0e0a01; // permission id
    bytes32 internal constant CARD = keccak256("card-kernel");

    IEntryPoint internal ep;
    KernelFactory internal factory;
    IValidator internal rootValidator;
    address internal signerModule;
    AutoReloadPolicy internal policy;
    IERC20 internal token;
    IReloadEscrow internal escrow;
    Kernel internal account;

    uint256 internal ownerKey = uint256(keccak256("passkey-stand-in"));
    uint256 internal sessionKey = uint256(keccak256("keeper-session-key"));
    address internal beneficiary = makeAddr("bundler");
    uint256 internal refSeq;

    function _createAccount() internal {
        bytes memory initData = abi.encodeCall(
            Kernel.initialize,
            (
                ValidatorLib.validatorToIdentifier(rootValidator),
                IHook(address(0)),
                abi.encodePacked(vm.addr(ownerKey)),
                hex"",
                new bytes[](0)
            )
        );
        account = Kernel(payable(factory.createAccount(initData, bytes32(uint256(1)))));
        vm.deal(address(account), 10 ether); // prefund for gas; no paymaster here
    }

    function _vId() internal pure returns (ValidationId) {
        return ValidatorLib.permissionToIdentifier(PermissionId.wrap(PERM));
    }

    function _cfg() internal view returns (IAutoReloadPolicy.Config memory) {
        return IAutoReloadPolicy.Config({
            cardRef: CARD,
            floor: 20e6,
            target: 100e6,
            dailyCap: 200e6,
            maxPerReload: 100e6,
            expiry: uint48(block.timestamp + 30 days)
        });
    }

    /// @dev What the passkey's UserOp does when the user turns auto-reload on (todo 12): install the permission
    /// (policy + session-key signer), allow it the `execute` selector only, and approve the escrow once.
    function _enableAutoReload() internal {
        bytes[] memory perm = new bytes[](2);
        perm[0] = abi.encodePacked(ValidatorLib.encodePolicyData(false, false, address(policy)), abi.encode(_cfg()));
        perm[1] = abi.encodePacked(
            ValidatorLib.encodePolicyData(false, false, signerModule), abi.encodePacked(vm.addr(sessionKey))
        );
        ValidationId[] memory ids = new ValidationId[](1);
        ids[0] = _vId();
        ValidationManager.ValidationConfig[] memory cfgs = new ValidationManager.ValidationConfig[](1);
        cfgs[0] = ValidationManager.ValidationConfig({nonce: account.currentNonce(), hook: IHook(address(0))});
        bytes[] memory vData = new bytes[](1);
        vData[0] = abi.encode(perm);
        bytes[] memory hData = new bytes[](1);
        vm.startPrank(address(ep));
        account.installValidations(ids, cfgs, vData, hData);
        account.grantAccess(_vId(), IERC7579Account.execute.selector, true);
        vm.stopPrank();
        vm.prank(address(account));
        token.approve(address(escrow), type(uint256).max);
    }

    function _exec(address target, bytes memory inner) internal pure returns (bytes memory) {
        return abi.encodeCall(
            IERC7579Account.execute, (ExecMode.wrap(bytes32(0)), abi.encodePacked(target, uint256(0), inner))
        );
    }

    function _openCall(uint256 amount) internal returns (bytes memory) {
        return
            _exec(address(escrow), abi.encodeCall(IReloadEscrow.open, (CARD, amount, keccak256(abi.encode(++refSeq)))));
    }

    function _sessionOp(bytes memory callData, uint32 day) internal view returns (PackedUserOperation memory op) {
        uint192 key = ValidatorLib.encodeAsNonceKey(0x00, 0x02, bytes20(PERM), 0);
        op = PackedUserOperation({
            sender: address(account),
            nonce: ep.getNonce(address(account), key),
            initCode: hex"",
            callData: callData,
            accountGasLimits: bytes32((uint256(1_000_000) << 128) | uint256(1_000_000)),
            preVerificationGas: 100_000,
            gasFees: bytes32((uint256(1 gwei) << 128) | uint256(1 gwei)),
            paymasterAndData: hex"",
            signature: hex""
        });
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(sessionKey, ep.getUserOpHash(op));
        // Policy slice (index 0, uint64 length, uint32 day), then the signer slice (0xff ++ 65-byte ECDSA).
        op.signature = abi.encodePacked(uint8(0), uint64(4), day, uint8(0xff), r, s, v);
    }

    function _handle(PackedUserOperation memory op) internal {
        PackedUserOperation[] memory ops = new PackedUserOperation[](1);
        ops[0] = op;
        vm.prank(beneficiary, beneficiary); // EntryPoint v0.7 handleOps requires an EOA caller
        ep.handleOps(ops, payable(beneficiary));
    }

    function _today() internal view returns (uint32) {
        return uint32(block.timestamp / 1 days);
    }

    function _assertReloads() internal {
        uint256 before = token.balanceOf(address(account));
        uint256 id = escrow.nextId();
        (, uint256 total) = escrow.quote(100e6);
        _handle(_sessionOp(_openCall(100e6), _today()));
        IReloadEscrow.Order memory o = escrow.orders(id);
        assertEq(o.account, address(account), "order opened by the Kernel account");
        assertEq(o.cardRef, CARD);
        assertEq(o.amount, 100e6);
        assertEq(uint8(o.status), uint8(IReloadEscrow.Status.Open));
        assertEq(before - token.balanceOf(address(account)), total, "amount + fee pulled from the account");
        assertEq(policy.spentOnDay(bytes32(PERM), address(account), _today()), 100e6);
    }

    function _assertCannotTransfer() internal {
        address thief = makeAddr("thief");
        PackedUserOperation memory op =
            _sessionOp(_exec(address(token), abi.encodeCall(IERC20.transfer, (thief, 1e6))), _today());
        PackedUserOperation[] memory ops = new PackedUserOperation[](1);
        ops[0] = op;
        vm.prank(beneficiary, beneficiary);
        vm.expectRevert(
            abi.encodeWithSelector(
                IEntryPoint.FailedOpWithRevert.selector,
                0,
                "AA23 reverted",
                abi.encodeWithSelector(ValidationManager.PolicyFailed.selector, 0)
            )
        );
        ep.handleOps(ops, payable(beneficiary));
        assertEq(token.balanceOf(thief), 0);
    }

    function _assertWrongDayRejected() internal {
        PackedUserOperation[] memory ops = new PackedUserOperation[](1);
        ops[0] = _sessionOp(_openCall(10e6), _today() + 1);
        vm.prank(beneficiary, beneficiary);
        vm.expectRevert(abi.encodeWithSelector(IEntryPoint.FailedOp.selector, 0, "AA22 expired or not due"));
        ep.handleOps(ops, payable(beneficiary));
        ops[0] = _sessionOp(_openCall(10e6), _today() - 1);
        vm.prank(beneficiary, beneficiary);
        vm.expectRevert(abi.encodeWithSelector(IEntryPoint.FailedOp.selector, 0, "AA22 expired or not due"));
        ep.handleOps(ops, payable(beneficiary));
    }
}

contract AutoReloadKernelTest is KernelHarness {
    MockUSDC internal usdc;
    address internal filler = makeAddr("filler");

    function setUp() public {
        vm.warp(1_765_000_000);
        ep = IEntryPoint(EntryPointLib.deploy());
        factory = new KernelFactory(address(new Kernel(ep)));
        rootValidator = new ECDSAValidator();
        signerModule = address(new MultiChainSigner());

        usdc = new MockUSDC();
        token = IERC20(address(usdc));
        escrow = new ReloadEscrow(
            token,
            filler,
            makeAddr("guardian"),
            makeAddr("settlement"),
            makeAddr("splitter"),
            150,
            900,
            IReloadEscrow.Limits(1e6, 250e6, 250e6, 5_000e6)
        );
        policy = new AutoReloadPolicy(address(escrow));

        _createAccount();
        usdc.mint(address(account), 1_000e6);
        vm.prank(filler);
        escrow.bindCard(CARD, address(account));
        _enableAutoReload();
    }

    function test_KernelSessionKeyReloads() public {
        _assertReloads();
        // Second reload the same day hits the 200 daily cap exactly; a third is refused by the policy.
        _handle(_sessionOp(_openCall(100e6), _today()));
        PackedUserOperation[] memory ops = new PackedUserOperation[](1);
        ops[0] = _sessionOp(_openCall(1e6), _today());
        vm.prank(beneficiary, beneficiary);
        vm.expectRevert(
            abi.encodeWithSelector(
                IEntryPoint.FailedOpWithRevert.selector,
                0,
                "AA23 reverted",
                abi.encodeWithSelector(ValidationManager.PolicyFailed.selector, 0)
            )
        );
        ep.handleOps(ops, payable(beneficiary));
    }

    function test_KernelSessionKeyCannotTransfer() public {
        _assertCannotTransfer();
    }

    function test_KernelWrongDayRejected() public {
        _assertWrongDayRejected();
    }

    function test_KernelUninstallRevokes() public {
        bytes[] memory disable = new bytes[](2);
        vm.prank(address(ep));
        account.uninstallValidation(_vId(), abi.encode(disable), hex"");
        assertEq(policy.configOf(bytes32(PERM), address(account)).dailyCap, 0);
        PackedUserOperation[] memory ops = new PackedUserOperation[](1);
        ops[0] = _sessionOp(_openCall(10e6), _today());
        vm.prank(beneficiary, beneficiary);
        vm.expectRevert(); // Kernel: InvalidValidator (hook cleared) inside AA23
        ep.handleOps(ops, payable(beneficiary));
    }

    function test_KernelSessionKeySignatureNotAccepted() public {
        // ERC-1271 through the permission is refused (checkSignaturePolicy always fails).
        bytes32 h = keccak256("message");
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(sessionKey, h);
        bytes memory sig = abi.encodePacked(bytes1(0x02), PERM, uint8(0), uint64(0), uint8(0xff), r, s, v);
        vm.expectRevert(abi.encodeWithSelector(ValidationManager.PolicyFailed.selector, 0));
        account.isValidSignature(h, sig);
    }
}
