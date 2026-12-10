import { afterEach, describe, expect, it, vi } from "vitest";
import { assertApiOrigin } from "@/env";

afterEach(() => { vi.unstubAllEnvs(); vi.resetModules(); });

/**
 * F25 follow-up: vercel.json no longer rewrites /api to the API, so a production build with no
 * NEXT_PUBLIC_API_ORIGIN would ship a site whose every call is /api/trpc and answers 404.
 */
describe("NEXT_PUBLIC_API_ORIGIN on a Vercel production build", () => {
  it("is required in production and optional elsewhere", () => {
    expect(() => assertApiOrigin(undefined, "production")).toThrow(/NEXT_PUBLIC_API_ORIGIN/);
    expect(() => assertApiOrigin("https://api.get-hyvra.com", "production")).not.toThrow();
    expect(() => assertApiOrigin(undefined, "preview")).not.toThrow();
    expect(() => assertApiOrigin(undefined, undefined)).not.toThrow();
  });

  it("fails the module load (so the build) when empty with VERCEL_ENV=production", async () => {
    vi.stubEnv("VERCEL_ENV", "production");
    vi.stubEnv("NEXT_PUBLIC_API_ORIGIN", "");
    await expect(import("@/env")).rejects.toThrow(/NEXT_PUBLIC_API_ORIGIN/);
  });

  it("next.config.ts runs the same check", async () => {
    vi.stubEnv("VERCEL_ENV", "production");
    vi.stubEnv("NEXT_PUBLIC_API_ORIGIN", "");
    await expect(import("../../next.config")).rejects.toThrow(/NEXT_PUBLIC_API_ORIGIN/);
  });
});
