import { cleanup, act } from "@testing-library/react";
import { afterEach, vi } from "vitest";
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); vi.clearAllMocks(); });
import { describe, expect, it } from "vitest";
import { S } from "@/content/new-strings";
import { signUserOp } from "@/lib/passkey";
import { recordedHyperBuilt } from "./recorded";
import { FakeError, click, fakeApi, fixtureAccount, renderTab, screen, type, waitFor } from "./helpers";

const quoteOf = (amount: string) => ({ amount, fee: String(Math.floor(Number(amount) * 0.015)), total: String(Math.floor(Number(amount) * 1.015)), capLeftAccountDay: "0", capLeftGlobalDay: "0", deadlineSec: 900, sponsored: true });
// BACKLOG 71.2: the build returns a bytes32 orderRef; the server answers status only for that ref (or a decimal id)
const REF = "0x" + "5a".repeat(32);
const reloadHandlers = (status: () => string) => ({
  "reload.quote": (i: unknown) => { const a = (i as { amount: string }).amount; if (BigInt(a) > BigInt(250000000)) throw new FakeError(400, "OVER_CAP", "Over the per-reload cap."); return quoteOf(a); },
  "reload.build": (i: unknown) => ({ prepId: "p1", challenge: "0x00", hash: "0x" + "00".repeat(32), sponsored: true, orderRef: REF, quote: quoteOf((i as { amount: string }).amount) }),
  "reload.status": (i: unknown) => { if ((i as { orderRef?: string }).orderRef !== REF) throw new FakeError(400, "VALIDATION", "Invalid input."); return { id: "77", status: status(), source: "chain" }; },
});
async function quote(amount: string) { renderTabWith(); type(/Amount/, amount); click(S.quoteButton); }
function renderTabWith() { return renderTab("cards"); }

describe("reload", () => {
  it("BACKLOG 108: the quote shows Hyvra's fee and izipay's 3% + network fee and the amount on card, as the server answers", async () => {
    // the server's numbers for 20 USDC on polygon (izipay sandbox: fee 0.60, network 0.10, on card 19.30)
    fakeApi({ ...reloadHandlers(() => "open"), "reload.quote": () => ({ ...quoteOf("20000000"), cardFeeBps: 300, cardFee: "600000", networkFee: "100000", amountOnCard: "19300000" }) });
    await quote("20.00");
    await waitFor(() => screen.getByText(S.confirmReload));
    expect(screen.getByText("0.30 USDC")).toBeTruthy();
    expect(screen.getByText(`${S.quoteCardFee} (3%)`)).toBeTruthy();
    expect(screen.getByText("0.60 USD")).toBeTruthy();
    expect(screen.getByText("0.10 USD")).toBeTruthy();
    expect(screen.getByText(S.quoteOnCard)).toBeTruthy();
    expect(screen.getByText("19.30 USD")).toBeTruthy();
  });
  it("filled: quote, build with the exact quoted amount, sign, poll to filled", async () => {
    const calls = fakeApi(reloadHandlers(() => "filled"));
    await quote("100.00");
    await waitFor(() => screen.getByText(S.confirmReload));
    expect(screen.getByText("1.50 USDC")).toBeTruthy(); // fee 1.5% comes from the server
    click(S.confirmReload);
    await waitFor(() => expect(signUserOp).toHaveBeenCalled());
    expect(calls.find(c => c.proc === "reload.build")!.input).toMatchObject({ amount: "100000000" });
    await waitFor(() => screen.getByText(S.filled));
    expect(calls.find(c => c.proc === "reload.status")!.input).toEqual({ orderRef: REF });
  });
  it("shows the build notice message (an object, not a string) and nothing when it is null", async () => {
    const msg = "Gas is paid by you this time: a reload is already open.";
    fakeApi({ ...reloadHandlers(() => "open"), "reload.build": (i: unknown) => ({ prepId: "p1", challenge: "0x00", hash: "0x" + "00".repeat(32), sponsored: false, orderRef: REF, quote: quoteOf((i as { amount: string }).amount), notice: { code: "SPONSOR_RELOAD_OPEN", message: msg } }) });
    await quote("10.00");
    await waitFor(() => screen.getByText(S.confirmReload));
    click(S.confirmReload);
    await waitFor(() => screen.getByText(msg));
  });
  it("shows no notice line when the build notice is null", async () => {
    fakeApi({ ...reloadHandlers(() => "open"), "reload.build": (i: unknown) => ({ prepId: "p1", challenge: "0x00", hash: "0x" + "00".repeat(32), sponsored: true, orderRef: REF, quote: quoteOf((i as { amount: string }).amount), notice: null }) });
    await quote("10.00");
    await waitFor(() => screen.getByText(S.confirmReload));
    click(S.confirmReload);
    await waitFor(() => screen.getByText(S.pending));
    expect(document.querySelector("[data-notice]")).toBeNull();
  });
  it("refunded after deadline", async () => {
    fakeApi(reloadHandlers(() => "refunded"));
    await quote("10.00");
    await waitFor(() => screen.getByText(S.confirmReload));
    click(S.confirmReload);
    await waitFor(() => screen.getByText(S.refunded));
  });
  it("stale for over 20 minutes shows Refund", async () => {
    fakeApi({ ...reloadHandlers(() => "open"), "reload.refund": () => ({ prepId: "r1", challenge: "0x00", hash: "0x" + "00".repeat(32), sponsored: true }) });
    await quote("10.00");
    await waitFor(() => screen.getByText(S.confirmReload));
    vi.useFakeTimers({ shouldAdvanceTime: true });
    click(S.confirmReload);
    await waitFor(() => screen.getByText(S.pending));
    expect(screen.queryByText(S.refundButton)).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(21 * 60_000); });
    await waitFor(() => screen.getByText(S.refundButton));
  });
  it("refund sends the order to reload.refund and signs the built op", async () => {
    const calls = fakeApi({ ...reloadHandlers(() => "open"), "reload.refund": () => recordedHyperBuilt });
    await quote("10.00");
    await waitFor(() => screen.getByText(S.confirmReload));
    vi.useFakeTimers({ shouldAdvanceTime: true });
    click(S.confirmReload);
    await waitFor(() => screen.getByText(S.pending));
    await act(async () => { await vi.advanceTimersByTimeAsync(21 * 60_000); });
    await waitFor(() => screen.getByText(S.refundButton));
    click(S.refundButton);
    await waitFor(() => expect(calls.find(c => c.proc === "reload.refund")?.input).toEqual({ orderRef: REF }));
    await waitFor(() => expect(signUserOp).toHaveBeenCalledWith(recordedHyperBuilt));
  });
  it("a refund the server refuses before the deadline shows the not-ready string", async () => {
    fakeApi({ ...reloadHandlers(() => "open"), "reload.refund": () => { throw new FakeError(409, "CONFLICT", "This reload cannot be refunded yet."); } });
    await quote("10.00");
    await waitFor(() => screen.getByText(S.confirmReload));
    vi.useFakeTimers({ shouldAdvanceTime: true });
    click(S.confirmReload);
    await waitFor(() => screen.getByText(S.pending));
    await act(async () => { await vi.advanceTimersByTimeAsync(21 * 60_000); });
    await waitFor(() => screen.getByText(S.refundButton));
    click(S.refundButton);
    await waitFor(() => screen.getByText(S.refundNotReady));
  });
  it("at cap: exactly 250.00 is accepted", async () => {
    fakeApi(reloadHandlers(() => "open"));
    await quote("250.00");
    await waitFor(() => screen.getByText(S.confirmReload));
  });
  it("over cap: 250.01 is refused with the server's code", async () => {
    fakeApi(reloadHandlers(() => "open"));
    await quote("250.01");
    await waitFor(() => screen.getByText(/OVER_CAP/));
    expect(screen.queryByText(S.confirmReload)).toBeNull();
  });
  it("frozen card refused", async () => {
    fakeApi({ ...reloadHandlers(() => "open"), "reload.build": () => { throw new FakeError(403, "FORBIDDEN", "Reloads are paused for this account."); } });
    renderTab("cards", fixtureAccount({ card: { ...fixtureAccount().card!, status: "frozen" } }));
    screen.getByText(S.frozenCard);
    type(/Amount/, "5.00"); click(S.quoteButton);
    await waitFor(() => screen.getByText(S.confirmReload));
    click(S.confirmReload);
    await waitFor(() => screen.getByText(/FORBIDDEN/));
  });
});
