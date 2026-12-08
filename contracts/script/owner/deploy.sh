#!/bin/bash
# Owner wrapper for the Hyvra deploy (runbook docs/runbooks/deploy-phase1-phase2.md). bash 3.2.
#
#   /bin/bash script/owner/deploy.sh --phase 1|2 --chain 99901|99801|31337 --account <keystore name>
#             [--rpc <url>] [--fork-url http://127.0.0.1:<port>] [--anvil-key-for-tests]
#
# Phase 2 also needs env HYVR_TOKEN (the CA from /token). Roles (addresses only) come from
# contracts/config/roles-<chain>.env; local forks and 31337 fall back to roles-31337.env (anvil accounts).
# The password is typed at forge's hidden keystore prompt: never an argument or an env var.
#
# Guards, all checked before anything touches the network:
#   - --fork-url (or env FORK=1) only with an RPC of http://127.0.0.1:<port>; nothing is armed on a fork. The
#     script (DeployGuard) also refuses FORK=1 unless the RPC answers anvil_nodeInfo.
#   - --anvil-key-for-tests (anvil account 0, signed by anvil itself) only with a 127.0.0.1 RPC.
#   - 99801 needs ALLOW_BROADCAST=1. 99901 needs ALLOW_BROADCAST=1, ALLOW_MAINNET=1, the flag file
#     $HOME/.hyvra/ARMED and the chain id typed at a prompt. The flag file is deleted when the run ends, success or not.
#   - GUARDIAN and ADMIN must be Safes (threshold >= 2, distinct owners, no deployer or hot role among them); the
#     script checks it. ALLOW_EOA_ROLES=1 skips that on anvil, local forks and the testnet only, never on mainnet.
# Then one line per stage: chain id, roles, code at every config address, record, gas vs balance, deploy, record.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=lib.sh
. "$HERE/lib.sh"
CONTRACTS="$(cd "$HERE/../.." && pwd)"
REPO="$(cd "$CONTRACTS/.." && pwd)"

PHASE=""
CHAIN=""
RPC=""
ACCOUNT=""
ANVIL_KEY=0
FORK="${FORK:-}"
while [ $# -gt 0 ]; do
  case "$1" in
    --phase) PHASE="${2:-}"; shift 2 ;;
    --chain) CHAIN="${2:-}"; shift 2 ;;
    --rpc) RPC="${2:-}"; shift 2 ;;
    --fork-url) RPC="${2:-}"; FORK=1; shift 2 ;;
    --account) ACCOUNT="${2:-}"; shift 2 ;;
    --anvil-key-for-tests) ANVIL_KEY=1; shift ;;
    -h|--help) sed -n '2,16p' "$0"; exit 0 ;;
    *) die "unknown argument $1" ;;
  esac
done

case "$PHASE" in 1|2) ;; *) die "--phase must be 1 or 2" ;; esac
case "$CHAIN" in 99901|99801|31337) ;; *) die "--chain must be 99901, 99801 or 31337" ;; esac
[ -n "$RPC" ] || RPC="$(default_rpc "$CHAIN")"
[ "$FORK" = "1" ] || FORK=""

# ---- guards (no network before this block passes) ----
if [ "$FORK" = "1" ]; then
  is_local_rpc "$RPC" || die "FORK=1 needs an RPC of http://127.0.0.1:<port>, got $RPC"
fi
if [ "$ANVIL_KEY" = "1" ]; then
  is_local_rpc "$RPC" || die "--anvil-key-for-tests needs an RPC of http://127.0.0.1:<port>"
fi
if [ "$CHAIN" = "31337" ]; then
  is_local_rpc "$RPC" || die "chain 31337 is local anvil only"
fi
LIVE=0
if [ "$FORK" != "1" ] && [ "$CHAIN" != "31337" ]; then LIVE=1; fi
if [ "$LIVE" = "1" ] && [ "$CHAIN" = "99901" ]; then
  trap 'rm -f "$HOME/.hyvra/ARMED"' EXIT
fi
if [ "$LIVE" = "1" ]; then
  [ "${ALLOW_BROADCAST:-}" = "1" ] || die "set ALLOW_BROADCAST=1 to deploy to chain $CHAIN"
  if [ "$CHAIN" = "99901" ]; then
    [ "${ALLOW_MAINNET:-}" = "1" ] || die "set ALLOW_MAINNET=1 to deploy to mainnet"
    [ -f "$HOME/.hyvra/ARMED" ] || die "mainnet is not armed (runbook: touch ~/.hyvra/ARMED)"
    [ "${ALLOW_EOA_ROLES:-}" != "1" ] || die "ALLOW_EOA_ROLES=1 is for anvil and the testnet; mainnet GUARDIAN and ADMIN must be Safes"
  fi
  [ "$ANVIL_KEY" = "0" ] || die "--anvil-key-for-tests is for local forks only"
  [ -n "$ACCOUNT" ] || die "--account <keystore name> is required"
  if [ "$CHAIN" = "99901" ]; then
    printf 'Deploying phase %s to MAINNET. Type the chain id to continue: ' "$PHASE"
    read -r typed
    [ "$typed" = "$CHAIN" ] || die "typed '$typed', expected $CHAIN"
  fi
else
  [ "$ANVIL_KEY" = "1" ] || [ -n "$ACCOUNT" ] || die "--account <keystore name> or --anvil-key-for-tests is required"
fi
export FORK

# ---- stage 1: chain id ----
live_chain="$("$CAST" chain-id --rpc-url "$RPC")" || die "RPC $RPC did not answer"
[ "$live_chain" = "$CHAIN" ] || die "RPC chain id is $live_chain, expected $CHAIN"
stage 1 "chain $CHAIN at $RPC (fork: ${FORK:-0})"

# ---- stage 2: roles ----
ROLES="$CONTRACTS/config/roles-$CHAIN.env"
if [ ! -f "$ROLES" ] && { [ "$FORK" = "1" ] || [ "$CHAIN" = "31337" ]; }; then
  ROLES="$CONTRACTS/config/roles-31337.env"
fi
if [ "$PHASE" = "1" ]; then
  load_roles "$ROLES" DEPLOYER FILLER RUNNER SWAP_EXECUTOR RESERVE_BRIDGE GUARDIAN TREASURY SETTLEMENT ADMIN
else
  load_roles "$ROLES" DEPLOYER BURN_KEEPER
  is_address "${HYVR_TOKEN:-}" || die "set HYVR_TOKEN to the CA from /token"
  export HYVR_TOKEN
fi
if [ "$ANVIL_KEY" = "1" ]; then DEPLOYER="$ANVIL_DEPLOYER"; fi
stage 2 "roles from $(basename "$ROLES"), deployer $DEPLOYER"

# ---- stage 3: code at every config address (and the token in phase 2) ----
CONFIG="$CONTRACTS/config/$CHAIN.json"
[ -f "$CONFIG" ] || die "config $CONFIG is missing"
checked=0
for addr in $("$PY" -c 'import json,sys; print(" ".join(json.load(open(sys.argv[1])).get("external", {}).values()))' "$CONFIG"); do
  code="$("$CAST" code "$addr" --rpc-url "$RPC")"
  [ "$code" != "0x" ] || die "no code at config address $addr"
  checked=$((checked + 1))
done
if [ "$PHASE" = "2" ]; then
  # Todo 23 R7: the CA's name, symbol, decimals and code size are read first and must equal what the owner typed
  # (env HYVR_NAME, HYVR_SYMBOL, HYVR_DECIMALS, optional HYVR_CODESIZE, or asked at a prompt). Any mismatch stops.
  csize="$("$CAST" codesize "$HYVR_TOKEN" --rpc-url "$RPC")" || die "could not read code size of HYVR_TOKEN"
  [ "$csize" -gt 0 ] 2>/dev/null || die "no code at HYVR_TOKEN $HYVR_TOKEN"
  name="$("$CAST" call "$HYVR_TOKEN" 'name()(string)' --rpc-url "$RPC")" || die "HYVR_TOKEN has no name()"
  sym="$("$CAST" call "$HYVR_TOKEN" 'symbol()(string)' --rpc-url "$RPC")" || die "HYVR_TOKEN has no symbol()"
  dec="$("$CAST" call "$HYVR_TOKEN" 'decimals()(uint8)' --rpc-url "$RPC")" || die "HYVR_TOKEN has no decimals()"
  sup="$("$CAST" call "$HYVR_TOKEN" 'totalSupply()(uint256)' --rpc-url "$RPC")" || die "HYVR_TOKEN has no totalSupply()"
  name="${name#\"}"; name="${name%\"}"; sym="${sym#\"}"; sym="${sym%\"}"; sup="${sup%% *}"
  if [ -z "${HYVR_NAME:-}" ]; then printf 'Token name as /token sent it: '; read -r HYVR_NAME; fi
  if [ -z "${HYVR_SYMBOL:-}" ]; then printf 'Token symbol as /token sent it: '; read -r HYVR_SYMBOL; fi
  if [ -z "${HYVR_DECIMALS:-}" ]; then printf 'Token decimals as /token sent it: '; read -r HYVR_DECIMALS; fi
  [ "$name" = "$HYVR_NAME" ] || die "HYVR_TOKEN name is '$name', you typed '$HYVR_NAME'"
  [ "$sym" = "$HYVR_SYMBOL" ] || die "HYVR_TOKEN symbol is '$sym', you typed '$HYVR_SYMBOL'"
  [ "$dec" = "$HYVR_DECIMALS" ] || die "HYVR_TOKEN decimals is $dec, you typed $HYVR_DECIMALS"
  if [ -n "${HYVR_CODESIZE:-}" ]; then
    [ "$csize" = "$HYVR_CODESIZE" ] || die "HYVR_TOKEN code size is $csize, you typed $HYVR_CODESIZE"
  fi
  [ "$sup" != "0" ] || die "HYVR_TOKEN has zero supply"
  say "    HYVR_TOKEN $HYVR_TOKEN: name '$name', symbol $sym, decimals $dec, code $csize B, totalSupply $sup (matches)"
  checked=$((checked + 1))
fi
stage 3 "code present at $checked config addresses"

# ---- stage 4: record ----
mkdir -p "$REPO/app/deployments"
RECORD="$(record_path "$REPO" "$CHAIN" "${FORK:-0}")"
if [ "$PHASE" = "1" ]; then
  if [ -f "$RECORD" ]; then
    if [ "${REPLACE_RECORD:-}" = "1" ] && { [ "$FORK" = "1" ] || [ "$CHAIN" = "31337" ]; }; then
      say "    REPLACE_RECORD=1: replacing the local record"
    else
      die "record exists: $RECORD (a second phase 1 run is refused)"
    fi
  fi
else
  [ -f "$RECORD" ] || die "no phase 1 record at $RECORD"
  [ "$(json_get "$RECORD" phase2)" = "null" ] || die "record exists: phase 2 is already in $RECORD"
fi
stage 4 "record $RECORD"

# ---- stage 5: gas estimate vs deployer balance (simulation, nothing sent) ----
SCRIPT="script/DeployPhase$PHASE.s.sol"
cd "$CONTRACTS"
DEPLOY_COMMIT="$(git -C "$REPO" rev-parse HEAD)"
DEPLOY_BLOCK="$("$CAST" block-number --rpc-url "$RPC")"
export DEPLOY_COMMIT DEPLOY_BLOCK
sim="$("$FORGE" script "$SCRIPT" --rpc-url "$RPC" --sender "$DEPLOYER" 2>&1)" || {
  printf '%s\n' "$sim" | tail -n 20 >&2
  die "simulation failed"
}
need="$(printf '%s\n' "$sim" | sed -n 's/.*Estimated amount required: \([0-9.]*\).*/\1/p' | head -n 1)"
[ -n "$need" ] || need="0"
bal="$("$CAST" balance "$DEPLOYER" --rpc-url "$RPC" --ether)"
"$PY" -c 'import sys; sys.exit(0 if float(sys.argv[1]) >= float(sys.argv[2]) else 1)' "$bal" "$need" \
  || die "deployer $DEPLOYER holds $bal HYPE, the deploy needs about $need HYPE"
stage 5 "estimated $need HYPE, deployer holds $bal HYPE"

# ---- stage 6: deploy ----
if [ "$ANVIL_KEY" = "1" ]; then
  "$FORGE" script "$SCRIPT" --rpc-url "$RPC" --broadcast --slow --unlocked --sender "$DEPLOYER" > "$CONTRACTS/cache/deploy-last-run.log" 2>&1 \
    || { tail -n 20 "$CONTRACTS/cache/deploy-last-run.log" >&2; die "deploy failed (log contracts/cache/deploy-last-run.log)"; }
else
  # forge asks for the keystore password at its own hidden prompt.
  "$FORGE" script "$SCRIPT" --rpc-url "$RPC" --broadcast --slow --account "$ACCOUNT" --sender "$DEPLOYER"
fi
stage 6 "phase $PHASE broadcast done"

# ---- stage 7: record written ----
[ -f "$RECORD" ] || die "the script did not write $RECORD"
if [ "$PHASE" = "1" ]; then
  [ "$(json_get "$RECORD" phase1.addresses.reloadEscrow)" != "" ] || die "record has no phase 1 addresses"
else
  [ "$(json_get "$RECORD" phase2.addresses.hyvrStaking)" != "" ] || die "record has no phase 2 addresses"
fi
stage 7 "record written: $RECORD. Next (read-only): cd ../app && bun run scripts/verify-deploy.ts --rpc $RPC --manifest ${RECORD#"$REPO"/app/} --deployer $DEPLOYER"
