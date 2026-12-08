import { cleanup } from "@testing-library/react";
import { afterEach, vi } from "vitest";
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); vi.clearAllMocks(); });
import { describe, expect, it } from "vitest";
import { S } from "@/content/new-strings";
import { click, fakeApi, renderTab, screen, type, waitFor } from "./helpers";

describe("rewards", () => {
  it("BACKLOG 71.8: the picker opens on the saved mix after a reload", async () => {
    fakeApi({ "rewards.getMix": () => ({ mix: { HYPE: 50, kHYPE: 20, USDC: 30 }, saved: true, slots: 4 }) });
    renderTab("rewards");
    await waitFor(() => expect((screen.getByLabelText(/^HYPE/) as HTMLInputElement).value).toBe("50"));
    expect((screen.getByLabelText(/^kHYPE/) as HTMLInputElement).value).toBe("20");
    expect((screen.getByLabelText(/^USDC · %/) as HTMLInputElement).value).toBe("30");
  });
  it("BACKLOG 71.8: a saved USDC_HL share shows as USDC on the HyperCore route", async () => {
    fakeApi({ "hyper.get": () => ({ linked: "0x" + "33".repeat(20), verified: true, pending: null }),
      "rewards.menu": () => [{ asset: "HYPE", route: "elysium:HYPE", offered: true }, { asset: "USDC", route: "elysium:USDC", offered: true }, { asset: "USDC_HL", route: "hypercore:USDC", offered: true }],
      "rewards.getMix": () => ({ mix: { HYPE: 40, USDC_HL: 60 }, saved: true, slots: 2 }) });
    renderTab("rewards");
    await waitFor(() => expect((screen.getByLabelText(/^USDC · %/) as HTMLInputElement).value).toBe("60"));
    expect((screen.getByLabelText(/^HYPE/) as HTMLInputElement).value).toBe("40");
    expect((screen.getByLabelText("USDC delivery route") as HTMLSelectElement).value).toBe("hypercore:USDC");
  });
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
