// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {HyperAddressRegistry} from "../../src/HyperAddressRegistry.sol";
import {IHyperAddressRegistry} from "../../src/interfaces/IHyperAddressRegistry.sol";

contract HyperAddressRegistryTest is Test {
    uint64 constant DELAY = 6 hours;
    bytes32 constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    uint256 constant SECP256K1_N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141; // not-a-key

    HyperAddressRegistry reg;
    address alice = makeAddr("alice");
    address bob = makeAddr("bob");
    address stranger = makeAddr("stranger");
    uint256 hyperPk = 0xA11CE;
    uint256 otherHyperPk = 0xB0B;
    uint256 attackerPk = 0xBAD;
    address hyper;
    address otherHyper;
    address attackerHyper;

    function setUp() public {
        vm.chainId(99901);
        reg = new HyperAddressRegistry(DELAY);
        hyper = vm.addr(hyperPk);
        otherHyper = vm.addr(otherHyperPk);
        attackerHyper = vm.addr(attackerPk);
    }

    // ---------- helpers ----------

    function _domain(uint256 chainId, address verifying) internal pure returns (bytes32) {
        return keccak256(
            abi.encode(DOMAIN_TYPEHASH, keccak256("HyvraHyperAddressRegistry"), keccak256("1"), chainId, verifying)
        );
    }

    function _sigFull(uint256 pk, address account, address hyperAddr, uint256 nonce, uint256 chainId, address verifying)
        internal
        pure
        returns (bytes memory)
    {
        bytes32 structHash = keccak256(
            abi.encode(
                keccak256("LinkHyperAddress(address account,address hyperAddress,uint256 nonce)"),
                account,
                hyperAddr,
                nonce
            )
        );
        bytes32 d = keccak256(abi.encodePacked("\x19\x01", _domain(chainId, verifying), structHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, d);
        return abi.encodePacked(r, s, v);
    }

    function _sig(uint256 pk, address account, uint256 nonce) internal view returns (bytes memory) {
        return _sigFull(pk, account, vm.addr(pk), nonce, block.chainid, address(reg));
    }

    function _link(address account, uint256 pk) internal {
        bytes memory sig = _sig(pk, account, reg.nonces(account));
        vm.prank(account);
        reg.link(vm.addr(pk), sig);
    }

    // ---------- views ----------

    function test_TypehashAndDelay() public view {
        assertEq(reg.LINK_TYPEHASH(), keccak256("LinkHyperAddress(address account,address hyperAddress,uint256 nonce)"));
        assertEq(reg.CHANGE_DELAY(), DELAY);
    }

    function test_DigestMatchesManualEip712() public view {
        bytes32 structHash = keccak256(abi.encode(reg.LINK_TYPEHASH(), alice, hyper, uint256(3)));
        bytes32 expected = keccak256(abi.encodePacked("\x19\x01", _domain(block.chainid, address(reg)), structHash));
        assertEq(reg.digest(alice, hyper, 3), expected);
    }

    function test_ConstructorDelayBounds_Case01() public {
        vm.expectRevert(IHyperAddressRegistry.BadDelay.selector);
        new HyperAddressRegistry(1 hours - 1);
    }

    function test_ConstructorDelayBounds_Case02() public {
        vm.expectRevert(IHyperAddressRegistry.BadDelay.selector);
        new HyperAddressRegistry(7 days + 1);
    }

    function test_ConstructorDelayBounds_Deploys() public {
        assertEq(new HyperAddressRegistry(1 hours).CHANGE_DELAY(), 1 hours);
        assertEq(new HyperAddressRegistry(7 days).CHANGE_DELAY(), 7 days);
    }

    // ---------- R1 ----------

    function test_FirstLinkImmediate() public {
        bytes memory sig = _sig(hyperPk, alice, 0);
        vm.expectEmit(true, true, true, true, address(reg));
        emit IHyperAddressRegistry.Linked(alice, hyper, 0);
        vm.prank(alice);
        reg.link(hyper, sig);
        assertEq(reg.hyperAddressOf(alice), hyper);
        assertEq(reg.nonces(alice), 1);
        IHyperAddressRegistry.Link memory l = reg.linkOf(alice);
        assertEq(l.current, hyper);
        assertEq(l.pending, address(0));
        assertEq(l.pendingUntil, 0);
    }

    // ---------- R2 ----------

    function test_LinkWrongSignerReverts() public {
        bytes memory sig = _sigFull(otherHyperPk, alice, hyper, 0, block.chainid, address(reg));
        vm.prank(alice);
        vm.expectRevert(IHyperAddressRegistry.BadSignature.selector);
        reg.link(hyper, sig);
        // a valid signature by hyper, but for another hyper address
        sig = _sigFull(hyperPk, alice, otherHyper, 0, block.chainid, address(reg));
        vm.prank(alice);
        vm.expectRevert(IHyperAddressRegistry.BadSignature.selector);
        reg.link(otherHyper, sig);
        assertEq(reg.hyperAddressOf(alice), address(0));
        assertEq(reg.nonces(alice), 0);
    }

    function test_LinkReplayOldNonceReverts() public {
        bytes memory sig0 = _sig(hyperPk, alice, 0);
        vm.prank(alice);
        reg.link(hyper, sig0);
        vm.prank(alice);
        reg.unlink();
        // same signature again (nonce 0 is spent)
        vm.prank(alice);
        vm.expectRevert(IHyperAddressRegistry.BadSignature.selector);
        reg.link(hyper, sig0);
        // a fresh signature at nonce 1 works (after an unlink it waits the delay, M-1)
        _link(alice, hyperPk);
        assertEq(reg.linkOf(alice).pending, hyper);
        assertEq(reg.nonces(alice), 2);
        vm.warp(block.timestamp + DELAY);
        reg.confirmChange(alice);
        assertEq(reg.hyperAddressOf(alice), hyper);
    }

    function test_LinkSigForOtherAccountReverts() public {
        bytes memory sig = _sig(hyperPk, alice, 0);
        vm.prank(bob);
        vm.expectRevert(IHyperAddressRegistry.BadSignature.selector);
        reg.link(hyper, sig);
        assertEq(reg.hyperAddressOf(bob), address(0));
    }

    function test_LinkSigOtherChainReverts() public {
        // signed for the testnet chain id, submitted on mainnet
        bytes memory sig = _sigFull(hyperPk, alice, hyper, 0, 99801, address(reg));
        vm.prank(alice);
        vm.expectRevert(IHyperAddressRegistry.BadSignature.selector);
        reg.link(hyper, sig);
        // signed for another verifying contract on the same chain
        HyperAddressRegistry other = new HyperAddressRegistry(DELAY);
        sig = _sigFull(hyperPk, alice, hyper, 0, block.chainid, address(other));
        vm.prank(alice);
        vm.expectRevert(IHyperAddressRegistry.BadSignature.selector);
        reg.link(hyper, sig);
        // the same signature does work on the contract it was made for
        vm.prank(alice);
        other.link(hyper, sig);
        assertEq(other.hyperAddressOf(alice), hyper);
        assertEq(reg.hyperAddressOf(alice), address(0));
    }

    function testFuzz_OnlyHyperKeyCanConsent(uint256 signerPk, address account, address target, bytes calldata junk)
        public
    {
        signerPk = bound(signerPk, 1, SECP256K1_N - 1);
        vm.assume(account != address(0) && target != address(0));
        vm.assume(vm.addr(signerPk) != target);
        // a signature by any key that is not `target`
        bytes memory sig = _sigFull(signerPk, account, target, 0, block.chainid, address(reg));
        vm.prank(account);
        vm.expectRevert(IHyperAddressRegistry.BadSignature.selector);
        reg.link(target, sig);
        // arbitrary bytes
        vm.prank(account);
        vm.expectRevert(IHyperAddressRegistry.BadSignature.selector);
        reg.link(target, junk);
        assertEq(reg.hyperAddressOf(account), address(0));
        assertEq(reg.nonces(account), 0);
        // the right key does consent
        address signer = vm.addr(signerPk);
        bytes memory good = _sigFull(signerPk, account, signer, 0, block.chainid, address(reg));
        vm.prank(account);
        reg.link(signer, good);
        assertEq(reg.hyperAddressOf(account), signer);
    }

    // ---------- R3 ----------

    function test_MalformedSigReverts() public {
        bytes memory good = _sig(hyperPk, alice, 0);
        (bytes32 r, bytes32 s, uint8 v) = _split(good);

        bytes[] memory bad = new bytes[](7);
        bad[0] = abi.encodePacked(r, s); // 64 bytes (EIP-2098 short form is refused)
        bad[1] = abi.encodePacked(r, s, v, uint8(0)); // 66 bytes
        bad[2] = abi.encodePacked(r, bytes32(SECP256K1_N - uint256(s)), v == 27 ? uint8(28) : uint8(27)); // high s
        bad[3] = abi.encodePacked(r, s, uint8(v - 27)); // v = 0 or 1
        bad[4] = abi.encodePacked(r, s, uint8(29)); // v = 29
        bad[5] = abi.encodePacked(bytes32(0), bytes32(0), uint8(27)); // recovers address(0)
        bad[6] = "";
        for (uint256 i; i < bad.length; ++i) {
            vm.prank(alice);
            vm.expectRevert(IHyperAddressRegistry.BadSignature.selector);
            reg.link(hyper, bad[i]);
        }
        assertEq(reg.hyperAddressOf(alice), address(0));
        // the untouched signature still links
        vm.prank(alice);
        reg.link(hyper, good);
        assertEq(reg.hyperAddressOf(alice), hyper);
    }

    function _split(bytes memory sig) internal pure returns (bytes32 r, bytes32 s, uint8 v) {
        assembly {
            r := mload(add(sig, 0x20))
            s := mload(add(sig, 0x40))
            v := byte(0, mload(add(sig, 0x60)))
        }
    }

    // ---------- R4 ----------

    function test_ChangeIsDelayed() public {
        _link(alice, hyperPk);
        bytes memory sig = _sig(otherHyperPk, alice, 1);
        uint64 until = uint64(block.timestamp) + DELAY;
        vm.expectEmit(true, true, true, true, address(reg));
        emit IHyperAddressRegistry.ChangeRequested(alice, otherHyper, until, 1);
        vm.prank(alice);
        reg.link(otherHyper, sig);
        IHyperAddressRegistry.Link memory l = reg.linkOf(alice);
        assertEq(l.current, hyper);
        assertEq(l.pending, otherHyper);
        assertEq(l.pendingUntil, until);
        assertEq(reg.nonces(alice), 2);
    }

    function test_HyperAddressOfIgnoresPending() public {
        _link(alice, hyperPk);
        _link(alice, otherHyperPk);
        assertEq(reg.hyperAddressOf(alice), hyper);
        vm.warp(block.timestamp + DELAY - 1);
        assertEq(reg.hyperAddressOf(alice), hyper);
        vm.warp(block.timestamp + 10 days);
        // still not current until someone confirms
        assertEq(reg.hyperAddressOf(alice), hyper);
    }

    function test_NewRequestRestartsDelay() public {
        _link(alice, hyperPk);
        _link(alice, otherHyperPk);
        vm.warp(block.timestamp + DELAY - 10);
        _link(alice, attackerPk);
        IHyperAddressRegistry.Link memory l = reg.linkOf(alice);
        assertEq(l.pending, attackerHyper);
        assertEq(l.pendingUntil, uint64(block.timestamp) + DELAY);
    }

    // ---------- R5 ----------

    function test_ConfirmBeforeDelayReverts() public {
        vm.expectRevert(IHyperAddressRegistry.NothingPending.selector);
        reg.confirmChange(alice);
        _link(alice, hyperPk);
        _link(alice, otherHyperPk);
        vm.warp(block.timestamp + DELAY - 1);
        vm.prank(stranger);
        vm.expectRevert(IHyperAddressRegistry.StillPending.selector);
        reg.confirmChange(alice);
        assertEq(reg.hyperAddressOf(alice), hyper);
    }

    function test_ConfirmAtDelayByStranger() public {
        _link(alice, hyperPk);
        _link(alice, otherHyperPk);
        vm.warp(block.timestamp + DELAY);
        vm.expectEmit(true, true, true, true, address(reg));
        emit IHyperAddressRegistry.ChangeConfirmed(alice, otherHyper);
        vm.prank(stranger);
        reg.confirmChange(alice);
        IHyperAddressRegistry.Link memory l = reg.linkOf(alice);
        assertEq(l.current, otherHyper);
        assertEq(l.pending, address(0));
        assertEq(l.pendingUntil, 0);
        vm.expectRevert(IHyperAddressRegistry.NothingPending.selector);
        reg.confirmChange(alice);
    }

    // ---------- R6 ----------

    function test_UnlinkImmediateClearsPending() public {
        vm.prank(alice);
        vm.expectRevert(IHyperAddressRegistry.NotLinked.selector);
        reg.unlink();
        _link(alice, hyperPk);
        _link(alice, otherHyperPk);
        vm.expectEmit(true, true, true, true, address(reg));
        emit IHyperAddressRegistry.Unlinked(alice);
        vm.prank(alice);
        reg.unlink();
        IHyperAddressRegistry.Link memory l = reg.linkOf(alice);
        assertEq(l.current, address(0));
        assertEq(l.pending, address(0));
        assertEq(l.pendingUntil, 0);
        vm.warp(block.timestamp + DELAY);
        vm.expectRevert(IHyperAddressRegistry.NothingPending.selector);
        reg.confirmChange(alice);
        // the next link is not a first link: it waits the delay (M-1)
        _link(alice, otherHyperPk);
        assertEq(reg.hyperAddressOf(alice), address(0));
        assertEq(reg.linkOf(alice).pending, otherHyper);
    }

    /// Regression for audit quick-1 M-1 (PoC test_M1_UnlinkThenLinkSkipsChangeDelay, inverted): a taken-over
    /// account that unlinks and links its own address in one block gets nothing until CHANGE_DELAY has passed,
    /// and the link emits ChangeRequested so the earmark watcher fires.
    function test_M1_UnlinkThenLinkWaitsDelay() public {
        _link(alice, hyperPk);
        assertEq(reg.hyperAddressOf(alice), hyper);

        uint256 nonce = reg.nonces(alice);
        bytes memory sig = _sig(attackerPk, alice, nonce);
        vm.startPrank(alice);
        reg.unlink();
        vm.expectEmit(true, true, true, true, address(reg));
        emit IHyperAddressRegistry.ChangeRequested(alice, attackerHyper, uint64(block.timestamp) + DELAY, nonce);
        reg.link(attackerHyper, sig);
        vm.stopPrank();

        assertEq(reg.hyperAddressOf(alice), address(0));
        vm.warp(block.timestamp + DELAY - 1);
        assertEq(reg.hyperAddressOf(alice), address(0));
        vm.prank(stranger);
        vm.expectRevert(IHyperAddressRegistry.StillPending.selector);
        reg.confirmChange(alice);

        vm.warp(block.timestamp + 1);
        vm.prank(stranger);
        reg.confirmChange(alice);
        assertEq(reg.hyperAddressOf(alice), attackerHyper);
    }

    /// The kill switch still works on a pending-only account (unlinked, then a link waiting the delay).
    function test_UnlinkClearsPendingAfterRelink() public {
        _link(alice, hyperPk);
        vm.prank(alice);
        reg.unlink();
        _link(alice, attackerPk);
        vm.prank(alice);
        reg.unlink();
        IHyperAddressRegistry.Link memory l = reg.linkOf(alice);
        assertEq(l.pending, address(0));
        assertEq(l.pendingUntil, 0);
        vm.warp(block.timestamp + DELAY);
        vm.expectRevert(IHyperAddressRegistry.NothingPending.selector);
        reg.confirmChange(alice);
        vm.prank(alice);
        vm.expectRevert(IHyperAddressRegistry.NotLinked.selector);
        reg.unlink();
    }

    function test_CancelChangeKeepsCurrent() public {
        vm.prank(alice);
        vm.expectRevert(IHyperAddressRegistry.NothingPending.selector);
        reg.cancelChange();
        _link(alice, hyperPk);
        _link(alice, otherHyperPk);
        vm.expectEmit(true, true, true, true, address(reg));
        emit IHyperAddressRegistry.ChangeCancelled(alice);
        vm.prank(alice);
        reg.cancelChange();
        IHyperAddressRegistry.Link memory l = reg.linkOf(alice);
        assertEq(l.current, hyper);
        assertEq(l.pending, address(0));
        assertEq(l.pendingUntil, 0);
        vm.warp(block.timestamp + DELAY);
        vm.expectRevert(IHyperAddressRegistry.NothingPending.selector);
        reg.confirmChange(alice);
    }

    function test_CancelOnlyTouchesCaller() public {
        _link(alice, hyperPk);
        _link(alice, otherHyperPk);
        vm.prank(bob);
        vm.expectRevert(IHyperAddressRegistry.NothingPending.selector);
        reg.cancelChange();
        assertEq(reg.linkOf(alice).pending, otherHyper);
    }

    // ---------- R7 ----------

    function test_TakeoverRedirectWaitsDelay() public {
        _link(alice, hyperPk);
        // the attacker holds alice's account key and links their own HyperCore address
        _link(alice, attackerPk);
        for (uint256 t; t < DELAY; t += 1 hours) {
            vm.warp(block.timestamp + 1 hours - 1);
            assertEq(reg.hyperAddressOf(alice), hyper);
            vm.prank(stranger);
            vm.expectRevert(IHyperAddressRegistry.StillPending.selector);
            reg.confirmChange(alice);
            vm.warp(block.timestamp + 1);
        }
        // the user notices and unlinks at once, which kills the pending redirect
        vm.prank(alice);
        reg.unlink();
        vm.prank(stranger);
        vm.expectRevert(IHyperAddressRegistry.NothingPending.selector);
        reg.confirmChange(alice);
        assertEq(reg.hyperAddressOf(alice), address(0));
    }

    // ---------- R8 ----------

    function test_LinkSameOrZeroReverts() public {
        vm.prank(alice);
        vm.expectRevert(IHyperAddressRegistry.ZeroAddress.selector);
        reg.link(address(0), _sigFull(hyperPk, alice, address(0), 0, block.chainid, address(reg)));
        _link(alice, hyperPk);
        bytes memory sig = _sig(hyperPk, alice, 1);
        vm.prank(alice);
        vm.expectRevert(IHyperAddressRegistry.SameAddress.selector);
        reg.link(hyper, sig);
        assertEq(reg.linkOf(alice).pending, address(0));
        assertEq(reg.nonces(alice), 1);
    }

    function test_SameHyperForTwoAccounts() public {
        _link(alice, hyperPk);
        _link(bob, hyperPk);
        assertEq(reg.hyperAddressOf(alice), hyper);
        assertEq(reg.hyperAddressOf(bob), hyper);
    }

    // ---------- R9 ----------

    function test_SigVectorFromViem() public {
        string memory json = vm.readFile(string.concat(vm.projectRoot(), "/test/fixtures/link-sig-vector.json"));
        for (uint256 i; i < 3; ++i) {
            string memory k = string.concat(".vectors[", vm.toString(i), "]");
            uint256 chainId = vm.parseJsonUint(json, string.concat(k, ".chainId"));
            address verifying = vm.parseJsonAddress(json, string.concat(k, ".verifyingContract"));
            address account = vm.parseJsonAddress(json, string.concat(k, ".account"));
            address hyperAddr = vm.parseJsonAddress(json, string.concat(k, ".hyperAddress"));
            uint256 nonce = vm.parseJsonUint(json, string.concat(k, ".nonce"));
            bytes32 d = vm.parseJsonBytes32(json, string.concat(k, ".digest"));
            bytes memory sig = vm.parseJsonBytes(json, string.concat(k, ".signature"));

            vm.chainId(chainId);
            deployCodeTo("HyperAddressRegistry.sol:HyperAddressRegistry", abi.encode(DELAY), verifying);
            HyperAddressRegistry r = HyperAddressRegistry(verifying);
            assertEq(r.digest(account, hyperAddr, nonce), d, "digest differs from viem");

            // reach the vector's nonce with earlier links by another key
            for (uint256 n; n < nonce; ++n) {
                bytes memory pre = _sigFull(otherHyperPk, account, otherHyper, n, chainId, verifying);
                vm.prank(account);
                r.link(otherHyper, pre);
            }
            vm.prank(account);
            r.link(hyperAddr, sig);
            IHyperAddressRegistry.Link memory l = r.linkOf(account);
            if (nonce == 0) assertEq(l.current, hyperAddr);
            else assertEq(l.pending, hyperAddr);
            assertEq(r.nonces(account), nonce + 1);
        }
    }
}
