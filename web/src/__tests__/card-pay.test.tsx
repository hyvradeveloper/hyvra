import { cleanup, act } from "@testing-library/react";
import { afterEach, vi } from "vitest";
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); vi.clearAllMocks(); });
import { describe, expect, it } from "vitest";
import { S, fill } from "@/content/new-strings";
import { signUserOp } from "@/lib/passkey";
import { click, fakeApi, fixtureAccount, renderTab, screen, type, waitFor } from "./helpers";

// issue fee design 3 and 9: card.create answers pending_payment, card.payBuild the one operation and its own lines
const PAY_ID = "11111111-2222-4333-8444-555555555555";
const expiresIn = (sec: number) => new Date(Date.now() + sec * 1000).toISOString();
const pending = () => ({ status: "pending_payment", paymentId: PAY_ID, issueFee: "10000000", relayFeeMax: "2000000", invoiceExpiresAt: expiresIn(1800) });
const issueBuilt = (over = {}) => ({ id: "prep-1", userOp: {}, hash: "0x" + "ab".repeat(32), challenge: "0x00", sponsored: true, notice: null,
  lines: { issueFee: "10000000", relayFee: "50000", total: "10050000" }, invoiceExpiresAt: expiresIn(1500), ...over });
const noCard = () => fixtureAccount({ card: null });

describe("card issue pay step", () => {
  it("the issue pay step shows the three lines and signs once", async () => {
    let status = "invoiced";
    const calls = fakeApi({ "card.create": () => pending(), "card.payBuild": () => issueBuilt(), "card.payment": () => ({ status, kind: "issue", invoiceExpiresAt: expiresIn(1500), supportId: null }) });
    renderTab("cards", noCard());
    click(S.getCard);
    await waitFor(() => screen.getByText(fill(S.payIssueFee, { amount: "10.00" })));
    expect(calls.find(c => c.proc === "card.payBuild")!.input).toEqual({ paymentId: PAY_ID });
    screen.getByText(fill(S.payRelayFee, { amount: "0.05" }));
    screen.getByText(fill(S.payTotal, { amount: "10.05" }));
    screen.getByText(S.payDirectNote);
    // the countdown reads the invoice expiry of the built operation (25 min left)
    expect(document.querySelector("[data-countdown]")!.textContent).toMatch(/^Pay within (25:00|24:5\d)$/);
    expect(signUserOp).not.toHaveBeenCalled();
    click(fill(S.payButton, { amount: "10.05" }));
    await waitFor(() => expect(signUserOp).toHaveBeenCalledTimes(1));
    expect(signUserOp).toHaveBeenCalledWith(expect.objectContaining({ id: "prep-1", challenge: "0x00" }));
    await waitFor(() => screen.getByText(S.payWaiting));
    expect(calls.find(c => c.proc === "card.payment")!.input).toEqual({ paymentId: PAY_ID });
    expect(calls.filter(c => c.proc === "card.payBuild")).toHaveLength(1);
    status = "done";
  });
  it("an unsponsored build says the account pays the gas", async () => {
    fakeApi({ "card.create": () => pending(), "card.payBuild": () => issueBuilt({ sponsored: false }) });
    renderTab("cards", noCard());
    click(S.getCard);
    await waitFor(() => screen.getByText(S.youPayGas));
  });
  it("an expired invoice cannot be signed", async () => {
    fakeApi({ "card.create": () => pending(), "card.payBuild": () => issueBuilt({ invoiceExpiresAt: expiresIn(-5) }) });
    renderTab("cards", noCard());
    click(S.getCard);
    const pay = await waitFor(() => screen.getByRole("button", { name: fill(S.payButton, { amount: "10.05" }) }));
    expect((pay as HTMLButtonElement).disabled).toBe(true);
    expect(document.querySelector("[data-countdown]")).toBeNull();
  });
  it("after a reload a paid issue is followed, never built again", async () => {
    // the row is deposited or processing: card.create answers processing; card.payBuild would refuse it
    for (const [status, text] of [["deposited", S.paySent], ["processing", S.payIssuing]] as const) {
      const calls = fakeApi({
        "card.create": () => ({ ...pending(), status: "processing" }),
        "card.payBuild": () => { throw new Error("This payment is not waiting for you to pay."); },
        "card.payment": () => ({ status, kind: "issue", invoiceExpiresAt: expiresIn(1500), supportId: null }),
      });
      renderTab("cards", noCard());
      click(S.getCard);
      await waitFor(() => screen.getByText(text));
      expect(calls.some(c => c.proc === "card.payBuild")).toBe(false);
      expect(calls.find(c => c.proc === "card.payment")!.input).toEqual({ paymentId: PAY_ID });
      expect(screen.queryByRole("alert")).toBeNull();
      cleanup();
    }
  });
  it("mock and sandbox answer the card at once: no pay step", async () => {
    const calls = fakeApi({ "card.create": () => fixtureAccount().card });
    renderTab("cards", noCard());
    click(S.getCard);
    await waitFor(() => expect(calls.some(c => c.proc === "card.create")).toBe(true));
    expect(calls.some(c => c.proc === "card.payBuild")).toBe(false);
  });
  it("a passkey that fails shows that nothing moved and offers to start again", async () => {
    vi.mocked(signUserOp).mockRejectedValueOnce(new Error("cancelled"));
    fakeApi({ "card.create": () => pending(), "card.payBuild": () => issueBuilt() });
    renderTab("cards", noCard());
    click(S.getCard);
    await waitFor(() => screen.getByText(fill(S.payTotal, { amount: "10.05" })));
    click(fill(S.payButton, { amount: "10.05" }));
    await waitFor(() => screen.getByText(S.payNothingMoved));
    click(S.retry);
    await waitFor(() => screen.getByText(S.getCard));
  });
});

describe("card payment status strings", () => {
  const cases: [string, "issue" | "topup", string][] = [
    ["invoiced", "issue", S.payWaiting],
    ["deposited", "issue", S.paySent],
    ["processing", "issue", S.payIssuing],
    ["processing", "topup", S.payCrediting],
    ["done", "issue", S.payDone],
    ["refunded", "issue", S.payRefunded],
    ["expired", "issue", S.payExpired],
    ["review", "issue", S.payReview],
  ];
  for (const [status, kind, text] of cases) it(`each status string: ${kind} ${status}`, async () => {
    const supportId = status === "review" ? "7f3a1b2c" : null;
    if (kind === "issue") {
      fakeApi({ "card.create": () => pending(), "card.payBuild": () => issueBuilt(), "card.payment": () => ({ status, kind, invoiceExpiresAt: expiresIn(1500), supportId }) });
      renderTab("cards", noCard());
      click(S.getCard);
      await waitFor(() => screen.getByText(fill(S.payTotal, { amount: "10.05" })));
      click(fill(S.payButton, { amount: "10.05" }));
    } else {
      // sandbox top-up: no invoice to pay, the panel follows the payment straight away
      fakeApi({
        "card.topupQuote": () => ({ amount: "10000000", onCard: "7750000", izipayFeeBps: 250, izipayFee: "250000", networkFee: "2000000", hyvraFeeBps: 150, hyvraFee: "150000", feeCredit: "0", relayFee: "1330000", total: "11480000", maxTotal: "12000000" }),
        "card.topup": () => ({ status: "processing", paymentId: PAY_ID, amount: "10000000", onCard: "7750000", hyvraFee: "0", maxTotal: "12000000", invoiceExpiresAt: expiresIn(0) }),
        "card.payment": () => ({ status, kind, invoiceExpiresAt: expiresIn(0), supportId }),
      });
      renderTab("cards");
      type(/Amount/, "10.00"); click(S.quoteButton);
      await waitFor(() => screen.getByText(S.confirmReload));
      click(S.confirmReload);
    }
    await waitFor(() => screen.getByText(text));
    if (supportId) screen.getByText(fill(S.paySupportId, { id: supportId }));
  });
  it("polls card.payment until the payment settles, then stops", async () => {
    let status = "deposited";
    const calls = fakeApi({ "card.create": () => pending(), "card.payBuild": () => issueBuilt(), "card.payment": () => ({ status, kind: "issue", invoiceExpiresAt: expiresIn(1500), supportId: null }) });
    const { refresh } = renderTab("cards", noCard());
    vi.useFakeTimers({ shouldAdvanceTime: true });
    click(S.getCard);
    await waitFor(() => screen.getByText(fill(S.payTotal, { amount: "10.05" })));
    click(fill(S.payButton, { amount: "10.05" }));
    await waitFor(() => screen.getByText(S.paySent));
    status = "done";
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    await waitFor(() => screen.getByText(S.payDone));
    expect(refresh).toHaveBeenCalled();
    const n = calls.filter(c => c.proc === "card.payment").length;
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    expect(calls.filter(c => c.proc === "card.payment").length).toBe(n);
  });
});
