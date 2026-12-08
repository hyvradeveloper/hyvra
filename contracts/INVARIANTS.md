# Invariants

Every property that must hold for all inputs and call orders, and the test that checks it.
`script/ci/check-invariants.py` fails when a row names a test function that does not exist, or when a
`function invariant_*` under `test/` is not listed here. Todos 02 to 07 add one row per invariant.

| #   | Invariant | Checked by (file : function) |
| --- | --------- | ---------------------------- |

### Reload escrow (`src/ReloadEscrow.sol`)

Handlers: `ReloadEscrowInvariant` (5 accounts; open, fill, refund, warp, pause, bindCard, random USDC donations) and
`ReloadEscrowInvariantNoDonation` (same handler with donations off). 200 runs x depth 500 = 100,000 calls each.

| #   | Invariant | Checked by (file : function) |
| --- | --------- | ---------------------------- |
| E1  | Every order id below `nextId` is exactly one of Open, Filled, Refunded (filled XOR refunded XOR open); id 0 and `nextId` are None | `invariant/ReloadEscrowInvariant.t.sol : invariant_StatusExclusive` |
| E2  | `usdc.balanceOf(escrow) >= openTotal` and `openTotal` equals the sum of `amount + fee` over Open orders; with donations off the balance equals `openTotal` exactly | `invariant/ReloadEscrowInvariant.t.sol : invariant_BalanceCoversOpen` |
| E3  | Conservation: USDC pulled by `open` == `openTotal` + paid to settlement + paid to the fee splitter + refunded | `invariant/ReloadEscrowInvariant.t.sol : invariant_Conservation` |
| E4  | For every day used, `usedGlobalDay <= maxGlobalDay`, each `usedAccountDay <= maxPerAccountDay`, and the account buckets add up to the global bucket | `invariant/ReloadEscrowInvariant.t.sol : invariant_CapsNeverExceeded` |
| E5  | Refunds paid to each account equal the sum of that account's own refunded orders (a refund never goes to anyone but the opener) | `invariant/ReloadEscrowInvariant.t.sol : invariant_RefundOnlyToOpener` |

### Reward distributor (`src/RewardDistributor.sol`)

| #   | Invariant | Checked by (file : function) |
| --- | --------- | ---------------------------- |
| R-1 | Rewards: for each asset the distributor holds at least what it still owes (`balance >= reserved`) | `invariant/RewardDistributorInvariant.t.sol : invariant_ReservedCovered` |
| R-2 | Rewards: `reserved[asset]` equals the sum over live epochs (posted, not vetoed, not swept) of `epochTotal - epochClaimed` | `invariant/RewardDistributorInvariant.t.sol : invariant_ReservedMatchesLedger` |
| R-3 | Rewards: per epoch and asset, `epochClaimed <= epochTotal` | `invariant/RewardDistributorInvariant.t.sol : invariant_ClaimedNeverExceedsTotal` |
| R-4 | Rewards: every outflow of every asset is a `Claimed` payout, a `Swept` transfer to the vault or a `SurplusSwept` transfer to the vault | `invariant/RewardDistributorInvariant.t.sol : invariant_OutflowsOnlyClaimsOrSweep` |
| R-5 | Rewards: nothing is ever claimed from a vetoed epoch | `invariant/RewardDistributorInvariant.t.sol : invariant_NoClaimOnVetoed` |
| R-6 | Rewards: the permissionless `sweepSurplus(asset)` moves exactly `balance - reserved` to the vault and only once no epoch was posted for a full claim window; afterwards `balance >= reserved` still holds for every asset (audit quick-1 L-4) | `invariant/RewardDistributorInvariant.t.sol : invariant_SurplusSweepKeepsReservedCovered`, `unit/RewardDistributor.t.sol : testFuzz_SweepSurplusKeepsReservedCovered` |

### Fee flow (`src/FeeSplitter.sol`, `src/PerksBucket.sol`)

Handler: `FeeFlowHandler` (fees arriving at the splitter, permissionless splits, each target set once at a random
point, forwards before and after the targets exist, donations straight to the bucket, stranger credits). 200 runs x
depth 500 = 100,000 calls.

| #   | Invariant | Checked by (file : function) |
| --- | --------- | ---------------------------- |
| F1  | Conservation: fees in == vault received + treasury received + perks forwarded + burn forwarded + `perksHeld` + `burnHeld` + splitter balance; vault and treasury shares stay exact to the floor of each split | `invariant/FeeFlowInvariant.t.sol : invariant_FeeConservation` |
| F2  | `usdc.balanceOf(perksBucket) >= perksHeld + burnHeld`, and the excess is exactly the uncounted donations | `invariant/FeeFlowInvariant.t.sol : invariant_BucketCovered` |

### Reward vault (`src/RewardVault.sol`)

Handler: `RewardVaultHandler` (funding, runner draws on all four routes, stranger draws, pause and unpause, warps up
to 2 days). 200 runs x depth 500 = 100,000 calls.

| #   | Invariant | Checked by (file : function) |
| --- | --------- | ---------------------------- |
| V1  | For every day used, the vault's day total equals the ghost total and is `<= maxDrawPerDay`; the HypercoreUsdc part is `<= maxBridgePerDay` | `invariant/RewardVaultInvariant.t.sol : invariant_DrawsWithinCaps` |
| V2  | Vault outflow == sum of `Draw` amounts, and only the distributor, swap executor and reserve bridge balances rise (by exactly that sum) | `invariant/RewardVaultInvariant.t.sol : invariant_VaultOutflowsOnlyToRouteDestinations` |

### Links and numbers (`src/HyperAddressRegistry.sol`, `src/NumberRegistry.sol`)

Handler: `RegistryHandler` (10 accounts, 5 HyperCore keys; valid links signed by the linked key, forged links by the
wrong key, for another account or at a stale nonce, confirm, cancel, unlink, warp up to 8 h, number registration from
a narrow window and from the full uint32 range). 200 runs x depth 500 = 100,000 calls.

| #   | Invariant | Checked by (file : function) |
| --- | --------- | ---------------------------- |
| L1  | Every `current` and `pending` link was produced by a `link` whose signature the handler made with that address's key for that account (ghost set); `current` only changes by the account's very first link ever, a confirm at or after `pendingUntil`, or an unlink, so a link after an unlink waits the delay too (audit quick-1 M-1); a forged signature or an early confirm is never accepted; the contract's state equals the ghost model | `invariant/RegistryInvariant.t.sol : invariant_CurrentOnlyFromConsent` |
| L2  | `accountOf(numberOf(a)) == a` for every account with a number, `numberOf(accountOf(n)) == n` for every registered number, every number is in [MIN, MAX], and a register call succeeds exactly when the number is in range and free and the caller has none | `invariant/RegistryInvariant.t.sol : invariant_NumberMappingBijective` |

### Auto-reload policy (`src/AutoReloadPolicy.sol`)

Handler: `AutoReloadPolicyHandler` (3 accounts with their own card, target, per-reload and daily caps; random UserOps of
every shape: valid open, other card, batch, delegatecall, try mode, executeUserOp prefix, installModule, USDC
transfer, value, trailing bytes, random bytes; amounts inside and outside [minReload, perReload]; paymasterAndData
naming the configured paymaster, none, another paymaster, or a truncated address; days only move forward).
200 runs x depth 500 = 100,000 calls.

| #   | Invariant | Checked by (file : function) |
| --- | --------- | ---------------------------- |
| A-1 | Auto-reload: the only UserOp that passes is `execute(single, default)` -> `escrow.open` with value 0 for the caller's own configured card and `minReload <= amount <= min(maxPerReload, target)`; every other shape returns 1 | `invariant/AutoReloadPolicyInvariant.t.sol : invariant_OnlyOpenOnOwnCardPasses`, `unit/AutoReloadPolicy.t.sol : testFuzz_RejectsAnyOtherCall` |
| A-2 | Auto-reload: per account and UTC day, the sum of amounts that passed validation never exceeds that account's `dailyCap` | `invariant/AutoReloadPolicyInvariant.t.sol : invariant_DailySpendWithinCap`, `unit/AutoReloadPolicy.t.sol : testFuzz_SpendNeverExceedsDailyCap` |
| A-4 | Auto-reload (ind1-M2): no UserOp passes unless its `paymasterAndData` starts with the paymaster fixed in the config at install, so the session key can never make the account pay gas from its own native balance; amounts under `minReload` (> 0) fail, so no op is free against `dailyCap` | `invariant/AutoReloadPolicyInvariant.t.sol : invariant_OnlySponsoredOpsPass`, `unit/AutoReloadPolicy.t.sol : testFuzz_ind1M2_OnlyConfiguredPaymasterPasses`, `unit/AutoReloadPolicy.t.sol : test_ind1M2_AmountUnderMinReloadFails`, `integration/AutoReloadKernel.t.sol : test_ind1M2_SessionKeyCannotDrainHypeAsGas` |
| A-3 | Auto-reload: validation reads no TIMESTAMP/NUMBER and touches only storage keyed by the sender (ERC-7562); its result does not depend on time | `unit/AutoReloadPolicy.t.sol : test_NoTimeOpcodesInValidation`, `unit/AutoReloadPolicy.t.sol : test_ValidationStorageAssociatedWithSender`, `unit/AutoReloadPolicy.t.sol : testFuzz_ValidationIgnoresTime` |

### Staking

`src/HYVRStaking.sol`. Handler: `HYVRStakingHandler` (5 accounts; stake, beginUnstake, completeUnstake, exitAll, warp
up to 2 h, HYVR and USDC donations, perks release; the staked token taxes 1% of every transfer). 200 runs x depth
500 = 100,000 calls.

| #   | Invariant | Checked by (file : function) |
| --- | --------- | ---------------------------- |
| S1  | `hyvr.balanceOf(staking) >= totalActive + totalPending` (donations only add to the excess) | `invariant/HYVRStakingInvariant.t.sol : invariant_TokenBalanceCoversStakes` |
| S2  | `totalActive` and `totalPending` equal the sums of every account's active and pending stake | `invariant/HYVRStakingInvariant.t.sol : invariant_TotalsMatchAccounts` |
| S3  | For every account, `tierOf` is 0 below t1, 1 in [t1, t2), 2 in [t2, t3), 3 at or above t3, from active stake only | `invariant/HYVRStakingInvariant.t.sol : invariant_TierMatchesThresholds` |
| S4  | Every account with pending stake past `unlockAt` can `completeUnstake`, and the contract pays out exactly its pending amount (ghost failures == 0) | `invariant/HYVRStakingInvariant.t.sol : invariant_UserCanAlwaysExit` |

### Deploy

`script/DeployPhase1.s.sol`, `script/DeployPhase2.s.sol`, `script/lib/DeployGuard.sol` (todo 08). Deploy-time
properties, checked by the named rehearsal and guard tests (no handler: a deploy is one call sequence).

| #   | Invariant | Checked by (file : function) |
| --- | --------- | ---------------------------- |
| D1  | Every phase 1 contract lands at its predicted CREATE address in the documented order, so the PerksBucket/FeeSplitter and RewardDistributor/RewardVault cycles close; every immutable equals the config or env role | `script/DeployRehearsal.t.sol : test_Phase1WiresEverything` |
| D2  | Phase 1 reads nothing from $HYVR; phase 2 sets t1/t2/t3 = supply x 0.01% / 0.1% / 0.5% for any decimals, and the full flow (reload, fill, split, draws, three-asset epoch, claims, wiring, perks, burn, stake, second epoch) completes | `script/DeployRehearsal.t.sol : test_FullRehearsalPhase1ThenPhase2`, `fork/DeployRehearsalFork.t.sol : testFork_RehearsalOnElysium` |
| D3  | Without a burn target the 5% burn slice stays held in PerksBucket and readable | `script/DeployRehearsal.t.sol : test_RehearsalNoBurnTarget` |
| D4  | No broadcast to a real chain without ALLOW_BROADCAST=1, none to 99901 or 999 without ALLOW_MAINNET=1 as well; mocks never on mainnet | `script/DeployGuard.t.sol : test_RefusesMainnetUnarmed`, `script/DeployGuard.t.sol : test_RefusesTestnetUnarmed`, `script/DeployGuard.t.sol : test_MocksRefusedOnMainnet` |
