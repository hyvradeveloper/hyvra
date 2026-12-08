import { cleanup } from "@testing-library/react";
import { afterEach, vi } from "vitest";
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); vi.clearAllMocks(); delete (globalThis as { ethereum?: unknown }).ethereum; });
import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { S } from "@/content/new-strings";
import { StatusView } from "@/views/status";
import { fakeApi, screen, statusFixture, waitFor } from "./helpers";
import { existsSync } from "node:fs";

describe("status page", () => {
  it("renders every status.public field", async () => {
    fakeApi({});
    const { container } = render(<StatusView />);
    await waitFor(() => screen.getByText("live"));
    const t = container.textContent!;
    for (const want of ["live", "5000.00", "0xdeadbeef", "elysium:HYPE", "9000.00", "250.00", "4.00", "stop text from the api", S.statusLeaves, "7"]) expect(t).toContain(want);
    expect(container.querySelector('a[href="https://leaves.example/7.json"]')).toBeTruthy();
  });
  it("shows the empty state before the first run, and the pause reason", async () => {
    fakeApi({ "status.public": () => statusFixture({ lastRun: null, reloadsPaused: true, pauseReason: "escrow paused" }) });
    render(<StatusView />);
    await waitFor(() => screen.getByText(S.statusNoRun));
    expect(screen.getByText(/escrow paused/)).toBeTruthy();
  });
  it("is a static route in the registry", () => { expect(existsSync("src/app/status/page.tsx")).toBe(true); });
});
