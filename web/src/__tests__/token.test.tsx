import { readFileSync } from "node:fs";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.resetModules(); vi.doUnmock("@/data/token"); });

const stubMedia = () => { vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } }); vi.stubGlobal("matchMedia", (q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })); };
const addr = "0x" + "ab12".repeat(10);

describe("token slot", () => {
  it("keeps the exact empty line the token bot fills", () => {
    const text = readFileSync(`${process.cwd()}/src/data/token.ts`, "utf8");
    expect(text.split("\n")).toContain("export const tokenAddress: string | null = null;");
  });

  it("tokenFacts hides everything while the address is null or not an address", async () => {
    const { tokenFacts } = await import("@/lib/token");
    expect(tokenFacts(null)).toBeNull();
    expect(tokenFacts()).toBeNull();
    expect(tokenFacts("0x123")).toBeNull();
  });

  it("tokenFacts links the explorer when set", async () => {
    const { tokenFacts } = await import("@/lib/token");
    expect(tokenFacts(addr)).toEqual({ address: addr, href: "https://elysium.kinetiq.xyz/address/" + addr });
  });

  it("the footer shows no token link when null", async () => {
    const { Footer } = await import("@/views/home/sections/footer");
    stubMedia();
    render(<Footer />);
    expect(screen.queryByText(addr)).toBeNull();
    expect(document.querySelector('a[href*="/address/"]')).toBeNull();
  });

  it("the footer shows the address as an explorer link when set", async () => {
    vi.doMock("@/data/token", () => ({ tokenAddress: addr }));
    const { Footer } = await import("@/views/home/sections/footer");
    stubMedia();
    render(<Footer />);
    const a = screen.getByText(addr).closest("a");
    expect(a?.getAttribute("href")).toBe("https://elysium.kinetiq.xyz/address/" + addr);
  });
});
