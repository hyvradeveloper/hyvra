# Todo 20: shared shell helpers for up.sh, down.sh, reset.sh (bash 3.2, macOS). Sourced, never run.
# Processes are tracked in .fork/pids ("<name> <pid>" per line); only those PIDs are ever stopped (shared Mac rule:
# never pkill by pattern).

FORK_SCRIPTS="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BACKEND="$(cd "$FORK_SCRIPTS/../.." && pwd)"
FORK_DIR="$BACKEND/.fork"
LOGS="$FORK_DIR/logs"
PIDS="$FORK_DIR/pids"
APP="$BACKEND/app"
CAST="$HOME/.foundry/bin/cast"
ANVIL="$HOME/.foundry/bin/anvil"
FORGE="$HOME/.foundry/bin/forge"
BUN="${BUN:-/opt/homebrew/bin/bun}"
[ -x "$BUN" ] || BUN="$(command -v bun)"
: "${ELYSIUM_RPC:=https://rpc.elysium.kinetiq.xyz}"
: "${HYPEREVM_UPSTREAM_RPC:=https://rpc.hyperliquid.xyz/evm}"

if [ -n "${FORK_PORTS:-}" ]; then
  # shellcheck disable=SC1090
  . "$FORK_SCRIPTS/ports.$FORK_PORTS.env"
fi
# shellcheck disable=SC1091
. "$FORK_SCRIPTS/ports.env"
export FORK_PORTS

mkdir -p "$LOGS" "$FORK_DIR/steps"
touch "$PIDS"

say() { printf '%s %s\n' "[fork]" "$*"; }
die() { printf '%s %s\n' "[fork] FAIL:" "$*" >&2; exit 1; }

pid_of() { awk -v n="$1" '$1 == n { p = $2 } END { if (p) print p }' "$PIDS"; }
alive() { local p; p="$(pid_of "$1")"; [ -n "$p" ] && kill -0 "$p" 2>/dev/null; }

# Name of the process listening on a port, or empty.
port_owner() { { lsof -nP -iTCP:"$1" -sTCP:LISTEN -Fc 2>/dev/null || true; } | awk '/^c/ { print substr($0, 2); exit }'; }
port_pid() { { lsof -nP -iTCP:"$1" -sTCP:LISTEN -Fp 2>/dev/null || true; } | awk '/^p/ { print substr($0, 2); exit }'; }

# Fails with the owner's process name if the port is taken by anything that is not our recorded process.
check_port() {
  local name="$1" port="$2" owner pid
  owner="$(port_owner "$port")"
  [ -z "$owner" ] && return 0
  pid="$(port_pid "$port")"
  if alive "$name" && [ "$(pid_of "$name")" = "$pid" ]; then return 0; fi
  die "port $port ($name) is taken by '$owner' (pid $pid); free it or pick other ports in ports.env"
}

# start_bg <name> <port> <command...>: starts a process in the background unless ours is already up.
start_bg() {
  local name="$1" port="$2"; shift 2
  if alive "$name"; then say "skip: $name already running (pid $(pid_of "$name"))"; return 0; fi
  check_port "$name" "$port"
  nohup "$@" >"$LOGS/$name.log" 2>&1 &
  local pid=$!
  grep -v "^$name " "$PIDS" >"$PIDS.tmp" 2>/dev/null || true
  mv "$PIDS.tmp" "$PIDS"
  echo "$name $pid" >>"$PIDS"
  say "started $name (pid $pid, port $port, log .fork/logs/$name.log)"
}

stop_one() {
  local name="$1" p i
  p="$(pid_of "$name")"
  if [ -n "$p" ] && kill -0 "$p" 2>/dev/null; then
    kill "$p" 2>/dev/null || true
    for i in 1 2 3 4 5 6 7 8 9 10; do kill -0 "$p" 2>/dev/null || break; sleep 1; done
    kill -0 "$p" 2>/dev/null && kill -9 "$p" 2>/dev/null
    say "stopped $name (pid $p)"
  fi
  grep -v "^$name " "$PIDS" >"$PIDS.tmp" 2>/dev/null || true
  mv "$PIDS.tmp" "$PIDS"
}

# wait_http <label> <command that succeeds when ready> [tries]
wait_for() {
  local label="$1" tries="${3:-60}" i
  for i in $(seq 1 "$tries"); do
    if eval "$2" >/dev/null 2>&1; then return 0; fi
    sleep 1
  done
  die "$label did not become ready (see .fork/logs)"
}

rpc_ok() { "$CAST" chain-id --rpc-url "http://127.0.0.1:$1" >/dev/null 2>&1; }
