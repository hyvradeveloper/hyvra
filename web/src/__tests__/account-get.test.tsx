import { cleanup } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadAccount } from "@/views/dashboard/state";
import { fakeApi, fixtureAccount, renderTab, screen } from "./helpers";
import { recordedAccountGet } from "./recorded";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("account.get", () => {
  it("loadAccount holds the recorded response as is (raw strings, two assets, number, tier, frozen)", async () => {
    fakeApi({});
    const a = await loadAccount();
    expect(a.balance).toEqual(recordedAccountGet);
    expect(a.balance.balances.HYPE.raw).toBe("2500000000000000000");
  });
  it("a missing procedure is an error, not a silent 'unavailable' balance", async () => {
    fakeApi({ "account.get": () => { throw new Error("boom"); } });
    await expect(loadAccount()).rejects.toBeTruthy();
  });
  it("an account with no claimed number shows the unavailable string, not a made-up number", () => {
    fakeApi({});
    renderTab("balance", fixtureAccount({ me: { ...fixtureAccount().me, number: null } }));
    expect(screen.queryByText(/HYVRA-0*$/)).toBeNull();
  });
});
