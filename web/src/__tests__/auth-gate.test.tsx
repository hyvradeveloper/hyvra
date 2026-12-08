import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Dashboard } from "@/views/dashboard";
import { S } from "@/content/new-strings";
import { FakeError, fakeApi } from "./helpers";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("auth gate", () => {
  it("401 shows only the gate", async () => {
    fakeApi({ "auth.me": () => { throw new FakeError(401, "UNAUTHENTICATED", "Sign in first."); } });
    const { container } = render(<Dashboard />);
    await waitFor(() => screen.getByText(S.gateTitle));
    expect(screen.getByRole("button", { name: S.gateSignIn })).toBeTruthy();
    expect(screen.getByRole("button", { name: S.gateRegister })).toBeTruthy();
    expect(container.textContent).not.toMatch(/Available balance|USDC|Virtual card|HYVRA-/);
    expect(container.querySelector(".rail")).toBeNull();
  });
});
