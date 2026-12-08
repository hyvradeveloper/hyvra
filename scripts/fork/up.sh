#!/bin/bash
# Todo 20a: bring up the Elysium fork environment. Idempotent: a second run prints "skip" for every finished step
# and changes no state. bash 3.2. Ports: scripts/fork/ports.env (FORK_PORTS=<profile> for a worktree lane).
#   /bin/bash scripts/fork/up.sh          stop: scripts/fork/down.sh     fresh fork at the live head: reset.sh
# Order: anvil (Elysium 31337, HyperEVM 31338) -> prep (chain facts, 7702 code cleared, ArbSys shim, P-256 at 0x100
# with vectors) -> warm reads -> ForkDeploy (phase-1 deploy + VerifyingPaymaster) -> post-deploy check (DEP-2) ->
# env files -> fund -> Alto -> sponsor proxy -> mocks -> database -> API + worker -> health.
set -euo pipefail
. "$(cd "$(dirname "$0")" && pwd)/lib/common.sh"

for t in "$CAST" "$ANVIL" "$FORGE" "$BUN"; do [ -x "$t" ] || die "missing tool $t"; done
for pair in "anvil-ely:$ELY_FORK" "anvil-hevm:$HEVM_FORK" "alto:$BUNDLER" "sponsor:$SPONSOR" "api:$API" \
  "izipay:$IZIPAY_MOCK" "hypercore:$HYPERCORE_MOCK" "relay:$RELAY_MOCK"; do
  check_port "${pair%%:*}" "${pair##*:}"
done
ELY="http://127.0.0.1:$ELY_FORK"

# 1. anvils. --state keeps deployments across down/up; --fork-retry-backoff and the compute-units cap keep the public
#    RPC from timing out under load (F28 note).
FORK_FLAGS="--retries 10 --fork-retry-backoff 1000 --compute-units-per-second 100 --timeout 60000"
# shellcheck disable=SC2086
start_bg anvil-ely "$ELY_FORK" "$ANVIL" --fork-url "$ELYSIUM_RPC" --chain-id 31337 --hardfork cancun --block-time 1 \
  --port "$ELY_FORK" --state "$FORK_DIR/state.json" --config-out "$FORK_DIR/anvil-ely.json" $FORK_FLAGS
# shellcheck disable=SC2086
start_bg anvil-hevm "$HEVM_FORK" "$ANVIL" --fork-url "$HYPEREVM_UPSTREAM_RPC" --chain-id 31338 --hardfork cancun \
  --port "$HEVM_FORK" --config-out "$FORK_DIR/anvil-hevm.json" $FORK_FLAGS
wait_for "anvil-ely" "rpc_ok $ELY_FORK" 90
wait_for "anvil-hevm" "rpc_ok $HEVM_FORK" 90
chmod 600 "$FORK_DIR"/anvil-*.json
[ "$("$CAST" chain-id --rpc-url "$ELY")" = "31337" ] || die "Elysium fork chain id is not 31337"
[ "$("$CAST" chain-id --rpc-url "http://127.0.0.1:$HEVM_FORK")" = "31338" ] || die "HyperEVM fork chain id is not 31338"
if [ ! -f "$FORK_DIR/steps/fork-block.done" ]; then
  "$CAST" block-number --rpc-url "$ELYSIUM_RPC" >"$FORK_DIR/steps/fork-block.done"
  say "forked Elysium at block $(cat "$FORK_DIR/steps/fork-block.done") (live head when anvil started)"
else
  say "skip: fork block $(cat "$FORK_DIR/steps/fork-block.done") recorded"
fi

# 2. prep (idempotent, prints skip)
"$BUN" run "$APP/scripts/fork/prep.ts"

# 3. warm the slots the runs read (public RPCs keep about 10 to 15 min of state): guard pools (F25, F26), tokens
for pool in 0x97796D80b6A1db78632f7451196b04f307329EB6 0xd329b88ba62483918c3f6c9421178345cf9eebc2 \
  0x180aa783d1cffc984cecb27b710686146a8905db; do
  "$CAST" call "$pool" "slot0()" --rpc-url "$ELY" >/dev/null 2>&1 || true
  "$CAST" call "$pool" "liquidity()(uint128)" --rpc-url "$ELY" >/dev/null 2>&1 || true
done

# 4. ForkDeploy (the shipped phase-1 deployAll, real USDC/kHYPE/Kyber) + VerifyingPaymaster
RECORD="$APP/deployments/31337-fork.json"
DEPLOYER="$(awk -F= '/^DEPLOYER=/ { print $2 }' "$BACKEND/contracts/config/roles-31337.env")"
PM_SIGNER="$(python3 -c "import json;print(json.load(open('$FORK_DIR/anvil-ely.json'))['available_accounts'][8])")"
deployed() {
  [ -f "$RECORD" ] || return 1
  local esc pm
  esc="$(python3 -c "import json;print(json.load(open('$RECORD'))['phase1']['addresses']['reloadEscrow'])")"
  pm="$(python3 -c "import json;print(json.load(open('$RECORD')).get('forkVerifyingPaymaster',''))")"
  [ -n "$pm" ] && [ "$("$CAST" codesize "$esc" --rpc-url "$ELY")" != "0" ] && [ "$("$CAST" codesize "$pm" --rpc-url "$ELY")" != "0" ]
}
if deployed; then
  say "skip: ForkDeploy (record and code present)"
else
  (
    cd "$BACKEND/contracts"
    set -a; . config/roles-31337.env; set +a
    FORK=1 ALLOW_EOA_ROLES=1 REPLACE_RECORD=1 PAYMASTER_SIGNER="$PM_SIGNER" \
      DEPLOY_BLOCK="$("$CAST" block-number --rpc-url "$ELY")" DEPLOY_COMMIT="$(git rev-parse --short HEAD)" \
      "$FORGE" script script/ForkDeploy.s.sol --sig "runFork()" --rpc-url "$ELY" --broadcast --unlocked \
      --sender "$DEPLOYER" >"$LOGS/forkdeploy.log" 2>&1
  ) || die "ForkDeploy failed (see .fork/logs/forkdeploy.log)"
  deployed || die "ForkDeploy left no code at the recorded addresses"
  say "ForkDeploy done: $RECORD"
fi

# 5. post-deploy check (DEP-2), read-only, every run
(cd "$BACKEND/contracts" && "$FORGE" build >/dev/null 2>&1) || die "forge build failed"
(cd "$APP" && "$BUN" run scripts/verify-deploy.ts --rpc "$ELY" --manifest deployments/31337-fork.json \
  --deployer "$DEPLOYER" --allow-eoa-roles >"$LOGS/verify-deploy.log" 2>&1) \
  || die "post-deploy check failed (see .fork/logs/verify-deploy.log)"
say "post-deploy check: $(grep -c -i 'ok' "$LOGS/verify-deploy.log") ok lines, 0 FAIL"

# 6. env files (skip if present), then fund the hot roles, executor, keeper and Alto's utility wallet
ENVF="$FORK_DIR/backend.env.fork"
FUND_LINE="$("$BUN" run "$APP/scripts/fork/envfile.ts" | tee "$LOGS/envfile.log" | awk '/^FUND / { sub(/^FUND /, ""); print }')"
grep -v '^FUND ' "$LOGS/envfile.log" | sed 's/^/[fork] /'
# shellcheck disable=SC2086
"$BUN" run "$APP/scripts/fork/fund.ts" --hype 1000 --usdc 10000 $FUND_LINE

# 7. Alto (pinned @pimlico/alto from app/package.json), the sponsor proxy, the mocks
start_bg alto "$BUNDLER" "$APP/node_modules/.bin/alto" --config "$FORK_DIR/alto.json"
wait_for alto "curl -sf -X POST -H 'content-type: application/json' --data '{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"eth_supportedEntryPoints\",\"params\":[]}' http://127.0.0.1:$BUNDLER | grep -qi 71727de22e5e9d8baf0edac6f37da032" 120
start_bg sponsor "$SPONSOR" env HYVRA_ENV=fork "$BUN" run "$APP/scripts/fork/sponsor-proxy.ts"
start_bg izipay "$IZIPAY_MOCK" "$BUN" --env-file="$ENVF" run "$APP/scripts/fork/mocks/izipay.ts"
start_bg hypercore "$HYPERCORE_MOCK" "$BUN" run "$APP/scripts/fork/mocks/hypercore.ts"
start_bg relay "$RELAY_MOCK" "$BUN" run "$APP/scripts/fork/mocks/relay.ts"
wait_for sponsor "curl -sf http://127.0.0.1:$SPONSOR/__mock/state" 30
wait_for izipay "curl -sf http://127.0.0.1:$IZIPAY_MOCK/__mock/state" 30
wait_for hypercore "curl -sf http://127.0.0.1:$HYPERCORE_MOCK/__mock/state" 30
wait_for relay "curl -sf http://127.0.0.1:$RELAY_MOCK/__mock/state" 30

# 8. database (its own db) and migrations
if psql -lqt | cut -d'|' -f1 | tr -d ' ' | grep -qx "$FORK_DB"; then :; else createdb "$FORK_DB"; say "created database $FORK_DB"; fi
if [ -f "$FORK_DIR/steps/migrate.done" ]; then say "skip: migrations ran on $FORK_DB"; else
  (cd "$APP" && "$BUN" --env-file="$ENVF" run src/migrate.ts >"$LOGS/migrate.log" 2>&1) || die "migrate failed (see .fork/logs/migrate.log)"
  date -u +%FT%TZ >"$FORK_DIR/steps/migrate.done"; say "migrations applied on $FORK_DB"
fi

# 9. API and worker from the shipped entry points
cd "$APP"
# The API's passkey path sponsors through the fork's sponsor proxy (BUNDLER_MODE=pimlico, the proxy answers
# pm_sponsorUserOperation), so a 0-HYPE account can claim a number, link HyperCore and pay. The worker's keeper stays
# on alto: sessionOp.ts reaches the sponsor through ALTO_URL (the proxy) and, in pimlico mode, would call the real host.
start_bg api "$API" env ROLE=api BUNDLER_MODE=pimlico PIMLICO_BASE_URL="http://127.0.0.1:$SPONSOR" PIMLICO_API_KEY=fork-sponsor-proxy "$BUN" --env-file="$ENVF" run src/bin/server.ts
start_bg worker 0 env ROLE=worker "$BUN" --env-file="$ENVF" run src/bin/worker.ts
wait_for api "curl -sf http://127.0.0.1:$API/health" 60
sleep 2
alive worker || die "worker exited (see .fork/logs/worker.log)"

say "healthy: anvil-ely $ELY_FORK, anvil-hevm $HEVM_FORK, alto $BUNDLER, sponsor $SPONSOR, api $API, worker, izipay $IZIPAY_MOCK, hypercore $HYPERCORE_MOCK, relay $RELAY_MOCK, db $FORK_DB, redis db $FORK_REDIS_DB"
curl -s "http://127.0.0.1:$API/health" >"$FORK_DIR/health.json" || true
