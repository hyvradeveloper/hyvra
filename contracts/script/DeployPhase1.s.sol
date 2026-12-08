// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {DeployConfig, Config, Deployed, Roles} from "./DeployConfig.sol";
import {DeployGuard} from "./lib/DeployGuard.sol";
import {SafeRoleCheck} from "./lib/SafeRoleCheck.sol";
import {PerksBucket} from "../src/PerksBucket.sol";
import {RewardDistributor} from "../src/RewardDistributor.sol";
import {RewardVault} from "../src/RewardVault.sol";
import {FeeSplitter} from "../src/FeeSplitter.sol";
import {ReloadEscrow} from "../src/ReloadEscrow.sol";
import {HyperAddressRegistry} from "../src/HyperAddressRegistry.sol";
import {NumberRegistry} from "../src/NumberRegistry.sol";
import {AutoReloadPolicy} from "../src/AutoReloadPolicy.sol";
import {IPerksBucket} from "../src/interfaces/IPerksBucket.sol";
import {IReloadEscrow} from "../src/interfaces/IReloadEscrow.sol";
import {MockUSDC} from "../src/mocks/MockUSDC.sol";
import {MockERC20} from "../src/mocks/MockERC20.sol";
import {MockKyberRouter} from "../test/mocks/MockKyberRouter.sol";

/// @notice Phase 1 (deploy date 2026-12-13): the eight contracts that need no $HYVR. Nothing here reads the token.
///         Order (the two cycles are closed with predicted CREATE addresses, each checked after deploy):
///         PerksBucket(splitter=predicted) -> RewardDistributor(vault=predicted) -> RewardVault -> FeeSplitter ->
///         ReloadEscrow -> HyperAddressRegistry -> NumberRegistry -> AutoReloadPolicy.
///         The Kernel ECDSA signer module is not deployed: it exists on 99901 and 99801 (chain-facts F12).
contract DeployPhase1 is DeployConfig {
    /// @notice Reads contracts/config/<chainid>.json and the env roles; writes app/deployments/<chainid>[-fork].json.
    function run() public virtual {
        DeployGuard.check(vm);
        Config memory c = loadConfig();
        c.roles = phase1Roles();
        checkRoleSafes(c.roles);
        checkMocks(c);
        string memory path = recordPath();
        if (vm.exists(path)) require(replaceAllowed(), "record exists");

        vm.startBroadcast();
        Deployed memory d = deployAll(c);
        vm.stopBroadcast();

        if (broadcasting()) writeRecord(path, c, d);
    }

    /// @notice Roles from env, never from the config file. BURN_KEEPER is read in phase 2 only.
    function phase1Roles() internal view returns (Roles memory r) {
        r.filler = vm.envAddress("FILLER");
        r.runner = vm.envAddress("RUNNER");
        r.swapExecutor = vm.envAddress("SWAP_EXECUTOR");
        r.reserveBridge = vm.envAddress("RESERVE_BRIDGE");
        r.guardian = vm.envAddress("GUARDIAN");
        r.treasury = vm.envAddress("TREASURY");
        r.settlement = vm.envAddress("SETTLEMENT");
        r.admin = vm.envAddress("ADMIN");
    }

    /// @notice GUARDIAN and ADMIN are Safes with threshold >= 2 and distinct owners, none of them the deployer or a hot
    ///         role (audit ind2-L2). ALLOW_EOA_ROLES=1 skips it on anvil and the testnet only (SafeRoleCheck).
    function checkRoleSafes(Roles memory r) internal {
        address[] memory hot = new address[](5);
        hot[0] = r.filler;
        hot[1] = r.runner;
        hot[2] = r.swapExecutor;
        hot[3] = r.reserveBridge;
        hot[4] = r.settlement;
        SafeRoleCheck.check(vm, r.guardian, r.admin, vm.envOr("DEPLOYER", msg.sender), hot);
    }

    /// @notice Pure deployment (no env, no files), used by the rehearsal tests.
    function deployAll(Config memory c) public returns (Deployed memory d) {
        checkMocks(c);
        if (c.deployMocks) {
            d.usdc = address(new MockUSDC());
            d.khype = address(new MockERC20("Kinetiq Staked HYPE (mock)", "kHYPE", 18));
            d.kyberRouter = address(new MockKyberRouter());
        } else {
            d.usdc = c.usdc;
            d.khype = c.khype;
            d.kyberRouter = c.kyberRouter;
        }
        Roles memory r = c.roles;

        // One prediction per contract, in deploy order; each deployed address is checked against its prediction.
        address[8] memory p;
        for (uint256 i = 0; i < 8; ++i) {
            p[i] = predictNext(i);
        }
        address pVault = p[2];
        address pSplitter = p[3];

        d.perksBucket = address(new PerksBucket(IERC20(d.usdc), pSplitter, r.admin));
        same(d.perksBucket, p[0]);

        address[] memory assets = new address[](3);
        assets[0] = d.usdc;
        assets[1] = address(0); // native HYPE (RewardDistributor.NATIVE)
        assets[2] = d.khype;
        uint256[] memory caps = new uint256[](3);
        caps[0] = c.capUsdc;
        caps[1] = c.capNative;
        caps[2] = c.capKhype;
        d.rewardDistributor =
            address(new RewardDistributor(r.runner, r.guardian, pVault, c.vetoWindow, c.claimWindow, assets, caps));
        same(d.rewardDistributor, p[1]);

        d.rewardVault = address(
            new RewardVault(
                IERC20(d.usdc),
                r.runner,
                r.guardian,
                d.rewardDistributor,
                r.swapExecutor,
                r.reserveBridge,
                c.maxDrawPerDay,
                c.maxBridgePerDay
            )
        );
        same(d.rewardVault, pVault);

        d.feeSplitter = address(new FeeSplitter(IERC20(d.usdc), d.rewardVault, r.treasury, IPerksBucket(d.perksBucket)));
        same(d.feeSplitter, pSplitter);

        d.reloadEscrow = deployEscrow(c, d.usdc, d.feeSplitter);
        same(d.reloadEscrow, p[4]);
        d.hyperAddressRegistry = address(new HyperAddressRegistry(c.changeDelay));
        same(d.hyperAddressRegistry, p[5]);
        d.numberRegistry = address(new NumberRegistry());
        same(d.numberRegistry, p[6]);
        d.autoReloadPolicy = address(new AutoReloadPolicy(d.reloadEscrow));
        same(d.autoReloadPolicy, p[7]);
    }

    function deployEscrow(Config memory c, address usdc, address feeSplitter) internal returns (address) {
        Roles memory r = c.roles;
        IReloadEscrow.Limits memory l =
            IReloadEscrow.Limits(c.minReload, c.maxPerReload, c.maxPerAccountDay, c.maxGlobalDay);
        return address(
            new ReloadEscrow(IERC20(usdc), r.filler, r.guardian, r.settlement, feeSplitter, c.feeBps, c.timeout, l)
        );
    }

    function same(address deployed, address predicted) internal pure {
        require(deployed == predicted, "address mismatch");
    }

    function replaceAllowed() internal view returns (bool) {
        bool replace = keccak256(bytes(vm.envOr("REPLACE_RECORD", string("")))) == keccak256("1");
        return replace && (block.chainid == 31337 || forkMode());
    }

    function writeRecord(string memory path, Config memory c, Deployed memory d) internal {
        string memory a = "p1addresses";
        vm.serializeAddress(a, "perksBucket", d.perksBucket);
        vm.serializeAddress(a, "rewardDistributor", d.rewardDistributor);
        vm.serializeAddress(a, "rewardVault", d.rewardVault);
        vm.serializeAddress(a, "feeSplitter", d.feeSplitter);
        vm.serializeAddress(a, "reloadEscrow", d.reloadEscrow);
        vm.serializeAddress(a, "hyperAddressRegistry", d.hyperAddressRegistry);
        vm.serializeAddress(a, "numberRegistry", d.numberRegistry);
        string memory addresses = vm.serializeAddress(a, "autoReloadPolicy", d.autoReloadPolicy);

        string memory phase1 = vm.serializeString("phase1", "addresses", addresses);
        phase1 = vm.serializeString("phase1", "args", argsJson(c, d));

        string memory w = "wiring";
        vm.serializeAddress(w, "stakingTarget", address(0));
        string memory wiring = vm.serializeAddress(w, "burnTarget", address(0));

        string memory root = "record";
        vm.serializeUint(root, "chainId", block.chainid);
        vm.serializeUint(root, "deployBlock", vm.envOr("DEPLOY_BLOCK", block.number));
        vm.serializeString(root, "commit", commitId());
        vm.serializeString(root, "phase1", phase1);
        string memory out = vm.serializeString(root, "wiring", wiring);
        vm.writeJson(out, path);
        vm.writeJson("null", path, ".phase2"); // phase 2 extends the same file
    }

    /// @notice Every constructor input, uint values as decimal strings (no JSON number precision loss).
    function argsJson(Config memory c, Deployed memory d) internal returns (string memory) {
        string memory k = "p1args";
        vm.serializeBool(k, "deployMocks", c.deployMocks);
        vm.serializeAddress(k, "usdc", d.usdc);
        vm.serializeAddress(k, "khype", d.khype);
        vm.serializeAddress(k, "kyberRouter", d.kyberRouter);
        vm.serializeAddress(k, "entryPoint", c.entryPoint);
        vm.serializeAddress(k, "kernelFactory", c.kernelFactory);
        vm.serializeAddress(k, "filler", c.roles.filler);
        vm.serializeAddress(k, "runner", c.roles.runner);
        vm.serializeAddress(k, "publisher", c.roles.runner);
        vm.serializeAddress(k, "swapExecutor", c.roles.swapExecutor);
        vm.serializeAddress(k, "reserveBridge", c.roles.reserveBridge);
        vm.serializeAddress(k, "guardian", c.roles.guardian);
        vm.serializeAddress(k, "treasury", c.roles.treasury);
        vm.serializeAddress(k, "settlement", c.roles.settlement);
        vm.serializeAddress(k, "admin", c.roles.admin);
        vm.serializeString(k, "feeBps", vm.toString(c.feeBps));
        vm.serializeString(k, "timeout", vm.toString(c.timeout));
        vm.serializeString(k, "minReload", vm.toString(c.minReload));
        vm.serializeString(k, "maxPerReload", vm.toString(c.maxPerReload));
        vm.serializeString(k, "maxPerAccountDay", vm.toString(c.maxPerAccountDay));
        vm.serializeString(k, "maxGlobalDay", vm.toString(c.maxGlobalDay));
        vm.serializeString(k, "maxDrawPerDay", vm.toString(c.maxDrawPerDay));
        vm.serializeString(k, "maxBridgePerDay", vm.toString(c.maxBridgePerDay));
        vm.serializeString(k, "vetoWindow", vm.toString(c.vetoWindow));
        vm.serializeString(k, "claimWindow", vm.toString(c.claimWindow));
        vm.serializeString(k, "capUsdc", vm.toString(c.capUsdc));
        vm.serializeString(k, "capNative", vm.toString(c.capNative));
        vm.serializeString(k, "capKhype", vm.toString(c.capKhype));
        return vm.serializeString(k, "changeDelay", vm.toString(c.changeDelay));
    }
}
