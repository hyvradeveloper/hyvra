#!/bin/bash
# Writes the ONE phase 2 wiring batch for the team Safe (Transaction Builder JSON) and records the intended wiring.
# bash 3.2. Read-only on chain: nothing is signed or sent here; the Safe signers execute the batch.
#
#   /bin/bash script/owner/make-wiring-batch.sh --chain 99901|99801|31337 [--no-burn] [--fork] [--out <file>]
#
# Two calls on PerksBucket, each set once and never changeable: setStakingTarget(HYVRStaking) and
# setBurnTarget(HyvrBurner). --no-burn leaves setBurnTarget out (no $HYVR pool on Elysium): the 5% burn slice stays held.
# Default output: ~/Desktop/hyvra-wiring-batch.json. The record's "wiring" block is updated to the intended targets;
# run verify-deploy.ts after the Safe executes the batch. The cast lines printed at the end are the fallback when the
# Safe website does not list the chain (chain-facts F8b).
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=lib.sh
. "$HERE/lib.sh"
CONTRACTS="$(cd "$HERE/../.." && pwd)"
REPO="$(cd "$CONTRACTS/.." && pwd)"

CHAIN=""
NO_BURN=0
FORKREC=0
OUT="$HOME/Desktop/hyvra-wiring-batch.json"
while [ $# -gt 0 ]; do
  case "$1" in
    --chain) CHAIN="${2:-}"; shift 2 ;;
    --no-burn) NO_BURN=1; shift ;;
    --fork) FORKREC=1; shift ;;
    --out) OUT="${2:-}"; shift 2 ;;
    -h|--help) sed -n '2,12p' "$0"; exit 0 ;;
    *) die "unknown argument $1" ;;
  esac
done
case "$CHAIN" in 99901|99801|31337) ;; *) die "--chain must be 99901, 99801 or 31337" ;; esac

RECORD="$(record_path "$REPO" "$CHAIN" "$FORKREC")"
[ -f "$RECORD" ] || die "no deployment record at $RECORD"
[ "$(json_get "$RECORD" phase2)" != "null" ] || die "phase 2 is not in $RECORD yet"
BUCKET="$(json_get "$RECORD" phase1.addresses.perksBucket)"
ADMIN="$(json_get "$RECORD" phase1.args.admin)"
STAKING="$(json_get "$RECORD" phase2.addresses.hyvrStaking)"
BURNER="$(json_get "$RECORD" phase2.addresses.hyvrBurner)"
for a in "$BUCKET" "$ADMIN" "$STAKING" "$BURNER"; do is_address "$a" || die "record has a bad address: $a"; done
[ "$NO_BURN" = "1" ] && BURN_TARGET="$ZERO_ADDRESS" || BURN_TARGET="$BURNER"

mkdir -p "$(dirname "$OUT")"
"$PY" - "$OUT" "$RECORD" "$CHAIN" "$BUCKET" "$ADMIN" "$STAKING" "$BURN_TARGET" <<'PYEOF'
import json, sys, time
out, record, chain, bucket, admin, staking, burn = sys.argv[1:8]
zero = "0x" + "0" * 40

def call(name, param, value):
    return {
        "to": bucket,
        "value": "0",
        "data": None,
        "contractMethod": {"inputs": [{"internalType": "address", "name": param, "type": "address"}],
                           "name": name, "payable": False},
        "contractInputsValues": {param: value},
    }

txs = [call("setStakingTarget", "staking", staking)]
if burn != zero:
    txs.append(call("setBurnTarget", "burner", burn))
batch = {
    "version": "1.0",
    "chainId": chain,
    "createdAt": int(time.time() * 1000),
    "meta": {
        "name": "Hyvra phase 2 wiring (set once)",
        "description": "PerksBucket.setStakingTarget" + (" and setBurnTarget" if burn != zero else " only (no burn target)"),
        "txBuilderVersion": "1.16.5",
        "createdFromSafeAddress": admin,
        "createdFromOwnerAddress": "",
    },
    "transactions": txs,
}
json.dump(batch, open(out, "w"), indent=2)
r = json.load(open(record))
r["wiring"] = {"stakingTarget": staking, "burnTarget": burn}
with open(record, "w") as f:
    json.dump(r, f, indent=2)
    f.write("\n")
PYEOF

say "wrote $OUT for the Safe $ADMIN on chain $CHAIN:"
say "  1. PerksBucket $BUCKET setStakingTarget($STAKING)"
if [ "$NO_BURN" = "1" ]; then
  say "  (no setBurnTarget: --no-burn, the burn slice stays held in PerksBucket)"
else
  say "  2. PerksBucket $BUCKET setBurnTarget($BURNER)"
fi
say "record wiring updated: $RECORD (verify-deploy passes once the Safe has executed the batch)"
say "cast fallback, calldata for each call (to = $BUCKET, value 0):"
say "  $("$CAST" calldata 'setStakingTarget(address)' "$STAKING")"
if [ "$NO_BURN" = "0" ]; then say "  $("$CAST" calldata 'setBurnTarget(address)' "$BURNER")"; fi
