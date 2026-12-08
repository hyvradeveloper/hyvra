import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { S } from "@/content/new-strings";
import { StatusView } from "@/views/status";
import { fakeApi, screen, statusFixture, waitFor } from "./helpers";

describe("status page", () => {
  it("renders every status.public field from a recorded response", async () => {
    fakeApi({});
    const { container } = render(<StatusView />);
    await waitFor(() => screen.getByText("IZI"));
    const t = container.textContent!;
    // floats (USDC 6 and HYPE 18 decimals), run, pool, escrow, four caps, sponsor left, indexer lag
    for (const want of ["5000.00", "3.00", "0xdeadbeef", "posted", "9000.00", "3 · 60.00", "250.00", "5000.00", "4500.00", "4.00", S.statusLeaves, "7", "2"]) expect(t).toContain(want);
    expect(container.querySelector('a[href="/api/v1/epochs/7/leaves.json"]')).toBeTruthy();
  });
  it("shows the empty state before the first run, and the pause reason", async () => {
    fakeApi({ "status.public": () => statusFixture({ lastRun: null, program: { active: "paused", bin: "IZI", note: "escrow paused" } }) });
    render(<StatusView />);
    await waitFor(() => screen.getByText(S.statusNoRun));
    expect(screen.getByText(/escrow paused/)).toBeTruthy();
  });
  it("marks a held chain read and an indexer that never ran", async () => {
    fakeApi({ "status.public": () => statusFixture({ pool: { vaultUsdc: "0", at: "1970-01-01T00:00:00.000Z", stale: true }, indexerLagSec: -1 }) });
    render(<StatusView />);
    await waitFor(() => screen.getByText(`0.00 USDC · ${S.statusStale}`));
    expect(screen.getByText(S.statusNeverRan)).toBeTruthy();
  });
  it("is a static route in the registry", () => { expect(existsSync("src/app/status/page.tsx")).toBe(true); });
});
