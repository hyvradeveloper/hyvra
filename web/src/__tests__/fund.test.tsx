import { cleanup } from "@testing-library/react";
import { afterEach, vi } from "vitest";
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); vi.clearAllMocks(); });
import { describe, expect, it } from "vitest";
import { S } from "@/content/new-strings";
import { click, fakeApi, renderTab, screen, waitFor } from "./helpers";

describe("add funds", () => {
  it("shows fund.routes and never mutates a balance client side", async () => {
    const calls = fakeApi({});
    Object.assign(navigator, { clipboard: { writeText: vi.fn() } });
    renderTab("balance");
    await waitFor(() => screen.getByText("0x1111111111111111111111111111111111111111"));
    expect(screen.getByText(S.fundRelay)).toBeTruthy(); expect(screen.getByText(S.fundSwap)).toBeTruthy();
    click(S.copy);
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith("0x1111111111111111111111111111111111111111");
    expect(screen.getByText(/125\.00/)).toBeTruthy();
    expect(calls.filter(c => c.init?.method === "POST")).toEqual([]);
  });
});
