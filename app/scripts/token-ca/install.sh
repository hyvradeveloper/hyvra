#!/usr/bin/env bash
# Launch-day token bot: install on the release server, as root, from the runner's backend checkout.
#   bash app/scripts/token-ca/install.sh [--settings FILE]   install (nothing started); FILE becomes /etc/hyvra/token-ca.json
#   bash app/scripts/token-ca/install.sh --enable            start the listener and the path unit (refused while the
#                                                        settings are incomplete: symbol must be set)
#   bash app/scripts/token-ca/install.sh --disable           stop both (state and spool stay)
#   bash app/scripts/token-ca/install.sh --verify            what is installed and running
# The bot token and the team chat live in the release runner's env, /etc/hyvra-release/env (chat key
# TELEGRAM_OPS_CHAT_ID; TELEGRAM_CHAT_ID also accepted). The install writes a root-only two-line copy,
# /etc/hyvra/token-listen.env (TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID), the only secrets file the listener (systemd
# LoadCredential) and the launch pipeline read (BACKLOG 99). No value is ever printed. TL_ROOT=<dir> installs into a test tree (no users, no systemd).
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="${TL_ROOT:-}"
LIBD="$ROOT/usr/local/lib/hyvra-release"; SBIN="$ROOT/usr/local/sbin"; UNITS="$ROOT/etc/systemd/system"
SECRETS="$ROOT/etc/hyvra-release/env"; CRED="$ROOT/etc/hyvra/token-listen.env"; SETTINGS="$ROOT/etc/hyvra/token-ca.json"
BOTU=hyvra-tokenbot  # the listener's system user (a user, not a unit: the unit is hyvra-token-listen)
SYSTEMCTL="${SYSTEMCTL:-systemctl}"
die() { echo "install-token-ca: $*" >&2; exit 1; }
say() { echo "install-token-ca: $*"; }
[[ -n "$ROOT" || "$(id -u)" == 0 ]] || die "run as root"
# R8: one getUpdates consumer per bot token (a second one makes Telegram answer 409 and both miss messages). Refused
# when any other unit names the bot token file (/etc/hyvra-release/env) or the listener's copy; ours are the two token units.
single_consumer() {
  local f n
  for f in "$UNITS"/*.service "$UNITS"/*.timer; do
    [[ -e "$f" ]] || continue
    n="$(basename "$f")"
    case "$n" in hyvra-token-listen.service|hyvra-token-ca.service) continue ;; esac
    if grep -qF -e "${SECRETS#"$ROOT"}" -e "${CRED#"$ROOT"}" "$f"; then
      die "$n also uses the bot token file: one getUpdates consumer per token. Stop it or give it its own bot, then install again"
    fi
  done
}
SRC_SETTINGS=""
case "${1:-}" in
  --enable)
    [[ -r "$CRED" && -r "$LIBD/token_ca.py" ]] || die "not installed: run without arguments first"
    single_consumer
    TL_SETTINGS="$SETTINGS" python3 -I "$LIBD/token_ca.py" check-settings || die "settings incomplete: fill $SETTINGS first"
    "$SYSTEMCTL" enable --now hyvra-token-ca.path hyvra-token-listen.service
    say "enabled: the listener polls the team group; the path unit starts the launch steps"; exit 0 ;;
  --disable)
    "$SYSTEMCTL" disable --now hyvra-token-listen.service hyvra-token-ca.path || true
    say "disabled"; exit 0 ;;
  --verify)
    for f in "$LIBD/token_ca.py" "$SBIN/hyvra-token-ca" "$UNITS/hyvra-token-listen.service" \
             "$UNITS/hyvra-token-ca.path" "$UNITS/hyvra-token-ca.service" "$CRED" "$SETTINGS"; do
      [[ -e "$f" ]] && echo "OK      $f" || echo "MISSING $f"
    done
    TL_SETTINGS="$SETTINGS" python3 -I "$LIBD/token_ca.py" check-settings || true
    echo "listener: $("$SYSTEMCTL" is-active hyvra-token-listen.service 2>/dev/null || true); path unit: $("$SYSTEMCTL" is-active hyvra-token-ca.path 2>/dev/null || true)"
    "$SBIN/hyvra-token-ca" status || true
    # /status and /roadmap read the runner's state dir as the listener user; say whether it can (no change is made)
    rh="$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1])).get("releaseHomeDir") or "")' "$SETTINGS" 2>/dev/null || true)"
    rh="${rh:-/var/lib/hyvra-release/state}"
    if [[ -z "$ROOT" ]] && command -v runuser >/dev/null 2>&1; then
      if runuser -u "$BOTU" -- test -r "$rh/schedule.json" 2>/dev/null; then
        echo "team commands: the listener can read $rh (/status and /roadmap answer with the runner's schedule)"
      else
        echo "team commands: the listener CANNOT read $rh/schedule.json (/status says so); traverse-only grant: setfacl -m u:$BOTU:x $(dirname "$rh")"
      fi
    fi
    exit 0 ;;
  --settings) SRC_SETTINGS="${2:?--settings needs a file}" ;;
  "") ;;
  *) die "usage: install.sh [--settings FILE | --enable | --disable | --verify]" ;;
esac
[[ -r "$SECRETS" ]] || die "no ${SECRETS#"$ROOT"}"
single_consumer
# the last non-empty value of a key, quotes, spaces and CR dropped (as install-runner.sh reads it); never printed
envval() { sed -n "s/^$1=//p" "$SECRETS" | tr -d '"'"'"' \r' | sed '/^$/d' | tail -n 1; }
tg_token="$(envval TELEGRAM_BOT_TOKEN)"
tg_chat="$(envval TELEGRAM_OPS_CHAT_ID)"; [[ -n "$tg_chat" ]] || tg_chat="$(envval TELEGRAM_CHAT_ID)"
[[ -n "$tg_token" && -n "$tg_chat" ]] || die "${SECRETS#"$ROOT"} lacks TELEGRAM_BOT_TOKEN or TELEGRAM_OPS_CHAT_ID"
if [[ -z "$ROOT" ]]; then
  # the listener's state dir is /var/lib/hyvra/token-listen (named after its unit); /var/lib/hyvra is 0750
  # root:hyvra from the box setup, so the user needs group hyvra to reach it
  getent group hyvra >/dev/null || die "no group hyvra (box setup first)"
  [[ -d /var/lib/hyvra ]] || die "no /var/lib/hyvra (box setup first)"
  if ! id -u "$BOTU" >/dev/null 2>&1; then
    useradd --system --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin -G hyvra "$BOTU"
  elif ! id -nG "$BOTU" | tr ' ' '\n' | grep -qx hyvra; then
    usermod -aG hyvra "$BOTU"
  fi
fi
OWN=(-o root -g root); BOWN=(-o "$BOTU" -g "$BOTU")
[[ -n "$ROOT" ]] && { OWN=(); BOWN=(); }
install -d ${OWN[@]+"${OWN[@]}"} -m 0755 "$LIBD" "$SBIN" "$UNITS" "$ROOT/etc/hyvra" "$ROOT/var/lib/hyvra-token-ca"
install -d ${BOWN[@]+"${BOWN[@]}"} -m 0755 "$ROOT/var/lib/hyvra/token-listen" "$ROOT/var/lib/hyvra/token-listen/spool"
install ${OWN[@]+"${OWN[@]}"} -m 0644 "$HERE/token_ca.py" "$LIBD/token_ca.py"
install ${OWN[@]+"${OWN[@]}"} -m 0755 "$HERE/sbin/hyvra-token-ca" "$SBIN/hyvra-token-ca"
for u in hyvra-token-listen.service hyvra-token-ca.path hyvra-token-ca.service; do
  install ${OWN[@]+"${OWN[@]}"} -m 0644 "$HERE/systemd/$u" "$UNITS/$u"
done
if [[ -n "$SRC_SETTINGS" ]]; then
  install ${OWN[@]+"${OWN[@]}"} -m 0644 "$SRC_SETTINGS" "$SETTINGS"
elif [[ ! -e "$SETTINGS" ]]; then
  install ${OWN[@]+"${OWN[@]}"} -m 0644 "$HERE/settings.example.json" "$SETTINGS"
fi
( umask 077; printf 'TELEGRAM_BOT_TOKEN=%s\nTELEGRAM_CHAT_ID=%s\n' "$tg_token" "$tg_chat" >"$CRED.tmp" )
unset tg_token tg_chat
chmod 0600 "$CRED.tmp"; mv -f "$CRED.tmp" "$CRED"
[[ -z "$ROOT" ]] && "$SYSTEMCTL" daemon-reload
TL_SETTINGS="$SETTINGS" python3 -I "$LIBD/token_ca.py" check-settings || say "settings incomplete: fill $SETTINGS before --enable"
say "installed (nothing started). Next: bash $HERE/install.sh --verify, then --enable"
