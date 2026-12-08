#!/bin/bash
# Todo 21: build the static site against the fork and serve web/out plus the /api rewrite on localhost:$WEB (this lane 8860, default 18300).
# Production entry point = the static export (output: "export"), not next dev. bash 3.2. Idempotent: a rerun rebuilds
# and restarts only the site server. Stop it with scripts/fork/down.sh (stops only the recorded PID).
#   FORK_PORTS=lane-backend /bin/bash scripts/fork/web-up.sh
set -euo pipefail
. "$(cd "$(dirname "$0")" && pwd)/lib/common.sh"
WEBDIR="$BACKEND/web"
[ -f "$WEBDIR/.env.fork" ] || cp "$WEBDIR/env.fork.example" "$WEBDIR/.env.fork"
curl -sf "http://127.0.0.1:$API/health" >/dev/null || die "the fork API is not up on $API (run scripts/fork/up.sh first)"
if alive web; then stop_one web; fi
check_port web "$WEB"
(
  cd "$WEBDIR"
  set -a; . ./.env.fork; set +a
  "$BUN" run build >"$LOGS/web-build.log" 2>&1
) || die "site build failed (see .fork/logs/web-build.log)"
[ -f "$WEBDIR/out/dashboard/index.html" ] || die "web/out has no dashboard page"
start_bg web "$WEB" env WEB="$WEB" API="$API" "$BUN" run "$FORK_SCRIPTS/web-server.ts"
wait_for web "curl -sf http://localhost:$WEB/dashboard/" 30
say "site ready: http://localhost:$WEB/dashboard/ (API origin from web/.env.fork)"
