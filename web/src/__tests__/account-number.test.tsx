import { cleanup } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { S } from "@/content/new-strings";
import { signUserOp } from "@/lib/passkey";
import { NUMBER_POLL_MS } from "@/views/dashboard/panels";
import { fakeApi, fireEvent, fixtureAccount, renderTab, screen, waitFor } from "./helpers";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("account number", () => {
  it("shows HYVRA- plus the server's number and the hardcoded one is gone", () => {
    fakeApi({});
    renderTab("balance", fixtureAccount({ me: { ...fixtureAccount().me, number: "00001086" } }));
    expect(screen.getByText("HYVRA-00001086")).toBeTruthy();
    for (const f of ["panels.tsx", "index.tsx", "account.ts", "panels-card.tsx", "panels-rewards.tsx"])
      expect(readFileSync(`src/views/dashboard/${f}`, "utf8")).not.toContain("00000428");
  });
});

describe("number after claim (BACKLOG 77.4)", () => {
  it("re-reads the account until the number arrives, without a window refocus", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    fakeApi({ "account.claimNumber": () => ({ prepId: "n1", challenge: "0x00", hash: "0x" + "00".repeat(32), sponsored: true }) });
    const none = fixtureAccount({ me: { ...fixtureAccount().me, number: null } });
    const { refresh } = renderTab("balance", none);
    fireEvent.click(screen.getByRole("button", { name: S.claimNumber }));
    await waitFor(() => expect(signUserOp).toHaveBeenCalledTimes(1));
    await waitFor(() => screen.getByText(S.pending));
    const after = refresh.mock.calls.length;
    vi.advanceTimersByTime(NUMBER_POLL_MS * 3);
    expect(refresh.mock.calls.length).toBeGreaterThanOrEqual(after + 3);
    vi.useRealTimers();
  });
});
