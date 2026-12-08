// @vitest-environment jsdom
import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Dashboard } from "@/views/dashboard";
import { fakeApi } from "./helpers";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear(); sessionStorage.clear(); });

describe("storage", () => {
  it("never stores account state locally", async () => {
    localStorage.setItem(["hyvra", "account", "v1"].join("-"), JSON.stringify({ balance: 9 }));
    localStorage.setItem("hyvra-cookie-consent", "yes");
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    fakeApi({});
    const { container } = render(<Dashboard />);
    await waitFor(() => expect(container.textContent).toContain("Welcome back."));
    expect(localStorage.getItem(["hyvra", "account", "v1"].join("-"))).toBeNull();
    expect(localStorage.getItem("hyvra-cookie-consent")).toBe("yes");
    expect(setItem).not.toHaveBeenCalled();
    expect(sessionStorage.length).toBe(0);
  });
});
