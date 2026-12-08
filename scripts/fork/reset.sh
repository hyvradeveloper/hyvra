#!/bin/bash
# Todo 20a: a fresh fork at the live Elysium head (chain-facts F28: Kyber RFQ legs expire about 5 min after the build,
# so re-fork before Kyber flows and never leave the fork clock ahead of wall time). Stops our PIDs, removes the fork
# state, step markers, env files and the fork deployment record, drops the fork database, then runs up.sh.
#   /bin/bash scripts/fork/reset.sh [--no-up]
set -euo pipefail
. "$(cd "$(dirname "$0")" && pwd)/lib/common.sh"
/bin/bash "$FORK_SCRIPTS/down.sh"
rm -rf "$FORK_DIR/steps" "$FORK_DIR/state.json" "$FORK_DIR/backend.env.fork" "$FORK_DIR/alto.json" \
  "$FORK_DIR/anvil-ely.json" "$FORK_DIR/anvil-hevm.json" "$FORK_DIR/rows" "$APP/deployments/31337-fork.json"
case "$FORK_DB" in hyvra_fork|hyvra_*_test) dropdb --if-exists "$FORK_DB" ;; *) die "refusing to drop $FORK_DB" ;; esac
redis-cli -n "$FORK_REDIS_DB" flushdb >/dev/null
say "reset: fork state, records, database $FORK_DB and redis db $FORK_REDIS_DB cleared"
[ "${1:-}" = "--no-up" ] || exec /bin/bash "$FORK_SCRIPTS/up.sh"
