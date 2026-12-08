#!/bin/bash
# R10: owner script hygiene for bash 3.2 (macOS /bin/bash) plus the wrapper's offline refusals.
#   /bin/bash test/script/owner-sh.test.sh      (from contracts/; no network, nothing deployed)
set -uo pipefail
cd "$(dirname "$0")/../.."
fail=0
ok() { printf 'ok   %s\n' "$1"; }
bad() { printf 'FAIL %s\n' "$1"; fail=1; }

SCRIPTS="script/owner/deploy.sh script/owner/make-wiring-batch.sh script/owner/lib.sh"
for f in $SCRIPTS; do
  if /bin/bash -n "$f"; then ok "bash -n $f"; else bad "bash -n $f"; fi
done

# banned forms: <label>|<extended regex>
BANNED='mapfile or readarray (bash 4)|(^|[^A-Za-z_])(mapfile|readarray)([^A-Za-z_]|$)
negative array index (bash 4.3)|\[-[0-9]+\]
associative array (bash 4)|declare -A
case conversion expansion (bash 4)|\$\{[A-Za-z_]+(,,|\^\^)
array expansion (empty-array trap under set -u in bash 3.2)|\$\{[A-Za-z_]+\[@\]\}
password on the command line or in env|--password|PASSWORD=|KEYSTORE_PASSWORD
private key on the command line or in env|--private-key|PRIVATE_KEY
forge or cast by bare name (absolute paths only)|(^|[;&|(]|then|do|else)[[:space:]]*(forge|cast|anvil)[[:space:]]'
IFS='
'
for line in $BANNED; do
  label="${line%%|*}"
  rx="${line#*|}"
  hits="$(grep -nE "$rx" $(printf '%s' "$SCRIPTS" | tr ' ' '\n') 2>/dev/null | grep -v '^[^:]*:[0-9]*:[[:space:]]*#' || true)"
  if [ -n "$hits" ]; then bad "$label: $hits"; else ok "no $label"; fi
done
unset IFS

grep -q 'mkdir -p' script/owner/deploy.sh && ok "deploy.sh uses mkdir -p" || bad "deploy.sh lacks mkdir -p"
grep -q 'mkdir -p' script/owner/make-wiring-batch.sh && ok "make-wiring-batch.sh uses mkdir -p" || bad "make-wiring-batch.sh lacks mkdir -p"
grep -q 'FORGE="$HOME/.foundry/bin/forge"' script/owner/lib.sh && ok "forge by absolute path" || bad "forge path"
grep -q 'CAST="$HOME/.foundry/bin/cast"' script/owner/lib.sh && ok "cast by absolute path" || bad "cast path"
grep -q "trap 'rm -f \"\$HOME/.hyvra/ARMED\"' EXIT" script/owner/deploy.sh && ok "ARMED removed on exit" || bad "no ARMED trap"

# offline refusals (each must exit non-zero and print 'refused' before any network call)
expect_refused() { # <label> <env assignments or -> <args...>
  label="$1"; shift
  out="$(env -i HOME="$HOME" PATH="/usr/bin:/bin" "$@" 2>&1)"; rc=$?
  if [ "$rc" -ne 0 ] && printf '%s' "$out" | grep -q 'refused'; then ok "$label"; else bad "$label (rc $rc): $out"; fi
}
expect_refused "mainnet without ALLOW_BROADCAST" /bin/bash script/owner/deploy.sh --phase 1 --chain 99901 --account x
expect_refused "mainnet without ALLOW_MAINNET" ALLOW_BROADCAST=1 /bin/bash script/owner/deploy.sh --phase 1 --chain 99901 --account x
expect_refused "mainnet without the ARMED file" ALLOW_BROADCAST=1 ALLOW_MAINNET=1 HOME=/nonexistent /bin/bash script/owner/deploy.sh --phase 1 --chain 99901 --account x
armed_home="$(mktemp -d)"; mkdir -p "$armed_home/.hyvra"; touch "$armed_home/.hyvra/ARMED"
expect_refused "mainnet with ALLOW_EOA_ROLES" ALLOW_BROADCAST=1 ALLOW_MAINNET=1 ALLOW_EOA_ROLES=1 HOME="$armed_home" /bin/bash script/owner/deploy.sh --phase 1 --chain 99901 --account x
rm -rf "$armed_home"
expect_refused "testnet without ALLOW_BROADCAST" /bin/bash script/owner/deploy.sh --phase 1 --chain 99801 --account x
expect_refused "FORK=1 with a remote RPC" FORK=1 /bin/bash script/owner/deploy.sh --phase 1 --chain 99901 --rpc https://rpc.elysium.kinetiq.xyz --anvil-key-for-tests
expect_refused "anvil key with a remote RPC" ALLOW_BROADCAST=1 /bin/bash script/owner/deploy.sh --phase 1 --chain 99801 --rpc https://testnet-rpc.elysium.kinetiq.xyz --anvil-key-for-tests
expect_refused "31337 with a remote RPC" /bin/bash script/owner/deploy.sh --phase 1 --chain 31337 --rpc https://rpc.elysium.kinetiq.xyz --anvil-key-for-tests
expect_refused "unknown chain" /bin/bash script/owner/deploy.sh --phase 1 --chain 1 --account x
expect_refused "unknown phase" /bin/bash script/owner/deploy.sh --phase 3 --chain 31337 --anvil-key-for-tests
expect_refused "wiring batch without a record" /bin/bash script/owner/make-wiring-batch.sh --chain 99801 --out /dev/null

if [ "$fail" -eq 0 ]; then echo "owner-sh: all checks passed"; else echo "owner-sh: FAILED"; fi
exit "$fail"
