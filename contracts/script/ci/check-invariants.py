#!/usr/bin/env python3
"""Keep contracts/INVARIANTS.md and the invariant tests in step.

Rules:
  1. every `file : function` named in a table row of INVARIANTS.md exists as `function <name>(` in contracts/test/<file>;
  2. every `function invariant_*` in contracts/test/** is named in INVARIANTS.md.
Table row shape:  | # | Invariant | Checked by (file : function) |   (the file is a path under contracts/test/, or a bare
file name that appears once under it). A row may name several checks separated by commas or `<br>`.
Empty tables pass. Usage (any directory):  check-invariants.py [--doc FILE] [--tests DIR]   exits 1 on any problem."""
import argparse
import pathlib
import re
import sys

ROOT = pathlib.Path(__file__).resolve().parents[2]  # contracts/
REF = re.compile(r"`?([\w./-]+\.sol)\s*:\s*(\w+)`?")


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--doc", default=str(ROOT / "INVARIANTS.md"))
    ap.add_argument("--tests", default=str(ROOT / "test"))
    a = ap.parse_args()
    doc, tests = pathlib.Path(a.doc), pathlib.Path(a.tests)
    problems = []
    if not doc.exists():
        print(f"{doc}: missing", file=sys.stderr)
        return 1
    files = {p.relative_to(tests).as_posix(): p.read_text() for p in sorted(tests.rglob("*.sol"))}
    named = set()
    for line in doc.read_text().splitlines():
        if not line.lstrip().startswith("|") or re.match(r"^\s*\|[\s:|-]+\|\s*$", line):
            continue
        cells = [c.strip() for c in line.strip().strip("|").split("|")]
        if len(cells) < 3 or cells[0] == "#":
            continue
        for m in REF.finditer(cells[-1]):
            ref, fn = m.group(1), m.group(2)
            hits = [f for f in files if f == ref or f.endswith("/" + ref)]
            if not hits:
                problems.append(f"INVARIANTS.md: {ref} : {fn}: no such file under {tests.name}/")
                continue
            if not any(re.search(rf"\bfunction\s+{re.escape(fn)}\s*\(", files[h]) for h in hits):
                problems.append(f"INVARIANTS.md: {ref} : {fn}: function not found")
            named.add(fn)
    for rel, text in files.items():
        for m in re.finditer(r"\bfunction\s+(invariant_\w+)\s*\(", text):
            if m.group(1) not in named:
                problems.append(f"{rel}: {m.group(1)} is not listed in INVARIANTS.md")
    for p in problems:
        print(p, file=sys.stderr)
    if problems:
        return 1
    print(f"invariants: {len(named)} named check(s), all present; every invariant_ test is listed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
