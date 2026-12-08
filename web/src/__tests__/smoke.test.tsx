import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { tabs } from "@/views/dashboard/account";
import { Dashboard } from "@/views/dashboard";

// jsdom has no matchMedia; the dashboard reads prefers-reduced-motion through it.
if (!window.matchMedia) {
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;
}

describe("dashboard", () => {
  it("renders the seven dashboard tabs", () => {
    expect(tabs).toHaveLength(7);
    render(<Dashboard />);
    for (const tab of tabs) {
      expect(screen.getAllByText(tab.label).length).toBeGreaterThan(0);
    }
  });
});
