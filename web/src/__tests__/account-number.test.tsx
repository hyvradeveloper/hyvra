import { cleanup } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fakeApi, fixtureAccount, renderTab, screen } from "./helpers";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("account number", () => {
  it("shows HYVRA- plus the server's number and the hardcoded one is gone", () => {
    fakeApi({});
    renderTab("balance", fixtureAccount({ me: { ...fixtureAccount().me, number: "00001086" } }));
    expect(screen.getByText("HYVRA-00001086")).toBeTruthy();
    for (const f of ["panels.tsx", "index.tsx", "account.ts", "panels-card.tsx", "panels-rewards.tsx"])
      expect(readFileSync(`src/views/dashboard/${f}`, "utf8")).not.toContain("00000428");
  });
});
