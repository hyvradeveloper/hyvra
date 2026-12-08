#!/bin/bash
# Says "armed" (exit 0) only when env HYVRA_ARMED_TESTNET=1 AND the file ~/.hyvra/armed-99801 exists; else prints
# what is missing and exits 1. deploy.sh deletes the file when it ends (success or not). bash 3.2.
set -u
missing=""
[ "${HYVRA_ARMED_TESTNET:-}" = "1" ] || missing="env HYVRA_ARMED_TESTNET=1"
if [ ! -f "$HOME/.hyvra/armed-99801" ]; then
  [ -n "$missing" ] && missing="$missing and "
  missing="${missing}file ~/.hyvra/armed-99801"
fi
if [ -n "$missing" ]; then
  printf 'not armed: missing %s\n' "$missing"
  exit 1
fi
printf 'armed\n'
