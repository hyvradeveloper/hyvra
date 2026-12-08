import { cleanup } from "@testing-library/react";
import { afterEach, vi } from "vitest";
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); vi.clearAllMocks(); });
import { describe, expect, it } from "vitest";
import { click, fakeApi, renderTab, screen, waitFor, fireEvent } from "./helpers";

describe("idempotency", () => {
  it("a double click sends one request and it carries an idempotency key", async () => {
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
    expect(sent[0].key).toMatch(/^[0-9a-f-]{36}$/);
    void click;
  });
});
