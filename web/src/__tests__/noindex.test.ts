import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * Pre-launch the site stays out of search: NEXT_PUBLIC_NOINDEX=1 makes
 * robots.txt disallow everything and every page carry noindex. Unset at launch.
 */
async function load(flag: string | undefined) {
  vi.resetModules();
  if (flag === undefined) vi.stubEnv("NEXT_PUBLIC_NOINDEX", "");
  else vi.stubEnv("NEXT_PUBLIC_NOINDEX", flag);
  const robots = (await import("@/app/robots")).default;
  const { generateMetadata: generatePageMetadata } = await import("@/utils/seo/generate-page-metadata");
  return { robots, generatePageMetadata };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("pre-launch noindex flag", () => {
  it("disallows all crawling and marks pages noindex when set", async () => {
    const { robots, generatePageMetadata } = await load("1");
    expect(robots().rules).toEqual([{ userAgent: "*", disallow: "/" }]);
    const meta = generatePageMetadata({ title: "t" });
    expect(meta.robots).toMatchObject({ index: false, follow: false });
  });

  it("keeps the normal robots and indexing when unset", async () => {
    const { robots, generatePageMetadata } = await load(undefined);
    const rules = robots().rules as { userAgent: string | string[]; allow?: string }[];
    expect(rules[0]).toMatchObject({ userAgent: "*", allow: "/" });
    const meta = generatePageMetadata({ title: "t" });
    expect(meta.robots).toMatchObject({ index: true, follow: true });
  });
});
