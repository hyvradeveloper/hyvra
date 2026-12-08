import { cleanup } from "@testing-library/react";
import { afterEach, vi } from "vitest";
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); vi.clearAllMocks(); });
import { describe, expect, it } from "vitest";
import { fakeApi, renderTab, screen, waitFor } from "./helpers";

describe("history", () => {
  it("reward activity reads rewards.history: route, units, executed price, tx", async () => {
    fakeApi({});
    renderTab("rewards");
    await waitFor(() => screen.getByText("0xabc"));
    expect(screen.getByText("elysium:HYPE", { selector: "td" })).toBeTruthy();
    expect(screen.getByText("0.42")).toBeTruthy(); expect(screen.getByText("31.9")).toBeTruthy();
  });
});
