#!/usr/bin/env bash
# Tests for the repo guards. Everything that commits runs in a throwaway repository under $TMPDIR (hooks copied from
# this tree), never in the real repository. Banned words are built by concatenation so this file never holds them.
#   no_<base>_words       the base project's words are gone from every tracked file outside contracts/lib (case name below)
#   precommit_blocks      a staged file with a private word fails pre-commit; a clean one passes
#   key_check             a 64-hex value fails unless marked; a marked one passes
#   commit_msg_blocks     a message naming an AI tool or a co-author trailer fails; a plain one passes
set -u
root="$(cd "$(dirname "$0")/../.." && pwd)"
fail=0
ok() { echo "ok   $1"; }
ko() { echo "FAIL $1"; fail=1; }

# The first case: `git grep` over tracked and untracked-not-ignored files, minus vendored libs and the denylist
# (the denylist is the one file that must hold the words).
sp="spin""dle"; w2="sp""dl"; w3="us""dg"; w4="46""63"; w5="r""hc"; w6="robin""hood"
hits=$(cd "$root" && git grep -nIiE --untracked -e "$sp" -e "$w2" -e "$w3" -e "$w4" -e "$w5" -e "$w6" -- . \
  ':!contracts/lib' ':!.githooks/public-guard.denylist' ':!app/bun.lock' ':!web/bun.lock' | head -5)
case_name="no_""spin""dle_words"
if [ -z "$hits" ]; then ok "$case_name"; else ko "$case_name: $hits"; fi

tmp="$(mktemp -d "${TMPDIR:-/tmp}/hyvra-guard.XXXXXX")"
trap 'rm -rf "$tmp"' EXIT
repo="$tmp/repo"
mkdir -p "$repo"
cp -R "$root/.githooks" "$repo/.githooks"
(
  cd "$repo" || exit 1
  git init -q . && git config user.email "guard@test.invalid" && git config user.name "guard test" \
    && git config commit.gpgsign false && git config core.hooksPath .githooks
) || { ko "setup: throwaway repo"; exit 1; }

try_commit() { # try_commit <message> -> exit status of git commit
  (cd "$repo" && git commit -q -m "$1" >/dev/null 2>&1)
}

# precommit_blocks
(cd "$repo" && echo "owner is $(printf '%s' got my gat | tr -d ' ')" > leak.txt && git add leak.txt)
if try_commit "chore: add file"; then ko "precommit_blocks: a private word was committed"; else ok "precommit_blocks (private word refused)"; fi
(cd "$repo" && git rm -q --cached leak.txt && rm leak.txt && echo "plain text" > fine.txt && git add fine.txt)
if try_commit "chore: add a plain file"; then ok "precommit_blocks (clean file committed)"; else ko "precommit_blocks: a clean commit was refused"; fi

# key_check: 64 hex digits behind 0x
h8="0123abcd"; key="0x$h8$h8$h8$h8$h8$h8$h8$h8"
(cd "$repo" && echo "value $key" > k.txt && git add k.txt)
if try_commit "chore: add value"; then ko "key_check: unmarked 32-byte hex committed"; else ok "key_check (unmarked 32-byte hex refused)"; fi
(cd "$repo" && echo "value $key // not-a-key" > k.txt && git add k.txt)
if try_commit "chore: add marked value"; then ok "key_check (marked value passes)"; else ko "key_check: marked value refused"; fi

# commit_msg_blocks
(cd "$repo" && echo more >> fine.txt && git add fine.txt)
tool="clau""de"
if try_commit "chore: change, written with $tool"; then ko "commit_msg_blocks: AI tool name accepted"; else ok "commit_msg_blocks (AI tool name refused)"; fi
if try_commit "chore: change

Co-""Authored-By: Someone <a@b.invalid>"; then ko "commit_msg_blocks: co-author trailer accepted"; else ok "commit_msg_blocks (co-author trailer refused)"; fi
if try_commit "chore: change the file"; then ok "commit_msg_blocks (plain message passes)"; else ko "commit_msg_blocks: plain message refused"; fi

exit "$fail"
