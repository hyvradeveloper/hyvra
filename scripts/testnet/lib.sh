# Shared helpers for the testnet scripts (todo 22). bash 3.2; sourced, not run. Tools by absolute path.
# Nothing here ever prints a private key or a password. No mainnet path: every RPC is checked to answer 99801.
TN_HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TN_REPO="$(cd "$TN_HERE/../.." && pwd)"
# shellcheck source=../../contracts/script/owner/lib.sh
. "$TN_REPO/contracts/script/owner/lib.sh"
BUN="/opt/homebrew/bin/bun"
[ -x "$BUN" ] || BUN="$HOME/.bun/bin/bun"
TN_CHAIN=99801
TN_RPC="${HYVRA_TESTNET_RPC:-https://testnet-rpc.elysium.kinetiq.xyz}"
TN_KEYSTORES="$HOME/.foundry/keystores"
TN_STATE="$HOME/.hyvra"
TN_ROLES="$TN_STATE/roles-99801.env"
TN_FLAG="$TN_STATE/armed-99801"
TN_PREFIX="hyvra-testnet-"
TN_BOTS="filler poster runner keeper bundler sponsor"
TN_NAMES="deployer $TN_BOTS"

# Per bot: target balance in HYPE for fund-bots.sh, and expected gas per hour for the gas-floor alert.
# Gas/hour is the plan's busiest testnet hour (filler: 30 fills+binds, poster: 2 roots, runner: 4 swaps,
# keeper: 60 checks, bundler: 30 user ops, sponsor: signs only, 1 tx). Targets cover 2 days at about 3x the
# 2026-12-08 gas price of 0.1 gwei (the deploy took 10.1M gas = 0.001 HYPE).
bot_target() {
  case "$1" in
    filler) say 0.05 ;; poster) say 0.02 ;; runner) say 0.03 ;; keeper) say 0.06 ;; bundler) say 0.1 ;; sponsor) say 0.01 ;;
    *) say 0 ;;
  esac
}
bot_gas_per_hour() {
  case "$1" in
    filler) say 4500000 ;; poster) say 600000 ;; runner) say 1600000 ;; keeper) say 6000000 ;;
    bundler) say 9000000 ;; sponsor) say 100000 ;; *) say 0 ;;
  esac
}

# The RPC must answer chain id 99801 (a local anvil fork started with --chain-id 99801 counts; FORK=1 then).
tn_check_chain() {
  live="$("$CAST" chain-id --rpc-url "$TN_RPC" 2>/dev/null)" || die "RPC $TN_RPC did not answer"
  [ "$live" = "$TN_CHAIN" ] || die "RPC chain id is $live, expected $TN_CHAIN"
  if is_local_rpc "$TN_RPC"; then TN_FORK=1; else TN_FORK=0; fi
  export TN_FORK
}

# Address of a role name from ~/.hyvra/roles-99801.env (written by make-wallets.sh; addresses only).
tn_addr() {
  [ -f "$TN_ROLES" ] || die "no $TN_ROLES: run scripts/testnet/make-wallets.sh first"
  v="$(grep -E "^$1=" "$TN_ROLES" | head -n 1 | cut -d= -f2- | tr -d ' "')"
  is_address "$v" || die "$1 in $TN_ROLES is not an address"
  say "$v"
}

# Hidden password prompt (read -s). The password goes to a chmod-600 temp file for --password-file and is
# deleted when the script exits. Never an argument, never an env var of a long-lived process, never printed.
tn_password_file() {
  TN_PWD_DIR="$(mktemp -d "${TMPDIR:-/tmp}/hyvra-pw.XXXXXX")"
  chmod 700 "$TN_PWD_DIR"
  TN_PWD_FILE="$TN_PWD_DIR/p"
  trap 'rm -rf "$TN_PWD_DIR"; tn_on_exit' EXIT
  printf '%s' "${1:-Keystore password (hidden): }" >&2
  IFS= read -r -s pw || die "no password"
  printf '\n' >&2
  [ -n "$pw" ] || die "empty password"
  ( umask 077; printf '%s' "$pw" > "$TN_PWD_FILE" )
  pw=""
}
tn_on_exit() { :; }

tn_keystore() { say "$TN_KEYSTORES/$TN_PREFIX$1"; }

tn_record() {
  if [ "${TN_FORK:-0}" = "1" ]; then say "$TN_REPO/app/deployments/99801-fork.json"; else say "$TN_REPO/app/deployments/99801.json"; fi
}

# Wei to HYPE with 6 decimals (python: bash 3.2 has no big ints).
tn_hype() { "$PY" -c 'import sys; print("%.6f" % (int(sys.argv[1]) / 1e18))' "$1"; }
