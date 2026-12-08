import { cleanup } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { signUserOp } from "@/lib/passkey";
import { S } from "@/content/new-strings";
import { FakeError, click, fakeApi, renderTab, screen, type, waitFor } from "./helpers";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

describe("pay a Hyvra user", () => {
  it("refuses your own number client side, before any call", async () => {
    const calls = fakeApi({});
    renderTab("balance");
    type("Recipient", "HYVRA-00000428");
    click(S.lookup);
    await waitFor(() => screen.getByText(S.selfPay));
    expect(calls.some(c => c.proc.startsWith("pay."))).toBe(false);
  });
  it("needs pay.lookup before pay.build, then signs", async () => {
    const calls = fakeApi({
      "pay.lookup": i => ({ number: (i as { number: string }).number, display: "x" }),
      "pay.build": () => ({ prepId: "p1", challenge: "0x00", hash: "0x" + "00".repeat(32), sponsored: true }),
    });
    renderTab("balance");
    type("Recipient", "HYVRA-00001086"); type(/Amount/, "5.00");
    fireSend();
    await waitFor(() => screen.getByText(S.lookupFirst));
    expect(calls.some(c => c.proc === "pay.build")).toBe(false);
    click(S.lookup);
    await waitFor(() => screen.getByText(/HYVRA-00001086/, { selector: "p" }));
    fireSend();
    await waitFor(() => expect(signUserOp).toHaveBeenCalledTimes(1));
    const lookupAt = calls.findIndex(c => c.proc === "pay.lookup"), buildAt = calls.findIndex(c => c.proc === "pay.build");
    expect(lookupAt).toBeGreaterThan(-1); expect(buildAt).toBeGreaterThan(lookupAt);
    expect(calls[buildAt].input).toEqual({ number: "HYVRA-00001086", amount: "5000000" });
  });
  it("shows the server's overdraft refusal with its code", async () => {
    fakeApi({
      "pay.lookup": i => ({ number: (i as { number: string }).number, display: "x" }),
      "pay.build": () => { throw new FakeError(402, "INSUFFICIENT_FUNDS", "Your available balance is too low for this payment."); },
    });
    renderTab("balance");
    type("Recipient", "HYVRA-00001086"); type(/Amount/, "500.00");
    click(S.lookup);
    await waitFor(() => screen.getByText(/Recipient found/));
    fireSend();
    await waitFor(() => screen.getByText(/too low.*INSUFFICIENT_FUNDS/));
  });
});
function fireSend() { click("Send payment"); }
