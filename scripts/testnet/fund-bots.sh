#!/bin/bash
# Todo 22, the owner runs this after deploy.sh: /bin/bash scripts/testnet/fund-bots.sh
# Sends test HYPE from hyvra-testnet-deployer to each bot up to its target (lib.sh bot_target). Reads every balance
# first; a bot at or above its target is skipped, so it is safe to re-run. Password at a hidden prompt, asked only
# when a send is needed. Refuses any chain but 99801 (checked again before every send). bash 3.2.
set -euo pipefail
. "$(cd "$(dirname "$0")" && pwd)/lib.sh"
tn_check_chain
stage 1 "chain $TN_CHAIN at $TN_RPC (fork: $TN_FORK)"
DEPLOYER="$(tn_addr DEPLOYER)"
KS="$(tn_keystore deployer)"
[ -f "$KS" ] || die "no keystore $KS (run make-wallets.sh)"

todo=""
for b in $TN_BOTS; do
  a="$(tn_addr "BOT_$b")"
  have="$("$CAST" balance "$a" --rpc-url "$TN_RPC")"
  want="$("$CAST" to-wei "$(bot_target "$b")")"
  if "$PY" -c 'import sys; sys.exit(0 if int(sys.argv[1]) >= int(sys.argv[2]) else 1)' "$have" "$want"; then
    say "skip: $b $a holds $(tn_hype "$have") HYPE (target $(bot_target "$b"))"
  else
    todo="$todo $b:$a:$("$PY" -c 'import sys; print(int(sys.argv[2]) - int(sys.argv[1]))' "$have" "$want")"
  fi
done
if [ -z "$todo" ]; then stage 2 "skip: every bot is at its target"; exit 0; fi

total=0
for t in $todo; do total="$("$PY" -c 'import sys; print(int(sys.argv[1]) + int(sys.argv[2]))' "$total" "${t##*:}")"; done
bal="$("$CAST" balance "$DEPLOYER" --rpc-url "$TN_RPC")"
"$PY" -c 'import sys; sys.exit(0 if int(sys.argv[1]) > int(sys.argv[2]) else 1)' "$bal" "$total" \
  || die "deployer $DEPLOYER holds $(tn_hype "$bal") HYPE, the bots need $(tn_hype "$total") HYPE"
stage 2 "sending $(tn_hype "$total") HYPE to$(for t in $todo; do printf ' %s' "${t%%:*}"; done)"

tn_password_file "Password for $TN_PREFIX""deployer (hidden): "
for t in $todo; do
  b="${t%%:*}"; rest="${t#*:}"; a="${rest%%:*}"; amt="${rest#*:}"
  tn_check_chain
  "$CAST" send "$a" --value "$amt" --rpc-url "$TN_RPC" --keystore "$KS" --password-file "$TN_PWD_FILE" \
    --from "$DEPLOYER" > /dev/null || die "send to $b failed"
  say "sent: $b $a +$(tn_hype "$amt") HYPE"
done
stage 3 "bots funded"
