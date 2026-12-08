#!/bin/bash
# Todo 22, the owner runs this once: /bin/bash scripts/testnet/make-wallets.sh
# Makes encrypted keystores ~/.foundry/keystores/hyvra-testnet-{deployer,filler,poster,runner,keeper,bundler,sponsor}
# with ONE password typed at a hidden prompt (twice). Skips names that exist (never overwrites), copies each new
# keystore to ~/Desktop/keystore-backup-<date>/ (never deletes anything), prints ADDRESSES ONLY and writes them to
# ~/.hyvra/roles-99801.env (addresses only) for deploy.sh, fund-bots.sh and run-services.sh. Testnet only. bash 3.2.
set -euo pipefail
. "$(cd "$(dirname "$0")" && pwd)/lib.sh"

mkdir -p "$TN_KEYSTORES" "$TN_STATE"
chmod 700 "$TN_STATE"
BACKUP="$HOME/Desktop/keystore-backup-$(date +%Y-%m-%d)"
tn_password_file "Password for the testnet keystores (hidden): "
printf 'Type it again (hidden): ' >&2
IFS= read -r -s again || die "no password"
printf '\n' >&2
[ "$again" = "$(cat "$TN_PWD_FILE")" ] || die "the two passwords differ; nothing was created"
again=""

ADDRS=""
for n in $TN_NAMES; do
  ks="$(tn_keystore "$n")"
  if [ -e "$ks" ]; then
    a="$("$CAST" wallet address --keystore "$ks" --password-file "$TN_PWD_FILE" 2>/dev/null)" \
      || die "keystore $TN_PREFIX$n exists with another password; use the same password or move it yourself"
    say "skip: $TN_PREFIX$n exists, address $a"
  else
    out="$(CAST_PASSWORD="$(cat "$TN_PWD_FILE")" "$CAST" wallet new "$TN_KEYSTORES" "$TN_PREFIX$n" 2>&1)" \
      || die "cast wallet new failed for $TN_PREFIX$n"
    a="$(printf '%s\n' "$out" | sed -n 's/^Address:[[:space:]]*\(0x[0-9a-fA-F]\{40\}\)$/\1/p' | head -n 1)"
    out=""
    is_address "$a" || die "no address for $TN_PREFIX$n"
    mkdir -p "$BACKUP"
    [ -e "$BACKUP/$TN_PREFIX$n" ] || cp "$ks" "$BACKUP/$TN_PREFIX$n"
    say "made: $TN_PREFIX$n address $a (backup in $BACKUP)"
  fi
  ADDRS="$ADDRS $n=$a"
done

get() { for kv in $ADDRS; do case "$kv" in "$1="*) say "${kv#*=}" ;; esac; done; }
# Testnet role map (EOA roles are allowed on 99801 only: ALLOW_EOA_ROLES=1). The poster key is the distributor
# publisher (RUNNER), the runner key does the swaps (SWAP_EXECUTOR), the keeper key bridges the reserve.
D="$(get deployer)"
{
  say "# Testnet 99801 addresses from make-wallets.sh, $(date +%Y-%m-%d). Addresses only, never keys."
  say "DEPLOYER=$D"
  say "FILLER=$(get filler)"
  say "RUNNER=$(get poster)"
  say "SWAP_EXECUTOR=$(get runner)"
  say "RESERVE_BRIDGE=$(get keeper)"
  say "GUARDIAN=$D"
  say "TREASURY=$D"
  say "SETTLEMENT=$D"
  say "ADMIN=$D"
  for n in $TN_BOTS; do say "BOT_$n=$(get "$n")"; done
} > "$TN_ROLES"
say "addresses written to $TN_ROLES. Next: the faucet for the deployer address $D"
