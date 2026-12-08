import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { FullResult, Reporter, TestCase, TestResult } from "@playwright/test/reporter";

/** Writes report.md: pass/fail per test and viewport, console errors, and the fork-vs-copy notes. */
export default class ReportWriter implements Reporter {
  private rows: { title: string; project: string; status: string; ms: number; error: string }[] = [];
  constructor(private opts: { dir: string }) {}
  onTestEnd(test: TestCase, result: TestResult) {
    const project = test.parent.project()?.name ?? "";
    this.rows.push({ title: test.title, project, status: result.status, ms: result.duration, error: (result.error?.message ?? "").split("\n").slice(0, 3).join(" ").slice(0, 300) });
  }
  onEnd(result: FullResult) {
    mkdirSync(this.opts.dir, { recursive: true });
    // phases run as separate invocations (a fork reset between them): merge by test + viewport, newest wins
    const file = path.join(this.opts.dir, "results.json");
    const old = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as typeof this.rows) : [];
    const key = (r: { title: string; project: string }) => `${r.title}|${r.project}`;
    const seen = new Set(this.rows.map(key));
    this.rows = [...old.filter((r) => !seen.has(key(r))), ...this.rows].sort((a, b) => (parseInt(a.title.slice(1)) - parseInt(b.title.slice(1))) || a.project.localeCompare(b.project));
    writeFileSync(file, JSON.stringify(this.rows, null, 1));
    const failed = this.rows.filter((r) => r.status !== "passed" && r.status !== "skipped").length;
    const passed = this.rows.filter((r) => r.status === "passed").length;
    const md = [
      `# Frontend fork pass ${new Date().toISOString().slice(0, 10)}`,
      "",
      `**Result:** ${passed} passed, ${failed} failed (${this.rows.length} test runs, desktop 1440x900 and mobile 390x844), last invocation ${result.status}`,
      "",
      "| Test | Viewport | Status | Seconds | First error |",
      "|---|---|---|---|---|",
      ...this.rows.map((r) => `| ${r.title} | ${r.project} | ${r.status} | ${(r.ms / 1000).toFixed(1)} | ${r.error.replaceAll("|", "/")} |`),
      "",
    ].join("\n");
    writeFileSync(path.join(this.opts.dir, "report.md"), md);
  }
}
