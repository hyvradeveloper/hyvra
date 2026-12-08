import { cleanup } from "@testing-library/react";
import { afterEach, vi } from "vitest";
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); vi.clearAllMocks(); });
import { describe, expect, it } from "vitest";
import { click, fakeApi, renderTab, screen, waitFor, fireEvent } from "./helpers";

describe("idempotency", () => {
  it("a double click sends one request; no idempotency-key header is sent (BACKLOG 71.1)", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>(r => { release = r; });
    const calls = fakeApi({ "card.freeze": async () => { await gate; return { id: "x", last4: "4242", status: "frozen", cardRef: "c", notice: null }; } });
    renderTab("cards");
    await waitFor(() => screen.getByRole("button", { name: "Freeze card" }));
    const b = screen.getByRole("button", { name: "Freeze card" });
    fireEvent.click(b); fireEvent.click(b);
    await waitFor(() => expect(calls.filter(c => c.proc === "card.freeze").length).toBe(1));
    release();
    const sent = calls.filter(c => c.proc === "card.freeze");
    expect(sent).toHaveLength(1);
    // the API ignores the header and a cross-origin preflight refused it: the one-request guarantee is the run() lock
    expect(sent[0].key).toBeNull();
    expect(Object.keys((sent[0].init?.headers ?? {}) as Record<string, string>)).toEqual(["content-type"]);
    void click;
  });
});
