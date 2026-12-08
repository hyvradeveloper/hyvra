#!/bin/bash
# Todo 21: the full browser pass in phases. Warps move the fork clock ahead of the wall clock for good (F28: Kyber RFQ
# legs and the statements date range break), so: A every test without a warp, both viewports, on a fresh fork;
# B the reward-run test on desktop (Kyber needs the un-warped clock; it warps 1 h at its end); then a fresh fork for
# C the reward-run test on mobile and the refund test on both viewports.
#   FORK_PORTS=lane-backend /bin/bash scripts/fork/web-pass.sh [report-dir]
set -euo pipefail
. "$(cd "$(dirname "$0")" && pwd)/lib/common.sh"
export REPORT_DIR="${1:-$BACKEND/../docs/reports/frontend-fork-$(date +%F)}"
export WEB API FORK_PORTS
PW() { (cd "$BACKEND/web" && "$BUN" x playwright test "$@") || FAILED=1; }
FAILED=0
KEEP=""
trap '[ -n "$KEEP" ] && kill "$KEEP" 2>/dev/null; true' EXIT
rm -rf "$REPORT_DIR"; mkdir -p "$REPORT_DIR"
/bin/bash "$FORK_SCRIPTS/reset.sh" >"$LOGS/pass-reset-1.log" 2>&1 || die "fork reset failed (see .fork/logs/pass-reset-1.log)"
/bin/bash "$FORK_SCRIPTS/web-up.sh"
/bin/bash "$FORK_SCRIPTS/price-keepalive.sh" >"$LOGS/price-keepalive.log" 2>&1 & KEEP=$!
say "price keepalive pid $KEEP"
say "phase A: every test without a warp"
PW --grep-invert '@warp'
say "phase B: reward run, desktop"
PW --grep 'R12' --project=desktop
/bin/bash "$FORK_SCRIPTS/reset.sh" >"$LOGS/pass-reset-2.log" 2>&1 || die "fork reset failed (see .fork/logs/pass-reset-2.log)"
/bin/bash "$FORK_SCRIPTS/web-up.sh"
say "phase C: reward run on mobile, refund on both viewports"
PW --grep 'R12' --project=mobile
PW --grep 'R4 '
say "report: $REPORT_DIR/report.md"
exit "$FAILED"
