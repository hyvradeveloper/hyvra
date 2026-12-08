// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {DeployPhase1} from "./DeployPhase1.s.sol";

/// @notice Todo 22: phase 1 on Elysium testnet 99801 with the testnet params from contracts/config/99801.json
///         (mocks for USDC, kHYPE and the Kyber router, veto window 10 min, link-change delay 1 h = the contract
///         minimum). Same code path as mainnet (DeployPhase1.run); this wrapper only refuses any chain but 99801, so
///         the owner script cannot point it at mainnet by mistake. Run only through scripts/testnet/deploy.sh.
contract TestnetDeploy is DeployPhase1 {
    uint256 internal constant TESTNET = 99801;

    function run() public override {
        require(block.chainid == TESTNET, "refused: TestnetDeploy runs on chain 99801 only");
        super.run();
    }
}
