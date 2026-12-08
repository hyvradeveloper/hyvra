import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const BASE = "fc0a3a6"; // the todo 18 import: main when this lane started
const VISIBLE = new Set(["placeholder", "aria-label", "title", "alt", "label", "aria-description"]);
const ROOTS = ["src/views/dashboard", "src/views/status"];

/** Every JSX text node and every string literal in a source file. */
function texts(name: string, src: string, jsxOnly: boolean): string[] {
  const sf = ts.createSourceFile(name, src, ts.ScriptTarget.Latest, true, name.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const out: string[] = [];
  const walk = (n: ts.Node) => {
    if (ts.isJsxText(n)) { const t = n.text.replace(/\s+/g, " ").trim(); if (t) out.push(t); }
    else if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) { if (!jsxOnly || (n.parent && ts.isJsxAttribute(n.parent) && VISIBLE.has(n.parent.name.getText()))) out.push(n.text); }
    else if (ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n)) { if (!jsxOnly && n.text) out.push(n.text); }
    ts.forEachChild(n, walk);
  };
  walk(sf);
  return out;
}

describe("copy", () => {
  it("only new-strings.ts adds visible text", () => {
    const baseFiles = execFileSync("git", ["ls-tree", "-r", "--full-tree", "--name-only", BASE, "web/src/views/dashboard"], { encoding: "utf8" }).split("\n").filter(Boolean);
    const known = new Set<string>();
    for (const f of baseFiles) {
      if (!/\.(tsx?)$/.test(f)) continue;
      for (const t of texts(f, execFileSync("git", ["show", `${BASE}:${f}`], { encoding: "utf8" }), false)) known.add(t);
    }
    const invented: string[] = [];
    for (const root of ROOTS) for (const f of readdirSync(root).filter(x => /\.tsx$/.test(x))) {
      for (const t of texts(f, readFileSync(`${root}/${f}`, "utf8"), true)) if (!known.has(t) && !/^[\d\s.,:·–—/%()•-]*$|^[•\s]*(&nbsp;[•\s]*)+$/.test(t)) invented.push(`${root}/${f}: ${t}`);
    }
    expect(invented).toEqual([]);
  });
});
