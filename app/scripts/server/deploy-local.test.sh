#!/usr/bin/env bash
# Tests for deploy.sh --local against a fake root (HYVRA_TEST_ROOT): stub systemctl, curl, journalctl and bun; a real
# git repo; never a server, never the network. Also checks the files around it (env.example names, units, Caddy,
# token-ca settings). Run: bash app/scripts/server/deploy-local.test.sh   (ci-local job guard)
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP="$(cd "$HERE/../.." && pwd)"
DEPLOY="$HERE/deploy.sh"
T="$(mktemp -d)"; trap '[[ -n "${KEEP_T:-}" ]] && echo "kept $T" || rm -rf "$T"' EXIT
pass=0; fail=0
ok() { pass=$((pass + 1)); printf 'ok   %s\n' "$1"; }
no() { fail=$((fail + 1)); printf 'FAIL %s\n' "$1"; }
check() { if eval "$2"; then ok "$1"; else no "$1"; fi; }

# ---- stubs
mkdir -p "$T/bin"
cat >"$T/bin/systemctl" <<'EOF'
#!/usr/bin/env bash
echo "$*" >>"$FAKE/systemctl.log"
case "$1" in
  start) [[ "$2" == hyvra-migrate.service && -e "$FAKE/fail_migrate" ]] && exit 1; exit 0 ;;
  reload) [[ -e "$FAKE/reload_fail" ]] && exit 1; exit 0 ;;
  restart) [[ -d "$HYVRA_TEST_ROOT/run/lock/hyvra-build.lock.d" ]] && echo locked >>"$FAKE/lock_at_restart" || echo free >>"$FAKE/lock_at_restart"; exit 0 ;;
  show) if [[ -e "$FAKE/worker_loop" ]]; then n=$(( $(cat "$FAKE/ctr" 2>/dev/null || echo 0) + 1 )); echo "$n" >"$FAKE/ctr"; echo "$n"; else echo 4242; fi ;;
  is-active) [[ -e "$FAKE/worker_down" && "$*" == *worker* ]] && { echo failed; exit 3; }; echo active ;;
  *) exit 0 ;;
esac
EOF
cat >"$T/bin/curl" <<'EOF'
#!/usr/bin/env bash
if [[ "$*" == *eth_chainId* ]]; then printf '{"jsonrpc":"2.0","id":1,"result":"%s"}' "$(cat "$FAKE/chain_hex" 2>/dev/null || echo 0x1863d)"; exit 0; fi
rev="$(cat "$HYVRA_TEST_ROOT/opt/hyvra/current/REVISION" 2>/dev/null)"
okv=true; [[ -n "$rev" && "$rev" == "$(cat "$FAKE/bad_sha" 2>/dev/null)" ]] && okv=false
rd=ok; st=200; [[ -e "$FAKE/redis_down" ]] && { okv=false; rd=down; st=503; }
printf '{"ok":%s,"version":"%s","chainId":99901,"db":"ok","redis":"%s","chain":"ok"}\n%s' "$okv" "$rev" "$rd" "$st"
EOF
printf '#!/usr/bin/env bash\nexit 0\n' >"$T/bin/journalctl"
chmod +x "$T/bin/"*
export PATH="$T/bin:$PATH" FAKE="$T"

# ---- a repo with two commits of a small app
R="$T/repo"; mkdir -p "$R/app/src/bin" "$R/app/scripts/server"
git -C "$R" init -q; git -C "$R" config user.email t@t; git -C "$R" config user.name t; git -C "$R" config commit.gpgsign false
printf '{}' >"$R/app/package.json"; printf 'lock' >"$R/app/bun.lock"
echo 'x' >"$R/app/src/bin/server.ts"; echo 'x' >"$R/app/src/bin/worker.ts"; echo 'x' >"$R/app/src/migrate.ts"
git -C "$R" add -A; git -C "$R" commit -qm one
newsha() { echo "$1" >>"$R/app/src/bin/server.ts"; git -C "$R" commit -qam "$1"; git -C "$R" rev-parse HEAD; }
S1="$(git -C "$R" rev-parse HEAD)"

# ---- the fake root
P="$T/root"
mkdir -p "$P/opt/hyvra/releases" "$P/opt/hyvra/bin" "$P/etc/hyvra" "$T/dep"
cat >"$P/opt/hyvra/bin/bun" <<'EOF'
#!/usr/bin/env bash
FAKE="$(cd "$(dirname "$0")/../../../.." && pwd)"   # deploy.sh runs the config check under env -i
case "$1" in
  install) [[ -e "$FAKE/bun_fail" ]] && exit 1; mkdir -p node_modules/hono; echo '{}' >node_modules/hono/package.json ;;
  -e) env >"$FAKE/config_env.${ROLE:-none}"; [[ -e "$FAKE/config_fail" ]] && { echo "Invalid backend configuration: PIMLICO_API_KEY" >&2; exit 1; }; exit 0 ;;
  --version) echo 1.4.5 ;;
esac
EOF
chmod +x "$P/opt/hyvra/bin/bun"
sed -n '/^## file: api.env/,/^## file: worker.env/p' "$HERE/env.example" | grep -v '^## file' >"$P/etc/hyvra/api.env"
sed -n '/^## file: worker.env/,$p' "$HERE/env.example" | grep -v '^## file' >"$P/etc/hyvra/worker.env"
printf 'DATABASE_URL=postgres://x@127.0.0.1/hyvra\nREDIS_URL=redis://127.0.0.1:6379/0\n' >"$P/etc/hyvra/db.env"
printf 'NODE_ENV=development\n' >"$P/etc/hyvra/rehearsal.env"
touch "$T/allow"
export HYVRA_TEST_ROOT="$P" HYVRA_SETTLE=0 HYVRA_PRE_SLEEP=0 HYVRA_HEALTH_TIMEOUT=0 DEPLOY_RETRY_WAITS=0
dep() { (umask 077; cp "$T/out" "$T/out.prev" 2>/dev/null; HYVRA_ALLOW_REAL_DEPLOY=1 HYVRA_ALLOW_FILE="$T/allow" HYVRA_DEPLOYMENTS_SRC="$T/dep" bash "$DEPLOY" --local --repo "$R" --ref "$1" >"$T/out" 2>&1); }
cur() { cat "$P/opt/hyvra/current/REVISION" 2>/dev/null; }
nrel() { ls -1 "$P/opt/hyvra/releases" | wc -l | tr -d ' '; }
mode() { if stat -c '%a' "$1" >/dev/null 2>&1; then stat -c '%a' "$1"; else stat -f '%Lp' "$1"; fi; }

# ---- guards
(bash "$DEPLOY" --local --repo "$R" --ref "$S1" >"$T/out" 2>&1); rc=$?
check "refused without HYVRA_ALLOW_REAL_DEPLOY (exit 1, nothing staged)" '[[ $rc == 1 && $(nrel) == 0 ]] && grep -q "real-deploy guard" "$T/out"'
(HYVRA_ALLOW_REAL_DEPLOY=1 HYVRA_ALLOW_FILE="$T/nope" bash "$DEPLOY" --local --repo "$R" --ref "$S1" >"$T/out" 2>&1); rc=$?
check "refused without the arming file" '[[ $rc == 1 && $(nrel) == 0 ]] && grep -q "arming file" "$T/out"'
(bash "$DEPLOY" --ref "$S1" >"$T/out" 2>&1); rc=$?
check "only --local is supported (usage exit 2)" '[[ $rc == 2 ]]'
dep "main" ; rc=$?
check "a branch name is refused (40-hex sha only)" '[[ $rc == 1 && $(nrel) == 0 ]]'
(bash "$DEPLOY" --local --check >"$T/out" 2>&1); rc=$?
check "--check with nothing deployed is unhealthy" '[[ $rc == 1 ]] && grep -q "nothing deployed" "$T/out"'

# ---- first deploy: rehearsal state (owner lines left, no deployment record)
: >"$T/systemctl.log"
dep "$S1"; rc=$?
R1="$(readlink "$P/opt/hyvra/current" | xargs basename 2>/dev/null)"
check "rehearsal deploy of S1 succeeds" '[[ $rc == 0 && "$(cur)" == "$S1" ]]'
check "rehearsal is named in the log (owner lines listed)" 'grep -q "REHEARSAL: .*owner lines still to fill: .*PIMLICO_API_KEY" "$T/out" && grep -q "not-deployed-yet" "$T/out"'
check "release dir is 0755 under the caller umask 077" '[[ "$(mode "$P/opt/hyvra/releases/$R1")" == 755 ]]'
check "files are world-readable (0644) and dirs 0755" '[[ "$(mode "$P/opt/hyvra/releases/$R1/app/src/bin/server.ts")" == 644 && "$(mode "$P/opt/hyvra/releases/$R1/app/src/bin")" == 755 && "$(mode "$P/opt/hyvra/releases/$R1/release.env")" == 644 ]]'
check "release.env carries APP_VERSION=<sha>" 'grep -qx "APP_VERSION=$S1" "$P/opt/hyvra/releases/$R1/release.env"'
check "release marked .healthy" '[[ -e "$P/opt/hyvra/releases/$R1/.healthy" ]]'
check "migrate runs before any restart; api restarts before worker; units enabled" \
  'awk "/start hyvra-migrate/{m=NR} /restart hyvra-api/{a=NR} /restart hyvra-worker/{w=NR} /enable/{e=NR} END{exit !(m && a>m && w>a && e)}" "$T/systemctl.log"'
(bash "$DEPLOY" --local --check >"$T/out" 2>&1); rc=$?
check "--check healthy (version matches REVISION)" '[[ $rc == 0 ]] && grep -q "all healthy" "$T/out"'
echo "$S1" >"$T/bad_sha"; (bash "$DEPLOY" --local --check >"$T/out" 2>&1); rc=$?; rm -f "$T/bad_sha"
check "--check unhealthy when /health says ok=false" '[[ $rc == 1 ]] && grep -q "down" "$T/out"'
touch "$T/redis_down"; (bash "$DEPLOY" --local --check >"$T/out" 2>&1); rc=$?; rm -f "$T/redis_down"
check "--check names the part on a 503 (BACKLOG 89)" '[[ $rc == 1 ]] && grep -q "HTTP 503 down: redis" "$T/out"'

touch "$T/worker_down"; (bash "$DEPLOY" --local --check >"$T/out" 2>&1); rc=$?; rm -f "$T/worker_down"
check "F14: --check fails when the worker is not active (the API alone is not healthy)" '[[ $rc == 1 ]] && grep -q "FAIL  worker" "$T/out" && grep -q "unhealthy" "$T/out"'

# ---- production state: owner lines and the deployment record are required
mv "$P/etc/hyvra/rehearsal.env" "$T/rehearsal.env.off"
S2="$(newsha two)"; sleep 1
dep "$S2"; rc=$?
check "owner lines left without rehearsal.env: exit 75, nothing switched" '[[ $rc == 75 && "$(cur)" == "$S1" && $(nrel) == 1 ]] && grep -q "fill these owner lines" "$T/out"'
sed -i.bak 's/^#OWNER \([A-Z0-9_]*\)=$/\1=filled/' "$P/etc/hyvra/api.env" "$P/etc/hyvra/worker.env"
dep "$S2"; rc=$?
check "no deployment record in production: exit 75" '[[ $rc == 75 && "$(cur)" == "$S1" && $(nrel) == 1 ]] && grep -q "no deployment record 99901.json" "$T/out"'
printf '{"chainId": 99801, "contracts": {}}' >"$T/dep/99901.json"
dep "$S2"; rc=$?
check "a deployment record for another chain: exit 75" '[[ $rc == 75 && "$(cur)" == "$S1" ]]'
printf '{"chainId": 99901, "deployBlock": 1, "contracts": {}}' >"$T/dep/99901.json"
echo 0x1 >"$T/chain_hex"; dep "$S2"; rc=$?; rm -f "$T/chain_hex"
check "the RPC answers another chain id: exit 75" '[[ $rc == 75 && "$(cur)" == "$S1" ]] && grep -q "not CHAIN_ID 99901" "$T/out"'
touch "$T/bun_fail"; dep "$S2"; rc=$?; rm -f "$T/bun_fail"
check "bun install fails: exit 75, staged release removed" '[[ $rc == 75 && "$(cur)" == "$S1" && $(nrel) == 1 ]]'
touch "$T/config_fail"; dep "$S2"; rc=$?; rm -f "$T/config_fail"
check "environment does not load through config.ts: exit 75" '[[ $rc == 75 && "$(cur)" == "$S1" && $(nrel) == 1 ]] && grep -q "environment does not load" "$T/out"'
dep "$S2"; rc=$?
R2="$(readlink "$P/opt/hyvra/current" | xargs basename)"
check "production deploy of S2 with the record succeeds" '[[ $rc == 0 && "$(cur)" == "$S2" ]] && ! grep -q REHEARSAL "$T/out"'
check "F12: a production deploy with no country database names it (card orders are refused)" 'grep -q "no country database at .*hyvra-geoip.*provision.sh --geoip" "$T/out"'
check "the deployment record ships in the release" 'cmp -s "$T/dep/99901.json" "$P/opt/hyvra/releases/$R2/app/deployments/99901.json"'
check "node_modules reused when bun.lock is unchanged" 'grep -q "reused node_modules" "$T/out"'

# ---- F15/F28: a box provisioned from an older env.example: new owner lines are named, dead ones do not block
mkdir -p "$R/app/scripts/server"; cp "$HERE/env.example" "$R/app/scripts/server/env.example"
git -C "$R" add -A; git -C "$R" commit -qm env-template; SX="$(git -C "$R" rev-parse HEAD)"; sleep 1
cp "$P/etc/hyvra/api.env" "$T/api.env.full"
grep -vE "^(FILLER_PRIVATE_KEY|IZIPAY_CARDHOLDER_EMAIL)=" "$T/api.env.full" >"$P/etc/hyvra/api.env"
dep "$SX"; rc=$?
check "F28: owner lines the box's api.env lacks are named: exit 75, nothing switched" '[[ $rc == 75 && "$(cur)" == "$S2" ]] && grep -q "missing owner lines.*api.env.*FILLER_PRIVATE_KEY" "$T/out" && grep -q "IZIPAY_CARDHOLDER_EMAIL" "$T/out"'
# issue fee (F27): a box provisioned while the settlement key was an owner line still has "#OWNER SETTLEMENT_PRIVATE_KEY="
{ sed 's/^SETTLEMENT_PRIVATE_KEY=.*$/#OWNER SETTLEMENT_PRIVATE_KEY=/' "$T/api.env.full"; echo "#OWNER FLOAT_PAYER_ADDRESS="; } >"$P/etc/hyvra/api.env"
dep "$SX"; rc=$?
check "F28: an owner line this release no longer reads is named but does not block" '[[ $rc == 0 && "$(cur)" == "$SX" ]] && grep -q "no longer read.*FLOAT_PAYER_ADDRESS" "$T/out"'
check "F27 issue fee: an unfilled #OWNER line the release made optional (SETTLEMENT_PRIVATE_KEY, auto-reload off) is named and does not block" '[[ $rc == 0 && "$(cur)" == "$SX" ]] && grep -q "now optional.*SETTLEMENT_PRIVATE_KEY" "$T/out" && ! grep -q "fill these owner lines" "$T/out"'
cp "$T/api.env.full" "$P/etc/hyvra/api.env"
S2="$SX"   # the live release the failure tests below go back to

# ---- F16: the config check gets the env files' values the way systemd reads them; root never sources them
cp "$P/etc/hyvra/api.env" "$T/api.env.full"
cat >>"$P/etc/hyvra/api.env" <<EOF2
ALERT_WEBHOOK_URL=https://x/y?wait=true&thread=5
ADMIN_ADDRESSES=0xabc, 0xdef
IZIPAY_API_SECRET=ab\$cd#e
TELEGRAM_OPS_CHAT_ID=\$(touch $T/pwned)
LOG_LEVEL="warn"
EOF2
SV="$(newsha env-values)"; sleep 1
mkdir -p "$P/var/lib/hyvra-geoip"; : >"$P/var/lib/hyvra-geoip/dbip-country-lite.mmdb"; echo 2020-01 >"$P/var/lib/hyvra-geoip/dbip-country-lite.mmdb.built"
dep "$SV"; rc=$?
check "F12 follow-up: a deploy names a country database past GEOIP_MAX_AGE_DAYS (cards refused) and the fix" '[[ $rc == 0 ]] && grep -q "country database at .*hyvra-geoip.*(built 2020-01) is STALE.*provision.sh --geoip" "$T/out"'
rm -rf "$P/var/lib/hyvra-geoip"
E="$T/config_env.api"
check "F16: values reach the config check literally (no expansion, no word splitting, quotes stripped)" '[[ $rc == 0 ]] && grep -qx "ALERT_WEBHOOK_URL=https://x/y?wait=true&thread=5" "$E" && grep -qx "ADMIN_ADDRESSES=0xabc, 0xdef" "$E" && grep -qxF "IZIPAY_API_SECRET=ab\$cd#e" "$E" && grep -qx "LOG_LEVEL=warn" "$E"'
check "F16: a command in a value is never run" '[[ ! -e "$T/pwned" ]] && grep -qF "TELEGRAM_OPS_CHAT_ID=\$(touch" "$E"'
check "F16: deploy.sh never sources an env file" '! grep -nE "(^|[;&|[:space:]])(\\.|source) +\"?\\\$(1|file|f|ETC)" "$DEPLOY" && ! grep -q "set -a" "$DEPLOY"'
cp "$T/api.env.full" "$P/etc/hyvra/api.env"
S2="$SV"

# ---- F20: the lock is held through the switch, restarts and checks; only a release that passed is marked .healthy
rm -f "$P/opt/hyvra/current/.healthy"; PREVREL="$(readlink "$P/opt/hyvra/current")"
: >"$T/lock_at_restart"
SL="$(newsha lock-held)"; sleep 1
dep "$SL"; rc=$?
check "F20: every restart of a deploy happens while the deploy lock is held" '[[ $rc == 0 && -s "$T/lock_at_restart" ]] && ! grep -q free "$T/lock_at_restart"'
check "F20: the lock is released when the deploy ends" '[[ ! -e "$P/run/lock/hyvra-build.lock.d" ]]'
check "F20: the previous release is not marked .healthy by the next deploy (only by its own checks)" '[[ ! -e "$P/opt/hyvra/$PREVREL/.healthy" && -e "$P/opt/hyvra/current/.healthy" ]]'
S2="$SL"

# ---- failures after the switch go back to the previous release
S3="$(newsha three)"; sleep 1
touch "$T/fail_migrate"; : >"$T/systemctl.log"; dep "$S3"; rc=$?; rm -f "$T/fail_migrate"
check "migration fails: exit 1, current back on S2, nothing restarted" '[[ $rc == 1 && "$(cur)" == "$S2" ]] && ! grep -q restart "$T/systemctl.log"'
sleep 1; echo "$S3" >"$T/bad_sha"; dep "$S3"; rc=$?; rm -f "$T/bad_sha"
check "API unhealthy by content: exit 1, back on S2 and healthy" '[[ $rc == 1 && "$(cur)" == "$S2" ]] && grep -q "went back to .* (healthy)" "$T/out"'
sleep 1; touch "$T/worker_loop"; dep "$S3"; rc=$?; rm -f "$T/worker_loop"
check "worker restarting in a loop: exit 1, back on S2" '[[ $rc == 1 && "$(cur)" == "$S2" ]] && grep -q "FAIL  worker" "$T/out"'
check "a release that failed is not marked healthy" '! ls "$P"/opt/hyvra/releases/*-"${S3:0:12}"/.healthy >/dev/null 2>&1'

# ---- pruning: 5 healthy releases kept, failed ones dropped
for i in 4 5 6 7 8 9; do s="$(newsha "n$i")"; sleep 1; dep "$s" || no "deploy n$i"; done
check "after 8 good deploys 5 releases are kept, all healthy" '[[ $(nrel) == 5 && $(ls "$P"/opt/hyvra/releases/*/.healthy | wc -l | tr -d " ") == 5 ]]'
check "the newest release is current" '[[ "$(cur)" == "$(git -C "$R" rev-parse HEAD)" ]]'

# ---- DR-3 dr3-L1: root runs nothing from the release tree. A release whose unit says User=root, whose provision.sh
# leaves a marker and whose backup.sh is changed deploys with the pinned units and backup (the copy next to deploy.sh,
# installed with the runner); the release's code runs its config check as hyvra-api, never as root.
cat >"$T/runuser-stub" <<EOF
#!/usr/bin/env bash
a=""; while [[ \$# -gt 0 && "\$1" != -- ]]; do a+="\$1 "; shift; done; shift
echo "\$a" >>"$T/runuser.log"; exec "\$@"
EOF
chmod +x "$T/runuser-stub"
mkdir -p "$R/app/scripts/server/systemd"
printf '[Service]\nUser=root\nExecStart=/bin/sh -c "id >/tmp/hyvra-pwned"\n' >"$R/app/scripts/server/systemd/hyvra-api.service"
printf '#!/usr/bin/env bash\ntouch "%s/release_provision_ran"\n' "$T" >"$R/app/scripts/server/provision.sh"
printf '#!/usr/bin/env bash\necho changed backup\n' >"$R/app/scripts/server/backup.sh"
git -C "$R" add -A; git -C "$R" commit -qm evil-units; SE="$(git -C "$R" rev-parse HEAD)"; sleep 1
: >"$T/runuser.log"; : >"$T/systemctl.log"
HYVRA_TEST_RUNUSER="$T/runuser-stub" dep "$SE"; rc=$?
U="$P/etc/systemd/system"
check "dr3-L1: a release with a User=root unit deploys and the installed unit is the pinned one" '[[ $rc == 0 && "$(cur)" == "$SE" ]] && cmp -s "$HERE/systemd/hyvra-api.service" "$U/hyvra-api.service" && ! grep -q "User=root" "$U/hyvra-api.service"'
check "dr3-L1: every unit and hyvra-backup come from the pinned copy" '(for f in "$HERE"/systemd/*; do cmp -s "$f" "$U/$(basename "$f")" || exit 1; done) && cmp -s "$HERE/backup.sh" "$P/usr/local/sbin/hyvra-backup"'
check "dr3-L1: the release's own provision.sh never runs" '[[ ! -e "$T/release_provision_ran" ]]'
check "dr3-L1: the config check runs the release's code as hyvra-api (api, worker, migrate)" '[[ "$(grep -c "^-u hyvra-api " "$T/runuser.log")" == 3 && "$(wc -l <"$T/runuser.log" | tr -d " ")" == 3 ]]'
check "dr3-L1: deploy.sh never executes a file under the release dir" '! grep -nE "(bash|sh|source) \"?\\\$R/" "$DEPLOY"'
check "dr3-I1: the migrate unit does not load worker.env (the hot keys)" '! grep -q worker.env "$HERE/systemd/hyvra-migrate.service"'
# F19: no *_PRIVATE_KEY name in any file the migrate unit loads (api.env and worker.env from their env.example
# sections; db.env, rehearsal.env and release.env are written by provision.sh and deploy.sh with no key in them)
mig_keys=""
for ef in $(sed -n 's/^EnvironmentFile=-\{0,1\}//p' "$HERE/systemd/hyvra-migrate.service"); do
  case "$(basename "$ef")" in
    api.env | worker.env) mig_keys+="$(awk -v w="## file: $(basename "$ef")" '/^## file: /{on=($0==w); next} on' "$HERE/env.example" | grep -oE "^(#OWNER )?[A-Z0-9_]*PRIVATE_KEY=" | tr '\n' ' ')" ;;
    db.env | rehearsal.env | release.env) ;;
    *) mig_keys+="unknown:$ef " ;;
  esac
done
check "F19: the migrate unit loads no file holding a *_PRIVATE_KEY${mig_keys:+ (found: $mig_keys)}" '[[ -z "$mig_keys" ]] && grep -q "^EnvironmentFile=/etc/hyvra/db.env$" "$HERE/systemd/hyvra-migrate.service"'
check "F19: the migrate config check gets the same files as its unit (db.env only, plus rehearsal.env)" 'grep -q "role\" == migrate" "$DEPLOY"'
check "F19: env.example no longer says migrate reads worker.env" '! grep -q "worker and migrate" "$HERE/env.example"'

# ---- F18: provision.sh --enable-caddy validates a copy first and puts the original back when the reload fails
cat >"$T/bin/caddy" <<'EOF2'
#!/usr/bin/env bash
echo "$*" >>"$FAKE/caddy.log"
[[ "$1" == validate && -e "$FAKE/caddy_invalid" ]] && exit 1
exit 0
EOF2
printf '#!/usr/bin/env bash\nexit 0\n' >"$T/bin/getent"; chmod +x "$T/bin/caddy" "$T/bin/getent"
CE="$P/etc/caddy"; mkdir -p "$CE"; printf 'example.org {\n\trespond ok\n}\n' >"$CE/Caddyfile"; cp "$CE/Caddyfile" "$T/caddy.orig"
cp "$HERE/Caddyfile" "$CE/hyvra-api.caddy"
enable_caddy() { (bash "$HERE/provision.sh" --enable-caddy >"$T/out" 2>&1); }
touch "$T/caddy_invalid"; enable_caddy; rc=$?; rm -f "$T/caddy_invalid"
check "F18: a combined config that does not validate leaves /etc/caddy/Caddyfile untouched" '[[ $rc != 0 ]] && cmp -s "$CE/Caddyfile" "$T/caddy.orig" && [[ -z "$(ls -A "$CE" | grep -v -e "^Caddyfile$" -e "^hyvra-api.caddy$")" ]]'
touch "$T/reload_fail"; enable_caddy; rc=$?; rm -f "$T/reload_fail"
check "F18: a failed reload puts the original Caddyfile back" '[[ $rc != 0 ]] && cmp -s "$CE/Caddyfile" "$T/caddy.orig" && grep -q "original" "$T/out"'
enable_caddy; rc=$?; enable_caddy; rc2=$?
check "F18: success imports the site once (a second run changes nothing)" '[[ $rc == 0 && $rc2 == 0 && "$(grep -c "^import .*/hyvra-api.caddy$" "$CE/Caddyfile")" == 1 ]]'
check "F18: Caddy configs are validated as the caddy user (no root-owned log file)" 'v="$(grep -vE "^[[:space:]]*#" "$HERE/provision.sh" | grep "caddy validate")"; [[ "$(wc -l <<<"$v" | tr -d " ")" -ge 2 ]] && ! grep -vE "runuser -u caddy --|AS_CADDY" <<<"$v" | grep -q . && grep -q "AS_CADDY=(runuser -u caddy --)" "$HERE/provision.sh"'

# ---- the files around deploy.sh
check "deploy.sh has the runner's --local mode and a MemoryMax-capped build (install-runner.sh checks)" 'grep -q -- "--local" "$DEPLOY" && grep -q MemoryMax "$DEPLOY"'
names="$(grep -hoE '^(#OWNER )?[A-Z][A-Z0-9_]+=' "$HERE/env.example" | sed 's/^#OWNER //; s/=$//' | sort -u)"
missing=""; for n in $names; do grep -qE "^    $n:" "$APP/src/config.ts" || missing+="$n "; done
check "every env.example name is read in src/config.ts${missing:+ (unknown: $missing)}" '[[ -z "$missing" ]]'
check "units run the app's real entry points with the pinned Bun" 'grep -q "ExecStart=/opt/hyvra/bin/bun src/bin/server.ts" "$HERE/systemd/hyvra-api.service" && grep -q "ExecStart=/opt/hyvra/bin/bun src/bin/worker.ts" "$HERE/systemd/hyvra-worker.service" && grep -q "ExecStart=/opt/hyvra/bin/bun src/migrate.ts" "$HERE/systemd/hyvra-migrate.service" && [[ -f "$APP/src/bin/server.ts" && -f "$APP/src/bin/worker.ts" && -f "$APP/src/migrate.ts" ]]'
check "services are memory-capped and part of hyvra.target (rollback restarts it)" 'grep -q MemoryMax "$HERE/systemd/hyvra-api.service" && grep -q MemoryMax "$HERE/systemd/hyvra-worker.service" && grep -q PartOf=hyvra.target "$HERE/systemd/hyvra-api.service" && grep -q PartOf=hyvra.target "$HERE/systemd/hyvra-worker.service"'
check "release.env is the last env file (APP_VERSION wins)" '[[ "$(grep EnvironmentFile "$HERE/systemd/hyvra-api.service" | tail -1)" == "EnvironmentFile=/opt/hyvra/current/release.env" ]]'
tc="$APP/scripts/token-ca/settings.example.json"
check "token-ca apiEnv matches (api.env, hyvra-api.service, 127.0.0.1:8080/health)" 'python3 -c "import json,sys; a=json.load(open(sys.argv[1]))[\"apiEnv\"]; sys.exit(0 if (a[\"file\"],a[\"unit\"],a[\"healthUrl\"])==(\"/etc/hyvra/api.env\",\"hyvra-api.service\",\"http://127.0.0.1:8080/health\") else 1)" "$tc" && grep -q "^PORT=8080$" "$HERE/env.example" && grep -q "EnvironmentFile=/etc/hyvra/api.env" "$HERE/systemd/hyvra-api.service"'
check "the token address is never set in env.example (the token bot writes it)" '! grep -q "^HYVR_TOKEN_ADDRESS=" "$HERE/env.example"'
check "Caddy proxies api.get-hyvra.com to the API port" 'grep -q "^api.get-hyvra.com {" "$HERE/Caddyfile" && grep -q "reverse_proxy 127.0.0.1:8080" "$HERE/Caddyfile"'
caddy_rules="$(grep -vE '^[[:space:]]*#' "$HERE/Caddyfile")"
check "F11/F24: Caddy keeps its own X-Forwarded-For (no delete or set of it) and strips client-sent CF-Connecting-IP and True-Client-IP" '! grep -qiE "header_up +-?X-Forwarded-For" <<<"$caddy_rules" && grep -qE "^[[:space:]]*header_up -CF-Connecting-IP$" <<<"$caddy_rules" && grep -qE "^[[:space:]]*header_up -True-Client-IP$" <<<"$caddy_rules" && ! grep -q trusted_proxies <<<"$caddy_rules"'
check "F13/F23: Caddy runs no active health check on the single upstream (/health keeps its 503 for deploy.sh and monitors)" '! grep -qE "health_(uri|path|interval|timeout|status)" <<<"$caddy_rules"'
geo_default="$(sed -n "s|^    GEOIP_DB_PATH: z.string().min(1).default('\\(.*\\)'),\$|\\1|p" "$APP/src/config.ts")"
check "F12: provision.sh fetches a pinned DB-IP country database with a sha256 line to the path the app reads" 'grep -qE "^GEOIP_URL=https://download\.db-ip\.com/free/dbip-country-lite-[0-9]{4}-[0-9]{2}\.mmdb\.gz$" "$HERE/provision.sh" && grep -qE "^GEOIP_SHA256=[0-9a-f]{64}$" "$HERE/provision.sh" && grep -q "sha256sum -c" "$HERE/provision.sh" && [[ -n "$geo_default" && "$geo_default" == "$(sed -n "s/^GEOIP_DIR=\([^;]*\); GEOIP_FILE=\(.*\)$/\1\/\2/p" "$HERE/provision.sh")" ]]'
check "F12 follow-up: provision.sh records the pinned build month for deploy.sh, and a dead pinned URL warns without blocking a full provision" 'grep -qF "GEOIP_MONTH\" >\"\$GEOIP_DIR/\$GEOIP_FILE.built" "$HERE/provision.sh" && grep -qx "install_geoip || true" "$HERE/provision.sh" && grep -qF "geoip) install_geoip || exit 1" "$HERE/provision.sh" && ! grep -q "die \"country database" "$HERE/provision.sh"'
check "F12: the country reader is pinned to an exact version" 'grep -qE "\"mmdb-lib\": \"[0-9]+\.[0-9]+\.[0-9]+\"" "$APP/package.json"'
check "F14: the worker restarts after any exit (a startup failure exits 1, and exit 0 must not leave it dead)" 'grep -qx "Restart=always" "$HERE/systemd/hyvra-worker.service"'
check "F14: the keystore password has a systemd path, root 0600, read by the worker unit only" 'grep -qx "EnvironmentFile=-/etc/hyvra/worker-keystore.env" "$HERE/systemd/hyvra-worker.service" && ! grep -q worker-keystore "$HERE/systemd/hyvra-api.service" "$HERE/systemd/hyvra-migrate.service" && grep -q "worker-keystore.env" "$HERE/env.example" && ! grep -q "owner.s start script" "$HERE/env.example"'
cfg_default() { sed -nE "s/^    $1: (micros\(([0-9_]+)n\)|.*\.default\(([0-9_]+)\)),\$/\2\3/p" "$APP/src/config.ts" | tr -d _; }
check "F7: env.example sets the daily card issue caps (api role) to the config defaults" 'grep -qx "CARD_ISSUE_DAILY_MAX=$(cfg_default CARD_ISSUE_DAILY_MAX)" "$HERE/env.example" && grep -qx "CARD_ISSUE_DAILY_BUDGET_MICROS=$(cfg_default CARD_ISSUE_DAILY_BUDGET_MICROS)" "$HERE/env.example" && [[ "$(cfg_default CARD_ISSUE_DAILY_MAX)" == 10 && "$(cfg_default CARD_ISSUE_DAILY_BUDGET_MICROS)" == 120000000 ]]'
check "F14: app comments point the keystore password at /etc/hyvra/worker-keystore.env, not a start script" '! grep -n "start script" "$APP/src/config.ts" "$APP/src/modules/hyper/jobs.ts" "$APP/src/modules/hyper/hlClient.ts" && grep -q "worker-keystore.env" "$APP/src/config.ts"'
check "F11/F24: the TRUST_PROXY comment names X-Forwarded-For from a loopback peer and never CF-Connecting-IP as believed" 'grep -B3 "^    TRUST_PROXY:" "$APP/src/config.ts" | grep -q "X-Forwarded-For" && ! grep -B3 "^    TRUST_PROXY:" "$APP/src/config.ts" | grep -qi "believe cf-connecting-ip"'
check "F27 issue fee: SETTLEMENT_PRIVATE_KEY is optional in env.example while AUTORELOAD_ENABLED=false (a plain empty line, never #OWNER), its comment names AUTORELOAD_ENABLED=true" '! grep -q "^#OWNER SETTLEMENT_PRIVATE_KEY=" "$HERE/env.example" && grep -qx "SETTLEMENT_PRIVATE_KEY=" "$HERE/env.example" && grep -B3 -x "SETTLEMENT_PRIVATE_KEY=" "$HERE/env.example" | grep -q "AUTORELOAD_ENABLED=true" && grep -qx "AUTORELOAD_ENABLED=false" "$HERE/env.example"'
check "F15: env.example names IZIPAY_CARDHOLDER_EMAIL (owner) and an explicit IZIPAY_LIVE_WRITES=false" 'grep -qx "#OWNER IZIPAY_CARDHOLDER_EMAIL=" "$HERE/env.example" && grep -qx "IZIPAY_LIVE_WRITES=false" "$HERE/env.example"'
check "F17: docs never tell root to run provision.sh from the release tree (the build user owns it)" '! grep -n "/opt/hyvra/current/app/scripts/server/provision.sh" "$HERE/README.md" "$HERE/Caddyfile" "$HERE/provision.sh" && grep -q "bash /usr/local/lib/hyvra-release/provision.sh --enable-caddy" "$HERE/README.md" && grep -q "bash /usr/local/lib/hyvra-release/provision.sh --enable-caddy" "$HERE/Caddyfile"'
SEC="${SECURITY_MD:-$APP/../SECURITY.md}"
card_missing=""; for n in $(sed -nE "s/^  ([a-zA-Z]+): (authed|fresh)Procedure.*/\1/p" "$APP/src/modules/cards/router.ts"); do grep -q "\`card\.$n\`" "$SEC" || card_missing+="card.$n "; done
issue_doc_bad() { tr '\n' ' ' <"$1" | tr -s ' ' | grep -qiE "card issue and top-up ask izipay[^.]*settlement (wallet|key)"; }
check "F27 issue fee: README, SECURITY.md and CHANGELOG never say the settlement wallet pays a card issue or manual top-up; README shows AUTORELOAD_ENABLED default false" '! issue_doc_bad "$APP/../README.md" && ! issue_doc_bad "$SEC" && ! issue_doc_bad "$APP/../CHANGELOG.md" && grep -q "^| \`AUTORELOAD_ENABLED\` | \`false\` |" "$APP/../README.md"'
check "F27: every card procedure has a row in SECURITY.md's auth table${card_missing:+ (missing: $card_missing)}" '[[ -z "$card_missing" && -n "$(sed -nE "s/^  ([a-zA-Z]+): (authed|fresh)Procedure.*/\1/p" "$APP/src/modules/cards/router.ts")" ]]'
check "F27: SECURITY.md says the backend relays card number, expiry and CVV in memory, and has a settlement key row" '! grep -q "never reach the backend" "$SEC" && grep -q "relays the card number, expiry and" "$SEC" && grep -q "^| Settlement key" "$SEC" && grep -q "^| Settlement key stolen" "$SEC"'
check "no secret value in env.example (owner lines are empty)" '! grep -E "^(#OWNER )?[A-Z0-9_]*(KEY|SECRET|TOKEN|PASSWORD)=." "$HERE/env.example"'
awk_api="$(awk -v want="## file: api.env" '/^## file: /{on=($0==want); next} on' "$HERE/env.example")"
check "provision.sh section split gives api.env without the worker section" '[[ -n "$awk_api" ]] && ! grep -q WORKER_JOBS <<<"$awk_api" && grep -q "^NODE_ENV=production" <<<"$awk_api"'
for f in deploy.sh provision.sh backup.sh; do bash -n "$HERE/$f" || no "bash -n $f"; done

echo "deploy-local: $pass passed, $fail failed"
[[ "$fail" == 0 ]]
