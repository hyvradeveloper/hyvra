import { cleanup } from "@testing-library/react";
import { afterEach, vi } from "vitest";
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); vi.clearAllMocks(); });
import { describe, expect, it } from "vitest";
import { S } from "@/content/new-strings";
import { act } from "@testing-library/react";
import { click, fakeApi, fixtureAccount, renderTab, screen, waitFor } from "./helpers";

describe("card secrets", () => {
  it("no card shows Get your card and calls card.create", async () => {
    const calls = fakeApi({ "card.create": () => fixtureAccount().card });
    renderTab("cards", fixtureAccount({ card: null }));
    click(S.getCard);
    await waitFor(() => expect(calls.some(c => c.proc === "card.create")).toBe(true));
  });
  it("fetches only on click, no-store, clears after 60 s", async () => {
    const calls = fakeApi({ "card.secrets": () => ({ hostedUrl: "https://reveal.example/abc" }) });
    renderTab("cards");
    await waitFor(() => screen.getByText(S.showDetails));
    expect(calls.some(c => c.proc === "card.secrets")).toBe(false);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    click(S.showDetails);
    await waitFor(() => screen.getByText(S.detailsLink));
    const sent = calls.find(c => c.proc === "card.secrets")!;
    expect(sent.init?.cache).toBe("no-store");
    await act(async () => { await vi.advanceTimersByTimeAsync(60_001); });
    expect(screen.queryByText(S.detailsLink)).toBeNull();
  });
  it("is cleared on tab change (unmount)", async () => {
    fakeApi({ "card.secrets": () => ({ hostedUrl: "https://reveal.example/abc" }) });
    renderTab("cards");
    click(S.showDetails);
    await waitFor(() => screen.getByText(S.detailsLink));
    cleanup();
    expect(document.body.textContent).not.toContain("reveal.example");
  });
});
