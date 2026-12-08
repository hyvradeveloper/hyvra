#!/bin/bash
# Todo 20a: stop the fork environment. Stops only the PIDs recorded in .fork/pids (never pkill by pattern). Anvil
# dumps its state to .fork/state.json on exit, so up.sh brings the same deployments back. bash 3.2.
set -uo pipefail
. "$(cd "$(dirname "$0")" && pwd)/lib/common.sh"
for name in web worker api relay hypercore izipay sponsor alto anvil-hevm anvil-ely; do stop_one "$name"; done
say "down"
