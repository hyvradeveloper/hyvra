import { cleanup } from "@testing-library/react";
import { afterEach, vi } from "vitest";
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); vi.clearAllMocks(); delete (globalThis as { ethereum?: unknown }).ethereum; });
import { describe, expect, it } from "vitest";
import type { WorkspaceTab } from "@/views/dashboard/account";
import { FakeError, fakeApi, renderTab } from "./helpers";

const panels: { tab: WorkspaceTab; proc: string; empty: unknown }[] = [
  { tab: "balance", proc: "statements.list", empty: [] },
  { tab: "balance", proc: "fund.routes", empty: null },
  { tab: "activity", proc: "statements.list", empty: [] },
  { tab: "rewards", proc: "rewards.history", empty: [] },
  { tab: "rewards", proc: "rewards.menu", empty: null },
  { tab: "rewards", proc: "hyper.get", empty: null },
];
const marker = (s: string, proc: string) => document.querySelector(`[data-loadable="${s}"]`) ?? (proc && null);

describe.each(panels)("states: $tab $proc", ({ tab, proc, empty }) => {
  it("loading", () => { fakeApi({ [proc]: () => new Promise(() => {}) }); renderTab(tab); expect(marker("loading", proc)).toBeTruthy(); });
  it("ready", async () => { fakeApi({}); renderTab(tab); await vi.waitFor(() => expect(marker("ready", proc)).toBeTruthy()); });
  it("empty", async () => {
    if (empty === null) return; // this panel has no empty state: a single fixed answer
    fakeApi({ [proc]: () => empty }); renderTab(tab); await vi.waitFor(() => expect(marker("empty", proc)).toBeTruthy());
  });
  it("error", async () => { fakeApi({ [proc]: () => { throw new FakeError(500, "INTERNAL", "boom"); } }); renderTab(tab); await vi.waitFor(() => expect(marker("error", proc)).toBeTruthy()); });
  it("offline", async () => {
    fakeApi({}); vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    renderTab(tab, undefined, false);
    await vi.waitFor(() => expect(marker("offline", proc)).toBeTruthy());
    document.querySelectorAll("button.action-primary").forEach(b => expect((b as HTMLButtonElement).disabled).toBe(true));
    vi.restoreAllMocks();
  });
});
