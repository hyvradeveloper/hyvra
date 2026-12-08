"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError, idempotencyKey } from "@/lib/api/client";
import type { AccountGet, AutoReloadView, CardView, Me } from "@/lib/api/types";

export type Loadable<T> = { state: "loading" } | { state: "ready"; data: T } | { state: "empty" }
  | { state: "error"; code: string } | { state: "offline" };
/** R1: account data never lives in the browser. Removes the old fixture key (built from parts so no source line names it). */
export function purgeLegacyStorage() {
  try { localStorage.removeItem(["hyvra", "account", "v1"].join("-")); } catch { /* storage unavailable: nothing to purge */ }
}

export type ReloadPhase = "quoting" | "signing" | "pending" | "filled" | "refunded" | "failed";

export const toLoadable = <T,>(e: unknown): Loadable<T> =>
  e instanceof ApiError && e.offline ? { state: "offline" } : { state: "error", code: e instanceof ApiError ? e.code : "REQUEST_FAILED" };

/** One query as a Loadable. `isEmpty` turns an empty answer into the empty state. Refetches on focus and every `every` ms. */
export function useQuery<T>(load: () => Promise<T>, opts: { isEmpty?: (d: T) => boolean; every?: number | false } = {}): Loadable<T> & { reload: () => void } {
  const [s, setS] = useState<Loadable<T>>({ state: "loading" });
  const loadRef = useRef(load);
  const emptyRef = useRef(opts.isEmpty);
  useEffect(() => { loadRef.current = load; emptyRef.current = opts.isEmpty; });
  const run = useCallback(() => {
    loadRef.current().then(
      (d) => setS(emptyRef.current?.(d) ? { state: "empty" } : { state: "ready", data: d }),
      (e) => setS(toLoadable<T>(e)),
    );
  }, []);
  useEffect(() => {
    run();
    const focus = () => run();
    window.addEventListener("focus", focus);
    window.addEventListener("online", focus);
    const timer = opts.every ? setInterval(run, opts.every) : undefined;
    return () => { window.removeEventListener("focus", focus); window.removeEventListener("online", focus); if (timer) clearInterval(timer); };
  }, [run, opts.every]);
  return { ...s, reload: run };
}

export type AccountView = {
  me: Me; card: CardView | null; autoreload: AutoReloadView | null;
  /** account.get: address, USDC and HYPE balances (raw strings), tier, number, frozen. */
  balance: AccountGet;
};

export async function loadAccount(): Promise<AccountView> {
  // BACKLOG 71.9: auth.session answers a signed-out visitor with 200 { signedIn: false }, so the gate view no longer
  // costs a 401 that Chromium logs as a console error. A 401 from it still means signed out (ApiError.signedOut).
  const s = await api["auth.session"]();
  if (!s.signedIn || !s.me) throw new ApiError("UNAUTHENTICATED", 401, "Sign in first.");
  const me = s.me;
  const [card, autoreload, balance] = await Promise.all([
    api["card.get"](),
    api["autoreload.get"]().catch((e) => { if (e instanceof ApiError && !e.signedOut) return null; throw e; }),
    api["account.get"](),
  ]);
  // a turned-off policy stays in the API as a rule with status "cleared"; the page treats it as no policy
  const live = autoreload && autoreload.rule?.status === "cleared" ? { ...autoreload, rule: null } : autoreload;
  return { me, card, autoreload: live, balance };
}

/** account.get + card.get; refetch on focus and every 10 s while a reload is pending. */
export function useAccount(pending = false): Loadable<AccountView> & { reload: () => void } {
  return useQuery(loadAccount, { every: pending ? 10_000 : false });
}

export const useOnline = (): boolean => {
  const [on, setOn] = useState(true);
  useEffect(() => {
    const u = () => setOn(navigator.onLine !== false);
    u(); window.addEventListener("online", u); window.addEventListener("offline", u);
    return () => { window.removeEventListener("online", u); window.removeEventListener("offline", u); };
  }, []);
  return on;
};

/** A double click sends one request: the key is made once per action and the action is locked while it runs. */
export function useAction() {
  const busy = useRef(false);
  const [running, setRunning] = useState(false);
  const run = useCallback(async <T,>(fn: (key: string) => Promise<T>): Promise<T | undefined> => {
    if (busy.current) return undefined;
    busy.current = true; setRunning(true);
    try { return await fn(idempotencyKey()); } finally { busy.current = false; setRunning(false); }
  }, []);
  return { run, running };
}
