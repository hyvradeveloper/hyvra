# Hyvra

Smart contracts, backend services and the site for Hyvra: a reloadable virtual card with a USDC balance on Elysium
(chain ID `99901`).

**Token address:** not set yet. The team sends it with /token on launch day and the token bot (`app/scripts/token-ca/`) writes it here.

The card issue and manual top-ups are paid by the user's own account through Relay, in one passkey-signed operation;
the team's wallets pay neither. Auto-reloads (off at launch) go through an on-chain escrow that either fills or refunds
before a fixed deadline. Reload fees are split
80/10/5/5 between the reward vault, the treasury, staking perks and a burn. Cashback is paid from the reward vault in
HYPE, kHYPE or USDC, through an owner-less Merkle distributor on Elysium or to a linked HyperCore address.

## Layout

```
contracts/   Solidity contracts (Foundry): src/, test/, script/ (deploy scripts, repo checks), lib/ (vendored)
app/         Bun services (Hono, tRPC, BullMQ): src/ (bin/, modules/, lib/, db/, shared/, api/), test/,
             drizzle/ (migrations), deployments/ (one record per chain), scripts/ (deploy checks, token bot)
web/         Frontend (Next.js): the site, account dashboard and status page
scripts/     Entry points for the local Elysium fork, the testnet run and the shutdown run
.github/     CI workflow, scripts and scanner configuration
.githooks/   Pre-commit guard and commit-message check
```

### Contracts (`contracts/src`)

| Contract | What it does |
| --- | --- |
| `ReloadEscrow` | Holds a card reload until the filler key fills it (amount to settlement, fee to the FeeSplitter) before the deadline, or anyone refunds it to the opener at or after the deadline |
| `FeeSplitter` | Splits its whole USDC balance 80/10/5/5: reward vault, treasury, and two 5% slices to the PerksBucket |
| `RewardVault` | Holds the USDC reward pool; only the runner key draws, each route has a fixed destination and a daily cap, every draw emits `Draw` |
| `RewardDistributor` | Owner-less, pause-less multi-asset Merkle payout per epoch, with a guardian veto window and a claim window |
| `PerksBucket` | Holds the staking-perks and burn slices until their phase-2 targets are set once |
| `HYVRStaking` | Per-account $HYVR staking; answers `tierOf(account)` 0 to 3 from active stake and forwards USDC perks to the RewardVault (phase 2) |
| `HyvrBurner` | Buys $HYVR with held USDC through a fixed router within per-call limits and sends it to the dead address (phase 2) |
| `HyperAddressRegistry` | Links an account to the HyperCore address that receives its USDC rewards, with EIP-712 consent and a delay on every later change |
| `NumberRegistry` | Owner-less map between accounts and permanent 8-digit pay-a-user numbers |
| `AutoReloadPolicy` | Kernel v3.3 policy module that limits the auto-reload session key to one escrow call within per-reload and daily caps, sponsored by a fixed paymaster |

No contract is upgradeable: there are no proxies and every role, limit and destination is fixed at deploy or set once.
Libraries are vendored without git metadata; versions and commits are in `contracts/lib/VERSIONS.md` (solc 0.8.28, evm cancun).

## Deployment

Not deployed yet.

### Services (`app/src`)

| Service | Entry | What it does |
| --- | --- | --- |
| API | `bin/server.ts` | HTTP API (Hono): health, card supplier webhooks, epoch files, statements and the tRPC procedures under `/trpc` |
| Worker | `bin/worker.ts` | BullMQ jobs: `money` (fills, refunds), `accounts`, `indexer`, `cards`, `autoreload`, `runner`, `hyper`, `risk`, `statements`; `WORKER_JOBS` picks a subset |
| Migrate | `migrate.ts` | Applies the Drizzle migrations in `app/drizzle` |

Each product area lives in `modules/<name>/` (router, jobs, service). Other folders: `lib/` (config-backed clients:
RPC pool, Redis, queues, keeper, logger), `db/` (schema and client), `shared/` (chain ids, money, Merkle, EIP-712,
contract ABIs and deployment copy), `api/` (tRPC root and context).

## Requirements

- [Bun](https://bun.sh) 1.4.5
- [Foundry](https://getfoundry.sh) 1.8.4 (solc version is set in `foundry.toml`)
- Node 26.14.0 for `web/`, Python 3.12 or newer for the repo checks
- Postgres 16 and Redis 7 or newer
- gitleaks 8.30.1, semgrep and slither 0.11.6 for the scanner jobs

## Contracts

```sh
cd contracts
forge build
forge test
```

## Services

```sh
cd app
bun install --frozen-lockfile
createdb hyvra_dev
bun run migrate
bun src/bin/worker.ts
bun src/bin/server.ts
```

### Configuration

All config comes from environment variables and is checked at startup (`app/src/config.ts`, the only file that reads
the environment). `app/.env.example` lists every variable; the main ones:

| Variable | Default | Notes |
| --- | --- | --- |
| `DATABASE_URL` | `postgres://localhost/hyvra_dev` | Postgres connection |
| `REDIS_URL` | `redis://127.0.0.1:6379` | Queues, rate limits, caches |
| `PORT` | `8080` | API port |
| `CHAIN_ID` | `99901` | 99901 (Elysium), 99801 (Elysium testnet) or 31337 (local fork); any other id stops the boot |
| `HYPEREVM_CHAIN_ID` | `999` | 999, 998, 31337 or 31338 |
| `RPC_URLS` | empty | Ordered RPC endpoints; empty uses `PUBLIC_RPC_URL` |
| `PUBLIC_RPC_URL` | `https://rpc.elysium.kinetiq.xyz` | Fallback RPC |
| `CORS_ORIGINS` | `http://localhost:7000,http://localhost:3000` | Browser origins for CORS and tRPC mutations; production must set it |
| `WORKER_JOBS` | empty | Worker jobs to run; empty runs every job, an unknown name refuses to start |
| `RELOAD_ESCROW_ADDRESS`, `REWARD_VAULT_ADDRESS`, ... | empty | Deployed contract addresses; an empty one is not indexed |
| `DEPLOY_BLOCK` | `0` | First block to index |
| `IZIPAY_MODE` | `mock` | Card supplier: in-process `mock` or `live` |
| `REWARD_BASE_RATE_BPS` | `100` | Base cashback (1.0% of eligible spend) |
| `REWARD_MAX_PER_RUN_MICROS` | `2000000000` | Most USDC one daily reward run pays |
| `REWARD_RUN_ENABLED` | `false` | Turns the daily reward run on |
| `AUTORELOAD_ENABLED` | `false` | Auto-reload (escrow keeper, settlement float). Off at launch: its routes refuse and `SETTLEMENT_PRIVATE_KEY` may stay empty; on, live mode needs that key |
| `KEEPER_PRIVATE_KEY`, `FILLER_PRIVATE_KEY`, `RUNNER_PRIVATE_KEY`, ... | empty | Hot keys, set only on the server |

Production checks run at boot (for example `COOKIE_SECURE`, https-only provider URLs, no fork chain ids).
Never commit `.env` files or keys; they are ignored by `.gitignore`.

### Deployment file

The deploy scripts (`contracts/script/DeployPhase1.s.sol`, `DeployPhase2.s.sol`) write `app/deployments/<chainId>.json`.
`app/scripts/verify-deploy.ts` checks the chain against it, and `app/scripts/gen-deployment-copies.ts` regenerates the
Deployment section above and `app/src/shared/contracts/deployment.ts` from it; CI checks they agree.

## API

| Route | |
| --- | --- |
| `GET /health`, `GET /v1/health` | `{ ok, version, chainId, db, redis, chain }` |
| `POST /v1/webhooks/izipay` | Card supplier webhook (signed) |
| `GET /v1/epochs/:epoch/leaves.json` | A published reward epoch's leaves, for building claims |
| `GET /statements.csv` | The signed-in account's statement |
| `/trpc/*` | tRPC procedures: `auth`, `account`, `card`, `reload`, `autoreload`, `rewards`, `epochs`, `hyper`, `status`, `notifications`, `pay`, `statements`, `fund`, and admin-only `runner` and `admin` |

## Frontend (`web/`)

Next.js site with three pages: `/` (landing), `/dashboard` (account workspace) and `/status` (public status), plus
`/perspective`. It talks to the API over tRPC.

```sh
cd web
bun install --frozen-lockfile
bun run dev
bun run lint && bun run typecheck && bun run test && bun run build
```

## Checks

```sh
cd app
bun run typecheck
bun run lint
bun run test
```

`.github/scripts/ci-local.sh` runs every CI job locally (hygiene, contracts, app, web, guard, semgrep, gitleaks,
slither); `.github/workflows/ci.yml` runs the same jobs on this repository.

## License

[MIT](LICENSE)
