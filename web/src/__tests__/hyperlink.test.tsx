import { cleanup } from "@testing-library/react";
import { afterEach, vi } from "vitest";
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); vi.clearAllMocks(); delete (globalThis as { ethereum?: unknown }).ethereum; });
import { describe, expect, it } from "vitest";
import { S } from "@/content/new-strings";
import { CHAIN_ID } from "@/lib/api/origin";
import { click, fakeApi, renderTab, screen, type, waitFor } from "./helpers";

const ME = "0x" + "44".repeat(20), OTHER = "0x" + "55".repeat(20);
const challenge = (chainId: number) => ({ domain: { name: "Hyvra", version: "1", chainId }, types: { LinkHyperAddress: [{ name: "account", type: "address" }] }, primaryType: "LinkHyperAddress", message: { account: "0x" + "11".repeat(20), hyperAddress: ME, nonce: "9" } });
const wallet = (accounts: string[], chain = CHAIN_ID) => {
  const request = vi.fn(async ({ method }: { method: string }) => method === "eth_chainId" ? "0x" + chain.toString(16) : method === "eth_requestAccounts" ? accounts : "0x" + "ee".repeat(65));
  (globalThis as { ethereum?: unknown }).ethereum = { request };
  return request;
};
const submit = async (addr = ME) => { await waitFor(() => screen.getByLabelText("HyperCore address")); type("HyperCore address", addr); click(S.linkSign); };

describe("hyperliquid link", () => {
  it("signs the server's typed data from the linked address and sends the signature", async () => {
    const calls = fakeApi({ "hyper.linkChallenge": () => challenge(CHAIN_ID), "hyper.link": () => ({ linked: ME, verified: true, pending: null }) });
    const req = wallet([ME]);
    renderTab("rewards");
    await submit();
    await waitFor(() => expect(calls.some(c => c.proc === "hyper.link")).toBe(true));
    expect(req.mock.calls.some(c => c[0].method === "eth_signTypedData_v4")).toBe(true);
  });
  it("wrong signer is refused before sending", async () => {
    const calls = fakeApi({ "hyper.linkChallenge": () => challenge(CHAIN_ID) });
    wallet([OTHER]);
    renderTab("rewards");
    await submit();
    await waitFor(() => screen.getByText(S.linkWrongSigner));
    expect(calls.some(c => c.proc === "hyper.link")).toBe(false);
  });
  it("chainId mismatch is refused before signing", async () => {
    const calls = fakeApi({ "hyper.linkChallenge": () => challenge(CHAIN_ID + 1) });
    const req = wallet([ME]);
    renderTab("rewards");
    await submit();
    await waitFor(() => screen.getByText(S.linkWrongChain));
    expect(req.mock.calls.some(c => c[0].method === "eth_signTypedData_v4")).toBe(false);
    expect(calls.some(c => c.proc === "hyper.link")).toBe(false);
  });
  it("wallet on another network is told to switch", async () => {
    fakeApi({ "hyper.linkChallenge": () => challenge(CHAIN_ID) });
    wallet([ME], CHAIN_ID + 5);
    renderTab("rewards");
    await submit();
    await waitFor(() => screen.getByText(S.linkSwitchNetwork));
  });
  it("shows the server's pending-until time and unlink is immediate", async () => {
    const calls = fakeApi({ "hyper.get": () => ({ linked: ME, verified: true, pending: { address: OTHER, availableAt: "2026-12-10T12:00:00Z" } }), "hyper.unlink": () => ({ linked: null, verified: false, pending: null }) });
    renderTab("rewards");
    await waitFor(() => screen.getByText(/2026-12-10T12:00:00Z/));
    click(S.linkUnlink);
    await waitFor(() => expect(calls.some(c => c.proc === "hyper.unlink")).toBe(true));
  });
});
