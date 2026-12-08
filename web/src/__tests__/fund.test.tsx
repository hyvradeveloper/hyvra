import { cleanup } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); vi.clearAllMocks(); });
import { S } from "@/content/new-strings";
import { click, fakeApi, renderTab, screen, waitFor } from "./helpers";
import { recordedFundRoutes } from "./recorded";

describe("add funds", () => {
  it("shows fund.routes and never mutates a balance client side", async () => {
    const calls = fakeApi({});
    Object.assign(navigator, { clipboard: { writeText: vi.fn() } });
    renderTab("balance");
    await waitFor(() => screen.getByText("0x1111111111111111111111111111111111111111"));
    expect(screen.getByText(S.fundRelay).closest("a")?.getAttribute("href")).toBe("https://relay.example/x");
    expect(screen.getByText(`${S.fundSwap} · HYPE`)).toBeTruthy();
    click(S.copy);
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith("0x1111111111111111111111111111111111111111");
    expect(screen.getByText(/125\.00/)).toBeTruthy();
    expect(calls.filter(c => c.init?.method === "POST")).toEqual([]);
  });
  it("an unavailable route says so instead of linking", async () => {
    fakeApi({ "fund.routes": () => recordedFundRoutes.map(r => r.id === "hyperevm_usdc_relay" ? { ...r, available: false, reason: "relay_down" } : r) });
    renderTab("balance");
    await waitFor(() => screen.getByText(`${S.fundRelay} · ${S.unavailable}`));
    expect(screen.getByText(`${S.fundSwap} · kHYPE · ${S.unavailable}`)).toBeTruthy();
  });
});
