import { cleanup } from "@testing-library/react";
import { afterEach, vi } from "vitest";
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); vi.clearAllMocks(); });
import { describe, expect, it } from "vitest";
import { click, fakeApi, fixtureAccount, renderTab, screen, waitFor } from "./helpers";

describe("freeze", () => {
  it("freeze and unfreeze call the API and render the server status", async () => {
    const calls = fakeApi({
      "card.freeze": () => ({ id: "x", last4: "4242", status: "frozen", cardRef: "c", notice: "server says frozen" }),
      "card.unfreeze": () => ({ id: "x", last4: "4242", status: "issued", cardRef: "c", notice: null }),
    });
    const { refresh } = renderTab("cards");
    click("Freeze card");
    await waitFor(() => expect(calls.some(c => c.proc === "card.freeze")).toBe(true));
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    cleanup();
    const card = { ...fixtureAccount().card!, status: "frozen", notice: "server says frozen" };
    renderTab("cards", fixtureAccount({ card }));
    expect(screen.getByText("server says frozen")).toBeTruthy();
    expect(screen.getByText("Frozen")).toBeTruthy();
    click("Unfreeze card");
    await waitFor(() => expect(calls.some(c => c.proc === "card.unfreeze")).toBe(true));
  });
});
