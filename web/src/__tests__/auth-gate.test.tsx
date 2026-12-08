import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Dashboard } from "@/views/dashboard";
import { S } from "@/content/new-strings";
import { FakeError, fakeApi } from "./helpers";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("auth gate", () => {
  it("BACKLOG 71.9: a signed-out load shows the gate with no 401 (nothing for the browser to log)", async () => {
    const calls = fakeApi({ "auth.session": () => ({ signedIn: false, me: null }) });
    render(<Dashboard />);
    await waitFor(() => screen.getByText(S.gateTitle));
    expect(calls.map(c => c.proc)).toContain("auth.session");
    expect(calls.map(c => c.proc)).not.toContain("auth.me");
    const statuses = await Promise.all(vi.mocked(fetch).mock.results.map(async r => (await r.value as Response).status));
    expect(statuses.every(st => st === 200)).toBe(true);
  });
  it("401 shows only the gate", async () => {
    fakeApi({ "auth.session": () => { throw new FakeError(401, "UNAUTHENTICATED", "Sign in first."); } });
    const { container } = render(<Dashboard />);
    await waitFor(() => screen.getByText(S.gateTitle));
    expect(screen.getByRole("button", { name: S.gateSignIn })).toBeTruthy();
    expect(screen.getByRole("button", { name: S.gateRegister })).toBeTruthy();
    expect(container.textContent).not.toMatch(/Available balance|USDC|Virtual card|HYVRA-/);
    expect(container.querySelector(".rail")).toBeNull();
  });
});
