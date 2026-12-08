/**
 * Writes e2e/fixtures/copy-baseline.json from a build of the todo 18 import (commit 8137246), served on BASE_URL:
 *   git archive 8137246 web | tar -x -C <dir>; link node_modules; (cd <dir>/web && bun run build);
 *   python3 -m http.server 8861 --bind 127.0.0.1 --directory <dir>/web/out
 *   BASE_URL=http://localhost:8861 bun e2e/make-copy-baseline.ts
 */
import { writeFileSync } from "node:fs";
import path from "node:path";
import { chromium } from "@playwright/test";
import { pageText } from "./fixtures/copy";

const base = process.env.BASE_URL ?? "http://localhost:8861";
const browser = await chromium.launch();
const out: Record<string, Record<string, string>> = {};
for (const [vp, viewport] of Object.entries({ desktop: { width: 1440, height: 900 }, mobile: { width: 390, height: 844 } })) {
  out[vp] = {};
  for (const p of ["/", "/perspective/"]) {
    const page = await browser.newPage({ viewport });
    (out[vp] as Record<string, string>)[p] = await pageText(page, `${base}${p}`);
    console.log(vp, p, (out[vp] as Record<string, string>)[p]?.length, "chars");
  }
}
writeFileSync(path.join(__dirname, "fixtures/copy-baseline.json"), JSON.stringify({ source: "8137246 (todo 18 import)", viewports: out }, null, 1));
await browser.close();
