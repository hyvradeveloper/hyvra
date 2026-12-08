# Hyvra

A reloadable virtual card with a USDC balance on Elysium. Reloads go through an on-chain escrow that either fills
or refunds; cashback is paid in HYPE, kHYPE or USDC. This repository holds the contracts and the backend.

## Layout

```
contracts/   Foundry project: src/ (contracts), test/, script/ci/ (repo checks), lib/ (vendored libraries)
app/         Backend (Bun, Hono): src/ (bin/, lib/, db/, shared/, modules/<name>/), test/, drizzle/ (migrations),
             deployments/ (one record per chain, <chain>.json, written by the deploy scripts)
.github/     CI workflow, scripts and scanner configuration
.githooks/   Pre-commit guard and commit-message check
```

## Requirements

- Bun 1.4.5, Node 26.14.0, Python 3.12 or newer (repo checks)
- Foundry 1.8.4 (solc 0.8.28, evm cancun)
- Postgres 16 and Redis 7 or newer for the tests and the API
- gitleaks 8.30.1, semgrep and slither 0.11.6 for the scanner jobs

### Configuration

Environment names are in `app/.env.example`; every value is read in `app/src/config.ts` and nowhere else.
`CHAIN_ID` accepts 99901 (Elysium), 99801 (Elysium testnet) and 31337 (local fork); any other id stops the boot.
`HYPEREVM_CHAIN_ID` accepts 999, 998 and 31337.

```bash
cd app && bun install --frozen-lockfile
createdb hyvra_dev
CHAIN_ID=99901 DATABASE_URL=postgres://localhost/hyvra_dev bun run src/bin/server.ts
```

## API

`GET /health` answers `{ ok, version, chainId, db, redis, chain }`. The same answer is served on `/v1/health`.
More routes arrive with the product modules.

## Checks

```bash
.github/scripts/ci-local.sh                 # every job: hygiene, contracts, app, guard, semgrep, gitleaks, slither
.github/scripts/ci-local.sh --only app,guard
(cd contracts && forge test)
(cd app && bun run test && bunx tsc --noEmit -p .)
```

`.github/workflows/ci.yml` runs the same jobs on the public copy of this repository.

## Deployment

Not deployed yet.
