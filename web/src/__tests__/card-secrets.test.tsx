import { cleanup } from "@testing-library/react";
import { afterEach, vi } from "vitest";
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); vi.clearAllMocks(); });
import { describe, expect, it } from "vitest";
import { S, fill } from "@/content/new-strings";
import { act } from "@testing-library/react";
import { FakeError, click, fakeApi, fixtureAccount, renderTab, screen, waitFor } from "./helpers";

// FAKE test values only: never a real card number, CVV or code
const DETAILS = { number: "2221000000004242", expMonth: "07", expYear: "2031", cvv: "913" };

describe("card details", () => {
  it("no card: shows the card types, default Mastercard online, and creates with the pick", async () => {
    const calls = fakeApi({ "card.create": () => fixtureAccount().card });
    renderTab("cards", fixtureAccount({ card: null }));
    await waitFor(() => screen.getByLabelText(S.cardTypeApplePay));
    expect((screen.getByLabelText(S.cardTypeOnline) as HTMLInputElement).checked).toBe(true);
    click(S.getCard);
    await waitFor(() => expect(calls.find(c => c.proc === "card.create")?.input).toEqual({ cardType: "mastercard_online" }));
    screen.getByLabelText(S.cardTypeApplePay).click();
    click(S.getCard);
    await waitFor(() => expect(calls.filter(c => c.proc === "card.create").at(-1)?.input).toEqual({ cardType: "mastercard_applepay" }));
  });
  it("fetches only on click, no-store, shows number, expiry and CVV, hides again, clears after 60 s", async () => {
    const before = { ...localStorage }, beforeS = { ...sessionStorage };
    const calls = fakeApi({ "card.secrets": () => DETAILS });
    renderTab("cards");
    await waitFor(() => screen.getByText(S.showDetails));
    expect(calls.some(c => c.proc === "card.secrets")).toBe(false);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    click(S.showDetails);
    await waitFor(() => screen.getByText("2221 0000 0000 4242"));
    screen.getByText("07/31"); screen.getByText("913");
    const sent = calls.find(c => c.proc === "card.secrets")!;
    expect(sent.init?.cache).toBe("no-store");
    // nothing written to browser storage
    expect({ ...localStorage }).toEqual(before);
    expect({ ...sessionStorage }).toEqual(beforeS);
    expect(JSON.stringify({ ...localStorage, ...sessionStorage })).not.toContain("4242");
    click(S.hideDetails);
    expect(screen.queryByText("913")).toBeNull();
    click(S.showDetails);
    await waitFor(() => screen.getByText("913"));
    await act(async () => { await vi.advanceTimersByTimeAsync(60_001); });
    expect(screen.queryByText("2221 0000 0000 4242")).toBeNull();
  });
  it("is cleared on tab change (unmount)", async () => {
    fakeApi({ "card.secrets": () => DETAILS });
    renderTab("cards");
    click(S.showDetails);
    await waitFor(() => screen.getByText("913"));
    cleanup();
    expect(document.body.textContent).not.toContain("4242");
  });
});

describe("card code panel", () => {
  it("loads only on click, no-store: loading, empty, then the newest code", async () => {
    let codes: { code: string; kind: string; receivedAt: string }[] = [];
    const calls = fakeApi({ "card.otp": () => ({ codes, windowMinutes: 30 }) });
    renderTab("cards");
    await waitFor(() => screen.getByText(S.cardCodeRefresh));
    expect(calls.some(c => c.proc === "card.otp")).toBe(false);
    click(S.cardCodeRefresh);
    await waitFor(() => screen.getByText(S.cardCodeNone));
    expect(calls.find(c => c.proc === "card.otp")!.init?.cache).toBe("no-store");
    codes = [{ code: "654321", kind: "payment_3ds", receivedAt: "2026-12-09T02:23:05+00:00" }, { code: "123456", kind: "payment_3ds", receivedAt: "2026-12-09T02:20:00+00:00" }];
    click(S.cardCodeRefresh);
    await waitFor(() => screen.getByText("654321"));
    expect(screen.queryByText("123456")).toBeNull();
  });
  it("offline state: buttons off and a note", async () => {
    fakeApi({});
    renderTab("cards", fixtureAccount(), false);
    await waitFor(() => screen.getByText(S.cardCodeOffline));
    expect((screen.getByText(S.cardCodeRefresh) as HTMLButtonElement).disabled).toBe(true);
  });
  it("error state shows the server message", async () => {
    fakeApi({ "card.otp": () => { throw new FakeError(503, "UPSTREAM_UNAVAILABLE", "Card codes are unavailable. Try again shortly."); } });
    renderTab("cards");
    await waitFor(() => screen.getByText(S.cardCodeRefresh));
    click(S.cardCodeRefresh);
    await waitFor(() => screen.getByText(/Card codes are unavailable/));
  });
  it("Apple Pay button only for an Apple Pay card", async () => {
    fakeApi({ "card.get": () => ({ ...fixtureAccount().card, cardType: "mastercard_applepay" }), "card.applePayCode": () => ({ codes: [{ code: "9876", kind: "apple_pay", receivedAt: null }], windowMinutes: null }) });
    renderTab("cards", fixtureAccount({ card: { ...fixtureAccount().card!, cardType: "mastercard_applepay" } }));
    await waitFor(() => screen.getByText(S.cardCodeApplePay));
    click(S.cardCodeApplePay);
    await waitFor(() => screen.getByText("9876"));
    cleanup();
    fakeApi({});
    renderTab("cards");
    await waitFor(() => screen.getByText(S.cardCodeRefresh));
    expect(screen.queryByText(S.cardCodeApplePay)).toBeNull();
  });
  it("the codes label shows no \"@\": the email number and the last 4, and the code's time left", async () => {
    const receivedAt = new Date(Date.now() - 26 * 60_000 + 12_000).toISOString(); // 4:12 left of a 30 minute window
    fakeApi({ "card.otp": () => ({ codes: [{ code: "654321", kind: "payment_3ds", receivedAt }], windowMinutes: 30, label: { emailNumber: 3, last4: "4821" } }) });
    renderTab("cards");
    click(S.cardCodeRefresh);
    await waitFor(() => screen.getByText(fill(S.cardCodeLabel, { n: 3, last4: "4821" })));
    expect(screen.getByText("Card email 3 · card ending 4821")).toBeTruthy();
    expect(document.querySelector("[data-card-code]")!.textContent).not.toContain("@");
    expect(document.querySelector("[data-code-expires]")!.textContent).toMatch(/^Expires in 04:(1[0-2]|0\d)$/);
  });
  it("an expired code shows no time left", async () => {
    const receivedAt = new Date(Date.now() - 31 * 60_000).toISOString();
    fakeApi({ "card.otp": () => ({ codes: [{ code: "654321", kind: "payment_3ds", receivedAt }], windowMinutes: 30, label: { emailNumber: 1, last4: "4242" } }) });
    renderTab("cards");
    click(S.cardCodeRefresh);
    await waitFor(() => screen.getByText("654321"));
    expect(document.querySelector("[data-code-expires]")).toBeNull();
  });
});
