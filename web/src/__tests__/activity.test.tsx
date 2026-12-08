import { cleanup } from "@testing-library/react";
import { afterEach, vi } from "vitest";
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); vi.clearAllMocks(); });
import { describe, expect, it } from "vitest";
import { click, fakeApi, renderTab, screen, waitFor } from "./helpers";

describe("activity", () => {
  it("reads statements.list with the server's ids and exports statements.csv", async () => {
    let csvAsked = 0;
    fakeApi({ "statements.csv": () => { csvAsked++; return { csv: "a,b" }; } });
    URL.createObjectURL = vi.fn(() => "blob:x"); URL.revokeObjectURL = vi.fn();
    const { notify } = renderTab("activity");
    await waitFor(() => screen.getByText("srv-1"));
    click("Export statement");
    await waitFor(() => expect(csvAsked).toBe(1));
    await waitFor(() => expect(notify).toHaveBeenCalled());
  });
});
