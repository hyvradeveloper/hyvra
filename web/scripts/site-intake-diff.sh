#!/usr/bin/env bash
# Rule R1: web/src and web/public equal the handoff source byte for byte, except lines that are only comments.
# Usage: bash web/scripts/site-intake-diff.sh <handoff website dir>
set -uo pipefail
src="${1:?usage: site-intake-diff.sh <handoff website dir>}"
here="$(cd "$(dirname "$0")/.." && pwd)"
fail=0
for d in src public; do
  [ -d "$src/$d" ] || { echo "site-intake-diff: $src/$d missing" >&2; exit 2; }
  # file lists must match exactly
  if ! diff <(cd "$src/$d" && find . -type f -not -path './__tests__/*' | LC_ALL=C sort) <(cd "$here/$d" && find . -type f -not -path './__tests__/*' | LC_ALL=C sort) >/dev/null; then
    echo "site-intake-diff: file list differs in $d" >&2
    diff <(cd "$src/$d" && find . -type f -not -path './__tests__/*' | LC_ALL=C sort) <(cd "$here/$d" && find . -type f -not -path './__tests__/*' | LC_ALL=C sort) >&2
    fail=1
  fi
  while IFS= read -r f; do
    [ -f "$here/$d/$f" ] || continue
    cmp -s "$src/$d/$f" "$here/$d/$f" && continue
    # differs: allow only if removed/added lines are all comment-only lines
    changed=$(diff "$src/$d/$f" "$here/$d/$f" | grep -E '^[<>]' | grep -vE '^[<>][[:space:]]*(//|/\*|\*|\*/|<!--)' || true)
    if [ -n "$changed" ]; then
      echo "site-intake-diff: non-comment difference in $d/$f" >&2
      echo "$changed" | head -5 >&2
      fail=1
    fi
  done < <(cd "$src/$d" && find . -type f -not -path './__tests__/*' | LC_ALL=C sort)
done
[ "$fail" -eq 0 ] && echo "site-intake-diff: web/src and web/public match the handoff (comment-only lines aside)"
exit "$fail"
