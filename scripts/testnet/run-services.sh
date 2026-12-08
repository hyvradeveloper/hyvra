#!/bin/bash
# Todo 22: alto (bundler), API, worker and the gas-floor alert on this Mac against Elysium testnet 99801.
#   /bin/bash scripts/testnet/run-services.sh            start everything (keystore password at a hidden prompt)
#   /bin/bash scripts/testnet/run-services.sh --stop     stop what this script started, by PID
#   /bin/bash scripts/testnet/run-services.sh --only gas-floor [--once]   the gas-floor check alone (no keys)
# Settings: ~/.hyvra/testnet.env (from testnet.env.example; ports = fork ports + 100). Addresses come from the
# deployment record. Bot keys are decrypted from the hyvra-testnet-* keystores into the children's environment only:
# never printed, never written to the repo. Alto's key sits in a chmod-600 config under ~/.hyvra/testnet-run, removed
# by --stop. The gas-floor check starts first, from hour 1. Refuses any chain but 99801. bash 3.2.
set -euo pipefail
. "$(cd "$(dirname "$0")" && pwd)/lib.sh"
RUN="$TN_STATE/testnet-run"
PIDS="$RUN/pids"
ONLY=""
ONCE=""
STOP=0
while [ $# -gt 0 ]; do
  case "$1" in
    --only) ONLY="${2:-}"; shift 2 ;;
    --once) ONCE="--once"; shift ;;
    --stop) STOP=1; shift ;;
    *) die "unknown argument $1" ;;
  esac
done

if [ "$STOP" = "1" ]; then
  [ -f "$PIDS" ] || { say "nothing to stop"; exit 0; }
  while read -r name pid; do
    if kill -0 "$pid" 2>/dev/null; then kill "$pid" && say "stopped $name (pid $pid)"; fi
  done < "$PIDS"
  rm -f "$PIDS" "$RUN/alto.json"
  exit 0
fi

tn_check_chain
stage 1 "chain $TN_CHAIN at $TN_RPC (fork: $TN_FORK)"
mkdir -p "$RUN/logs"
chmod 700 "$TN_STATE" "$RUN"
[ ! -f "$TN_STATE/testnet.env" ] || . "$TN_STATE/testnet.env"
: "${TN_API_PORT:=18180}" "${TN_BUNDLER_PORT:=18530}" "${TN_DB:=hyvra_testnet}" "${TN_REDIS_DB:=11}"
: "${TN_WEB_ORIGIN:=http://localhost:18400}" "${OPS_ALERT_CMD:=}"
export OPS_ALERT_CMD

if [ "$ONLY" = "gas-floor" ]; then
  stage 2 "gas-floor check (6 h of burn per bot)"
  exec /bin/bash "$TN_HERE/gas-floor.sh" $ONCE
fi
[ -z "$ONLY" ] || die "--only takes gas-floor"

start_bg() { # name, then the command
  name="$1"; shift
  nohup "$@" > "$RUN/logs/$name.log" 2>&1 &
  echo "$name $!" >> "$PIDS"
  say "started $name (pid $!, log $RUN/logs/$name.log)"
}

# ---- stage 2: gas floor from hour 1 ----
start_bg gas-floor /bin/bash "$TN_HERE/gas-floor.sh" --every 300
stage 2 "gas-floor alert running (every 5 min)"

# ---- stage 3: addresses from the record ----
RECORD="$(tn_record)"
[ -f "$RECORD" ] || die "no deployment record $RECORD (run deploy.sh first)"
a() { json_get "$RECORD" "phase1.$1"; }
ENVF="$RUN/app.env"
{
  say "CHAIN_ID=$TN_CHAIN"
  say "ELYSIUM_CHAIN_ID=$TN_CHAIN"
  say "RPC_URLS=$TN_RPC"
  say "PUBLIC_RPC_URL=$TN_RPC"
  say "DATABASE_URL=postgres://localhost/$TN_DB"
  say "REDIS_URL=redis://127.0.0.1:6379/$TN_REDIS_DB"
  say "BUNDLER_MODE=alto"
  say "ALTO_URL=http://127.0.0.1:$TN_BUNDLER_PORT"
  say "WEBAUTHN_ORIGINS=$TN_WEB_ORIGIN"
  say "IZIPAY_MODE=mock"
  say "DEPLOY_BLOCK=$(json_get "$RECORD" deployBlock)"
  say "RELOAD_ESCROW_ADDRESS=$(a addresses.reloadEscrow)"
  say "REWARD_DISTRIBUTOR_ADDRESS=$(a addresses.rewardDistributor)"
  say "REWARD_VAULT_ADDRESS=$(a addresses.rewardVault)"
  say "FEE_SPLITTER_ADDRESS=$(a addresses.feeSplitter)"
  say "HYPER_REGISTRY_ADDRESS=$(a addresses.hyperAddressRegistry)"
  say "NUMBER_REGISTRY_ADDRESS=$(a addresses.numberRegistry)"
  say "AUTORELOAD_POLICY_ADDRESS=$(a addresses.autoReloadPolicy)"
  say "USDC_ADDRESS=$(a args.usdc)"
  say "KHYPE_ADDRESS=$(a args.khype)"
} > "$ENVF"
stage 3 "app env (addresses only) $ENVF"

# ---- stage 4: keys (hidden prompt; children only) ----
tn_password_file "Password for the $TN_PREFIX* keystores (hidden): "
# the password reaches cast through its env var for that one call (never an argument, so never in ps)
key() { CAST_UNSAFE_PASSWORD="$(cat "$TN_PWD_FILE")" "$CAST" wallet decrypt-keystore "$TN_PREFIX$1" --keystore-dir "$TN_KEYSTORES" 2>/dev/null \
  | sed -n 's/.*\(0x[0-9a-fA-F]\{64\}\).*/\1/p' | head -n 1; }
FILLER_PRIVATE_KEY="$(key filler)"; RUNNER_PRIVATE_KEY="$(key poster)"; SWAP_EXECUTOR_PRIVATE_KEY="$(key runner)"
KEEPER_PRIVATE_KEY="$(key keeper)"; RESERVE_BRIDGE_PRIVATE_KEY="$KEEPER_PRIVATE_KEY"
BUNDLER_KEY="$(key bundler)"
[ -n "$FILLER_PRIVATE_KEY" ] && [ -n "$BUNDLER_KEY" ] || die "could not open the keystores with that password"
rm -f "$TN_PWD_FILE"
stage 4 "keys loaded for filler, poster, runner, keeper, bundler (not shown)"

# ---- stage 5: alto, API, worker ----
( umask 077; "$PY" -c 'import json,sys; print(json.dumps({"rpc-url": sys.argv[1], "entrypoints": "0x0000000071727De22E5E9d8BAf0edAc6f37da032",
  "executor-private-keys": sys.argv[2], "utility-private-key": sys.argv[2], "port": int(sys.argv[3]), "safe-mode": False}))' \
  "$TN_RPC" "$BUNDLER_KEY" "$TN_BUNDLER_PORT" > "$RUN/alto.json" )
BUNDLER_KEY=""
start_bg alto "$TN_REPO/app/node_modules/.bin/alto" --config "$RUN/alto.json"
cd "$TN_REPO/app"
export FILLER_PRIVATE_KEY RUNNER_PRIVATE_KEY SWAP_EXECUTOR_PRIVATE_KEY KEEPER_PRIVATE_KEY RESERVE_BRIDGE_PRIVATE_KEY
"$BUN" --env-file="$ENVF" run src/migrate.ts > "$RUN/logs/migrate.log" 2>&1 || die "migrate failed (log $RUN/logs/migrate.log)"
start_bg api env ROLE=api PORT="$TN_API_PORT" "$BUN" --env-file="$ENVF" run src/bin/server.ts
start_bg worker env ROLE=worker "$BUN" --env-file="$ENVF" run src/bin/worker.ts
FILLER_PRIVATE_KEY=""; RUNNER_PRIVATE_KEY=""; SWAP_EXECUTOR_PRIVATE_KEY=""; KEEPER_PRIVATE_KEY=""; RESERVE_BRIDGE_PRIVATE_KEY=""
stage 5 "alto :$TN_BUNDLER_PORT, API :$TN_API_PORT, worker started. Stop: /bin/bash scripts/testnet/run-services.sh --stop"
