// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {KernelFactory} from "kernel/factory/KernelFactory.sol";
import {ECDSAValidator} from "kernel/validator/ECDSAValidator.sol";
import {IEntryPoint} from "kernel/interfaces/IEntryPoint.sol";
import {AutoReloadPolicy} from "../../src/AutoReloadPolicy.sol";
import {ReloadEscrow} from "../../src/ReloadEscrow.sol";
import {IReloadEscrow} from "../../src/interfaces/IReloadEscrow.sol";
import {KernelHarness} from "../integration/AutoReloadKernel.t.sol";

/// @dev R11: R10 on an Elysium (99901) fork with the DEPLOYED EntryPoint v0.7, Kernel v3.3 factory and ZeroDev ECDSA
/// signer, and real USDC. Skips when ELYSIUM_RPC_URL is not set. Nothing is broadcast: the escrow, the policy and the
/// root ECDSA validator are deployed only inside the local fork.
contract AutoReloadForkTest is KernelHarness {
    // chain-facts.md (2026-12-07): EntryPoint v0.7 and Kernel v3.3 factory (F11, F13), ECDSA signer (F12), USDC (F5).
    address internal constant ENTRYPOINT = 0x0000000071727De22E5E9d8BAf0edAc6f37da032;
    address internal constant KERNEL_FACTORY = 0x2577507b78c2008Ff367261CB6285d44ba5eF2E9;
    address internal constant ECDSA_SIGNER = 0x6A6F069E2a08c2468e7724Ab3250CdBFBA14D4FF;
    address internal constant USDC = 0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65;
    address internal constant KERNEL_IMPL = 0xd6CEDDe84be40893d153Be9d467CD6aD37875b28;

    address internal filler = makeAddr("filler");

    function testFork_SessionKeyReloadOnElysium() public {
        string memory url = vm.envOr("ELYSIUM_RPC_URL", string(""));
        if (bytes(url).length == 0) {
            vm.skip(true);
            return;
        }
        vm.createSelectFork(url);
        assertEq(block.chainid, 99901);
        assertGt(ENTRYPOINT.code.length, 0);
        assertGt(ECDSA_SIGNER.code.length, 0);

        ep = IEntryPoint(ENTRYPOINT);
        factory = KernelFactory(KERNEL_FACTORY);
        assertEq(factory.implementation(), KERNEL_IMPL, "factory points at the verified Kernel v3.3 implementation");
        signerModule = ECDSA_SIGNER;
        rootValidator = new ECDSAValidator();

        token = IERC20(USDC);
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
        deal(USDC, address(account), 1_000e6);
        vm.prank(filler);
        escrow.bindCard(CARD, address(account));
        _enableAutoReload();

        _assertWrongDayRejected(); // first: once today is used, an older day is refused by the policy itself
        _assertReloads();
        _assertCannotTransfer();
    }
}
