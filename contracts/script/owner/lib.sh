# Shared helpers for the owner scripts (bash 3.2: no mapfile, no negative indexes, no empty-array expansion).
# Sourced, not run. Tools are called by absolute path.
FORGE="$HOME/.foundry/bin/forge"
CAST="$HOME/.foundry/bin/cast"
PY="/usr/bin/python3"
[ -x "$PY" ] || PY="python3"
ANVIL_DEPLOYER="0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266" # anvil account 0: an address only, the local node signs for it

say() { printf '%s\n' "$*"; }
die() { printf 'refused: %s\n' "$*" >&2; exit 1; }
stage() { printf '[%s] %s\n' "$1" "$2"; }

is_local_rpc() { # http://127.0.0.1:<port>[/]
  case "$1" in
    http://127.0.0.1:[0-9]*) return 0 ;;
    *) return 1 ;;
  esac
}

is_address() {
  printf '%s' "$1" | grep -Eq '^0x[0-9a-fA-F]{40}$'
}

default_rpc() {
  case "$1" in
    99901) say "https://rpc.elysium.kinetiq.xyz" ;;
    99801) say "https://testnet-rpc.elysium.kinetiq.xyz" ;;
    31337) say "http://127.0.0.1:8545" ;;
    *) return 1 ;;
  esac
}

# record_path <repo dir> <chain> <fork 0|1>
record_path() {
  if [ "$3" = "1" ]; then say "$1/app/deployments/$2-fork.json"; else say "$1/app/deployments/$2.json"; fi
}

# json_get <file> <dotted.path>: prints the value ("null" for JSON null, empty when absent)
json_get() {
  "$PY" - "$1" "$2" <<'PYEOF'
import json, sys
d = json.load(open(sys.argv[1]))
for k in sys.argv[2].split("."):
    if not isinstance(d, dict) or k not in d:
        sys.exit(0)
    d = d[k]
print("null" if d is None else (json.dumps(d) if isinstance(d, (dict, list)) else d))
PYEOF
}

# load_roles <file> <names...>: exports each named address, refusing a missing or malformed one.
load_roles() {
  roles_file="$1"
  shift
  [ -f "$roles_file" ] || die "roles file $roles_file is missing (runbook step 3)"
  for name in "$@"; do
    value=$(grep -E "^${name}=" "$roles_file" | head -n 1 | cut -d= -f2- | tr -d ' "'"'")
    is_address "$value" || die "$name in $roles_file is not an address"
    export "$name=$value"
  done
}
ZERO_ADDRESS="0x0000000000000000000000000000000000000000"
