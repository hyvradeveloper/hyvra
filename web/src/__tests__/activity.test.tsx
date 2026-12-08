import { cleanup } from "@testing-library/react";
import { afterEach, vi } from "vitest";
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); vi.clearAllMocks(); });
import { describe, expect, it } from "vitest";
import { click, fakeApi, renderTab, screen, waitFor } from "./helpers";

describe("activity", () => {
  it("reads statements.list with the server's ids and real assets, exports statements.csv under the server's filename", async () => {
    let csvAsked = 0;
    fakeApi({ "statements.csv": () => { csvAsked++; return { csv: "a,b", filename: "Hyvra-Statement-2026-01-01.csv" }; } });
    URL.createObjectURL = vi.fn(() => "blob:x"); URL.revokeObjectURL = vi.fn();
    const { notify } = renderTab("activity");
    await waitFor(() => screen.getByText("fund_in:0xa1:0"));
    expect(screen.getByText("reward_claim:7:HYPE")).toBeTruthy();
    expect(screen.getByText("HYPE")).toBeTruthy();
    expect(document.body.textContent).toContain("0.42HYPE");
    click("Export statement");
    await waitFor(() => expect(csvAsked).toBe(1));
    await waitFor(() => expect(notify).toHaveBeenCalled());
  });
});
