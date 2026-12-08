import { cleanup } from "@testing-library/react";
import { afterEach, vi } from "vitest";
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); vi.clearAllMocks(); });
import { describe, expect, it } from "vitest";
import { S } from "@/content/new-strings";
import { signUserOp } from "@/lib/passkey";
import { click, fakeApi, renderTab, screen, waitFor } from "./helpers";

describe("history", () => {
  it("reward activity reads rewards.history: route, units, executed price, tx", async () => {
    fakeApi({});
    renderTab("rewards");
    await waitFor(() => screen.getByText("0xabc"));
    expect(screen.getByText("elysium:HYPE", { selector: "td" })).toBeTruthy();
    expect(screen.getByText("0.42")).toBeTruthy(); expect(screen.getByText("31.9")).toBeTruthy();
  });
});

describe("claim action (BACKLOG 75)", () => {
  const built = { prepId: "c1", challenge: "0x00", hash: "0x" + "00".repeat(32), sponsored: true, assets: [] };
  const row = (route: string, status: string, epochStatus: string) => ({ epoch: 4, route, usdMicros: "1000000", units: "1", status, scaleE18: null, epochStatus, scaled: false, executedPrice: null, tx: null });
  it("a published epoch with an unclaimed Elysium leaf shows one claim button that builds via rewards.claimBuild and signs", async () => {
    const calls = fakeApi({ "rewards.history": () => [row("elysium:HYPE", "posted", "published"), row("elysium:USDC", "posted", "published")], "rewards.claimBuild": () => built });
    renderTab("rewards");
    await waitFor(() => screen.getByText(`${S.claimRewards} 4`));
    expect(screen.getAllByText(`${S.claimRewards} 4`)).toHaveLength(1);
    click(`${S.claimRewards} 4`);
    await waitFor(() => expect(signUserOp).toHaveBeenCalledTimes(1));
    const c = calls.find(x => x.proc === "rewards.claimBuild")!;
    expect(c.input).toMatchObject({ epoch: 4 }); expect(c.init?.method).toBe("POST");
  });
  it("no claim button before publish, after a claim, or for a HyperCore leaf", async () => {
    fakeApi({ "rewards.history": () => [row("elysium:HYPE", "posted", "posted"), row("elysium:USDC", "claimed", "published"), row("hypercore:USDC", "posted", "published")] });
    renderTab("rewards");
    await waitFor(() => screen.getByText("hypercore:USDC"));
    expect(screen.queryByText(new RegExp(S.claimRewards))).toBeNull();
  });
});
