import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The withdraw page ships a committed bundle so it needs no build at serve time.
 * This keeps that bundle equal to a fresh build of its source: edit withdraw.ts,
 * then run `bun run withdraw:build` and commit both.
 */
describe("withdraw bundle", () => {
  it("public/withdraw/withdraw.js equals a fresh build of scripts/withdraw/withdraw.ts", () => {
    const out = join(mkdtempSync(join(tmpdir(), "withdraw-")), "withdraw.js");
    const bun = process.env.BUN_BIN ?? "bun";
    execFileSync(bun, ["build", "scripts/withdraw/withdraw.ts", "--target", "browser", "--format", "esm", "--minify", "--outfile", out], { stdio: "pipe" });
    expect(readFileSync(out, "utf8")).toBe(readFileSync("public/withdraw/withdraw.js", "utf8"));
  }, 60_000);
});
