#!/usr/bin/env bash
# Deploys the Hyvra app (API + worker, Bun) ON the server, as root. The release runner reaches it only through the
# root-owned wrapper /usr/local/sbin/hyvra-deploy-release, which runs the pinned copy /usr/local/lib/hyvra-release/deploy.sh.
# It only ever touches /opt/hyvra, the hyvra-* units and reads /etc/hyvra; it never restarts Caddy, Postgres or Redis.
#
#   deploy.sh --local --repo <git dir> --ref <40-hex sha>   deploy that commit
#   deploy.sh --local --check                               health-check every service, change nothing (no arming needed)
#
# A deploy needs BOTH HYVRA_ALLOW_REAL_DEPLOY=1 AND an existing file named by HYVRA_ALLOW_FILE (the runner's arming file;
# a hand deploy names its own root-owned one-shot file). Refused before anything is touched otherwise.
#
# A deploy:
#   1. takes the deploy lock (one deploy at a time on this box, held until the deploy ends: F20);
#   2. checks /etc/hyvra (db.env, api.env, worker.env): every owner line of the release's env.example present (F28) and
#      no "#OWNER NAME=" placeholder line left (allowed only while
#      /etc/hyvra/rehearsal.env exists: the "not deployed yet" state), CHAIN_ID allowed, the RPC answers that chain id;
#   3. writes the committed tree at <ref> (git archive of app/) to /opt/hyvra/releases/<UTC time>-<sha12> (0755 under
#      umask 022, whatever the caller's umask) plus app/deployments/<chain id>.json from HYVRA_DEPLOYMENTS_SRC when it
#      exists (required unless rehearsal.env exists), REVISION and release.env (APP_VERSION=<sha>);
#   4. builds as the hyvra user inside a memory-capped scope (systemd-run -p MemoryMax=$HYVRA_BUILD_MEMORY_MAX, default
#      1200M): bun install --frozen-lockfile --production --ignore-scripts; then loads the environment of each service
#      through src/config.ts (ROLE=api, worker, migrate) as hyvra-api (never root), proves every service user can read
#      the entry points, and installs the units and hyvra-backup from the PINNED copy next to this script (provision.sh,
#      backup.sh, systemd/ in /usr/local/lib/hyvra-release, installed with the runner), never from the release tree;
#   5. points /opt/hyvra/current at the release and runs hyvra-migrate.service FIRST; if it fails the link goes back and
#      nothing is restarted;
#   6. enables and restarts hyvra-api then hyvra-worker and checks each before the next: the API by CONTENT (HTTP 200
#      and JSON ok=true, version=<sha>, chainId=CHAIN_ID, db/redis/chain ok), the worker active without a restart for
#      HYVRA_SETTLE seconds; the first failure puts the link back, restarts both on the previous release and exits 1.
# The last 5 healthy releases are kept. Migrations are not reversed by a rollback (they only add things).
#
# Exit codes: 0 deployed and healthy (or --check healthy); 75 nothing was switched (a failure before the link moved: the
# running release is untouched, safe to try again); 1 a failure after the switch (the link went back), an unhealthy
# --check or a refused command line; 2 usage.
#
# Env (optional): HYVRA_DEPLOYMENTS_SRC (folder that may hold <chain id>.json), DEPLOY_RETRY_WAITS (default "10 30"),
# HYVRA_LOCK_WAIT (default 1800 s), HYVRA_SETTLE (default 20 s), HYVRA_HEALTH_TIMEOUT (default 120 s),
# HYVRA_BUILD_MEMORY_MAX (default 1200M).
# HYVRA_TEST_ROOT: tests only, refused as root. Every server path moves under that folder; systemctl, curl and bun are
# stubs on PATH / in the fake root. Never a real server.
set -euo pipefail
umask 022

EX_NOT_SWITCHED=75
usage() { sed -n '2,40p' "$0" | sed 's/^# \{0,1\}//'; }
die() { printf 'deploy: %s\n' "$*" >&2; exit 1; }
log() { printf '[deploy %s] %s\n' "$(date -u +%H:%M:%S)" "$*"; }

P=""
if [[ -n "${HYVRA_TEST_ROOT:-}" ]]; then
  [[ "$(id -u)" != 0 ]] || die "HYVRA_TEST_ROOT is for tests only and is refused as root"
  P="$HYVRA_TEST_ROOT"
fi
BASE="$P/opt/hyvra"; ETC="$P/etc/hyvra"; BUN="$P/opt/hyvra/bin/bun"
LOCKDIR="$P/run/lock/hyvra-build.lock.d"
SERVICES=(api worker)
ALLOWED_CHAINS=" 99901 99801 31337 "

retry() { # retry <what> <command...>
  local what="$1" w waits rc=1
  shift
  read -r -a waits <<<"${DEPLOY_RETRY_WAITS:-10 30}"
  for w in ${waits[@]+"${waits[@]}"} last; do
    if "$@"; then return 0; else rc=$?; fi
    [[ "$w" == last ]] && break
    log "$what failed (exit $rc); trying again in ${w}s" >&2
    sleep "$w"
  done
  return "$rc"
}
lock_acquire() { # portable (tests run on a Mac): a dead holder's lock is taken over
  local t=0 holder
  mkdir -p "$(dirname "$LOCKDIR")"
  while ! mkdir "$LOCKDIR" 2>/dev/null; do
    holder="$(cat "$LOCKDIR/pid" 2>/dev/null || true)"
    if [[ -n "$holder" ]] && ! kill -0 "$holder" 2>/dev/null; then rm -rf "$LOCKDIR"; continue; fi
    [[ "$t" -lt "${HYVRA_LOCK_WAIT:-1800}" ]] || return 1
    sleep 1; t=$((t + 1))
  done
  printf '%s\n' "$$" >"$LOCKDIR/pid"
}
AS_HYVRA=(runuser -u hyvra --); [[ -z "$P" ]] || AS_HYVRA=()   # the build user (a test root runs as the caller)
# DR-3 dr3-L1: the release's code (its config loader and imports) never runs as root: the config check runs as hyvra-api.
# Tests may name a runuser stand-in (HYVRA_TEST_RUNUSER) that logs its arguments; never honoured as root (P is empty).
AS_API=(runuser -u hyvra-api -- env HOME=/tmp BUN_RUNTIME_TRANSPILER_CACHE_PATH=0)
if [[ -n "$P" ]]; then AS_API=(); [[ -z "${HYVRA_TEST_RUNUSER:-}" ]] || AS_API=("$HYVRA_TEST_RUNUSER" -u hyvra-api -- env HOME=/tmp BUN_RUNTIME_TRANSPILER_CACHE_PATH=0); fi
# DR-3 dr3-L1: units and hyvra-backup are installed only from the pinned copy next to this script
# (/usr/local/lib/hyvra-release/{provision.sh,backup.sh,systemd/}, installed with the runner), never from the release.
PIN="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
capped() { # builds: niced and, on a real server, inside a memory-capped scope (never the services' slice)
  if [[ -z "$P" ]]; then systemd-run --scope --quiet -p "MemoryMax=${HYVRA_BUILD_MEMORY_MAX:-1200M}" -p MemorySwapMax=0 nice -n 15 "$@"
  else nice -n 15 "$@"; fi
}
envval() { # envval <NAME>: the last NAME= line of the shared env files in the services' order (empty when absent)
  local f v=""
  for f in "$ETC/db.env" "$ETC/api.env" "$ETC/rehearsal.env"; do
    if [[ -f "$f" ]] && grep -q "^$1=" "$f"; then v="$(sed -n "s/^$1=//p" "$f" | tail -1)"; fi
  done
  v="${v%\"}"; v="${v#\"}"; printf '%s' "$v"
}
current_release() { local l; l="$(readlink "$BASE/current" 2>/dev/null)" || return 0; basename "$l"; }
abandon_release() { # a staged release that never went live is removed (never the current one)
  local rel="$1"
  [[ -n "$rel" && -d "$BASE/releases/$rel" && "$rel" != "$(current_release)" ]] || return 0
  rm -rf "${BASE:?}/releases/$rel"
}
prune_releases() { # keep <keep> healthy releases in all (current and previous included); drop every unhealthy one
  local keep="$1" prev="${2:-}" cur r healthy=() i n
  cur="$(current_release)"
  while IFS= read -r r; do
    [[ -n "$r" && "$r" != "$cur" && "$r" != "$prev" ]] || continue
    if [[ -e "$BASE/releases/$r/.healthy" ]]; then healthy+=("$r"); else rm -rf "${BASE:?}/releases/$r"; fi
  done < <(ls -1 "$BASE/releases" 2>/dev/null | LC_ALL=C sort)
  n="${#healthy[@]}"
  for ((i = 0; i < n - (keep - 2); i++)); do rm -rf "${BASE:?}/releases/${healthy[$i]}"; done
  return 0
}
point() { # atomic on Linux (rename over the link)
  if [[ "$(uname)" == Linux ]]; then ln -sfn "$1" "$BASE/current.new" && mv -T "$BASE/current.new" "$BASE/current"
  else ln -sfn "$1" "$BASE/current"; fi
}

# ---- health
health_api() { # health_api <want sha>: HTTP 200 and the body proves this release answers, healthy, on the right chain
  local want="$1" port deadline body code chain why
  port="$(envval PORT)"; port="${port:-8080}"; chain="$(envval CHAIN_ID)"; chain="${chain:-99901}"
  deadline=$((SECONDS + ${HYVRA_HEALTH_TIMEOUT:-120}))
  while :; do
    body="$(curl -sS -m 15 -w '\n%{http_code}' "http://127.0.0.1:$port/health" 2>/dev/null)" || body=$'\n000'
    code="${body##*$'\n'}"; body="${body%$'\n'*}"
    why="$(python3 -c '
import json, sys
want, chain, code = sys.argv[1], int(sys.argv[2]), sys.argv[3]
try:
    h = json.loads(sys.stdin.read())
except Exception:
    h = None
bad = [k for k in ("db", "redis", "chain") if isinstance(h, dict) and h.get(k) != "ok"]
if code != "200":
    print(f"HTTP {code}" + (" down: " + ",".join(bad) if bad else "")); sys.exit()
if not isinstance(h, dict):
    print("not JSON"); sys.exit()
ver, cid = h.get("version"), h.get("chainId")
if ver != want: print(f"version {ver!r} is not {want[:12]}")
elif cid != chain: print(f"chainId {cid} is not {chain}")
elif bad or h.get("ok") is not True: print("down: " + (",".join(bad) or "ok is not true"))
' "$want" "$chain" "$code" <<<"$body")"
    if [[ -z "$why" ]]; then printf '  ok    %-8s /health: ok, version %s, chain %s\n' api "${want:0:12}" "$chain"; return 0; fi
    if ((SECONDS >= deadline)); then
      printf '  FAIL  %-8s /health: %s (unit %s)\n' api "$why" "$(systemctl is-active hyvra-api.service 2>/dev/null || true)"
      journalctl -u hyvra-api.service -n 15 --no-pager -o cat 2>/dev/null | sed 's/^/        | /' || true
      return 1
    fi
    sleep 3
  done
}
health_unit() { # no port: active and the same process for a settle window (a crash loop moves ActiveEnterTimestampMonotonic)
  local name="$1" unit="hyvra-$1.service" t0 t1 settle="${HYVRA_SETTLE:-20}"
  sleep "${HYVRA_PRE_SLEEP:-3}"
  t0="$(systemctl show -p ActiveEnterTimestampMonotonic --value "$unit")"
  sleep "$settle"
  t1="$(systemctl show -p ActiveEnterTimestampMonotonic --value "$unit")"
  if systemctl is-active --quiet "$unit" && [[ -n "$t0" && "$t0" != 0 && "$t0" == "$t1" ]]; then
    printf '  ok    %-8s running (%ss without a restart)\n' "$name" "$settle"; return 0
  fi
  printf '  FAIL  %-8s %s (restarted or stopped during the first %ss)\n' "$name" "$(systemctl is-active "$unit" 2>/dev/null || true)" "$settle"
  journalctl -u "$unit" -n 15 --no-pager -o cat 2>/dev/null | sed 's/^/        | /' || true
  return 1
}
check_one() { case "$1" in api) health_api "$2" ;; *) health_unit "$1" ;; esac; }

# ---- arguments
MODE=deploy; LOCAL=0; REPO=""; REF=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --local) LOCAL=1; shift ;;
    --check) MODE=check; shift ;;
    --repo) [[ $# -ge 2 ]] || die "--repo needs a value"; REPO="$2"; shift 2 ;;
    --ref) [[ $# -ge 2 ]] || die "--ref needs a value"; REF="$2"; shift 2 ;;
    -h | --help) usage; exit 0 ;;
    *) usage >&2; exit 2 ;;
  esac
done
[[ "$LOCAL" == 1 ]] || { echo "deploy: only --local is supported (run it on the server as root)" >&2; usage >&2; exit 2; }
if [[ -z "$P" ]]; then [[ "$(id -u)" == 0 ]] || die "run as root"; fi

if [[ "$MODE" == check ]]; then
  rev="$(cat "$BASE/current/REVISION" 2>/dev/null || true)"
  [[ "$rev" =~ ^[0-9a-f]{40}$ ]] || die "nothing deployed: $BASE/current/REVISION is missing"
  failed=0
  for s in "${SERVICES[@]}"; do check_one "$s" "$rev" || failed=1; done
  [[ "$failed" == 0 ]] || die "unhealthy services above"
  log "all healthy (${rev:0:12}, $(current_release))"
  exit 0
fi

# Real-deploy guard: first, before any other check, so a refused run touches nothing.
[[ "${HYVRA_ALLOW_REAL_DEPLOY:-}" == 1 ]] || die "--local refused: HYVRA_ALLOW_REAL_DEPLOY=1 is not set (the real-deploy guard)"
[[ -n "${HYVRA_ALLOW_FILE:-}" && -e "$HYVRA_ALLOW_FILE" ]] || die "--local refused: the arming file named by HYVRA_ALLOW_FILE is missing (the real-deploy guard)"
[[ -n "$REPO" && -d "$REPO" ]] || die "--local deploy needs --repo <git dir>"
[[ "$REF" =~ ^[0-9a-f]{40}$ ]] || die "--local deploy needs --ref <40-hex sha>, got '$REF'"

# From here until the switch every failure exits 75 and removes the staged release.
REL=""; SWITCHED=0; HAVE_LOCK=0
trap 'rc=$?; [[ "$HAVE_LOCK" == 1 ]] && rm -rf "$LOCKDIR"; if [[ "$rc" != 0 && "$SWITCHED" == 0 ]]; then abandon_release "$REL"; printf "deploy: stopped before the switch (exit %s): nothing switched, current is unchanged\n" "$rc" >&2; exit 75; fi' EXIT

git -C "$REPO" cat-file -e "$REF^{commit}" 2>/dev/null || die "no commit $REF in $REPO"
[[ -x "$BUN" && -d "$BASE/releases" && -f "$ETC/db.env" && -f "$ETC/api.env" && -f "$ETC/worker.env" ]] \
  || die "server not provisioned: run app/scripts/server/provision.sh as root first"
[[ "$PIN/" != "$(cd "$BASE" && pwd -P)/"* && -f "$PIN/provision.sh" && -f "$PIN/backup.sh" && -f "$PIN/systemd/hyvra-api.service" ]] \
  || die "no pinned provision.sh, backup.sh and systemd/ next to deploy.sh ($PIN): re-install the runner (install-runner.sh)"
lock_acquire || die "another Hyvra build holds the lock"
HAVE_LOCK=1

# ---- preflight: /etc/hyvra
REHEARSAL=0; [[ -f "$ETC/rehearsal.env" ]] && REHEARSAL=1
# F28: compare the box's env files with the release's env.example (read with git, never from the release tree): an owner
# line the box lacks (provisioned from an older template) is named and refused like an unfilled one; an "#OWNER" line
# the release no longer reads is named and does not block.
tmpl="$(git -C "$REPO" show "$REF:app/scripts/server/env.example" 2>/dev/null || true)"
names_of() { sed -n 's/^\(#OWNER \)\{0,1\}\([A-Z][A-Z0-9_]*\)=.*/\2/p'; }
absent=""; dead=""; optional=""
if [[ -n "$tmpl" ]]; then
  for f in api.env worker.env; do
    sect="$(awk -v w="## file: $f" '/^## file: /{on=($0==w); next} on' <<<"$tmpl")"
    have="$(names_of <"$ETC/$f")"; known="$(names_of <<<"$sect")"
    for n in $(sed -n 's/^#OWNER \([A-Z][A-Z0-9_]*\)=.*/\1/p' <<<"$sect"); do grep -qx "$n" <<<"$have" || absent+="$f:$n "; done
    required="$(sed -n 's/^#OWNER \([A-Z][A-Z0-9_]*\)=.*/\1/p' <<<"$sect")"
    for n in $(sed -n 's/^#OWNER \([A-Z][A-Z0-9_]*\)=.*/\1/p' "$ETC/$f"); do
      if ! grep -qx "$n" <<<"$known"; then dead+="$n "
      # issue fee (F27): the template now has it as a plain optional line (SETTLEMENT_PRIVATE_KEY while auto-reload is
      # off); config.ts still refuses to boot when the setting that needs it is on, so the load check below catches that
      elif ! grep -qx "$n" <<<"$required"; then optional+="$n "; fi
    done
  done
else
  log "WARNING: no app/scripts/server/env.example at ${REF:0:12}: owner lines not compared with the template"
fi
[[ -z "$dead" ]] || log "WARNING: owner lines this release no longer reads (delete them from /etc/hyvra): $dead"
[[ -z "$optional" ]] || log "owner lines now optional in this release (fill or delete them; config.ts refuses to boot if one is needed): $optional"
if [[ -n "$absent" ]]; then
  [[ "$REHEARSAL" == 1 ]] || die "missing owner lines (add 'NAME=<value>' to the named file in /etc/hyvra; see env.example): $absent"
  log "REHEARSAL: missing owner lines (add them before the real deploy): $absent"
fi
left="$(grep -hoE '^#OWNER [A-Z0-9_]+=' "$ETC/db.env" "$ETC/api.env" "$ETC/worker.env" | sed 's/^#OWNER //; s/=$//' | while read -r n; do [[ " $dead $optional " == *" $n "* ]] || printf '%s ' "$n"; done || true)"
if [[ -n "$left" ]]; then
  [[ "$REHEARSAL" == 1 ]] || die "fill these owner lines in /etc/hyvra (remove the '#OWNER ' prefix) first: $left"
  log "REHEARSAL: $ETC/rehearsal.env exists; owner lines still to fill: $left"
fi
CHAIN="$(envval CHAIN_ID)"; CHAIN="${CHAIN:-99901}"
[[ "$ALLOWED_CHAINS" == *" $CHAIN "* ]] || die "CHAIN_ID $CHAIN is not one of$ALLOWED_CHAINS"
rpc="$(envval RPC_URLS)"; rpc="${rpc%%,*}"; [[ -n "$rpc" ]] || rpc="$(envval PUBLIC_RPC_URL)"; rpc="${rpc:-https://rpc.elysium.kinetiq.xyz}"
chain_id() { curl -fsS -m 20 -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' "$rpc" \
  | python3 -c 'import json, sys; print(int(json.load(sys.stdin)["result"], 16))'; }
got="$(retry eth_chainId chain_id)" || die "the RPC did not answer eth_chainId (tried 3 times)"
[[ "$got" == "$CHAIN" ]] || die "the RPC answered chain id $got, not CHAIN_ID $CHAIN: refusing"
DEP_SRC="${HYVRA_DEPLOYMENTS_SRC:-}"; DEP=""
if [[ -n "$DEP_SRC" && -f "$DEP_SRC/$CHAIN.json" ]]; then
  DEP="$DEP_SRC/$CHAIN.json"
  python3 -c 'import json, sys; d = json.load(open(sys.argv[1])); sys.exit(0 if d.get("chainId") == int(sys.argv[2]) and not d.get("forkProof") else 1)' "$DEP" "$CHAIN" \
    || die "$DEP is not a chain $CHAIN deployment record (or comes from a fork run)"
elif [[ "$REHEARSAL" == 1 ]]; then
  log "REHEARSAL: no deployment record $CHAIN.json in ${DEP_SRC:-HYVRA_DEPLOYMENTS_SRC (unset)}: the not-deployed-yet state"
else
  die "no deployment record $CHAIN.json in ${DEP_SRC:-HYVRA_DEPLOYMENTS_SRC (unset)}"
fi
geo="$(envval GEOIP_DB_PATH)"; geo="$P${geo:-/var/lib/hyvra-geoip/dbip-country-lite.mmdb}"
[[ -f "$geo" ]] || log "WARNING: no country database at $geo: the card geofence is off and production refuses every card order (F12). Install it: bash /usr/local/lib/hyvra-release/provision.sh --geoip"
# F12 follow-up: provision.sh records the pinned build month; name the days left before the geofence turns off
geomax="$(envval GEOIP_MAX_AGE_DAYS)"; geowarn="$(envval GEOIP_WARN_DAYS)"
if [[ -f "$geo" && -f "$geo.built" ]]; then
  geoleft="$(python3 -c 'import datetime as d, sys
b = d.datetime.strptime(sys.argv[1].strip() + "-01", "%Y-%m-%d")
print((b + d.timedelta(days=int(sys.argv[2])) - d.datetime.utcnow()).days)' "$(head -c 7 "$geo.built")" "${geomax:-75}" 2>/dev/null)" || geoleft=""
  if [[ "$geoleft" =~ ^-?[0-9]+$ ]] && (( geoleft <= ${geowarn:-21} )); then
    if (( geoleft < 0 )); then geomsg="is STALE: the card geofence is off and production refuses every card order"
    else geomsg="goes stale in $geoleft days, then production refuses every card order"; fi
    log "WARNING: the country database at $geo (built $(head -c 7 "$geo.built")) $geomsg (F12). Bump GEOIP_URL/GEOIP_SHA256 in provision.sh to the current month, then: bash /usr/local/lib/hyvra-release/provision.sh --geoip"
  fi
fi
log "preflight ok: chain $CHAIN$([[ "$REHEARSAL" == 1 ]] && echo ' (REHEARSAL)')"

# ---- stage (0755 whatever umask the caller had: incident, sudo-rs keeps the caller's umask)
SHA="$(git -C "$REPO" rev-parse --verify "$REF^{commit}")"
REL="$(date -u +%Y%m%dT%H%M%SZ)-${SHA:0:12}"
R="$BASE/releases/$REL"
log "staging ${SHA:0:12} as release $REL"
mkdir -m 0755 "$R"
git -C "$REPO" archive --format=tar "$SHA" app | tar -xf - -C "$R" --no-same-owner
mkdir -p "$R/app/deployments"
[[ -z "$DEP" ]] || cat "$DEP" >"$R/app/deployments/$CHAIN.json"
printf '%s\n' "$SHA" >"$R/REVISION"
printf 'APP_VERSION=%s\n' "$SHA" >"$R/release.env"

# ---- build (memory-capped), config check, permissions
live="$(cd "$BASE/current" 2>/dev/null && pwd -P || true)"
if [[ -n "$live" && -d "$live/app/node_modules" ]] && cmp -s "$live/app/bun.lock" "$R/app/bun.lock" && cmp -s "$live/app/package.json" "$R/app/package.json"; then
  cp -a "$live/app/node_modules" "$R/app/node_modules" && log "reused node_modules of the running release (bun.lock unchanged)"
fi
[[ -n "$P" ]] || chown -R hyvra:hyvra "$R"
chmod -R go-w,a+rX "$R"
bun_install() { (cd "$R/app" && capped ${AS_HYVRA[@]+"${AS_HYVRA[@]}"} env HOME=/opt/hyvra/home PATH="$(dirname "$BUN"):/usr/bin:/bin" "$BUN" install --frozen-lockfile --production --ignore-scripts); }
log "bun install --frozen-lockfile --production (MemoryMax ${HYVRA_BUILD_MEMORY_MAX:-1200M})"
retry "bun install" bun_install || die "bun install failed (tried 3 times)"
# F16: env_exec <sha> <role> <file>... -- <command...>: runs the command with only PATH, HOME, the files' KEY=VALUE lines
# (systemd EnvironmentFile= rules: blank and #/; lines skipped, whitespace around the value trimmed, one pair of
# matching outer quotes removed, nothing expanded or executed; a later file wins), APP_VERSION and ROLE.
ENV_EXEC='
import os, re, sys
a = sys.argv[1:]
sep = a.index("--")
sha, role, files, cmd = a[0], a[1], a[2:sep], a[sep + 1:]
env = {"PATH": os.environ["PATH"], "HOME": "/tmp"}
for f in files:
    with open(f, encoding="utf-8") as fh:
        for line in fh:
            line = line.strip()
            if not line or line[0] in "#;" or "=" not in line:
                continue
            k, v = line.split("=", 1)
            k, v = k.strip(), v.strip()
            if not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", k):
                continue
            if len(v) >= 2 and v[0] == v[-1] and v[0] in "\"\x27":
                v = v[1:-1]
            env[k] = v
env["APP_VERSION"], env["ROLE"] = sha, role
os.execvpe(cmd[0], cmd, env)
'
for role in api worker migrate; do
  # each role gets the env files of its unit (migrate: db.env only, dr3-I1 and F19); root reads only root-owned files
  # (/etc/hyvra), APP_VERSION is set from the sha (release.env in the build user's tree is never sourced by root)
  # F19: migrate gets db.env only, as its unit does (api.env holds the hot keys)
  files=("$ETC/db.env"); [[ "$role" == migrate ]] || files+=("$ETC/api.env"); [[ "$role" != worker ]] || files+=("$ETC/worker.env")
  [[ -f "$ETC/rehearsal.env" ]] && files+=("$ETC/rehearsal.env")
  # F16: the files are PARSED the way systemd's EnvironmentFile= reads them (never sourced by root's shell)
  (cd "$R/app" && env -i PATH="$(dirname "$BUN"):/usr/sbin:/usr/bin:/sbin:/bin" HOME=/tmp python3 -I -c "$ENV_EXEC" \
    "$SHA" "$role" "${files[@]}" -- ${AS_API[@]+"${AS_API[@]}"} "$BUN" -e 'const { loadConfig } = await import("./src/config.ts"); loadConfig(process.env);') >/dev/null \
    || die "the $role environment does not load through src/config.ts (names above)"
done
log "config ok for api, worker and migrate"
chmod -R go-w,a+rX "$R"; chmod 0755 "$R"
if [[ -z "$P" ]]; then
  for u in hyvra-api hyvra-worker hyvra; do
    for f in "$R/REVISION" "$R/release.env" "$R/app/src/bin/server.ts" "$R/app/src/bin/worker.ts" "$R/app/src/migrate.ts" "$R/app/node_modules/hono/package.json"; do
      runuser -u "$u" -- test -r "$f" || die "$f is not readable by $u"
    done
  done
fi
HYVRA_TEST_ROOT="$P" bash "$PIN/provision.sh" --units-only
# F20: the lock stays held through the switch, migrate, restarts and checks (the EXIT trap releases it), so a second
# deploy cannot switch under this one's health check

# ---- switch, migrate (the link goes back on failure)
prev="$(readlink "$BASE/current" 2>/dev/null || true)"
# F20: .healthy is written only for a release that passed its own checks (below), never for prev on its way out
SWITCHED=1
point "releases/$REL"
log "current -> releases/$REL; migrating"
if ! systemctl start hyvra-migrate.service; then
  journalctl -u hyvra-migrate.service -n 30 --no-pager -o cat 2>/dev/null | sed 's/^/  | /' || true
  if [[ -n "$prev" ]]; then point "$prev"; else rm -f "$BASE/current"; fi
  die "migrations failed: current is back on ${prev:-nothing}; services were not restarted"
fi

# ---- restart one by one, check each; go back on the first failure
systemctl enable --quiet hyvra.target hyvra-api.service hyvra-worker.service
bad=""
for s in "${SERVICES[@]}"; do
  log "restarting $s"
  systemctl restart "hyvra-$s.service" || true
  if ! check_one "$s" "$SHA"; then bad="$s"; break; fi
done
if [[ -n "$bad" ]]; then
  if [[ -z "$prev" ]]; then
    printf '\n%s failed on the first release (nothing to go back to). Logs: journalctl -u hyvra-%s -n 100\n' "$bad" "$bad" >&2
    exit 1
  fi
  log "$bad is unhealthy: going back to $prev"
  point "$prev"
  back=0; prevsha="$(cat "$BASE/$prev/REVISION" 2>/dev/null || true)"
  for s in "${SERVICES[@]}"; do systemctl restart "hyvra-$s.service" || true; done
  for s in "${SERVICES[@]}"; do check_one "$s" "$prevsha" || back=1; done
  printf '\nRelease %s FAILED at %s and went back to %s%s. Migrations were not reversed. Logs: journalctl -u hyvra-%s -n 100\n' \
    "$REL" "$bad" "$prev" "$([[ "$back" == 0 ]] && echo " (healthy)" || echo " (STILL UNHEALTHY: look now)")" "$bad" >&2
  exit 1
fi
touch "$R/.healthy"
prune_releases 5 "$(basename "${prev:-none}")"
log "release $REL (${SHA:0:12}) live and healthy$([[ "$REHEARSAL" == 1 ]] && echo ' (REHEARSAL: not-deployed-yet state)')"
