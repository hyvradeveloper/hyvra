# Changelog

All notable changes to this project are documented in this file.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Added

- The $HYVR token slot (BACKLOG 70): `web/src/data/token.ts` (empty until /token, the exact line the token bot fills);
  the site footer links the address to the explorer only once it is set. The app reads an optional, validated
  `HYVR_TOKEN_ADDRESS` and `status.public` returns it as `token.address` (null while unset).

- `rewards.getMix` (BACKLOG 71.8): the saved reward mix, whether one is saved and the tier's slot count; the site's
  picker opens on it. `auth.session` (BACKLOG 71.9): public, `{ signedIn: false, me: null }` with a 200 when signed
  out, so a signed-out page load no longer logs a 401 console error; the site reads it first.
- Launch-day $HYVR address bot (todo 24, `app/scripts/token-ca/`): a team-group admin sends `/token 0x...`; an
  unprivileged listener checks it read-only on chain (chain 99901, code, symbol HYVR, decimals 6 to 18 and a supply
  above 0 read at /token time, not one of Hyvra's own addresses) and spools it; a root path unit re-checks everything
  and runs once: one signed commit (deployment record, README, SECURITY.md, gitleaks allowlist, CHANGELOG, the site
  slot when present), push, the public copy when the public repo exists, `HYVR_TOKEN_ADDRESS` in the API env with a
  health check. Phase 2 and the About box are posted as commands, never run. `run --dry-push` for fork rehearsals.

### Fixed

- Reload (BACKLOG 71.2): `reload.status` and `reload.refund` accept the `orderRef` from `reload.build` (and still the
  decimal order id), matched against the caller's own indexed orders; the site's poll now reaches Done or Refunded.
- Sponsorship (BACKLOG 71.3): `hyper.link` and `hyper.unlink` return `sponsored`, `notice` and `challenge`; the
  number claim and the HyperCore link of a fresh 0-HYPE account are proven sponsored through the paymaster estimate.
- Statements (BACKLOG 71.4): card rows keep the feed's sign: a reload credit is a positive "Reload" row, a merchant
  refund a positive "Card refund", a purchase negative (site rows and CSV alike).
- CORS (BACKLOG 71.1): `idempotency-key` is an allowed header; the site no longer sends it (the API never read it).
- Worker (BACKLOG 71.5): indexer audit details are JSON-safe at any depth (PolicyInstalled's config tuple threw a
  BigInt serialisation error).
- Rewards (BACKLOG 71.6): no change; the mix slots (2,4,4,4) match the spec, now pinned by a test.
- Rewards (deep review SR-L6): a merchant refund that its window cannot absorb (the purchase was paid cashback in
  an earlier run) carries forward and is netted against the card's next windows' spend, instead of being floored
  away.
- HyperCore delivery (deep review SR-L5): `findSend` matches destination, amount, token (USDC) and the nonce time
  window, a `send` delta also its nonce (the delivery id), and skips hashes already credited to another delivery row,
  so two accounts linked to one HyperCore address can no longer mark an unsent row as sent.
- HyperCore delivery (deep review SR-L4): a row that was ever attempted runs a final `findSend` before any USDC
  fallback (attempts exhausted, float unavailable, route off), so a late-landing first send is marked sent instead of
  being paid twice; an unreadable ledger waits.
- HyperCore delivery (deep review SR-L3): a failed registry read refuses the send for this pass (retried later)
  instead of paying the address in the indexer cache, which may not have seen a just-made unlink. The account page
  still shows the cache when the chain read fails.
- Runner (deep review SR-L2): when a later part of a split swap still fails its guard after the retry window, the
  parts that never ran fall back to USDC (spec 6.2) and the executed parts stay swapped (`partial_fallback`); each
  leaf's share of the unswapped USD moves to its elysium:USDC leaf. A final run can now finish instead of waiting
  forever.
- Runner (deep review SR-L1): swap units add back the distributor's same-block `Claimed` payouts of that asset to
  the balance delta, so a user's claim in the swap block no longer under-pays the leaves or stalls the run below
  `minOut`.
- Sponsor (deep review SR-M1): `account.prepare` and every sponsored path pay gas only for the purpose's allowlisted
  call shapes on the deployment-record contracts (new purposes `refund` and `withdraw`; the reload refund now uses
  `refund`), cap each op's gas and USD (`SPONSOR_MAX_OP_GAS`, `SPONSOR_MAX_OP_USD_MICROS`) and each account's USD a
  day (`SPONSOR_PER_ACCOUNT_DAILY_USD_MICROS`, held reservations included). One free account can no longer take the
  daily budget with gas-heavy calls; the review's PoC is a regression test.
- Web: `reload.build` `notice` is typed `{code, message} | null` (it was a string) and the card panel shows `notice.message`
  after a build, with a test (BACKLOG 63). No new site copy: the text is the server's.
- Reload: `reload.quote` says unsponsored when the build would hit the reload gate (an open order or the refund
  cooldown), and `reload.build` returns the sponsor `notice` (`SPONSOR_RELOAD_OPEN`, `SPONSOR_RELOAD_COOLDOWN`, quota,
  paused). The fork's unsponsored 0-HYPE build was this gate on an account whose order had just been refunded
  (BACKLOG 61).
- Runner: BullMQ job ids for the `hypercore:deliver` hand-off and `runner.finalRun`'s `runner:tick` no longer contain
  ":" (BullMQ 6 refused them, so both threw every time); the id stays deterministic, so a retried step queues one job
  (BACKLOG 58).
- Status: `status.public` counts published epochs as the last run (runs end `published`) (BACKLOG 59).
- Hyperliquid link: `hyper.linkChallenge` and `hyper.link` refuse a screened (sanctioned or exploit-listed) HyperCore
  address with FORBIDDEN 403, details reason `HYPER_ADDRESS_SCREENED`, using delivery's destination screen; the
  per-send screen stays (BACKLOG 60).
- Price guard: fork chain ids use their live chain's pool config outside production (31337 the Elysium pools, 31338
  the HyperEVM config, which has none); a fork id in production has no pools. A failed guard logs its reason in the
  worker's `runner:price` (BACKLOG 62).
- Accounts: a new passkey account with no HYPE can send its first sponsored UserOp. When the plain gas estimate
  refuses (AA21, no prefund), the sponsor estimates with its paymaster attached (`pm_sponsorUserOperation` limits); an
  op that really reverts is still refused with "would fail on chain" (BACKLOG 54).
- Cards: the live izipay client accepts a plain-http `127.0.0.1` / `localhost` base URL only outside production on a
  fork chain id (31337, 31338), so the fork's izipay mock is reachable; everywhere else https stays required
  (BACKLOG 55).
- Sponsor: no sponsored `ReloadEscrow.open` while the account has an open order, or within
  `SPONSOR_RELOAD_REFUND_COOLDOWN_MIN` minutes (new, 0-1440, default 60) of a refund of its own; the op is returned
  unsponsored with notice `SPONSOR_RELOAD_OPEN` or `SPONSOR_RELOAD_COOLDOWN`, and auto-reload skips with `order_open`
  or `refund_cooldown`. The refund time is read from the indexed Refunded log (no schema change). The remaining
  self-paid sybil case is an accepted risk in SECURITY.md (BACKLOG 56).
- Keeper: when the remembered last nonce is ahead of the chain's pending nonce and its tx is unknown to the node
  (reorg, rollback, another process on the key), the keeper logs a resync and uses the pending nonce instead of
  queueing a future nonce (BACKLOG 57).
- Worker: the `runner:price` job no longer fails every run. Its result held a bigint, which BullMQ cannot
  JSON-serialise; the job now returns the price as a decimal string (the Redis value and `decodePrice` are unchanged).
  New config for the local fork: `PIMLICO_BASE_URL` (default `https://api.pimlico.io`) and `HL_API_URL` (default the
  `HL_NETWORK` host), both https only in production, and `HYPEREVM_CHAIN_ID` accepts 31338 (the HyperEVM fork) outside
  production (BACKLOG 51).
- Risk: the reload-open inflow screen fails closed. If the 24 h inflow sources cannot be read (DB or RPC error),
  reload open is refused with the retryable reason `screening_unavailable` (HTTP 503, "please try again"), the
  account is not frozen, and a `screening_unavailable` risk event is logged; the next reload after the read recovers
  is allowed. Before, the screen was skipped with a warning (BACKLOG 49).
- Deploy: BURN_KEEPER is a hot role in the GUARDIAN/ADMIN Safe check. `DeployPhase2` re-runs the check on the recorded
  Safes with the burn keeper added, and `verify-deploy.ts` adds the recorded `phase2.args.keeper`, so the burner's
  server key can no longer be a Safe owner (audit r2-L2, BACKLOG 48).
- Relay: the float refill and the HyperEVM fund quote no longer trust the quote's echoed `details.recipient` alone.
  The deposit call is decoded (`depositErc20` depositor, token, exact amount, `bytes32 id`) and must match the quote's
  `protocol.v2.orderId`, and that order must pay only the expected recipient on the expected chain and currency with a
  minimum within the fee bound, no output calls and no third-party refund; anything else is refused before signing
  (audit r2-L1, BACKLOG 47).
- Risk: the reload-open inflow screen covers the last 24 h by block timestamp. The indexer now records USDC Transfer
  logs into known accounts in `usdc_inflows` (reorg-safe), and the screen reads senders with `at >= now - 24 h`.
  The old scan sized the window as 43,200 blocks, about 76 min on Elysium's 0.106 s blocks; `RISK_INFLOW_LOOKBACK_BLOCKS`
  is removed (BACKLOG 42).
- Reward engine: with the HyperCore route off, a saved Hyperliquid share is computed as Elysium USDC, so the leaves and
  the `rewards.preview` match what delivery pays (BACKLOG 40).
- Reward engine: the tier is the minimum over the epoch from staking events, not the latest one, so staking just
  before a run and unstaking after it no longer earns the higher tier (audit ind2-L1).
- Reward runner: a run computes only after the indexer has finalised a block at or after the epoch window end
  (cursor plus `INDEXER_CONFIRMATIONS`); until then it waits with `indexer_behind` and the next tick retries, and the
  admin `finalRun` reports the same check. An unstake the indexer had not seen yet can no longer keep the higher tier
  (BACKLOG 37, ind2-L1 follow-on).
- Deploy: `DeployPhase1` and `verify-deploy.ts` refuse a GUARDIAN or ADMIN that is not a Safe with threshold of at
  least 2 and distinct owners, or whose owners include the deployer or a hot role (audit ind2-L2). `ALLOW_EOA_ROLES=1`
  (script) and `--allow-eoa-roles` (check) are for anvil and the testnet and are refused on mainnet chain ids.

### Added

- Reward engine: eligible spend from the card feed (refunds netted, excluded MCCs) or the spent-reload fallback,
  tier multipliers, one even scale when the vault pool is short, the 2,000 USDC per-run cap, per-tier mixes split
  exactly, canonical leaves file and the RewardDistributor Merkle tree, and the `rewards` API (menu, setMix,
  history, preview).
- Deploy scripts in two phases (phase 1 without $HYVR, phase 2 when the launch token exists) with a real-deploy
  guard, per-chain config files, the owner wrapper and the one set-once Safe wiring batch, the deployment record with
  generated copies, the read-only post-deploy check, and a full rehearsal on anvil and on an Elysium fork.
- HYVRStaking (phase 2): per-account $HYVR staking with `tierOf` 0 to 3 from active stake, 1 h unstake delay, no
  owner, no pause, no fee share; perks USDC goes on to the RewardVault. HyvrBurner (phase 2): keeper buys $HYVR
  through the Kyber router (`maxPerCall`, `minHyvrOut > 0`, exact approval reset to 0) and sends it all to 0x...dEaD.
- FeeSplitter (80/10/5/5, permissionless split), PerksBucket (perks and burn slices, set-once targets) and
  RewardVault (runner draws to route-fixed destinations, day caps, guardian pause).
- HyperAddressRegistry (HyperCore link with EIP-712 consent from the linked key, 6 h change delay, instant unlink)
  and NumberRegistry (one permanent 8-digit pay-a-user number per account); no owner or privileged function.
- ReloadEscrow: reloads that fill or refund, with caps fixed at deploy.
- Repository base: Bun and Hono API with a health route, Postgres and Redis plumbing, RPC pool and keeper helpers.
- Chain definitions for Elysium (99901), Elysium testnet (99801), HyperEVM (999 and 998) and a local fork (31337).
- Foundry project (Solidity 0.8.28, evm cancun) with vendored libraries and test mocks.
- RewardDistributor: multi-asset (USDC, native HYPE, kHYPE) per-epoch Merkle rewards with a 1-hour guardian veto
  window, fixed per-asset caps per epoch, per-asset solvency against everything still owed, claims anyone may submit
  that pay only the leaf's account, and a sweep of unclaimed amounts to the RewardVault after 180 days.
- AutoReloadPolicy: Kernel v3.3 policy for the auto-reload session key; it may only call `ReloadEscrow.open` for the
  user's own card within a per-reload amount, a daily cap and a 90-day expiry (day window enforced by the
  EntryPoint, no time reads in validation). Kernel v3.3, solady and ExcessivelySafeCall vendored for tests.
- Repository checks: hygiene gate, privileged-function table generator, invariants document checker, public guard,
  secret scan, static analysis and one local CI script that runs them all.
