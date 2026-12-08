import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { tabs } from "@/views/dashboard/account";
import { Dashboard } from "@/views/dashboard";
import { fakeApi } from "./helpers";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("dashboard", () => {
  it("renders the seven dashboard tabs", async () => {
    expect(tabs).toHaveLength(7);
    fakeApi({});
    render(<Dashboard />);
    for (const tab of tabs) {
      expect((await screen.findAllByText(tab.label)).length).toBeGreaterThan(0);
    }
  });
});
