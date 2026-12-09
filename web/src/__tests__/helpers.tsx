import { vi } from "vitest";
import type { AccountView } from "@/views/dashboard/state";
import { recordedAccountGet, recordedFundRoutes, recordedStatements, recordedStatus } from "./recorded";

// jsdom has no matchMedia; the dashboard reads prefers-reduced-motion through it.
if (typeof window !== "undefined" && !window.matchMedia) {
  window.matchMedia = ((query: string) => ({ matches: false, media: query, onchange: null, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false })) as typeof window.matchMedia;
}

export type Handler = (input: unknown, ctx: { key: string | null; method: string }) => unknown;
export class FakeError extends Error { constructor(public status: number, public code: string, message = code) { super(message); } }

export const fixtureAccount = (over: Partial<AccountView> = {}): AccountView => ({
  me: { accountId: "a1", address: "0x1111111111111111111111111111111111111111", number: "10000428", tier: 0, frozen: false },
  card: { id: "00000000-0000-4000-8000-000000000001", last4: "4242", status: "issued", cardRef: "c1", notice: null },
  autoreload: { rule: null, onChain: { installed: null }, todaySpent: "0" },
  balance: recordedAccountGet,
  ...over,
});

export const baseHandlers = (): Record<string, Handler> => ({
  "auth.me": () => fixtureAccount().me,
  "auth.session": () => ({ signedIn: true, me: fixtureAccount().me }),
  "card.get": () => fixtureAccount().card,
  "card.types": () => ({ types: ["mastercard_online", "mastercard_applepay"], defaultType: "mastercard_online" }),
  "autoreload.get": () => fixtureAccount().autoreload,
  "account.get": () => recordedAccountGet,
  "rewards.menu": () => [
    { asset: "HYPE", route: "elysium:HYPE", offered: true }, { asset: "kHYPE", route: "elysium:kHYPE", offered: true },
    { asset: "USDC", route: "elysium:USDC", offered: true }, { asset: "USDC_HL", route: "hypercore:USDC", offered: false, reason: "needs_link" },
    { asset: "SPYon", route: "hyperevm:SPYon", offered: false, reason: "not_offered" },
  ],
  "rewards.history": () => [{ epoch: 3, route: "elysium:HYPE", usdMicros: "13400000", units: "0.42", status: "paid", scaleE18: null, epochStatus: "final", scaled: false, executedPrice: "31.9", tx: "0xabc" }],
  "statements.list": () => recordedStatements,
  "hyper.get": () => ({ linked: null, verified: false, pending: null }),
  "status.public": () => statusFixture(),
  "fund.routes": () => recordedFundRoutes,
});

export const statusFixture = (over = {}) => ({ ...recordedStatus, ...over });

/** Replaces fetch with a tRPC-shaped fake. Returns the call log. */
export function fakeApi(handlers: Record<string, Handler>) {
  const calls: { proc: string; input: unknown; key: string | null; init?: RequestInit }[] = [];
  const all = { ...baseHandlers(), ...handlers };
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const u = new URL(url, "http://localhost");
    const proc = u.pathname.replace(/^\/api\/trpc\//, "");
    const method = init?.method ?? "GET";
    const input = method === "GET" ? (u.searchParams.get("input") ? JSON.parse(u.searchParams.get("input")!) : undefined) : JSON.parse(String(init?.body ?? "{}"));
    const key = (init?.headers as Record<string, string> | undefined)?.["idempotency-key"] ?? null;
    calls.push({ proc, input, key, init });
    const h = all[proc];
    const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    if (!h) return reply(404, { error: { message: `No "query"-procedure on path "${proc}"`, data: { code: "NOT_FOUND", httpStatus: 404 } } });
    try { return reply(200, { result: { data: await h(input, { key, method }) } }); }
    catch (e) { if (e instanceof FakeError) return reply(e.status, { error: { message: e.message, data: { code: e.code, httpStatus: e.status } } }); throw e; }
  }));
  return calls;
}

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { WorkspacePanel } from "@/views/dashboard/panels";
import type { WorkspaceTab } from "@/views/dashboard/account";

/** Renders one tab with the fixture account; returns the notify spy. */
export function renderTab(tab: WorkspaceTab, account = fixtureAccount(), online = true) {
  const notify = vi.fn(); const refresh = vi.fn();
  render(<WorkspacePanel tab={tab} account={account} refresh={refresh} notify={notify} online={online} />);
  return { notify, refresh };
}
export const type = (label: RegExp | string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
export const click = (name: RegExp | string) => fireEvent.click(screen.getByRole("button", { name }));
export { fireEvent, screen, waitFor };
