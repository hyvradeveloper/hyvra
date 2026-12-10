import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

type H = { source: string; headers: { key: string; value: string }[] };
const cfg = JSON.parse(readFileSync("vercel.json", "utf8")) as { ignoreCommand: string; rewrites?: { source: string; destination: string }[]; headers: H[] };
const of = (src: string, key: string) => cfg.headers.find(h => h.source === src)?.headers.find(h => h.key === key)?.value;

describe("vercel.json", () => {
  it("skips a build only when web/ is unchanged, and builds when the previous sha is missing (shallow clone)", () => {
    expect(cfg.ignoreCommand).toBe('P=${VERCEL_GIT_PREVIOUS_SHA:-HEAD^}; git cat-file -e "$P^{commit}" 2>/dev/null || exit 1; git diff --quiet "$P" HEAD -- .');
  });
  it("F25: no rewrite proxies the API (every visitor would share a Vercel egress address as their rate-limit bucket)", () => {
    expect((cfg.rewrites ?? []).filter(r => r.destination.includes("api.get-hyvra.com"))).toEqual([]);
    expect(JSON.stringify(cfg)).not.toContain("API_HOST");
  });
  it("F25: the production env example calls the API origin directly", () => {
    const env = readFileSync(".env.example", "utf8");
    expect(env).toMatch(/^NEXT_PUBLIC_API_ORIGIN=https:\/\/api\.get-hyvra\.com$/m);
  });
  it("no-store on the dashboard; status is public and indexable; hashed assets immutable", () => {
    expect(of("/dashboard/(.*)", "Cache-Control")).toBe("no-store");
    expect(cfg.headers.some(h => h.headers.some(x => x.key === "X-Robots-Tag"))).toBe(false);
    expect(of("/_next/static/(.*)", "Cache-Control")).toMatch(/immutable/);
  });
  it("sets nosniff, referrer policy and a self-only CSP with the API origin and WebAuthn", () => {
    expect(of("/(.*)", "X-Content-Type-Options")).toBe("nosniff");
    expect(of("/(.*)", "Referrer-Policy")).toBe("strict-origin-when-cross-origin");
    const csp = of("/(.*)", "Content-Security-Policy")!;
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("connect-src 'self' https://api.get-hyvra.com");
    expect(csp).not.toMatch(/\*|http:\/\/(?!localhost)/);
    expect(csp).toContain("frame-ancestors 'none'");
  });
});
