#!/bin/bash
# Todo 22, the owner runs this (runbook docs/runbooks/22-testnet-runbook.md step 4):
#   mkdir -p ~/.hyvra && touch ~/.hyvra/armed-99801 && HYVRA_ARMED_TESTNET=1 /bin/bash scripts/testnet/deploy.sh
# Refuses unless the RPC answers chain id 99801, armed.sh says armed and the deployer holds the estimated gas.
# Phase 1 through contracts/script/TestnetDeploy.s.sol (DeployPhase1 with config/99801.json: mocks, short delays),
# signed by ~/.foundry/keystores/hyvra-testnet-deployer (password at a hidden prompt), then the read-only post-deploy
# check (app/scripts/verify-deploy.ts) and a read-back of the testnet params. Re-running skips finished steps.
# Disarms (deletes ~/.hyvra/armed-99801) when it ends, success or not. One line per stage. bash 3.2.
# HYVRA_TESTNET_RPC=http://127.0.0.1:<port> runs it against a local anvil fork of 99801 (rehearsal; record
# app/deployments/99801-fork.json). Nothing here can reach mainnet: TestnetDeploy also refuses any chain but 99801.
set -euo pipefail
. "$(cd "$(dirname "$0")" && pwd)/lib.sh"
CONTRACTS="$TN_REPO/contracts"

# ---- stage 1: chain id (before anything else) ----
tn_check_chain
stage 1 "chain $TN_CHAIN at $TN_RPC (fork: $TN_FORK)"

# ---- stage 2: armed ----
armed="$(/bin/bash "$TN_HERE/armed.sh")" || die "$armed (runbook step 4)"
tn_on_exit() { rm -f "$TN_FLAG"; printf 'disarmed: removed %s\n' "$TN_FLAG"; }
trap 'tn_on_exit' EXIT
stage 2 "armed (flag file is deleted when this run ends)"

# ---- stage 3: roles and keystore ----
load_roles "$TN_ROLES" DEPLOYER FILLER RUNNER SWAP_EXECUTOR RESERVE_BRIDGE GUARDIAN TREASURY SETTLEMENT ADMIN
KS="$(tn_keystore deployer)"
[ -f "$KS" ] || die "no keystore $KS (run make-wallets.sh)"
stage 3 "roles from $TN_ROLES, deployer $DEPLOYER"

# ---- stage 4: record ----
RECORD="$(tn_record)"
mkdir -p "$(dirname "$RECORD")"
DEPLOYED=0
if [ -f "$RECORD" ]; then
  n=0
  for key in perksBucket rewardDistributor rewardVault feeSplitter reloadEscrow hyperAddressRegistry numberRegistry autoReloadPolicy; do
    a="$(json_get "$RECORD" "phase1.addresses.$key")"
    is_address "$a" || die "record $RECORD has no $key"
    [ "$("$CAST" codesize "$a" --rpc-url "$TN_RPC")" -gt 0 ] || die "record $RECORD names $key $a but it has no code on this chain (stale record: move it aside yourself)"
    n=$((n + 1))
  done
  [ "$(json_get "$RECORD" chainId)" = "$TN_CHAIN" ] || die "record $RECORD is not for chain $TN_CHAIN"
  DEPLOYED=1
  stage 4 "skip: record $RECORD names $n contracts, all with code"
else
  stage 4 "record $RECORD (new)"
fi

export ALLOW_EOA_ROLES=1 DEPLOYER FILLER RUNNER SWAP_EXECUTOR RESERVE_BRIDGE GUARDIAN TREASURY SETTLEMENT ADMIN
if [ "$TN_FORK" = "1" ]; then export FORK=1; else export ALLOW_BROADCAST=1; fi
cd "$CONTRACTS"
if [ "$DEPLOYED" = "1" ]; then
  stage 5 "skip: gas estimate (already deployed)"
  stage 6 "skip: deploy (already deployed)"
else
  # ---- stage 5: gas estimate vs balance (simulation, nothing sent) ----
  DEPLOY_COMMIT="$(/usr/bin/git -C "$TN_REPO" rev-parse HEAD)"
  DEPLOY_BLOCK="$("$CAST" block-number --rpc-url "$TN_RPC")"
  export DEPLOY_COMMIT DEPLOY_BLOCK
  sim="$("$FORGE" script script/TestnetDeploy.s.sol --rpc-url "$TN_RPC" --sender "$DEPLOYER" 2>&1)" || {
    printf '%s\n' "$sim" | tail -n 20 >&2
    die "simulation failed"
  }
  need="$(printf '%s\n' "$sim" | sed -n 's/.*Estimated amount required: \([0-9.]*\).*/\1/p' | head -n 1)"
  [ -n "$need" ] || need="0"
  bal="$("$CAST" balance "$DEPLOYER" --rpc-url "$TN_RPC" --ether)"
  "$PY" -c 'import sys; sys.exit(0 if float(sys.argv[1]) >= 2 * float(sys.argv[2]) else 1)' "$bal" "$need" \
    || die "deployer $DEPLOYER holds $bal HYPE, the deploy needs about $need HYPE (x2 margin)"
  stage 5 "estimated $need HYPE, deployer holds $bal HYPE"

  # ---- stage 6: deploy (the only stage that signs) ----
  tn_password_file "Password for $TN_PREFIX""deployer (hidden): "
  mkdir -p "$CONTRACTS/cache"
  LOG="$CONTRACTS/cache/testnet-deploy-last-run.log"
  "$FORGE" script script/TestnetDeploy.s.sol --rpc-url "$TN_RPC" --broadcast --slow \
    --keystore "$KS" --password-file "$TN_PWD_FILE" --sender "$DEPLOYER" > "$LOG" 2>&1 \
    || { tail -n 20 "$LOG" >&2; die "deploy failed (log contracts/cache/testnet-deploy-last-run.log)"; }
  rm -f "$TN_PWD_FILE"
  [ -f "$RECORD" ] || die "the script did not write $RECORD"
  BC="$CONTRACTS/broadcast/TestnetDeploy.s.sol/$TN_CHAIN/run-latest.json"
  gas="$("$PY" -c 'import json,sys; print(sum(int(r.get("gasUsed","0x0"),16) for r in json.load(open(sys.argv[1])).get("receipts",[])))' "$BC" 2>/dev/null || say 0)"
  ntx="$("$PY" -c 'import json,sys; print(len(json.load(open(sys.argv[1])).get("receipts",[])))' "$BC" 2>/dev/null || say 0)"
  stage 6 "deployed: $ntx transactions, $gas gas (record $RECORD)"
fi

# ---- stage 7: post-deploy check (read-only: every contract, role, owner and immutable vs the record) ----
(cd "$TN_REPO/app" && "$BUN" run scripts/verify-deploy.ts --rpc "$TN_RPC" --manifest "$RECORD" \
  --deployer "$DEPLOYER" --allow-eoa-roles) || die "post-deploy check failed"
stage 7 "post-deploy check OK"

# ---- stage 8: testnet params read back ----
DIST="$(json_get "$RECORD" phase1.addresses.rewardDistributor)"
REG="$(json_get "$RECORD" phase1.addresses.hyperAddressRegistry)"
ESC="$(json_get "$RECORD" phase1.addresses.reloadEscrow)"
veto="$("$CAST" call "$DIST" 'vetoWindow()(uint64)' --rpc-url "$TN_RPC")"
delay="$("$CAST" call "$REG" 'CHANGE_DELAY()(uint64)' --rpc-url "$TN_RPC")"
tout="$("$CAST" call "$ESC" 'timeout()(uint64)' --rpc-url "$TN_RPC")"
stage 8 "params on chain: veto window ${veto%% *} s, link-change delay ${delay%% *} s, escrow timeout ${tout%% *} s"
