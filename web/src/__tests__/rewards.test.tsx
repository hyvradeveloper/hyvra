import { cleanup } from "@testing-library/react";
import { afterEach, vi } from "vitest";
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); vi.clearAllMocks(); });
import { describe, expect, it } from "vitest";
import { S } from "@/content/new-strings";
import { click, fakeApi, renderTab, screen, type, waitFor } from "./helpers";

describe("rewards", () => {
  it("renders the server menu; off assets are disabled with the not-offered string", async () => {
    fakeApi({});
    renderTab("rewards");
    await waitFor(() => screen.getByLabelText(/^SPYon/));
    expect((screen.getByLabelText(/^SPYon/) as HTMLInputElement).disabled).toBe(true);
    expect(screen.getAllByText(S.notOffered).length).toBeGreaterThan(0);
    expect((screen.getByRole("option", { name: "HyperCore" }) as HTMLOptionElement).disabled).toBe(true);
  });
  it("sends integer percents summing to 100 with the USDC route", async () => {
    const calls = fakeApi({ "rewards.setMix": i => ({ mix: i, appliesFromEpoch: 4 }) });
    const { notify } = renderTab("rewards");
    await waitFor(() => screen.getByLabelText(/^HYPE/));
    type(/^HYPE/, "60"); type(/^USDC · %/, "30");
    click("Save allocation");
    await waitFor(() => screen.getByText(/must total exactly 100%/));
    type(/^USDC · %/, "40");
    click("Save allocation");
    await waitFor(() => expect(calls.find(c => c.proc === "rewards.setMix")).toBeTruthy());
    expect(calls.find(c => c.proc === "rewards.setMix")!.input).toEqual({ mix: { HYPE: 60, USDC: 40 } });
    await waitFor(() => expect(notify).toHaveBeenCalledWith(expect.stringContaining("4")));
  });
  it("HyperCore route is enabled only with a verified link", async () => {
    fakeApi({ "hyper.get": () => ({ linked: "0x" + "33".repeat(20), verified: true, pending: null }),
      "rewards.menu": () => [{ asset: "HYPE", route: "elysium:HYPE", offered: true }, { asset: "USDC", route: "elysium:USDC", offered: true }, { asset: "USDC_HL", route: "hypercore:USDC", offered: true }],
      "rewards.setMix": i => ({ mix: i, appliesFromEpoch: 2 }) });
    const calls: unknown[] = [];
    renderTab("rewards");
    await waitFor(() => expect((screen.getByRole("option", { name: "HyperCore" }) as HTMLOptionElement).disabled).toBe(false));
    type(/^HYPE/, "0"); type(/^USDC · %/, "100"); type("USDC delivery route", "hypercore:USDC");
    click("Save allocation");
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.some(c => String(c[1]?.body).includes("USDC_HL"))).toBe(true));
    void calls;
  });
});
