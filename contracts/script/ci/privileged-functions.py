#!/usr/bin/env python3
"""List every external/public state-changing function in contracts/src that is guarded by a role, owner or caller
check, and keep two generated outputs in step with the sources:

  contracts/privileged-functions.json   {"<src path>": [{"function": "...", "access": ["..."]}]}
  SECURITY.md                           the table between <!-- privileged:start --> and <!-- privileged:end -->

Detected guards: onlyRole(X), _checkRole(X), hasRole(X, msg.sender), onlyOwner, only<Name> modifiers, and
`if (msg.sender != <ident>) revert` (access = <ident>).
Every privileged function needs one NatSpec line:  /// @custom:privileged can: <text> | cannot: <text>
Without it the script fails (exit 1), so the SECURITY.md table can never carry a blank.

Usage (any directory):  privileged-functions.py [--check] [--src DIR] [--json FILE] [--security FILE]
--check exits 1 when either output is stale."""
import argparse
import json
import pathlib
import re
import sys

ROOT = pathlib.Path(__file__).resolve().parents[2]  # contracts/
START, END = "<!-- privileged:start -->", "<!-- privileged:end -->"
HEAD = re.compile(r"\bfunction\s+(\w+)\s*\(")
CONTRACT = re.compile(r"^\s*(?:abstract\s+)?(?:contract|library)\s+(\w+)", re.M)
GUARDS = [
    (re.compile(r"\bonlyRole\(\s*([\w.]+)\s*\)"), lambda m: m.group(1)),
    (re.compile(r"\b_checkRole\(\s*([\w.]+)\s*\)"), lambda m: m.group(1)),
    (re.compile(r"\bhasRole\(\s*([\w.]+)\s*,\s*msg\.sender\s*\)"), lambda m: m.group(1)),
    (re.compile(r"\bonlyOwner\b"), lambda m: "owner"),
    (re.compile(r"\bonly(?!Role\b|Owner\b)([A-Z]\w*)\b"), lambda m: "only" + m.group(1)),
    (re.compile(r"\bif\s*\(\s*msg\.sender\s*!=\s*([A-Za-z_]\w*)\s*\)\s*(?:\{\s*)?revert\b"), lambda m: m.group(1)),
]
PRIV = re.compile(r"@custom:privileged\s+can:\s*(.+?)\s*\|\s*cannot:\s*(.+?)\s*$")


def blank_comments(text: str) -> str:
    """Replace comments by spaces of the same length so offsets stay valid."""
    def blank(m):
        return re.sub(r"[^\n]", " ", m.group(0))
    return re.sub(r"//[^\n]*|/\*.*?\*/", blank, text, flags=re.S)


def natspec_before(text: str, start: int) -> str:
    """The doc comment directly above the function that starts at `start` (/// lines or one /** */ block)."""
    lines = text[:start].rstrip().split("\n")
    out = []
    # the function keyword may share its line with modifiers: drop what is on the same line before it
    while lines and lines[-1].strip().startswith("///"):
        out.append(lines.pop().strip())
    if not out and lines and lines[-1].strip().endswith("*/"):
        block = []
        while lines:
            line = lines.pop()
            block.append(line.strip())
            if line.strip().startswith("/*"):
                break
        out = list(reversed(block))
    return "\n".join(reversed(out)) if out and out[0].startswith("///") else "\n".join(out)


def functions(clean: str):
    found = []
    for m in HEAD.finditer(clean):
        i, depth = m.end(), 1
        while depth and i < len(clean):
            depth += {"(": 1, ")": -1}.get(clean[i], 0)
            i += 1
        j = i
        while j < len(clean) and clean[j] not in "{;":
            j += 1
        if j >= len(clean) or clean[j] == ";":
            continue
        k, depth = j + 1, 1
        while depth and k < len(clean):
            depth += {"{": 1, "}": -1}.get(clean[k], 0)
            k += 1
        found.append((m.start(), m.group(1), clean[m.start():j], clean[j:k]))
    return found


def scan(src: pathlib.Path, rel_to: pathlib.Path):
    """Returns (json_dict, table_rows, problems)."""
    out, rows, problems = {}, [], []
    for path in sorted(src.rglob("*.sol")):
        if "interfaces" in path.parts or "mocks" in path.parts:
            continue
        text = path.read_text()
        clean = blank_comments(text)
        contracts = [(m.start(), m.group(1)) for m in CONTRACT.finditer(clean)]
        entries = []
        for start, name, header, body in functions(clean):
            if not re.search(r"\b(external|public)\b", header) or re.search(r"\b(view|pure)\b", header):
                continue
            access = set()
            for rx, f in GUARDS:
                for m in rx.finditer(header + body):
                    access.add(f(m).split(".")[-1])
            if not access:
                continue
            contract = next((n for s, n in reversed(contracts) if s < start), path.stem)
            doc = natspec_before(text, start)
            m = next((PRIV.search(line.lstrip("/* ").strip()) for line in doc.split("\n") if "@custom:privileged" in line), None)
            rel = path.relative_to(rel_to).as_posix()
            if not m:
                problems.append(f"{rel}: {contract}.{name} is privileged but has no '/// @custom:privileged can: ... | cannot: ...' line")
                can = cannot = ""
            else:
                can, cannot = m.group(1), m.group(2)
            entries.append({"function": name, "access": sorted(access)})
            rows.append((contract, name, ", ".join(sorted(access)), can, cannot))
        if entries:
            out[path.relative_to(rel_to).as_posix()] = sorted(entries, key=lambda r: r["function"])
    return out, sorted(rows), problems


def table(rows) -> str:
    """A Markdown table with aligned columns (the same shape a Markdown formatter writes, so it stays stable)."""
    head = ["Contract", "Function", "Caller", "Can do", "Cannot do"]
    body = [[c.replace("|", "\\|") for c in r] for r in rows] or [["(none yet)", "", "", "", ""]]
    widths = [max(3, len(head[i]), *(len(r[i]) for r in body)) for i in range(5)]
    line = lambda cells: "| " + " | ".join(c.ljust(widths[i]) for i, c in enumerate(cells)) + " |"
    return "\n".join([line(head), "| " + " | ".join("-" * w for w in widths) + " |", *(line(r) for r in body)])


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--check", action="store_true")
    ap.add_argument("--src", default=str(ROOT / "src"))
    ap.add_argument("--json", default=str(ROOT / "privileged-functions.json"))
    ap.add_argument("--security", default=str(ROOT.parent / "SECURITY.md"))
    a = ap.parse_args()
    src, jpath, spath = pathlib.Path(a.src), pathlib.Path(a.json), pathlib.Path(a.security)
    data, rows, problems = scan(src, src.parent)
    if problems:
        print("\n".join(problems), file=sys.stderr)
        return 1
    jtext = json.dumps(data, indent=1, sort_keys=True) + "\n"
    block = f"{START}\n{table(rows)}\n{END}"
    sec = spath.read_text() if spath.exists() else ""
    if START not in sec or END not in sec:
        print(f"{spath}: markers {START} / {END} are missing", file=sys.stderr)
        return 1
    new_sec = re.sub(re.escape(START) + r".*?" + re.escape(END), lambda _: block, sec, flags=re.S)
    if a.check:
        stale = []
        if not jpath.exists() or jpath.read_text() != jtext:
            stale.append(str(jpath))
        if new_sec != sec:
            stale.append(str(spath))
        if stale:
            print("stale, run contracts/script/ci/privileged-functions.py: " + ", ".join(stale), file=sys.stderr)
            return 1
        print("privileged-functions.json and the SECURITY.md table match the sources")
        return 0
    jpath.write_text(jtext)
    spath.write_text(new_sec)
    print(f"wrote {jpath.name} and the table in {spath.name} ({len(rows)} privileged function(s))")
    return 0


if __name__ == "__main__":
    sys.exit(main())
