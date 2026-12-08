#!/bin/bash
# Todo 22 / KEEP-5: alerts when a bot holds less than 6 hours of gas burn at the live gas price.
#   /bin/bash scripts/testnet/gas-floor.sh [--once] [--every <seconds, default 300>]
# Read-only (balances and gas price). Prints one "ALERT gas floor:" line per low bot, and posts it to the ops chat
# when OPS_ALERT_CMD is set (a command that takes the line as its last argument). bash 3.2.
set -uo pipefail
. "$(cd "$(dirname "$0")" && pwd)/lib.sh"
ONCE=0
EVERY=300
while [ $# -gt 0 ]; do
  case "$1" in
    --once) ONCE=1; shift ;;
    --every) EVERY="${2:-300}"; shift 2 ;;
    *) die "unknown argument $1" ;;
  esac
done
HOURS=6
check() {
  tn_check_chain
  gp="$("$CAST" gas-price --rpc-url "$TN_RPC")" || { say "gas-floor: RPC did not answer"; return 0; }
  low=0
  for b in $TN_BOTS; do
    a="$(tn_addr "BOT_$b")"
    have="$("$CAST" balance "$a" --rpc-url "$TN_RPC")" || continue
    floor="$("$PY" -c 'import sys; print(int(sys.argv[1]) * int(sys.argv[2]) * int(sys.argv[3]))' "$(bot_gas_per_hour "$b")" "$gp" "$HOURS")"
    if "$PY" -c 'import sys; sys.exit(0 if int(sys.argv[1]) < int(sys.argv[2]) else 1)' "$have" "$floor"; then
      line="ALERT gas floor: $b $a holds $(tn_hype "$have") HYPE, below $HOURS h of burn ($(tn_hype "$floor") HYPE) on $TN_CHAIN"
      say "$line"
      if [ -n "${OPS_ALERT_CMD:-}" ]; then $OPS_ALERT_CMD "$line" || say "gas-floor: ops alert command failed"; fi
      low=$((low + 1))
    fi
  done
  say "gas-floor: checked $(say $TN_BOTS | wc -w | tr -d ' ') bots, $low below $HOURS h at gas price $gp wei"
}
if [ "$ONCE" = "1" ]; then check; exit 0; fi
while :; do check; sleep "$EVERY"; done
