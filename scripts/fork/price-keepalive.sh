#!/bin/bash
# Todo 21b: the fork's runner is not armed, so no live HYPE price reaches the sponsor and the constant price stamped at
# the API's start goes stale after 10 min (priceFresh), which stops all sponsoring for a long browser pass. This keeps
# the key the worker's runner:price job would write (runner/price.ts: "<usdMicros>:<ms>", the constant 60 USD) fresh
# every 30 s, on this lane's Redis db only. Foreground loop; web-pass.sh starts it and stops it by PID.
#   FORK_PORTS=lane-backend /bin/bash scripts/fork/price-keepalive.sh
set -uo pipefail
. "$(cd "$(dirname "$0")" && pwd)/lib/common.sh"
case "$FORK_REDIS_DB" in 0) die "refusing redis db 0" ;; esac
while :; do
  redis-cli -n "$FORK_REDIS_DB" set runner:price:hype "60000000:$(( $(date +%s) * 1000 ))" EX 3600 >/dev/null
  sleep 30
done
