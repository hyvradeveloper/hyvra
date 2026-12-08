# Hyvra

A reloadable virtual card with a USDC balance on Elysium. Reloads go through an on-chain escrow that either fills
or refunds; cashback is paid in HYPE, kHYPE or USDC. This repository holds the contracts and the backend.

**Token address:** not set yet. The team sends it with /token on launch day and the token bot (`app/scripts/token-ca/`) writes it here.

## Layout

```
contracts/   Foundry project: src/ (contracts), test/, script/ci/ (repo checks), lib/ (vendored libraries)
app/         Backend (Bun, Hono): src/ (bin/, lib/, db/, shared/, modules/<name>/), test/, drizzle/ (migrations),
             deployments/ (one record per chain, <chain>.json, written by the deploy scripts)
             scripts/token-ca/ (launch-day $HYVR address bot: /token listener, root pipeline, systemd units)
.github/     CI workflow, scripts and scanner configuration
scripts/     Thin entry points: fork/ (local Elysium fork up, down, reset, exercise) and shutdown/ (final run, exports)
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

### How the contracts are deployed

Two phases from `contracts/` (owner steps: the deploy runbook): `script/owner/deploy.sh --phase 1` deploys the eight
contracts that need no $HYVR; `--phase 2` (with `HYVR_TOKEN`) deploys HYVRStaking and HyvrBurner the hour the token
exists; `script/owner/make-wiring-batch.sh` writes the one set-once Safe batch. Each run writes
`app/deployments/<chainId>.json`; `app/scripts/verify-deploy.ts` checks the chain against it, and
`app/scripts/gen-deployment-copies.ts` regenerates every copy (this section and `app/src/shared/contracts/deployment.ts`).
