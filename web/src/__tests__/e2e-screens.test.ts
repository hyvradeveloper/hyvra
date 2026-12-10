import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// Issue fee wiring (2f): the e2e specs drive screens that exist. The escrow reload form is gone (manual top-ups are
// paid directly from the account), so a spec that still waits on its markers, or on reload.build, can never pass.
const specs = readdirSync("e2e").filter(f => f.endsWith(".spec.ts")).map(f => ({ f, text: readFileSync(path.join("e2e", f), "utf8") }));
function sources(dir: string): string[] {
  return readdirSync(dir).flatMap(n => {
    const p = path.join(dir, n);
    if (statSync(p).isDirectory()) return n === "__tests__" ? [] : sources(p);
    return /\.(tsx?|html|js)$/.test(n) ? [readFileSync(p, "utf8")] : [];
  });
}
const site = [...sources("src"), ...(statSync("public", { throwIfNoEntry: false }) ? sources("public") : [])].join("\n");

describe("e2e specs drive screens that exist", () => {
  it("every [data-*] marker a spec waits on is rendered by the site", () => {
    for (const { f, text } of specs)
      for (const m of new Set([...text.matchAll(/\[data-([a-z][a-z-]*)/g)].map(x => x[1])))
        expect([f, m, site.includes(`data-${m}`)]).toEqual([f, m, true]);
  });
  it("no spec drives the removed escrow reload form (reload.build or its USDC amount label in the reload panel)", () => {
    for (const { f, text } of specs) {
      expect([f, /reload\\?\.build/.test(text)]).toEqual([f, false]);
      expect([f, /panel\("Reload your card"\)[\s\S]{0,200}Amount · USDC/.test(text)]).toEqual([f, false]);
    }
  });
});
