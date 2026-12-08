import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const walk = (d: string): string[] => readdirSync(d).flatMap(n => { const p = join(d, n); return statSync(p).isDirectory() ? (n === "__tests__" ? [] : walk(p)) : [p]; });
const files = walk("src").filter(f => /\.(tsx?|json|css)$/.test(f));

describe("no secrets in web/", () => {
  it("references no API key, private key or supplier credential", () => {
    const bad = /(PRIVATE_KEY|API_KEY|_SECRET\b|MNEMONIC|SUPPLIER|BEGIN [A-Z ]*PRIVATE KEY|sk_live|0x[0-9a-fA-F]{64}\b)/;
    for (const f of files) { const s = readFileSync(f, "utf8"); const hit = s.match(bad); expect(hit ? `${f}: ${hit[0]}` : null).toBeNull(); }
  });
  it("reads only NEXT_PUBLIC_ env vars on the client", () => {
    for (const f of files.filter(x => !x.endsWith("env.ts") && !/src\/app\/(sitemap|robots|manifest|api)/.test(x) && !x.includes("lib/site") && !x.includes("lib/api-client")))
      for (const m of readFileSync(f, "utf8").matchAll(/process\.env\.([A-Z_]+)/g)) expect(m[1], f).toMatch(/^NEXT_PUBLIC_|^NODE_ENV$/);
  });
});
