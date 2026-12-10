import { cleanup } from "@testing-library/react";
import { afterEach, vi } from "vitest";
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); vi.clearAllMocks(); });
import { describe, expect, it } from "vitest";
import { S, fill } from "@/content/new-strings";
import { signUserOp } from "@/lib/passkey";
import { recordedHyperBuilt, recordedStatements, recordedStatus } from "./recorded";
import { FakeError, click, fakeApi, fixtureAccount, renderTab, screen, type, waitFor } from "./helpers";

// issue fee design 4 and 9: a manual top-up is paid by the account itself; the escrow reload form is gone
const PAY_ID = "11111111-2222-4333-8444-555555555555";
const expiresIn = (sec: number) => new Date(Date.now() + sec * 1000).toISOString();
// the design's own example: 10 USD invoiced, 7.75 on card, izipay 2.5% + 2.00, Hyvra 1.5%, Relay 1.33
const topupQuote = (amount = "10000000") => ({ amount, onCard: "7750000", izipayFeeBps: 250, izipayFee: "250000", networkFee: "2000000", hyvraFeeBps: 150, hyvraFee: "150000", feeCredit: "0", relayFee: "1330000", total: "11480000", maxTotal: "12000000" });
const topupBuilt = () => ({ id: "prep-t", userOp: {}, hash: "0x" + "cd".repeat(32), challenge: "0x00", sponsored: true, notice: null,
  lines: { topupAmount: "10000000", hyvraFee: "150000", relayFee: "1320000", total: "11470000" }, invoiceExpiresAt: expiresIn(1500) });
const topupHandlers = (over: Record<string, (i: unknown) => unknown> = {}) => ({
  "card.topupQuote": (i: unknown) => { const a = (i as { amount: string }).amount; if (BigInt(a) < BigInt(5000000)) throw new FakeError(400, "BAD_REQUEST", S.topupMin); return topupQuote(a); },
  "card.topup": () => ({ status: "pending_payment", paymentId: PAY_ID, amount: "10000000", onCard: "7750000", hyvraFee: "150000", maxTotal: "12000000", invoiceExpiresAt: expiresIn(1500) }),
  "card.payBuild": () => topupBuilt(),
  "card.payment": () => ({ status: "invoiced", kind: "topup", invoiceExpiresAt: expiresIn(1500), supportId: null }),
  ...over,
});
async function quote(amount: string, account = fixtureAccount()) { renderTab("cards", account); type(/Amount/, amount); click(S.quoteButton); await waitFor(() => screen.getByText(S.confirmReload)); }

describe("top-up", () => {
  it("the top-up step shows every fee line", async () => {
    fakeApi(topupHandlers());
    await quote("10.00");
    screen.getByText(fill(S.topupOnCard, { amount: "7.75" }));
    screen.getByText(fill(S.topupIzipayFee, { pct: "2.5", amount: "0.25" }));
    screen.getByText(fill(S.topupNetworkFee, { amount: "2.00" }));
    screen.getByText(fill(S.topupHyvraFee, { pct: "1.5", amount: "0.15" }));
    screen.getByText(fill(S.payRelayFee, { amount: "1.33" }));
    screen.getByText(fill(S.payTotal, { amount: "11.48" }));
    screen.getByText(S.topupEta);
    screen.getByText(S.topupMin);
  });
  it("pays the exact quote: top-up with the shown maximum, one build, its own lines, one passkey prompt", async () => {
    const calls = fakeApi(topupHandlers());
    await quote("10.00");
    click(S.confirmReload);
    await waitFor(() => screen.getByText(fill(S.payTotal, { amount: "11.47" })));
    expect(calls.find(c => c.proc === "card.topup")!.input).toEqual({ amount: "10000000", maxTotal: "12000000" });
    expect(calls.find(c => c.proc === "card.payBuild")!.input).toEqual({ paymentId: PAY_ID });
    screen.getByText(fill(S.topupAmount, { amount: "10.00" }));
    screen.getByText(fill(S.topupHyvraFee, { pct: "1.5", amount: "0.15" }));
    screen.getByText(fill(S.payRelayFee, { amount: "1.32" }));
    expect(signUserOp).not.toHaveBeenCalled();
    click(fill(S.payButton, { amount: "11.47" }));
    await waitFor(() => expect(signUserOp).toHaveBeenCalledTimes(1));
    await waitFor(() => screen.getByText(S.payWaiting));
    expect(calls.filter(c => c.proc === "card.payBuild")).toHaveLength(1);
    expect(calls.some(c => c.proc === "reload.build" || c.proc === "reload.quote")).toBe(false);
  });
  it("below 5 USD is refused with the server's line", async () => {
    fakeApi(topupHandlers());
    renderTab("cards"); type(/Amount/, "4.99"); click(S.quoteButton);
    await waitFor(() => screen.getByRole("alert"));
    expect(screen.getByRole("alert").textContent).toContain(S.topupMin);
    expect(screen.queryByText(S.confirmReload)).toBeNull();
  });
  it("an open top-up answers the pending line and nothing is signed", async () => {
    fakeApi(topupHandlers({ "card.topup": () => { throw new FakeError(409, "CONFLICT", S.topupPending); } }));
    await quote("10.00");
    click(S.confirmReload);
    await waitFor(() => screen.getByRole("alert"));
    expect(screen.getByRole("alert").textContent).toContain(S.topupPending);
    expect(signUserOp).not.toHaveBeenCalled();
  });
  it("frozen card: the note shows and the top-up is not offered", async () => {
    fakeApi(topupHandlers());
    await quote("10.00", fixtureAccount({ card: { ...fixtureAccount().card!, status: "frozen" } }));
    screen.getByText(S.frozenCard);
    expect((screen.getByRole("button", { name: S.confirmReload }) as HTMLButtonElement).disabled).toBe(true);
  });
  it("program paused: no quote", async () => {
    fakeApi({ ...topupHandlers(), "status.public": () => ({ ...recordedStatus, program: { active: "paused", bin: null, note: "maintenance" } }) });
    renderTab("cards");
    await waitFor(() => screen.getByText(/Reloads are paused/));
    expect((screen.getByRole("button", { name: S.quoteButton }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("old escrow order", () => {
  const openOrder = { id: "reload:reload:77:0xabc", date: "2026-12-01T15:00:00.000Z", title: "Card reload", category: "Card", amount: { asset: "USDC", chainId: 31337, raw: "-10000000", decimals: 6 }, status: "Pending", kind: "reload", ref: "reload:77:0xabc" };
  it("an open escrow order keeps its refund button, which signs the refund", async () => {
    const calls = fakeApi({ "statements.list": () => [openOrder, ...recordedStatements], "reload.refund": () => recordedHyperBuilt });
    renderTab("cards");
    await waitFor(() => screen.getByText(S.refundButton));
    click(S.refundButton);
    await waitFor(() => expect(calls.find(c => c.proc === "reload.refund")?.input).toEqual({ orderId: "77" }));
    await waitFor(() => expect(signUserOp).toHaveBeenCalledWith(recordedHyperBuilt));
  });
  it("a refund the server refuses before the deadline shows the not-ready string", async () => {
    fakeApi({ "statements.list": () => [openOrder], "reload.refund": () => { throw new FakeError(409, "CONFLICT", "This reload cannot be refunded yet."); } });
    renderTab("cards");
    await waitFor(() => screen.getByText(S.refundButton));
    click(S.refundButton);
    await waitFor(() => screen.getByText(S.refundNotReady));
  });
  it("no open escrow order: no refund button", async () => {
    fakeApi({ "statements.list": () => [{ ...openOrder, status: "Completed" }, ...recordedStatements] });
    renderTab("cards");
    await waitFor(() => screen.getByText(S.quoteButton));
    expect(screen.queryByText(S.refundButton)).toBeNull();
  });
});
