# Security

## Reporting a vulnerability

Report a suspected vulnerability privately to the maintainers through the repository's private vulnerability
reporting (the "Report a vulnerability" button under the Security tab). Do not open a public issue for it.
Include the contract or file, the steps to reproduce, and the impact you see. We acknowledge a report within two
days and keep you informed until it is fixed. Never test against mainnet with funds you cannot lose.

## Scope

In scope: the contracts under `contracts/src` once deployed (addresses are in the README Deployment section and in
`app/deployments/<chain>.json`), and the backend under `app/src`. Out of scope: the card supplier, the passkey and bundler
vendors, the Hyperliquid and Elysium chains themselves, Kyber's router, and third-party tokens.

## Trust assumptions

- USDC on Elysium is an upgradeable bridged token (beacon proxy). Its beacon owner can change the token's code.
  It has no blacklist or pause today; a later upgrade could add one. Refunds and claims are pull-style so a blocked
  address cannot lock other users.
- Elysium's sequencer orders and can delay transactions. `block.timestamp` is used for time; `block.number` is never
  used (it reports the HyperEVM block number).
- The filler key and the runner key are hot keys held by the team's services. Their power is limited by the
  contracts (see the table below), not by the backend.
- The guardian Safe can pause; it cannot move funds.
- Reload filler (backend, `app/src/modules/reload/filler.ts`, FILLER_PRIVATE_KEY). It fills an order only after the
  card supplier reports the exact amount `credited` for that order's `orderRef` (the supplier idempotency key), never
  with less than `FILL_MIN_REMAINING_SEC` (600 s) left, and it reads the order's on-chain status before every supplier
  call and before every `fill`, so a crash resumes without a second credit or a second fill. Any doubt (supplier
  5xx/timeout, frozen card, risk hook, live writes off, mock supplier in production) means no fill: the order refunds
  itself after 15 minutes. The refund keeper (`refunder.ts`, every 30 s) reads the escrow directly, so refunds run
  with the filler and the indexer both down; `refund` is also callable by anyone.
- Card supplier (izipay, mock until the team confirms the account, BACKLOG 7). In live mode the backend trusts its
  `credited` answer before sending USDC to the settlement address. The backend relays the card number, expiry and
  CVV in memory only: `card.secrets` (fresh passkey, the caller's own card, 10/min per account) fetches them from the
  supplier and returns them with `cache-control: no-store`; they are never stored in the database or Redis, and the
  logger redacts `number` and `cvv` fields. A test greps the database, Redis and logs of a full card and reload run
  for 13 to 19 digit runs.
- Direct card pay (issue fee design). The user's own account pays every card issue and every manual top-up: izipay
  answers a per-card crypto invoice (issue: BSC USDT, top-up: Tron USDT), and `card.payBuild` builds one operation
  from the account (USDC approve and a Relay deposit to the invoice payAddress, plus the Hyvra fee to FeeSplitter on a
  top-up) that the user signs with the passkey. The quote is checked exactly as below before the operation is
  returned, and the build is recorded first. The server never pays an issue or a manual top-up: the settlement key
  is not used on either path, an izipay answer paid from the izipay balance goes to review, and the worker job
  `cards:pay` follows each payment to done, refunded, expired or review. A Relay refund marks a payment refunded only
  for a USDC Transfer into the account from the Relay depository or inside a transaction Relay's status names for the
  request, at or after the deposit block, of the deposited amount less at most the quoted Relay fee; the matched tx
  hash and log index are stored under a unique index, so one log settles one payment; anything else goes to review.
  Only issue payments that reached paid count toward `CARD_ISSUE_DAILY_MAX`; unpaid invoices have their own ceiling
  (`CARD_MAX_UNPAID_INVOICES`, 25, an expired invoice leaves it), and an issue build re-checks the balance and the cap,
  so sybil accounts opening free invoices cannot pause new cards. Manual escrow reloads (`reload.build`) answer
  409. Auto-reload is off at launch (`AUTORELOAD_ENABLED=false`, deploy-local F27): its routes refuse, the sponsor
  pays no reload open, and `SETTLEMENT_PRIVATE_KEY` may stay empty until the team turns it on.
- Settlement wallet (BACKLOG 111), auto-reload only. Each `fill` sends the order amount to ReloadEscrow's fixed
  settlement address. When auto-reload is on, the filler asks izipay for the top-up's crypto invoice (Tron USDT) and
  the settlement key (`SETTLEMENT_PRIVATE_KEY`) pays it through Relay from its USDC on Elysium (chain-facts F37), never from the izipay
  account balance, with no fallback to it. The payer must be the escrow's `settlement()` address. The Relay quote is
  EXACT_OUTPUT to the invoice payAddress and is refused unless the output covers the invoice, the input fits inside
  the order amount, the recipient matches exactly (Tron base58 is case-sensitive), and the deposit and its order bind
  to that recipient. An expired invoice, a short quote or a Relay refund skips the fill and the order refunds the user
  at its deadline; Relay returns refunded USDC to the settlement address. Payments are idempotent per izipay
  paymentId; a send whose outcome is unknown is never retried (alert, ops reconcile). The izipay sandbox key keeps
  the sandbox confirm path (`pay_currency: "balance"`, fake money), chosen by the key prefix alone.
- Price quotes (Kyber): the reward runner's swaps are guarded off chain (todo 14, see "Reward runner" below): no
  swap without two verified pools agreeing within 1% over a 60-300 s TWAP, and the router's `minReturnAmount` is
  set from that TWAP minus 50 bps, never from Kyber's quote. HyvrBurner's own checks are unchanged: `minHyvrOut > 0`,
  `usdcIn <= maxPerCall` and the HYVR actually received (see Accepted risks). The RewardVault's swap route only sends
  USDC to the fixed swap executor.
- Bundler (Pimlico, free tier; a local Alto only in tests). It sees every UserOp before it is mined and can delay,
  drop or reorder it; it cannot change one: the passkey signs the EntryPoint userOpHash, and the backend sends the
  same bytes on any retry. If it is down the API answers `UPSTREAM_UNAVAILABLE`; escrow refunds stay callable by
  anyone. The API key sits in the bundler URL, is a secret config key and is redacted from logs and errors.
- Paymaster (Pimlico verifying paymaster). It decides whether to pay gas; it cannot move user funds. Our spend is
  capped in the backend (`SPONSOR_DAILY_BUDGET_USD_MICROS`, `SPONSOR_TOTAL_BUDGET_USD_MICROS`, per-account daily
  ops), reserved at prepare and settled from the receipt under a row lock. Since the deep review (SR-M1) it pays only
  for allowlisted call shapes per purpose (`app/src/modules/accounts/callPolicy.ts`), on the exact contracts in the
  deployment record: `reload` USDC `approve` to the escrow plus `ReloadEscrow.open`; `refund` `ReloadEscrow.refund`;
  `claim` `RewardDistributor.claim`/`claimMany`; `link` `HyperAddressRegistry.link`/`unlink`; `number`
  `NumberRegistry.register`; `pay` and `withdraw` USDC `transfer`; `autoreload_install` the Kernel permission
  self-calls plus the USDC approve to the escrow; `fund` the kHYPE approve to and `swap` on the Kyber router; `deploy` a
  single call with no value and no data from an undeployed account. Any other target, selector, value, more than 4
  calls or more than 8 KB of calldata per call is built unsponsored (`SPONSOR_NOT_COVERED`, the user pays gas in HYPE). Each op is also
  capped at `SPONSOR_MAX_OP_GAS` (all limits plus the paymaster allowance, default 3,000,000) and
  `SPONSOR_MAX_OP_USD_MICROS` (default 0.25 USD), and each account at `SPONSOR_PER_ACCOUNT_DAILY_USD_MICROS` a UTC day
  (default 1 USD), counting held (reserved, unsent) reservations at their reserved amount. The config refuses caps
  that do not nest (op <= account day <= daily budget <= total). One free account can therefore hold at most 1 USD of
  the 25 USD day; filling the day takes 25 accounts, each through the IP-limited passkey sign-up. The shutdown exits
  (withdraw USDC, refund, claim) stay sponsorable. The reservation is bound to the
  UserOp hash at prepare, before the paymaster-signed op reaches the client, so an op the client sends through any
  other bundler is still settled from its on-chain receipt; a failed submit never releases it, and an unmined
  reservation is released only after the paymaster signature's validUntil has passed (held while unknown; audit
  independent-1 M1, `ind1-M1: self-submitted sponsored ops settle from the receipt and the quota binds`). A refused, exhausted or stale-priced
  sponsorship falls back to an unsponsored op (the user pays gas in HYPE); it never blocks the action. Until the
  live HYPE price source (todo 14) lands, the HYPE price is the `SPONSOR_HYPE_USD_MICROS` constant stamped at
  process start, so it goes stale after 10 minutes and sponsorship then fails closed instead of under-counting the
  USD budget if HYPE rises.
- Passkey accounts are ZeroDev Kernel v3.3 accounts (factory 0x2577...F2E9) whose root validator is the ZeroDev
  WebAuthn validator v0.0.3 (0x7ab1...9e69, same bytecode on 99901, 99801 and 999). The validator refuses high-s
  signatures (proved on a fork); the backend also normalises s and refuses high s before sending.
- HyperCore link (`HyperAddressRegistry`): a link needs an EIP-712 `LinkHyperAddress(account, hyperAddress, nonce)`
  signature from the HyperCore key (domain `HyvraHyperAddressRegistry` v1, chain id and contract address bound; per
  account nonce). Only an account's very first link is immediate; every later link, a change or a link after an
  unlink, waits `CHANGE_DELAY` and emits `ChangeRequested`, and only the current address ever receives rewards. The 6 h change delay replaces the spec's 72 h for the 2-day run (72 h is longer than the life);
  it is a constructor argument bounded to [1 h, 7 days] and fixed at deploy. Unlink is immediate and also drops a
  pending change, so a user whose account key is taken over can stop a redirect at once. `HyperAddressRegistry` and
  `NumberRegistry` have no owner, pause or privileged function.
- Auto-reload (`AutoReloadPolicy`, a Kernel v3.3 policy module paired with the ZeroDev ECDSA signer
  0x6A6F...D4FF): the chain enforces the card (the user's own `cardRef`), the per-reload amount
  (`minReload` to `min(maxPerReload, target)`, `minReload` > 0 and >= the escrow minimum), the daily cap, the expiry
  (at most 90 days after install), and sponsorship: every session op must name the paymaster fixed in the config at
  install, so its gas never comes from the account's own HYPE (audit independent-1 M2). The floor and the
  target balance are enforced off chain by the keeper (it decides when to reload and how much); the chain does not
  read the card balance. The escrow's own per-account day cap (250 USD) and card binding still apply on top. The
  passkey grants the escrow a USDC approval once when auto-reload is turned on; `open` pulls only from its caller.
  Install and uninstall go through the passkey's own UserOp (execution phase), never Kernel enable mode.
- Auto-reload session keys (todo 12, `app/src/modules/autoreload/`). One key per account, generated by the backend
  when the user turns auto-reload on, stored only as AES-256-GCM ciphertext whose AAD is `hyvra:autoreload:` +
  the account id (`AUTORELOAD_KEY_ENC_KEY`, a secret config key). The plaintext lives only inside the keeper
  process while it signs; it is never logged or returned by the API, and the stored ciphertext is deleted once the
  uninstall confirms or the rule expires (`sessionKeys.test.ts`). Whoever holds the decrypted key AND the database
  can do exactly what the policy allows: open reloads to the user's own card within the signed limits until expiry
  (`autoreload.fork.test.ts` proves every other call is refused on a fork). The keeper never sends while an order
  is open for the card, uses a card balance at most 120 s old, sends at most `AUTORELOAD_MAX_PER_PASS` ops a pass,
  and only sponsored ops (a spent sponsor budget pauses auto-reload with a notice; the account may hold no HYPE).
  `AUTORELOAD_ENABLED=false` stops every send at once; the user's own `autoreload.clear` stops the keeper before the
  uninstall is even mined. The install approves the escrow for the maximum USDC amount (`open` pulls only from its
  caller, 02 R1); clear sets the approval back to 0.
- $HYVR comes from a launchpad on launch day; this project writes no token contract. HYVRStaking and HyvrBurner
  take it as an immutable and are deployed in phase 2. Its decimals are read in the constructor; the tier
  thresholds are computed from its supply by the deploy script (todo 08).
- No fee share to stakers: HYVRStaking only answers `tierOf(account)` 0 to 3 from active stake. The 5% perks slice
  it receives goes to the RewardVault (`releasePerksToVault`, anyone may call), where the reward engine spends it
  only on the tier uplift above base cashback. Stakers never receive USDC. Staking has no owner, no pause and no
  slashing; `completeUnstake` pays only the caller's own pending stake after the 1 h delay.
- The burn keeper is a hot key (todo 14). It can only spend up to `maxPerCall` of the burner's USDC per call through
  the fixed Kyber router (verified in chain-facts), for at least `minHyvrOut > 0` HYVR measured on the burner's own
  balance; every HYVR held then goes to 0x...dEaD.
- Remaining rows are added by each contract and service as it lands: card supplier.

## Threat model

Actors: user, filler key, runner key, swap executor key, reserve bridge key, burn keeper, auto-reload session key
(keeper), guardian Safe, card supplier, Elysium sequencer.
Assets: escrowed USDC, the reward pool, reward assets held in the distributor, linked HyperCore addresses.

| Actor             | Can                                                                                   | Must not be able to                                              |
| ----------------- | ------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| User              | open and refund their own reload, claim their own rewards, link one HyperCore address | touch another user's escrow or claim                             |
| Filler key        | fill an open reload to the card supplier's float                                      | choose a different recipient, or take funds without filling      |
| Runner key        | post a reward root; draw pool USDC to the route's fixed destination                   | exceed the epoch cap or the day draw caps, choose a draw recipient, or post during a veto window without delay |
| Swap executor key | receive the USDC the runner draws on the ElysiumHype and ElysiumKhype routes and buy the reward asset with it | draw from the vault itself (it is a destination, not a caller), receive more than `maxDrawPerDay` a UTC day, or touch the escrow, the distributor or user funds |
| Reserve bridge key | receive the USDC the runner draws on the HypercoreUsdc route and bridge it to the HyperCore reserve | draw from the vault itself, receive more than `maxBridgePerDay` (within `maxDrawPerDay`) a UTC day, or touch the escrow, the distributor or user funds |
| HyperCore rewards account (todo 15) | sign `usdSend` from its own HyperCore USDC float to users' linked addresses (a user-signed action: an approved API wallet cannot sign it for another destination, chain-facts F29); key only in the encrypted keystore `HL_REWARDS_KEYSTORE`, password typed at the owner's start script prompt, never logged or returned | reach Elysium funds, send more than its float (refilled at most once per epoch with the route total, within `maxBridgePerDay`), or spend more than `HL_ACTIVATION_BUDGET_MICROS` (50 USDC) on new-account fees; a stolen key loses at most the float |
| Burn keeper       | swap up to `maxPerCall` burn USDC through the fixed router, then burn all HYVR held   | send USDC or HYVR anywhere but the router (exact approval) and DEAD |
| Guardian Safe     | pause and veto                                                                        | withdraw, upgrade or change caps                                 |
| Session key (keeper) | sign UserOps that call `ReloadEscrow.open` for the user's own card, from `minReload` up to `min(maxPerReload, target)` each and `dailyCap` a day, until expiry, sponsored by the configured paymaster | call any other contract or selector, batch, delegatecall, send value, change modules, sign ERC-1271 messages, reload another card, act after uninstall, or make the account pay gas from its own HYPE (unsponsored or zero-amount ops fail validation) |
| Settlement key (`SETTLEMENT_PRIVATE_KEY`, hot, on the API and the worker) | with auto-reload on (off at launch), pay izipay's auto-reload top-up invoices through Relay from the USDC that fills send to the escrow's settlement address; never a card issue or a manual top-up (the user's account pays those) | pay any recipient but the invoice's payAddress through a quote that passes the checks above, or touch escrow funds before a fill |
| Card supplier     | receive filled reloads                                                                | affect refunds                                                   |
| Elysium sequencer | reorder or delay                                                                      | forge state                                                      |

## Privileged functions

Generated by `contracts/script/ci/privileged-functions.py` from the sources; CI fails when it is stale.
Every privileged function carries a `/// @custom:privileged can: ... | cannot: ...` line.

<!-- privileged:start -->
| Contract          | Function         | Caller    | Can do                                                                                                                                    | Cannot do                                                                                                                                                                |
| ----------------- | ---------------- | --------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| HyvrBurner        | burn             | keeper    | spend up to maxPerCall of held burn USDC per call through the fixed router, for at least minHyvrOut HYVR (> 0), all of which goes to DEAD | send USDC anywhere but the router (exact approval, reset to 0), send HYVR anywhere but DEAD, call any contract but the router, or spend more than maxPerCall in one call |
| PerksBucket       | credit           | splitter  | add to the perks and burn counters, only up to USDC already held here                                                                     | move funds, count USDC the bucket does not hold, or change a target                                                                                                      |
| PerksBucket       | forwardBurn      | admin     | send the whole burn counter to the burn target set once in phase 2                                                                        | send it anywhere else, send part of it, touch the perks counter, or move USDC that `credit` did not count                                                                |
| PerksBucket       | setBurnTarget    | admin     | set the burn target once, to a contract                                                                                                   | change it after, set zero or an address without code, or move funds                                                                                                      |
| PerksBucket       | setStakingTarget | admin     | set the staking target once, to a contract                                                                                                | change it after, set zero or an address without code, or move funds                                                                                                      |
| ReloadEscrow      | bindCard         | filler    | bind an unbound cardRef to one account, once                                                                                              | rebind a cardRef, bind to the zero address, or move any funds                                                                                                            |
| ReloadEscrow      | fill             | filler    | complete an Open order before its deadline, sending amount to the fixed settlement address and fee to the fixed fee splitter              | choose a recipient, fill after the deadline, touch a filled or refunded order, or block a refund                                                                         |
| ReloadEscrow      | pause            | guardian  | stop new reloads (open)                                                                                                                   | stop fill, refund or bindCard, move funds, or change any limit                                                                                                           |
| ReloadEscrow      | unpause          | guardian  | allow new reloads again, instantly                                                                                                        | move funds or change any limit                                                                                                                                           |
| RewardDistributor | postEpoch        | publisher | post the next epoch's root, with per-asset totals within the cap and backed by unreserved balance                                         | edit or replace a posted epoch, skip epoch numbers, exceed a cap, reserve funds the contract does not hold, move funds                                                   |
| RewardDistributor | veto             | guardian  | cancel a posted epoch before its veto window closes                                                                                       | edit a root, move funds, block claims after the window                                                                                                                   |
| RewardVault       | draw             | runner    | send up to the day caps of pool USDC to the destination fixed by the route, with a Draw event                                             | choose a destination, exceed maxDrawPerDay or maxBridgePerDay, draw while paused, or move native HYPE                                                                    |
| RewardVault       | pause            | guardian  | stop reward draws                                                                                                                         | move funds, change a cap or destination, or affect claims                                                                                                                |
| RewardVault       | unpause          | guardian  | allow reward draws again, instantly                                                                                                       | move funds or change a cap or destination                                                                                                                                |
<!-- privileged:end -->

## Pauses and how each is undone

Each pause added by a contract gets a row here: what it stops, who can set it, who can undo it and how fast.

| Pause | Stops | Set by | Undone by |
| ----- | ----- | ------ | --------- |
| `ReloadEscrow.pause()` | new reloads (`open`) only; `fill`, `refund`, `bindCard` and all views keep working, so no user money waits on it | guardian Safe | guardian Safe `unpause()`, instant (no timelock in a 2-day run) |
| HYVRStaking, HyvrBurner | no pause: staking exits are never gated; a stolen burn keeper is stopped by the admin Safe no longer calling `PerksBucket.forwardBurn`, which only the admin Safe can call (`test_L7_StrangerCannotForwardBurn`); the burn counter keeps holding | n/a | n/a |
| `RewardVault.pause()` | reward draws (`draw`) only; no user money is in the vault, funding, views and the distributor's claims (04) keep working | guardian Safe | guardian Safe `unpause()`, instant |

## Set-once wiring

Contracts that need the address of another contract are wired once after deployment: the target is set a single
time, emits an event, and can never be changed (`PerksBucket` targets are the first case). Deploy scripts and the
README list each wiring and its transaction.

| Wiring | Set by | Rules | Event |
| ------ | ------ | ----- | ----- |
| `PerksBucket.splitter` | constructor (the FeeSplitter's predicted address, todo 08) | immutable; `FeeSplitter`'s constructor reverts `BadWiring` unless the bucket names it and holds the same USDC | none (constructor) |
| `PerksBucket.setStakingTarget(staking)` | admin Safe, phase 2 (HYVRStaking, todo 06) | once, nonzero, must have code | `StakingTargetSet(staking)` |
| `PerksBucket.setBurnTarget(burner)` | admin Safe, phase 2 (the burner, todo 06) | once, nonzero, must have code; may stay unset if no $HYVR pool exists on Elysium | `BurnTargetSet(burner)` |

These two calls are the only admin action after deploy. They go in ONE admin Safe batch (`script/owner/make-wiring-batch.sh`;
plans/03 calls it `setTargets(staking, burnRouter)`), set once, no timelock (accepted risk above). Rehearsed on an
Elysium fork by `test/fork/Phase2Rehearsal.t.sol` (phase 1, a mock $HYVR with run-time decimals, phase 2, the batch, a
tiered reward run). Before phase 2 the owner wrapper (`script/owner/deploy.sh --phase 2`) reads the CA's name, symbol,
decimals and code size and stops on any mismatch with what the owner typed.

## Deployment

- **Fresh deployer, fresh roles.** Mainnet uses a new deployer keystore and new role keys (spec M11): FILLER, RUNNER
  (distributor publisher and vault runner), SWAP_EXECUTOR, RESERVE_BRIDGE, BURN_KEEPER, the team Safe as GUARDIAN and
  ADMIN, TREASURY and SETTLEMENT (card float). Roles come from `contracts/config/roles-<chainid>.env` (addresses
  only), never from the config file; every external address in `contracts/config/<chainid>.json` comes from a
  verified row of the chain facts.
- **Two phases.** Phase 1 (`script/DeployPhase1.s.sol`) deploys the eight contracts that need no $HYVR; each lands at
  its predicted CREATE address or the script reverts (`address mismatch`). Phase 2 (`script/DeployPhase2.s.sol`) reads
  the launch token's code, decimals and supply on chain, refuses a token with no code or zero supply, and deploys
  HYVRStaking and HyvrBurner.
- **One set-once wiring batch.** The script never wires. `script/owner/make-wiring-batch.sh` writes one Safe batch
  (`setStakingTarget`, `setBurnTarget`; the second left out with `--no-burn`). Signing it is the commit point: a wrong
  token CA is fixed by redeploying phase 2 before the batch.
- **GUARDIAN and ADMIN must be Safes** (audit ind2-L2). `DeployPhase1` (`script/lib/SafeRoleCheck.sol`) refuses
  either role unless it has code, `getThreshold() >= 2`, distinct owners, and neither the role nor any owner is the
  deployer or a hot role (FILLER, RUNNER, SWAP_EXECUTOR, RESERVE_BRIDGE, SETTLEMENT) (`test_L2_RefusesWeakSafes`,
  `testFork_L2_RealSafes` on real Safe v1.4.1 proxies). `DeployPhase2` runs the same check again with BURN_KEEPER
  added to the hot list, and `verify-deploy.ts` adds the recorded `phase2.args.keeper` (audit r2-L2,
  `test_R2L2_Phase2HotListHasBurnKeeper`). `ALLOW_EOA_ROLES=1` skips it for anvil accounts and the
  testnet (no Safe on 99801) and is refused on 99901 and 999 unless the RPC is a local anvil fork; `deploy.sh` refuses
  it on mainnet before any network call. `app/scripts/verify-deploy.ts` runs the same checks on the deployed roles and
  prints `FAIL` (exit 1); `--allow-eoa-roles` is refused on a mainnet chain id; `--deployer 0x...` adds the deployer
  to the owner check.
- **No timelock** (next section): caps and roles are constructor arguments; a change is a new deployment.
- **Arming guard.** `script/lib/DeployGuard.sol` runs inside both scripts: chain 31337 is free, and FORK=1 is free only when
  the RPC is a local anvil (it answers `anvil_nodeInfo`); FORK=1 against any other RPC is refused even when armed
  (audit rescore-1 I-3, `test_I3_RefusesForkOnNonAnvilRpc`, `testFork_I3_ForkModeRefusedOnElysiumRpc`). Any other
  chain needs `ALLOW_BROADCAST=1`, and 99901 or 999 also `ALLOW_MAINNET=1`. The owner wrapper `script/owner/deploy.sh`
  also needs the flag file `~/.hyvra/ARMED` and the chain id typed at a prompt for mainnet, deletes the flag file when
  the run ends (success or failure), allows FORK=1 only against `http://127.0.0.1:*`, refuses a second phase 1 run
  over an existing record (`record exists`), and leaves the keystore password to forge's hidden prompt.
- **Post-deploy check.** `app/scripts/verify-deploy.ts` (read-only) compares runtime bytecode with this build
  (immutables masked), every immutable and role with the deployment record, the PerksBucket targets with the record's
  wiring, and the chain id. Nothing is funded or announced until it passes.

## No timelock in this run: caps are fixed at deploy

This deployment lives for two days. A 48-hour timelock on cap changes could never fire inside that life, so the
contracts have no owner-changeable caps and no upgrade path: limits are constructor arguments, fixed at deploy.
A change means a new deployment.

## API auth table

The app API is tRPC at `/trpc` (`app/src/api/root.ts`). Every procedure has one row in `ROUTE_AUTH`; a test walks the
router and fails on a procedure without a row (default deny), checks that anonymous calls to non-public procedures
return 401 and that non-admin sessions get 403 on admin procedures.

| Procedure | Auth | Extra limit |
|---|---|---|
| `auth.loginOptions`, `auth.login`, `auth.siweNonce`, `auth.adminSiwe` | public | 10/min per IP /64 |
| `auth.logout` | public (revokes the cookie's session if any) | |
| `auth.me` | authed | |
| `account.registerOptions`, `account.register` | public | 10/min per IP /64 |
| `account.prepare` | authed | 60/min per IP /64, 30/min per account |
| `account.submit`, `account.opStatus` | authed | 60/min per IP /64 |
| `card.create` | authed (one card per account; refused before any I/O when live writes are off) | 5/min per account |
| `card.get`, `card.freeze` | authed | |
| `card.types` | authed (the card types offered at issue and the default) | |
| `card.issueQuote` | authed (issue price: izipay issue fee plus the live Relay fee that pays its invoice) | |
| `card.payBuild` | authed (own account only; own `card_payments` row in `invoiced`; one operation from the account's own USDC to the invoice payAddress through a checked Relay quote, recorded before it is returned; the server pays nothing) | 6/min per account |
| `card.topupQuote` | authed (own account only; fee lines of a direct top-up: on card, izipay fees, Hyvra fee, live Relay fee, total) | 20/min per account |
| `card.topup` | authed (own account only; own issued, unfrozen card; risk gate and day caps; USDC balance at least `maxTotal` before izipay is asked) | 5/min per account |
| `card.payment` | authed (own account only; status of one of the account's own card payments) | |
| `card.secrets` | fresh (own card; number, expiry and CVV relayed from the supplier in memory, answer `cache-control: no-store`, never stored or logged) | 10/min per account |
| `card.otp`, `card.applePayCode` | authed (own card only; recent email OTP codes, or the Apple Pay code for Apple Pay cards; `cache-control: no-store`) | 12/min per account (one supplier request each) |
| `card.unfreeze` | fresh | |
| `reload.quote` | authed (fee and caps read from the escrow) | |
| `reload.build` | authed; answers 409 (manual top-ups are paid directly from the account, `card.topup`) | 20/min per account |
| `reload.status` | authed (falls back to the escrow's `orders(id)` when the index lags) | |
| `rewards.menu`, `rewards.history`, `rewards.preview` | authed (own account only) | |
| `rewards.setMix` | authed (validated against the account's tier; stock and unconfigured routes refused) | 10/min per account |
| `admin.indexerStatus` | admin | |
| `status.public` | public (aggregate numbers only, cached 15 s; no address or account id) | 300/min per IP /64 |
| `notifications.list`, `notifications.read` | authed (own account only) | |
| `admin.risk.state`, `admin.risk.pauseCardOrders`, `admin.risk.resumeCardOrders`, `admin.risk.switchProgram`, `admin.risk.freezeAccount`, `admin.risk.unfreezeAccount` | admin (every change is audit-logged and posted to the team chat) | |
| `account.claimNumber` | authed (one number per account: refused when the index or the chain already has one) | 10/min per account |
| `pay.lookup` | authed (found or not plus a masked address `0x12…ab34`; never the full address; only numbers owned by a Hyvra account) | 20/min per account and 60/min per IP /64 (number enumeration) |
| `pay.build` | authed (payer from the session; recipient read from NumberRegistry at build time; refuses amount 0, above the USDC balance, self, frozen payer or recipient, screened recipient) | 20/min per account |
| `statements.range`, `statements.month`, `statements.csv`, `statements.list`, `GET /statements.csv` | authed (account from the session only, inputs carry dates; at most 366 days and 50,000 rows, 413 above) | 30/min per account |
| `fund.routes`, `fund.relayQuote`, `fund.swapBuild` | authed (own account; relay quotes checked before they are returned; swap guarded as the runner's) | 30/min per account |

- Levels: `public`; `authed` (a passkey session); `fresh` (a passkey assertion in the last 5 min);
  `admin` (a SIWE session from an EOA listed in `ADMIN_ADDRESSES`, re-checked on every request).
- Sessions: random 32-byte token in an httpOnly, `SameSite=Lax` cookie (`Secure` in production, enforced by config),
  12 h life, only its sha256 is stored in `sessions`; rotated on login, deleted on logout.
- Passkey login: single-use challenge (300 s, consumed before verification), assertion verified against `passkeys`, the
  signature counter must increase when either counter is non-zero (conditional update, so two racing logins cannot
  both pass).
- Limits: 300/min per IP /64 on every request; 30 mutations/min per account; the per-procedure limits above.
- CSRF: a mutation (POST) must carry an `Origin` listed in `CORS_ORIGINS` (https only in production); batching is off.
- Errors: AppError codes and their fixed messages only; anything else is `Internal server error` with no stack, SQL or
  RPC URL.

## Reward maths

Todo 13, `app/src/modules/rewards/`. All amounts are integer micros (USD and USDC, 6 dp) or base units; no floats.

- Eligible spend, with a card feed: settled (`settled`, `success`, `completed`) USD `card_txns` in `[start, end)`.
  Purchases add, merchant refunds (a credit with an MCC) subtract, card loads (a credit with no MCC) are ignored, MCCs
  in `REWARD_EXCLUDED_MCCS` (default 4829, 6010, 6011, 6012, 6050, 6051, 6211, 7995) are removed; floored at 0.
  Refunds a window cannot absorb (more refunds than purchases there, e.g. a purchase paid cashback in run N and
  refunded after it) carry forward and are subtracted from the card's next windows' spend, by either method (deep
  review SR-L6, `refundCarry` in `rewards/spend.ts`; recomputed from `card_txns`, so a replayed run is identical).
- Without a feed (no rows in the window, or a sync gap over `REWARD_FEED_GAP_SEC` = 2 h): spec 6.1.1 spent-reload,
  `(balance before reload + reload) - balance before the next reload` per interval, floored at 0, the last interval
  closed by the latest balance at window end. Reloads with no balance sample between them are merged; an interval
  with no later sample counts 0; the total is capped at the sum reloaded in the window (it never credits spend of
  older money). The leaves file marks these accounts `method: spent_reload`.
- `owed = floor(spend * REWARD_BASE_RATE_BPS * tierMultiplierBps(tier) / 1e8)`; base 100 bps, tiers 10000, 12500,
  15000, 20000 (1.0% to 2.0%). Tier is the minimum over the epoch window (`minTiers`): the tier after the last staking
  event before the window opens (0 if none), lowered by any staking event inside the window; events after the window
  closes do not count, so a stake made before the run and unstaked after it, or added mid-epoch, earns the higher tier
  only from the next epoch. The indexer records the tier and block time of every staking event in `audit_log`.
- The runner computes an epoch only after the indexer has applied, at least `INDEXER_CONFIRMATIONS` deep, a block
  stamped at or after the window end (`runner/indexer-gate.ts`, reading the indexer cursor). Until then the compute
  step waits with reason `indexer_behind` and the 15-min tick retries; the admin `finalRun` gets the same check and
  reports `waiting: indexer_behind`. So an unstake in the window's last block is always counted.
- Pool = `RewardVault` USDC `balanceOf` minus reserved (unpaid HyperCore fallback credits + route totals drawn for an
  epoch not yet posted). The vault balance is the only source; a failed read stops the run (fail closed). Rewards
  never come from user balances (test `engine.test.ts: pool source is the vault only`).
- `payable = min(pool, demand, REWARD_MAX_PER_RUN_MICROS = 2,000 USDC)`. When `demand > payable` every account is
  scaled by the same exact ratio: `paid = floor(owed * payable / demand)`; `scaleE18 = floor(payable * 1e18 / demand)`
  is the reported value (it differs from the exact ratio by at most 1 micro per account; the exact ratio is used so
  the dust bound below holds for every input). Proven by fuzz: `sum(paid) <= payable`, `paid <= owed`,
  `payable - sum(paid) < accounts`. Dust stays in the vault.
- Mix split: `floor(paid * pct / 100)` per route, remainder to the largest-percent route (ties: USDC first), so the
  routes sum to `paid` exactly. USDC to Hyperliquid without a verified link, or with a link change pending, or with
  the HyperCore route off, goes to Elysium USDC at compute time (the leaves and the preview match what delivery pays). The mix is the one in force at the window end (history in `audit_log` action `rewards.setMix`).
- Fallback credits (HyperCore delivery failures, todo 15) are added unscaled to the account's next Elysium USDC
  leaf; they are reserved out of the pool until paid. A swap route whose price guard fails moves its USD to Elysium
  USDC in the leaves file. Swap units per account = `floor(usd_i * executedUnits / routeUsd)`; the remainder is the
  route's `unitDust`.
- Merkle leaf = `keccak256(bytes.concat(keccak256(abi.encode(account, asset, amount))))`, asset `address(0)` = native
  HYPE, the same as `RewardDistributor._claim`; checked against the Solidity vector file and by a claim on anvil.
- 10,000-account simulation with a 37% short pool, a failed guard and a HyperCore failure reconciles to the micro.

## Reward runner (todo 14): operated, not trustless

The daily reward run is operated by the team's backend (`app/src/modules/runner/`). Users trust it to compute, buy
and post honestly; the contracts bound what a wrong or stolen key can do, and the leaves file lets anyone re-check a
run (`GET /v1/epochs/:epoch/leaves.json`, its sha256 equals `epochs.published_cid`).

| Key or input | Held by | What it can do | What it cannot do | If it fails or is stolen |
| --- | --- | --- | --- | --- |
| RUNNER (`RUNNER_PRIVATE_KEY`, vault runner; distributor publisher too unless `PUBLISHER_PRIVATE_KEY` is set) | backend worker (hot) | draw exactly the run's USD totals from the RewardVault to the three fixed destinations; `postEpoch(lastEpoch + 1, root, totals)` | pick a recipient; post above the per-asset cap or above funds held net of earlier epochs; skip an epoch number; edit a posted root | guardian Safe vetoes inside the 1 h window and pauses `draw`; at most 2,000 USDC a UTC day |
| SWAP_EXECUTOR (`SWAP_EXECUTOR_PRIVATE_KEY`) | backend worker (hot) | approve and swap the drawn USDC through the verified Kyber router `0x6131B5fa...37b5`, recipient the RewardDistributor | send the bought asset anywhere but the distributor (`assertBuildSafe` refuses another router, recipient, tokenIn, amountIn, a minReturn under ours, or a non-zero value) | holds at most one run's swap USDC (<= 2,000 USDC); a stolen key can take that float |
| Price guard (TWAP) | runner, on-chain `observe` of the verified pools | allow a swap only when two pools agree within 100 bps over the window and 2x size impact is under 200 bps | swap on a stale, single or thin price: fail closed | retry every 15 min for up to 24 h (final run: until `SHUTDOWN_AT`), then that asset's USD is paid in USDC (`route_fallback`) |
| Kyber API (free, no key) | third party | propose a route; the guard and `assertBuildSafe` decide | lower our minReturn, change the recipient | down, or its quote under the TWAP floor: same as a guard fail. A swap that reverts on chain (minReturn, an expired RFQ leg) moves no funds and also counts as a guard fail |
| Multisig veto | guardian Safe | cancel a posted epoch for 1 h | edit a root or move funds | the runner marks the epoch `vetoed`, never re-posts the same root; a corrected run uses the next epoch number |
| Balance check before post | runner | post only when `balanceOf(distributor, asset) >= totals` for the epoch | post an unfunded root | run stops with alert `epoch_underfunded`; ops re-run `advanceRun` after fixing |

Every signed runner transaction is persisted before broadcast, so a crash resumes with the same bytes: no second
draw, swap or post (`run.test.ts: resume after crash at <step>`, 10 cases). The 0x fallback the spec names is not
built (it needs an API key; Rule zero is free APIs only).

## HyperCore delivery (todo 15): operated, not trustless

- Signer: the rewards account's own key (usdSend is user-signed; F29). The worker refuses to start the `hyper` job with
  `HL_ROUTE_ENABLED=true` and no loadable keystore; the password is dropped from the process env after start.
- Each `(epoch, account)` row is written with its nonce before the send; an unclear result is checked on the ledger
  (`userNonFundingLedgerUpdates`) before any retry, and a retry reuses the same nonce, so HyperCore refuses a double
  send. Three refused sends, a pending link change, a screening refusal, the activation budget, or 6 h without a
  readable float move the amount to the account's next Elysium USDC leaf (leaf status `fallback`).
- The refill path runs the vault draw (runner key, HypercoreUsdc route, `Draw` event) then a Relay deposit signed by
  the reserve bridge key, after a check of the quote (exact amount, recipient = rewards account, allowed targets, no
  value, fee at most 3%) and of the deposit it signs (BACKLOG 47): the one `depositErc20` call must name the bridge key
  as depositor, Elysium USDC, the exact amount and the quote's `protocol.v2.orderId`, and that order must pay exactly
  the rewards account on HyperCore with a minimum output within 3%, no output calls, refunds only to the bridge key or
  the rewards account. A drawn but unbridged amount stays on the reserve bridge key; it is never drawn twice.
- Relay trust (BACKLOG 47, audit r2-L1): Relay's free API has no endpoint that states a request's recipient before the
  deposit (`/intents/status/v3` answers only `waiting`; `/requests/v3` needs an API key and lists a request only once
  deposited), so the check binds the deposit call to the order in the quote instead of trusting `details.recipient`.
  What stays trusted is that Relay's solver settles the order behind that `orderId` as quoted; a compromised Relay
  could still mis-settle, bounded by one deposit (one epoch's HyperCore route total, or the user's own fund amount).
- Residual: a fallback after an unclear send relies on the ledger read; a send that lands after the 10 min ledger
  window would be paid twice (once on HyperCore, once as USDC credit), bounded by one leaf.

## Risk, geofences and status (todo 16): operated, off chain only

`app/src/modules/risk/`, `status/`, `notifier/`. Nothing here can pause or move anything on chain (a static test fails
the build if the risk module imports a key, a write call or a pause function). It can freeze an account in the database
and pause card orders; the contracts' own caps and pauses stay the real limits.

| Input or control | What it does | Stale or bad value | Who undoes it |
| --- | --- | --- | --- |
| OFAC SDN list (EVM digital currency addresses) plus `data/sanctions/exploit.json` | screens the account's own address and the USDC senders into it whose transfer block timestamp is within the last 24 h (indexed into `usdc_inflows`, reorg-safe; never a block count, Elysium blocks are about 0.106 s) at reload open, every HyperCore destination before a send, and every fund-route source; a hit blocks, writes `risk_events` `screening_hit` and freezes the account | refresh failure keeps the previous list and warns; older than 72 h alerts; an empty table loads the committed snapshot, and boot refuses if both are empty; the inflow senders unreadable (DB or RPC error): reload open fails closed with the retryable `screening_unavailable` (503, no freeze, `risk_events` `screening_unavailable`) until the read recovers (BACKLOG 49) | admin `unfreezeAccount`, no delay |
| Frozen account | no new reloads, no auto-reloads, no HyperCore sends (the reward falls back to a USDC credit) | n/a | admin `unfreezeAccount` |
| Frozen account exits | claims, refunds of open escrow orders and card freezes are never gated | n/a | n/a |
| Velocity mirror | refuses a reload before the UserOp is built when it would pass 250 USDC a UTC day for an account under 7 days old, or 5,000 USDC a day for everyone, and says how much is left | the on-chain caps stay the limit | n/a |
| Geofence (a), card ordering | refused for `CARD_BLOCKED_COUNTRIES` (default CU, IR, KP, SY, RU, BY; the program's own list is a spec gap) and while orders are paused. An unknown country (no database, a stale one, or an address it does not list) is refused when `CARD_GEO_FAIL_CLOSED` is on (the default in production) and otherwise allowed and logged (`geo_unknown`) | missing country: refused in production, allowed elsewhere | admin `resumeCardOrders` |
| Geofence (b), stock-token option | closed for US, GB, CH, SG and the sanctioned set, closed when the country is unknown, needs a signed residence statement, and is closed for everyone while `STOCK_ROUTE=off` | missing country: closed | n/a |
| BIN action | `switchProgram` moves new cards to the other card program, `pauseCardOrders` stops new cards (reloads to existing cards continue); both write `audit_log`, show on the status page and post to the team chat | n/a | admin `resumeCardOrders` |

- Geofence limits (F12): on the server the API sits behind Caddy on the same host and `api.get-hyvra.com` is DNS only
  (no Cloudflare proxy). The country is looked up in the app from the client address in a local copy of DB-IP's IP to
  Country Lite database (CC BY 4.0; `provision.sh` downloads one pinned month and checks its sha256; the app reads
  `GEOIP_DB_PATH`, default `/var/lib/hyvra-geoip/dbip-country-lite.mmdb`, with `mmdb-lib` pinned to an exact version,
  lookups cached). The client address is the last X-Forwarded-For hop and is believed only from a loopback peer (Caddy
  replaces any client-sent X-Forwarded-For and strips CF-Connecting-IP, True-Client-IP and CF-IPCountry); any other peer
  is used as is. When the database is missing, unreadable or built more than 75 days ago the geofence is off: `/health`
  says `geofence: "off"` with the reason, the deploy names it, and with `CARD_GEO_FAIL_CLOSED` on every card order is
  refused until a current database is installed (`provision.sh --geoip`). Cloudflare's `cf-ipcountry` header is still
  believed, but only from a peer inside Cloudflare's published ranges (snapshot in `risk/cloudflare.ts`) with
  `TRUST_PROXY` on; that peer never occurs in this layout. The check is IP based: a VPN, a proxy or a mobile roaming SIM
  defeats it, and an address says nothing about residence. It is a compliance signal, not identity proof. Reloads to
  existing cards are not geofenced.
- Ops alerts go to Telegram only (`api.telegram.org`, token shape checked, 20 messages a minute, same key once per 10 min).
- `status.public` shows the program, floats, the vault USDC, open escrow total, the day caps, the sponsor budget left and
  the last run. It reads at most six chain values every 15 s and keeps the last good value (with its time and a `stale`
  flag) when a read fails.

## Pay a user, statements, fund routes (todo 17): off chain checks, no privileged key

`app/src/modules/pay/`, `statements/`, `fund/`. No new key and no new contract: every money move is a UserOp the user
signs with their passkey (sponsored under purposes `number`, `pay`, `fund` within the todo 09 budget, unsponsored
fallback), or a HyperEVM transaction the user signs in their own wallet.

| Input or control | What it does | Stale or bad value | Who undoes it |
| --- | --- | --- | --- |
| NumberRegistry `accountOf` (todo 05) | pay resolves the recipient on chain when the op is built and transfers USDC to exactly that address; a number never changes owner (no transfer, no admin) | an unregistered number or one owned by a non-Hyvra address is refused | n/a |
| Number pick | 8 digits from a crypto source by rejection sampling (no modulo bias) in the registry's range 10,000,000 to 99,999,999; free in the index and on chain, held 300 s in Redis so two claims never pick the same one | taken between pick and build: `NUMBER_TAKEN_RETRY`, the next claim picks another | n/a |
| Relay quote, HyperEVM USDC in (chain-facts F33) | refused unless origin 999 and destination 99901, USDC on both, exact amount, recipient = the account, only `approve` on 999 USDC to and calls into `RELAY_IN_ALLOWED_TARGETS`, no native value, output within 3%; the one `depositErc20` names the account, 999 USDC, the exact amount and the quote's `orderId`, and that order pays only the account on Elysium with a minimum within 3% (BACKLOG 47) | older than 300 s: refused, the user re-quotes; Relay down: the route shows `relay_down` | automatic |
| Kyber price guard (swap HYPE or kHYPE in) | the todo 14 guard; minOut from the TWAP less 50 bps; the built calldata passes `assertBuildSafe` (router, `swap`, recipient = the account, tokenIn, amountIn, no fee, minReturn at or above ours); native HYPE must carry exactly `amountIn` as value | guard failing: that swap route shows `price_guard_<reason>`, the others stay | automatic |
| Frozen account (16) | pay and swap-in refused; receiving USDC (by address or bridge) still works | n/a | admin `unfreezeAccount` |
| Statement transfer indexer | USDC `Transfer` logs to or from Hyvra accounts up to head - `INDEXER_CONFIRMATIONS` (never reorged); a USDC arrival from outside Hyvra is `fund_in` and its sender is screened (16 `allowFundingSource`, a hit freezes) | RPC gap: the pass fails and retries from the same cursor | n/a |
| Statement CSV | RFC 4180 quoting; a cell starting with `= + - @`, tab or CR gets a leading `'` unless it is a plain signed decimal (an amount such as `-12.5`) | n/a | n/a |

## Launch-day token bot (todo 24): a privileged root job from a chat message

$HYVR comes from a launchpad, so its address exists only at launch. `app/scripts/token-ca/` turns one `/token 0x...`
from a team-group admin into the off-chain launch steps, once. Runbook 24 (owner steps) installs and enables it.

| Part | Runs as | Can | Cannot |
| --- | --- | --- | --- |
| Listener (`hyvra-token-listen.service`) | own system user, no home, `NoNewPrivileges`, `ProtectSystem=strict` | read the team group (getUpdates), read the chain (chain id, code, symbol, decimals, supply), write one spool file | read any secret but the bot token and chat id (`LoadCredential`, two lines), commit, push, restart anything |
| Pipeline (`hyvra-token-ca.service`, started by the path unit) | root | re-check the sender (admins read live), the chat, the address and every chain check; one signed commit, push, the public copy when the public repo exists, `HYVR_TOKEN_ADDRESS` in the API env, restart the API unit | broadcast, sign or send on chain, run phase 2 or the Safe batch (posted as commands), change the About box, run twice without a root `reset` |

- Only a current admin of the configured chat counts; DMs, other chats and bots are ignored silently. A tampered
  spool file is refused by the root re-check. One getUpdates consumer per bot token (the installer refuses a second).
- No bot token, chat id or server address is in the repository; the settings file holds no secret.
- Token address: not set yet (the token bot writes it here at launch).

## Accepted risks

| Risk | Why accepted | Mitigation |
| ---- | ------------ | ---------- |
| ReloadEscrow filler key stolen | The filler must be a hot key to fill reloads within 15 minutes | It can only fill Open orders early (money still goes to the fixed settlement address and fee splitter) and bind new cardRefs; it cannot redirect funds or block refunds. The guardian Safe pauses `open`; a new escrow is deployed (no setter by design) |
| Settlement key stolen (F27) | Auto-reload top-ups must pay a fresh izipay invoice within minutes, so the payer is a hot key on the API and worker hosts. At launch auto-reload is off and the key may be unset; card issue and manual top-ups are paid by the user's own account and never use it | It holds only the USDC fills have sent to the settlement address and not yet paid out; the escrow's other funds are out of its reach; payments go only to an invoice payAddress through a checked Relay quote; admins can stop new cards at once (`pauseCardOrders`) |
| ReloadEscrow filler key lost | No setter by design | Every Open order refunds to its opener after the 15-minute timeout; deploy a new escrow |
| Supplier credits a reload after its order refunded (late credit) | The supplier settles on its own clock; the escrow's 15 min deadline is final | The filler stops polling 120 s before the deadline and never fills late; a credit seen after a refund writes `risk_events` `float_loss` and alerts ops; the user is never clawed back. Loss bounded by one order (250 USDC) |
| Settlement USDC below the next order | The first reloads need settlement USDC before their own fills replenish it (runbook 11) | The filler skips (`PAYER_LOW`) and alerts; the order refunds in full |
| Relay quote short, invoice expired, or Relay refunds (BACKLOG 111) | Relay prices move; izipay invoices expire | The filler skips with the code (`QUOTE_SHORT`, `INVOICE_EXPIRED`, `RELAY_REFUNDED`); the order is never filled and refunds; refunded USDC returns to settlement. The status page shows in-flight Relay payments |
| Mock supplier in production | Launch default until the team confirms izipay (BACKLOG 7) | The filler never fills in production with `IZIPAY_MODE=mock` (logged at boot), so no user USDC moves to the float against a pretend card |
| Swap executor or reserve bridge key stolen (audit independent-1 L1) | Both are hot destinations of `RewardVault.draw`: swaps and bridging run off chain for the 2-day life, so there is no on-chain price guard on the swap | The loss is bounded by what the runner has drawn to that key and not yet spent: at most `maxDrawPerDay` (2,000 USDC) a UTC day across all routes, `maxBridgePerDay` (500 USDC) for the bridge. The runner draws only what the day's run needs, so the keys hold little between runs; the guardian Safe pauses `draw`. Destinations are immutable, so a leaked key means a new vault |
| RewardVault runner key stolen | The runner must be a hot key to post daily reward runs | It can draw at most `maxDrawPerDay` (2,000 USDC) per UTC day, and only to the three fixed destinations (distributor, swap executor, reserve bridge); it cannot choose a recipient. The guardian Safe pauses `draw` |
| Day caps are UTC calendar days, not rolling 24 h windows (audit quick-1 L-1) | A rolling window adds state and edge cases for a 2-day run | Up to 2x a day cap can move across 00:00 UTC: the PoC drew 4,000 USDC from the RewardVault within 2 s with a 2,000 USDC `maxDrawPerDay` (1 s before and 1 s after midnight). The same holds for `ReloadEscrow`'s `maxPerAccountDay` (250 USD, so 500 USD) and `maxGlobalDay`, and for `AutoReloadPolicy`'s per-account `dailyCap`. The guardian Safe pauses `draw` and `open` |
| Pay-a-user numbers are free and first-come (audit quick-1 L-5) | Numbers are a convenience handle, not an identity or an asset | `NumberRegistry.register` is open to anyone: one person can squat chosen numbers from many addresses, or front-run a user's `register` of a number seen in the mempool. Every number maps to exactly one account (invariant L2) and can never be taken from its holder; a payer should check the account a number resolves to before paying |
| PerksBucket burn slice may stay held, with no exit (todo 23 R5) | $HYVR arrives on launch day and may have no pool on Elysium; adding a setter or sweep to the bucket would reopen audited code (todo 23: no setter added) | The burn counter stays in the bucket, reported by `burnHeld()`; no function can send it anywhere but a burn target set once by the admin Safe. If no pool ever exists the slice is stranded. Bound: 5% of fees over the 2-day life, i.e. at most 5% x 1.5% x reload volume (5,000 USDC global day cap x 2 days x 1.5% x 5% = 7.50 USDC). Tested: `Phase2Wiring.t.sol::test_burn_noPool_held`, `test_burn_withPool`. The owner decides at phase 2: wire a burner only if a pool exists |
| Set-once wiring has no timelock and no undo (todo 23, PRIV-1) | Rule zero: a 2-day life, no timelocks; plans/03 asks for one Safe batch | The admin Safe batch (`setStakingTarget`, `setBurnTarget`) is the only post-deploy admin action; each target must have code, is set once and emits an event (`Phase2Wiring.t.sol::test_setTargets_*`). A wrong target cannot be corrected: the batch is checked against the phase-2 record before signing (runbook 23) |
| Withdrawals after shutdown depend on the site origin and on gas (todo 23b) | A passkey signs only on its own origin (WebAuthn rpId); the paymaster is an operated service | The withdraw page is served from the dashboard's origin; reload refunds and reward claims can be sent by any wallet from the explorer (`refund(id)`, `claim(...)` always pay the owner); leaves and proofs are exported to static files verified against the on-chain roots (`scripts/shutdown/export-leaves.ts`); sponsoring is kept 30 days after shutdown within the plan-03 cap, then the user needs HYPE for gas |
| USDC sent straight to the PerksBucket (outside `credit`) | Not part of the fee flow | It is not counted and stays in the bucket; `credit` can count it only when the splitter credits a real split, so it can never be counted twice |
| Native HYPE and kHYPE in the RewardVault (audit quick-1 L-3) | The distributor sweeps every asset's unclaimed leftovers (`sweepExpired`) and its surplus (`sweepSurplus`) to the vault, but `RewardVault` only moves USDC | Swept HYPE and kHYPE stay in the vault for good. They can only arrive after the 180-day claim window, which outlives the 2-day run, so the exposure is the leftover non-USDC rewards nobody claimed in 180 days |
| Account key taken over (passkey or session) and the HyperCore link changed | A link change must stay possible for users who move funds | The new address is only pending for 6 h and never receives rewards while pending, also when the attacker unlinks first and links again (`test_TakeoverRedirectWaitsDelay`, `test_M1_UnlinkThenLinkWaitsDelay`); the user unlinks at once. The app holds earmarked USDC during the delay (todo 15) |
| Blacklisted USDC holder (if the token is ever upgraded to add a blacklist) | The token's beacon owner, not this project, controls the token | A blocked account's refund reverts only for that order; it stays Open and can be refunded by anyone once the block is lifted. No other order, fill or open is affected (`test_BlacklistedAccountOnlyBlocksItself`) |
| Auto-reload session key stolen from the keeper | The keeper must sign reloads without the user present | It can only open reloads on the user's own card, from `minReload` up to the per-reload amount and within the user's daily cap, until expiry (<= 90 days); the money goes to the user's card or is refunded to the user. It cannot spend the account's native HYPE as gas: every op must be sponsored by the paymaster fixed at install, and the paymaster's spend is capped by the backend (`test_ind1M2_SessionKeyCannotDrainHypeAsGas`). The user uninstalls with the passkey (instant); the escrow guardian can pause `open` for everyone |
| Auto-reload spend counts at validation | ERC-4337 validation state is kept even if execution reverts (for example the escrow is paused) | Conservative: a failed reload still counts against that day's cap, never the other way round |
| RewardDistributor: a stolen publisher (runner) key can post a wrong root that pays itself | The runner must post daily without a human; a key on a hot service is needed | Each post is bounded by the fixed per-asset cap (2,000 USD a run) and by funds already in the distributor net of what earlier epochs owe; the guardian Safe vetoes inside the window; the runner re-posts under the next epoch number. Epochs are consecutive (`lastEpoch + 1` only), so a stolen key cannot jump to the largest epoch and block later runs (`test_L2_EpochJumpReverts`) |
| RewardDistributor: the veto window is 1 h, not the spec's 24 h | Rule zero: the run lasts 2 days with a reward run every 24 h, so a 24 h window would leave a single claimable run | The guardian watches each post (alert from the runner) and can veto for the full hour; the window is a constructor argument in [60 s, 1 day] |
| RewardDistributor: the asset allowlist and caps cannot change | Rule zero: no 48 h timelock in a 2-day life | A change means a new deployment; nothing can add an asset that would let a root drain another |
| RewardDistributor: a claim account that rejects native HYPE or is blocked by a token cannot receive that leaf | Claims are never gated and the contract has no owner who could redirect a leaf | Only that leaf fails; other claims proceed; the unclaimed amount moves to the RewardVault after the 180-day claim window |
| HyvrBurner `minHyvrOut` is computed by the keeper, not on chain | "At most 2% impact" cannot be measured on chain without a pool oracle for a token that does not exist yet | The keeper derives `minHyvrOut` from a Kyber quote with at most 2% impact; the contract enforces `minHyvrOut > 0`, `usdcIn <= maxPerCall` and the HYVR actually received. A loose or stolen keeper costs at most `maxPerCall` per call, and only of the burn USDC the admin Safe already forwarded to the burner; stop by the Safe no longer calling `PerksBucket.forwardBurn`, which is admin only, so the keeper cannot forward the slice itself (`test_L7_StrangerCannotForwardBurn`) |
| Fee-on-transfer launchpad token | The launchpad sets the token's rules | `stake` credits the balance delta actually received; `completeUnstake` pays the recorded amount, so a token that taxes outbound transfers makes the user receive less (the token's rule). The burner measures HYVR received the same way |
| HYVRStaking unstake delay is 1 h, not the usual 7 days | A 7-day delay would trap tokens past the 2-day life | The constructor refuses a delay above 7 days (`BadConfig`, `test_I4_UnstakeDelayBounded`). Tiers in the reward engine use the minimum active stake over the epoch from staking events, so a short delay cannot be used to game a snapshot |
| HYVR donated to HYVRStaking stays there | No sweep function by design (no owner) | Donations only raise the balance above `totalActive + totalPending`; they can never be counted as anyone's stake |
| RewardDistributor: funds no epoch reserves (a swap output never posted, donations) | `sweepSurplus` must not let anyone send a run's funding back to the vault between the runner's draw and its post, which would waste that day's draw cap | Anyone may call `sweepSurplus(asset)` once no epoch has been posted for a full claim window (from deployment before the first post); it moves exactly `balance - reserved` to the RewardVault, so what epochs still owe never moves (`test_L4_SweepSurplusMovesOnlyUnreserved`, invariant R-6) |
| Geofence and screening are best effort (todo 16) | IP country is bypassable and the SDN list covers only listed addresses; the spec asks for both and no stronger check exists on a card app with passkey accounts | Fail-safe where it matters (unknown country closes the stock option; a frozen account cannot reload or receive a HyperCore send); the on-chain caps bound any single account; admins can freeze at once |
| Screening index gap (todo 16, BACKLOG 42) | The 24 h USDC-sender screen reads `usdc_inflows`, which the indexer fills from USDC Transfer logs into accounts known at the start of each pass; a transfer into an address before its account row exists is not indexed | The account's own address is still screened and the on-chain caps still apply; accounts are created at sign-up, before they can be funded through the app. A read failure is no longer an accepted gap: reload open fails closed (BACKLOG 49, see Screening) |
| Global day cap griefing by sybils (20b finding 3, S-1; BACKLOG 56) | Changing ReloadEscrow would reopen the audited code; the 5,000 USDC global day cap is the escrow's last line, not a fairness rule | Off chain, the sponsor pays for no reload open from an account that already has an open order, or whose order was refunded in the last `SPONSOR_RELOAD_REFUND_COOLDOWN_MIN` minutes (default 60), and the auto-reload keeper follows the same rule. A sybil that pays its own gas in HYPE can still fill the cap, but each sybil account needs its own card bound by the filler, and card issue goes through the risk gate (velocity, new-account limits, screening, todo 16). The cap frees as soon as an order refunds (anyone can refund after the 15-minute deadline), and the team can pause opens (`pause` stops `open` only; fills and refunds continue) while it freezes the accounts involved |
| A screening hit freezes the account until an admin reviews it (todo 16) | A false positive costs one user a manual unfreeze; a miss costs a compliance breach | Admin `unfreezeAccount` is immediate; exits (claims, refunds) are never gated |
| A payer sees whether a number belongs to a Hyvra account (todo 17) | Pay-a-user by number needs a lookup | Masked address only; 20 lookups/min per account and 60/min per IP /64 against enumeration of the 90 million number space |

## Audit history

No external audit. Internal AI-run grades so far (a pre-audit signal, not a substitute for a human audit); the reports
are kept in the private project docs:

| Date | Report | Kind | Security grade | Notes |
| ---- | ------ | ---- | -------------- | ----- |
| 2026-12-07 | `audit-grade-2026-12-07-quick-1.md` | quick | 8.6 / 10 | findings fixed or accepted before rescore-1 |
| 2026-12-08 | `audit-grade-2026-12-08-rescore-1.md` | rescore of the fixes | 9.5 / 10 | no open Medium |
| 2026-12-08 | `audit-grade-2026-12-08-independent-1.md` | independent full grade | 8.9 / 10 | capped by two Mediums (ind1-M1 sponsor self-submit, ind1-M2 session-key gas drain), both fixed after it with regression tests; Lows L1, L2, L4 fixed |
