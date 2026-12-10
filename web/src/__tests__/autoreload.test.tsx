import { cleanup } from "@testing-library/react";
import { afterEach, vi } from "vitest";
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); vi.clearAllMocks(); });
import { describe, expect, it } from "vitest";
import { S } from "@/content/new-strings";
import { signUserOp } from "@/lib/passkey";
import { click, fakeApi, fixtureAccount, renderTab, screen, type, waitFor } from "./helpers";
import { readFileSync } from "node:fs";

const built = { prepId: "a1", challenge: "0x00", hash: "0x" + "00".repeat(32), sponsored: true };
describe("auto-reload", () => {
  it("keeps the client validation, enforces server caps, signs the install, and can clear", async () => {
    const calls = fakeApi({ "autoreload.set": () => built, "autoreload.clear": () => built });
    renderTab("cards");
    type("Floor · USDC", "100"); type("Target · USDC", "50"); click(S.autoSet);
    await waitFor(() => screen.getByText(/target must exceed the floor/));
    type("Floor · USDC", "25"); type("Target · USDC", "300"); type("Daily cap · USDC", "400"); type("Maximum per reload · USDC", "300"); click(S.autoSet);
    await waitFor(() => screen.getByText(S.autoOverCap));
    expect(calls.some(c => c.proc === "autoreload.set")).toBe(false);
    type("Target · USDC", "100"); type("Daily cap · USDC", "250"); type("Maximum per reload · USDC", "100"); click(S.autoSet);
    await waitFor(() => expect(signUserOp).toHaveBeenCalledTimes(1));
    expect(calls.find(c => c.proc === "autoreload.set")!.input).toMatchObject({ floor: "25000000", target: "100000000", dailyCap: "250000000", maxPerReload: "100000000" });
  });
  it("clear revokes via a signed op; applyAutoReload is gone", async () => {
    const rule = { cardId: "c", floor: "25000000", target: "100000000", dailyCap: "250000000", maxPerReload: "100000000", status: "active", expiresAt: "2027-03-01T00:00:00Z", sessionKeyAddress: ("0x" + "22".repeat(20)) as `0x${string}`, lastSkip: null };
    const calls = fakeApi({ "autoreload.clear": () => built });
    renderTab("cards", fixtureAccount({ autoreload: { rule, onChain: { installed: true }, todaySpent: "0" } }));
    click(S.autoClear);
    await waitFor(() => expect(calls.some(c => c.proc === "autoreload.clear")).toBe(true));
    await waitFor(() => expect(signUserOp).toHaveBeenCalled());
    expect(readFileSync("src/views/dashboard/account.ts", "utf8")).not.toContain("applyAutoReload");
  });
  it("the auto-reload panel is hidden when off", async () => {
    fakeApi({});
    renderTab("cards", fixtureAccount({ autoreload: { enabled: false, rule: null, onChain: null, todaySpent: "0" } }));
    await waitFor(() => screen.getByText(S.quoteButton));
    expect(screen.queryByText("Auto-reload policy")).toBeNull();
    expect(screen.queryByRole("button", { name: S.autoSet })).toBeNull();
  });
  it("off with an old rule: only the clear button shows, and it still signs the revoke", async () => {
    const rule = { cardId: "c", floor: "25000000", target: "100000000", dailyCap: "250000000", maxPerReload: "100000000", status: "active", expiresAt: "2027-03-01T00:00:00Z", sessionKeyAddress: ("0x" + "22".repeat(20)) as `0x${string}`, lastSkip: null };
    const calls = fakeApi({ "autoreload.clear": () => built });
    renderTab("cards", fixtureAccount({ autoreload: { enabled: false, rule, onChain: { installed: true }, todaySpent: "0" } }));
    screen.getByText(S.autoReloadOff);
    expect(screen.queryByRole("button", { name: S.autoSet })).toBeNull();
    click(S.autoClear);
    await waitFor(() => expect(calls.some(c => c.proc === "autoreload.clear")).toBe(true));
    await waitFor(() => expect(signUserOp).toHaveBeenCalled());
  });
});
