// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {SafeRoleCheck} from "../../script/lib/SafeRoleCheck.sol";

interface ISafeProxyFactory {
    function createProxyWithNonce(address singleton, bytes memory initializer, uint256 saltNonce)
        external
        returns (address proxy);
}

interface ISafeSetup {
    function setup(
        address[] calldata owners,
        uint256 threshold,
        address to,
        bytes calldata data,
        address fallbackHandler,
        address paymentToken,
        uint256 payment,
        address paymentReceiver
    ) external;
}

/// @dev Audit ind2-L2 against real Safe v1.4.1 proxies made on an Elysium fork (chain-facts F8). Skips when
///      ELYSIUM_RPC_URL is unset. Nothing is broadcast.
contract SafeRoleCheckForkTest is Test {
    address internal constant SAFE_L2 = 0x29fcB43b46531BcA003ddC8FCB67FFE91900C762;
    address internal constant FACTORY = 0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67;
    address internal constant FALLBACK = 0xfd0732Dc9E303f09fCEf3a7388Ad10A83459Ec99;

    function _safe(address[] memory owners, uint256 threshold, uint256 salt) internal returns (address) {
        bytes memory init = abi.encodeCall(
            ISafeSetup.setup, (owners, threshold, address(0), "", FALLBACK, address(0), 0, payable(address(0)))
        );
        return ISafeProxyFactory(FACTORY).createProxyWithNonce(SAFE_L2, init, salt);
    }

    function testFork_L2_RealSafes() public {
        string memory url = vm.envOr("ELYSIUM_RPC_URL", string(""));
        if (bytes(url).length == 0) {
            vm.skip(true);
            return;
        }
        vm.createSelectFork(url);
        assertEq(block.chainid, 99901);
        address[] memory hot = new address[](1);
        hot[0] = address(0xF1);
        address deployer = address(0xD3);
        address[] memory three = new address[](3);
        three[0] = address(0xA1);
        three[1] = address(0xA2);
        three[2] = address(0xA3);
        assertEq(SafeRoleCheck.problem(_safe(three, 2, 1), deployer, hot), "");
        assertEq(SafeRoleCheck.problem(_safe(three, 1, 2), deployer, hot), "threshold is below 2");
        three[2] = address(0xF1);
        assertEq(SafeRoleCheck.problem(_safe(three, 2, 3), deployer, hot), "has a hot role as an owner");
        assertEq(SafeRoleCheck.problem(SAFE_L2, deployer, hot), "threshold is below 2"); // the singleton: threshold 0
        assertEq(SafeRoleCheck.problem(address(0xBEEF), deployer, hot), "has no code (an EOA, not a Safe)");
    }
}
