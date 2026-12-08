// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";

interface IKernelFactory {
    function getAddress(bytes calldata data, bytes32 salt) external view returns (address);
}

interface IKernelInit {
    function initialize(
        bytes21 rootValidator,
        address hook,
        bytes calldata validatorData,
        bytes calldata hookData,
        bytes[] calldata initConfig
    ) external;
}

/// @dev Todo 20 R3 (spec 11 "same address for 1,000 random salts"): the Kernel v3.3 factory predicts the same passkey
/// account address on the Elysium fork and the HyperEVM fork. Skips when ELYSIUM_RPC (or ELYSIUM_RPC_URL) and
/// HYPEREVM_RPC (or HYPEREVM_RPC_URL) are not both set. Read-only: getAddress is a view; nothing is broadcast.
/// Addresses: docs/research/chain-facts.md (Kernel v3.3 factory, WebAuthn validator v0.0.3), VERIFIED 2026-12-07.
contract SameAddressTest is Test {
    IKernelFactory internal constant FACTORY = IKernelFactory(0x2577507b78c2008Ff367261CB6285d44ba5eF2E9);
    address internal constant WEBAUTHN_VALIDATOR = 0x7ab16Ff354AcB328452F1D445b3Ddee9a91e9e69;
    uint256 internal constant SALTS = 1000;

    function _url(string memory a, string memory b) internal view returns (string memory u) {
        u = vm.envOr(a, string(""));
        if (bytes(u).length == 0) u = vm.envOr(b, string(""));
    }

    /// The same encoding as app/src/modules/accounts/kernel.ts accountInitData (validator type 0x01, no hook).
    function _initData(uint256 x, uint256 y, bytes32 authIdHash) internal pure returns (bytes memory) {
        bytes21 root = bytes21(abi.encodePacked(bytes1(0x01), WEBAUTHN_VALIDATOR));
        return abi.encodeCall(
            IKernelInit.initialize, (root, address(0), abi.encode(x, y, authIdHash), bytes(""), new bytes[](0))
        );
    }

    function test_sameAddress_1000Salts() public {
        string memory ely = _url("ELYSIUM_RPC", "ELYSIUM_RPC_URL");
        string memory hevm = _url("HYPEREVM_RPC", "HYPEREVM_RPC_URL");
        if (bytes(ely).length == 0 || bytes(hevm).length == 0) {
            vm.skip(true);
            return;
        }
        uint256 a = vm.createFork(ely);
        uint256 b = vm.createFork(hevm);
        vm.selectFork(a);
        uint256 chainA = block.chainid;
        assertGt(address(FACTORY).code.length, 0, "no Kernel factory on the Elysium fork");
        vm.selectFork(b);
        uint256 chainB = block.chainid;
        assertGt(address(FACTORY).code.length, 0, "no Kernel factory on the HyperEVM fork");
        assertTrue(chainA != chainB, "both RPCs are the same chain");

        bytes32 seed = keccak256(abi.encode(vm.unixTime(), chainA, chainB));
        address[] memory onA = new address[](SALTS);
        bytes[] memory datas = new bytes[](SALTS);
        bytes32[] memory salts = new bytes32[](SALTS);
        for (uint256 i = 0; i < SALTS; ++i) {
            bytes32 r = keccak256(abi.encode(seed, i));
            datas[i] = _initData(uint256(keccak256(abi.encode(r, 1))), uint256(keccak256(abi.encode(r, 2))), r);
            salts[i] = keccak256(abi.encode(r, 3));
        }
        vm.selectFork(a);
        for (uint256 i = 0; i < SALTS; ++i) {
            onA[i] = FACTORY.getAddress(datas[i], salts[i]);
            assertTrue(onA[i] != address(0), "zero address predicted");
        }
        vm.selectFork(b);
        for (uint256 i = 0; i < SALTS; ++i) {
            assertEq(FACTORY.getAddress(datas[i], salts[i]), onA[i], "address differs between the forks");
        }
        // distinct inputs give distinct addresses (the salts really vary)
        assertTrue(onA[0] != onA[SALTS - 1]);
    }
}
