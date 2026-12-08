#!/usr/bin/env bash
# Installed as /usr/local/sbin/hyvra-backup (root) by provision.sh; run by hyvra-backup.timer (installed disabled).
# pg_dump of the hyvra database (custom format) to /opt/hyvra/backups/hyvra-<UTC time>.dump, mode 0600, keeps the newest 14.
# Restore: runuser -u postgres -- pg_restore --clean --if-exists -d hyvra /opt/hyvra/backups/<file>.dump
set -euo pipefail
umask 077
DIR="${HYVRA_BACKUP_DIR:-/opt/hyvra/backups}"
KEEP="${HYVRA_BACKUP_KEEP:-14}"
DB="${HYVRA_DB_NAME:-hyvra}"
[[ "$(id -u)" == 0 ]] || { echo "hyvra-backup: run as root" >&2; exit 1; }
mkdir -p "$DIR"; chmod 0700 "$DIR"
out="$DIR/hyvra-$(date -u +%Y%m%dT%H%M%SZ).dump"
runuser -u postgres -- pg_dump -Fc "$DB" >"$out.part"
mv "$out.part" "$out"
ls -1 "$DIR"/hyvra-*.dump | LC_ALL=C sort | head -n "-$KEEP" | xargs -r rm -f
echo "hyvra-backup: $(basename "$out") ($(du -h "$out" | cut -f1)), $(ls -1 "$DIR"/hyvra-*.dump | wc -l) kept"
