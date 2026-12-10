import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const stubMedia = () => { vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } }); vi.stubGlobal("matchMedia", (q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })); };

describe("DB-IP Lite attribution (CC BY 4.0, F12: the API geolocates card orders with it)", () => {
  it("the footer credits DB-IP with a link to db-ip.com", async () => {
    const { Footer } = await import("@/views/home/sections/footer");
    stubMedia();
    render(<Footer />);
    const a = screen.getByText("IP Geolocation by DB-IP").closest("a");
    expect(a?.getAttribute("href")).toBe("https://db-ip.com");
  });
});
