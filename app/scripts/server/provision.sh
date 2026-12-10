#!/usr/bin/env bash
# Prepares the Hyvra server for deploy.sh. Run as root ON the server from a copy of app/scripts/server. Idempotent: a
# second run changes nothing that is already right and never overwrites /etc/hyvra/*.env.
# Touches only: the users hyvra, hyvra-api, hyvra-worker; /opt/hyvra; /etc/hyvra; the hyvra-* units; /usr/local/sbin/hyvra-backup;
# the Postgres role and database "hyvra"; the caddy package and /etc/caddy/hyvra-api.caddy (+ one import line on --enable-caddy).
#
#   provision.sh                 users, dirs, Bun (pinned, checksum-verified), database, env files, units (NOT enabled), Caddy staged
#   provision.sh --preflight     print what it would do, change nothing
#   provision.sh --units-only    (re)install the units and hyvra-backup, daemon-reload; deploy.sh calls its PINNED copy
#                                (/usr/local/lib/hyvra-release/provision.sh, installed with the runner) per release
#   provision.sh --rehearsal-on  write /etc/hyvra/rehearsal.env: the not-deployed-yet state (NODE_ENV=development, owner lines allowed)
#   provision.sh --rehearsal-off remove it (before the real deploy; arming refuses while it exists)
#   provision.sh --enable-caddy  after DNS: import the staged site, validate, reload Caddy
#   provision.sh --geoip         (re)install the pinned country database only (F12: the card country check)
#
# Postgres and Redis are already on the box (127.0.0.1:5432, 127.0.0.1:6379). The database password is made here with
# openssl, written only to /etc/hyvra/db.env (root 0600) and never printed.
set -euo pipefail
umask 022
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUN_VERSION=1.4.5   # app/package.json packageManager and the CI pin
# F12: DB-IP IP to Country Lite (free, CC BY 4.0, https://db-ip.com), the card country check's database. Pinned: a new
# month is a new URL and a new sha256 of the .gz (shasum -a 256). The app reads GEOIP_DB_PATH (default below) and
# calls the geofence off (cards refused in production for an unknown country) once the build is over 75 days old.
GEOIP_URL=https://download.db-ip.com/free/dbip-country-lite-2026-12.mmdb.gz
GEOIP_SHA256=377db6bea7629904eace4bfc84291d1bf9008bc05c71a1b24af2ffa37b10c521
GEOIP_DIR=/var/lib/hyvra-geoip; GEOIP_FILE=dbip-country-lite.mmdb
GEOIP_MONTH="${GEOIP_URL##*dbip-country-lite-}"; GEOIP_MONTH="${GEOIP_MONTH%.mmdb.gz}"
DB_NAME=hyvra; DB_USER=hyvra; REDIS_DB="${HYVRA_REDIS_DB:-0}"
BASE=/opt/hyvra; ETC=/etc/hyvra; UNITS=/etc/systemd/system; BACKUP_BIN=/usr/local/sbin/hyvra-backup; OWN=(-o root -g root)
MODE=full
case "${1:-}" in
  "") ;;
  --preflight) MODE=preflight ;; --units-only) MODE=units ;; --enable-caddy) MODE=caddy ;;
  --rehearsal-on) MODE=reh_on ;; --rehearsal-off) MODE=reh_off ;; --geoip) MODE=geoip ;;
  -h | --help) sed -n '2,17p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
  *) echo "provision: unknown argument $1" >&2; exit 2 ;;
esac
CADDY_ETC=/etc/caddy; AS_CADDY=(runuser -u caddy --)
# HYVRA_TEST_ROOT (tests only, --units-only and --enable-caddy only, refused as root): every path goes under that folder
if [[ -n "${HYVRA_TEST_ROOT:-}" ]]; then
  [[ "$(id -u)" != 0 && ( "$MODE" == units || "$MODE" == caddy ) ]] || { echo "provision: HYVRA_TEST_ROOT is for --units-only and --enable-caddy tests, never as root" >&2; exit 1; }
  UNITS="$HYVRA_TEST_ROOT/etc/systemd/system"; BACKUP_BIN="$HYVRA_TEST_ROOT/usr/local/sbin/hyvra-backup"; OWN=()
  CADDY_ETC="$HYVRA_TEST_ROOT/etc/caddy"; AS_CADDY=()
  mkdir -p "$UNITS" "$(dirname "$BACKUP_BIN")"
else
  [[ "$(id -u)" == 0 ]] || { echo "provision: run as root" >&2; exit 1; }
fi
say() { printf '[provision] %s\n' "$*"; }
die() { printf 'provision: %s\n' "$*" >&2; exit 1; }

install_units() {
  local u changed=0
  for u in "$HERE"/systemd/*; do
    if ! cmp -s "$u" "$UNITS/$(basename "$u")"; then install -m 0644 ${OWN[@]+"${OWN[@]}"} "$u" "$UNITS/$(basename "$u")"; changed=1; fi
  done
  cmp -s "$HERE/backup.sh" "$BACKUP_BIN" || install -m 0755 ${OWN[@]+"${OWN[@]}"} "$HERE/backup.sh" "$BACKUP_BIN"
  [[ "$changed" == 0 ]] || systemctl daemon-reload
  say "units installed ($(cd "$HERE/systemd" && ls | tr '\n' ' ')); enabled only by deploy.sh (api, worker, target)"
}

install_geoip() { # the pinned country database, checksum-verified; skipped when that exact file is installed
  local g
  if [[ -f "$GEOIP_DIR/$GEOIP_FILE" && "$(cat "$GEOIP_DIR/$GEOIP_FILE.source" 2>/dev/null)" == "$GEOIP_SHA256" ]]; then
    printf '%s\n' "$GEOIP_MONTH" >"$GEOIP_DIR/$GEOIP_FILE.built"
    say "country database: $GEOIP_DIR/$GEOIP_FILE is the pinned one"; return 0
  fi
  install -d -m 0755 -o root -g root "$GEOIP_DIR" || return 1
  g="$(mktemp -d)" || return 1
  if ! curl -fsSL -o "$g/db.mmdb.gz" "$GEOIP_URL" || ! printf '%s  %s\n' "$GEOIP_SHA256" "$g/db.mmdb.gz" | sha256sum -c - >/dev/null \
    || ! gunzip -c "$g/db.mmdb.gz" >"$g/db.mmdb"; then
    rm -rf "$g"; say "WARNING: country database: download or checksum failed ($GEOIP_URL); the card geofence stays off (bump the pinned month, then provision.sh --geoip)"
    return 1
  fi
  # called as `install_geoip || true`, where set -e is off: every step checks itself
  install -m 0644 -o root -g root "$g/db.mmdb" "$GEOIP_DIR/.$GEOIP_FILE.new" && mv -f "$GEOIP_DIR/.$GEOIP_FILE.new" "$GEOIP_DIR/$GEOIP_FILE" \
    || { rm -rf "$g"; say "WARNING: country database: could not install $GEOIP_DIR/$GEOIP_FILE"; return 1; }
  printf '%s\n' "$GEOIP_SHA256" >"$GEOIP_DIR/$GEOIP_FILE.source"
  printf '%s\n' "$GEOIP_MONTH" >"$GEOIP_DIR/$GEOIP_FILE.built" # deploy.sh warns before this build ages out
  rm -rf "$g"
  say "country database: $GEOIP_DIR/$GEOIP_FILE installed (sha256 of the download checked; the API picks it up within 10 min)"
}

case "$MODE" in
  units) install_units; exit 0 ;;
  geoip) install_geoip || exit 1; exit 0 ;;
  reh_on)
    [[ -d "$ETC" ]] || die "$ETC is missing: run provision.sh first"
    cat >"$ETC/rehearsal.env" <<'EOF'
# REHEARSAL ONLY (provision.sh --rehearsal-on). The not-deployed-yet state: the owner lines of api.env are still empty
# and there is no mainnet deployment record, so the production config checks are relaxed. deploy.sh allows "#OWNER"
# lines only while this file exists. Remove it before the real deploy: provision.sh --rehearsal-off
# (install-runner.sh refuses to arm while it exists).
NODE_ENV=development
EOF
    chmod 0600 "$ETC/rehearsal.env"; say "wrote $ETC/rehearsal.env (rehearsal state ON)"; exit 0 ;;
  reh_off) rm -f "$ETC/rehearsal.env"; say "rehearsal state OFF ($ETC/rehearsal.env removed); restart: systemctl restart hyvra.target"; exit 0 ;;
  caddy)
    # F18: validate a COPY with the import added (as the caddy user, so a log file it creates is caddy's), install it
    # only when valid, and put the original back when the reload fails: /etc/caddy/Caddyfile never holds a broken import.
    site="$CADDY_ETC/hyvra-api.caddy"; main="$CADDY_ETC/Caddyfile"; new="$CADDY_ETC/.Caddyfile.hyvra-new"; bak="$CADDY_ETC/Caddyfile.before-hyvra"
    [[ -f "$site" ]] || die "the site is not staged: run provision.sh first"
    getent ahosts api.get-hyvra.com >/dev/null || die "api.get-hyvra.com does not resolve yet: add the A record first"
    if grep -qx "import /etc/caddy/hyvra-api.caddy" "$main"; then
      say "the site is already imported in $main"
    else
      cp -p "$main" "$new"; printf '\nimport /etc/caddy/hyvra-api.caddy\n' >>"$new"
      if ! ${AS_CADDY[@]+"${AS_CADDY[@]}"} caddy validate --adapter caddyfile --config "$new" >/dev/null; then
        rm -f "$new"; die "$main plus the import does not validate: $main is unchanged"
      fi
      cp -p "$main" "$bak"; mv -f "$new" "$main"
    fi
    if ! systemctl reload caddy; then
      if [[ -f "$bak" ]]; then mv -f "$bak" "$main"; systemctl reload caddy || true; fi
      die "caddy reload failed: the original $main is back (journalctl -u caddy -n 50)"
    fi
    rm -f "$bak"
    say "Caddy serves api.get-hyvra.com (certificate on the first request)"; exit 0 ;;
esac

if [[ "$MODE" == preflight ]]; then
  say "would: users hyvra (exists: $(id -u hyvra 2>/dev/null || echo no)), hyvra-api, hyvra-worker (system, nologin)"
  say "would: $BASE/{releases,bin,home,backups}; Bun $BUN_VERSION at $BASE/bin/bun (now: $("$BASE/bin/bun" --version 2>/dev/null || echo none))"
  say "would: Postgres role+db $DB_NAME ($(runuser -u postgres -- psql -Atc "select count(*) from pg_database where datname='$DB_NAME'" 2>/dev/null || echo '?') existing)"
  say "would: $ETC/db.env $( [[ -f $ETC/db.env ]] && echo kept || echo new), api.env $( [[ -f $ETC/api.env ]] && echo kept || echo new), worker.env $( [[ -f $ETC/worker.env ]] && echo kept || echo new)"
  say "would: units into $UNITS (not enabled); caddy $(command -v caddy >/dev/null && echo present || echo 'apt install'); site staged at /etc/caddy/hyvra-api.caddy"
  exit 0
fi

# ---- users
id hyvra >/dev/null 2>&1 || useradd --system --create-home --home-dir /var/lib/hyvra-build --shell /usr/sbin/nologin hyvra
for u in hyvra-api hyvra-worker; do
  id "$u" >/dev/null 2>&1 || useradd --system --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin "$u"
done
say "users: hyvra (builds, migrations), hyvra-api, hyvra-worker"

# ---- dirs
install -d -m 0755 -o root -g root "$BASE" "$BASE/releases" "$BASE/bin" "$ETC"
install -d -m 0700 -o hyvra -g hyvra "$BASE/home"
install -d -m 0700 -o root -g root "$BASE/backups"
chown root:root "$BASE"; chmod 0755 "$BASE"

# ---- Bun, pinned and checksum-verified
if [[ "$("$BASE/bin/bun" --version 2>/dev/null || true)" != "$BUN_VERSION" ]]; then
  t="$(mktemp -d)"; trap 'rm -rf "$t"' EXIT
  ( cd "$t"
    curl -fsSLO "https://github.com/oven-sh/bun/releases/download/bun-v$BUN_VERSION/bun-linux-x64.zip"
    curl -fsSLO "https://github.com/oven-sh/bun/releases/download/bun-v$BUN_VERSION/SHASUMS256.txt"
    grep ' bun-linux-x64.zip$' SHASUMS256.txt | sha256sum -c - >/dev/null
    python3 -c 'import zipfile, sys; zipfile.ZipFile(sys.argv[1]).extractall(".")' bun-linux-x64.zip )
  install -m 0755 -o root -g root "$t/bun-linux-x64/bun" "$BASE/bin/bun"
  ln -sfn bun "$BASE/bin/bunx"
fi
[[ "$("$BASE/bin/bun" --version)" == "$BUN_VERSION" ]] || die "Bun at $BASE/bin/bun is not $BUN_VERSION"
say "bun $BUN_VERSION at $BASE/bin/bun (sha256 checked against the release's SHASUMS256.txt)"

# ---- database (password made here, never printed)
if [[ ! -f "$ETC/db.env" ]]; then
  pw="$(openssl rand -hex 24)"
  if [[ "$(runuser -u postgres -- psql -Atc "select 1 from pg_roles where rolname='$DB_USER'")" == 1 ]]; then
    printf "ALTER ROLE %s WITH LOGIN PASSWORD '%s';\n" "$DB_USER" "$pw" | runuser -u postgres -- psql -X -q -v ON_ERROR_STOP=1 >/dev/null
  else
    printf "CREATE ROLE %s WITH LOGIN PASSWORD '%s';\n" "$DB_USER" "$pw" | runuser -u postgres -- psql -X -q -v ON_ERROR_STOP=1 >/dev/null
  fi
  ( umask 077; printf '# made by provision.sh; root 0600\nDATABASE_URL=postgres://%s:%s@127.0.0.1:5432/%s\nREDIS_URL=redis://127.0.0.1:6379/%s\n' \
      "$DB_USER" "$pw" "$DB_NAME" "$REDIS_DB" >"$ETC/db.env" )
  unset pw
fi
if [[ "$(runuser -u postgres -- psql -Atc "select 1 from pg_database where datname='$DB_NAME'")" != 1 ]]; then
  runuser -u postgres -- createdb -O "$DB_USER" "$DB_NAME"
fi
chown root:root "$ETC/db.env"; chmod 0600 "$ETC/db.env"
say "database $DB_NAME owned by $DB_USER; $ETC/db.env (root 0600)"

# ---- app env from env.example (never overwritten)
section() { awk -v want="## file: $1" '/^## file: /{on=($0==want); next} on' "$HERE/env.example"; }
for f in api.env worker.env; do
  if [[ ! -f "$ETC/$f" ]]; then ( umask 077; section "$f" >"$ETC/$f" ); say "wrote $ETC/$f from env.example (owner lines: $(grep -c '^#OWNER ' "$ETC/$f"))"; fi
  chown root:root "$ETC/$f"; chmod 0600 "$ETC/$f"
done

# ---- the card country check's database (F12); a dead pinned URL warns (deploy.sh and the worker alert too) but never
# blocks provisioning a box
install_geoip || true

# ---- units (installed, not enabled: deploy.sh enables api, worker and the target after the first good release)
install_units

# ---- Caddy: package installed, the API site STAGED (not imported until DNS points here)
if ! command -v caddy >/dev/null 2>&1; then DEBIAN_FRONTEND=noninteractive apt-get install -y -q caddy >/dev/null; fi
install -m 0644 -o root -g root "$HERE/Caddyfile" /etc/caddy/hyvra-api.caddy
install -d -m 0755 -o caddy -g caddy /var/log/caddy
runuser -u caddy -- caddy validate --adapter caddyfile --config /etc/caddy/hyvra-api.caddy >/dev/null 2>&1 || die "the staged Caddyfile does not validate"
[[ ! -e /var/log/caddy/hyvra-api.log ]] || chown caddy:caddy /var/log/caddy/hyvra-api.log
say "caddy $(caddy version | cut -d' ' -f1): site staged at /etc/caddy/hyvra-api.caddy (validated, not imported; provision.sh --enable-caddy after DNS)"
say "done. Next: fill the #OWNER lines in $ETC/api.env and worker.env (or provision.sh --rehearsal-on for a rehearsal), then deploy"
