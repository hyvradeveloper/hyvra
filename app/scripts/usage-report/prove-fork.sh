#!/bin/bash
# Fork proof of the usage report: own anvil (fork of Elysium as 31337), seed known activity, run the report, compare.
#   bash app/scripts/usage-report/prove-fork.sh [port 8805] [out dir]
# Needs `forge build` in contracts/. Stops only the anvil it started (by PID). Exit 0 = every count matches.
set -euo pipefail
PORT="${1:-8805}"
HERE="$(cd "$(dirname "$0")" && pwd)"
APP="$(cd "$HERE/../.." && pwd)"
OUT="${2:-$APP/.usage-proof}"
ELY="${ELYSIUM_RPC:-https://rpc.elysium.kinetiq.xyz}"
mkdir -p "$OUT"
~/.foundry/bin/anvil --fork-url "$ELY" --chain-id 31337 --port "$PORT" --hardfork cancun >"$OUT/anvil.log" 2>&1 &
PID=$!
trap 'kill "$PID" 2>/dev/null || true' EXIT
for _ in $(seq 1 30); do ~/.foundry/bin/cast chain-id --rpc-url "http://127.0.0.1:$PORT" >/dev/null 2>&1 && break; sleep 1; done
cd "$APP"
bun run scripts/usage-report/seed-fork.ts --rpc "http://127.0.0.1:$PORT" --out "$OUT"
bun run scripts/usage-report/usage-report.ts --rpc "http://127.0.0.1:$PORT" --deployment "$OUT/record.json" \
  --exclude "$OUT/exclude.json" --access-log "$OUT/api.log" --chunk 10 | tee "$OUT/report.txt"
bun run scripts/usage-report/usage-report.ts --rpc "http://127.0.0.1:$PORT" --deployment "$OUT/record.json" \
  --exclude "$OUT/exclude.json" --access-log "$OUT/api.log" --json >"$OUT/report.json"
bun -e '
const [r, e] = [process.argv[1], process.argv[2]].map((p) => JSON.parse(require("fs").readFileSync(p, "utf8")));
const got = {
  fromBlock: Number(r.chain.fromBlock), toBlock: Number(r.chain.toBlock), users: r.chain.users.length,
  excludedAccounts: r.chain.excludedAccounts.length, accountCreated: r.chain.perKind.accountCreated,
  reload: r.chain.perKind.reload, stake: r.chain.perKind.stake,
  access: { ips: r.accessLog.ips, requests: r.accessLog.requests, signIns: r.accessLog.signIns, excludedRequests: r.accessLog.excludedRequests },
};
const ok = JSON.stringify(got) === JSON.stringify(e);
console.log(ok ? "PROOF PASS: every count matches the seeded activity" : `PROOF FAIL\n got ${JSON.stringify(got)}\nwant ${JSON.stringify(e)}`);
process.exit(ok ? 0 : 1);
' "$OUT/report.json" "$OUT/expected.json"
