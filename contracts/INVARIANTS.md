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
| R-4 | Rewards: every outflow of every asset is a `Claimed` payout or a `Swept` transfer to the vault | `invariant/RewardDistributorInvariant.t.sol : invariant_OutflowsOnlyClaimsOrSweep` |
| R-5 | Rewards: nothing is ever claimed from a vetoed epoch | `invariant/RewardDistributorInvariant.t.sol : invariant_NoClaimOnVetoed` |
