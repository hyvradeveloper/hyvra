/**
 * Typed fetch client for the API's tRPC routes (no transformer: plain JSON).
 * Queries are GET ?input=, mutations POST. Cookies ride along (credentials: include).
 * Types are written here by hand from app/src/api/root.ts; web is not part of the app workspace.
 */
import { TRPC_BASE } from "./origin";
import type { ApiShapes } from "./types";

export class ApiError extends Error {
  constructor(public code: string, public status: number, message: string) {
    super(message);
    this.name = "ApiError";
  }
  get signedOut() { return this.status === 401 || this.code === "UNAUTHENTICATED"; }
  get rateLimited() { return this.status === 429; }
  get offline() { return this.code === "OFFLINE"; }
}

export const idempotencyKey = (): string => crypto.randomUUID();

type Kind = "query" | "mutation";
export type CallOptions = { key?: string; noStore?: boolean };

async function call<T>(path: string, kind: Kind, input: unknown, opt: CallOptions = {}): Promise<T> {
  if (typeof navigator !== "undefined" && navigator.onLine === false) throw new ApiError("OFFLINE", 0, "offline");
  const headers: Record<string, string> = { "content-type": "application/json" };
  // BACKLOG 71.1: no idempotency-key header. The API never read it (a reload's own idempotency key is the orderRef the
  // server builds), and a cross-origin preflight refused it. `key` still marks one user action (the run() lock).
  const init: RequestInit = { credentials: "include", headers, ...(opt.noStore ? { cache: "no-store" as const } : {}) };
  let url = `${TRPC_BASE}/${path}`;
  if (kind === "query") {
    if (input !== undefined) url += `?input=${encodeURIComponent(JSON.stringify(input))}`;
  } else {
    init.method = "POST";
    init.body = JSON.stringify(input ?? {});
  }
  let res: Response;
  try { res = await fetch(url, init); } catch { throw new ApiError("OFFLINE", 0, "offline"); }
  const body = (await res.json().catch(() => null)) as
    | { result?: { data: T }; error?: { message?: string; data?: { code?: string; httpStatus?: number } } }
    | null;
  if (!res.ok || !body || body.error || !body.result) {
    const e = body?.error;
    throw new ApiError(e?.data?.code ?? (res.status === 401 ? "UNAUTHENTICATED" : "REQUEST_FAILED"), e?.data?.httpStatus ?? res.status, e?.message ?? "Request failed.");
  }
  return body.result.data;
}

/** True when the API has no such procedure yet (the integrator adds it); callers fall back to a stub state. */
export const isMissing = (e: unknown) => e instanceof ApiError && e.status === 404 && /no .*procedure/i.test(e.message);

export type ApiClient = {
  [K in keyof ApiShapes]: (input?: ApiShapes[K]["in"], opt?: CallOptions) => Promise<ApiShapes[K]["out"]>;
};

const KINDS: Record<keyof ApiShapes, Kind> = {
  "auth.me": "query", "auth.session": "query", "auth.loginOptions": "mutation", "auth.login": "mutation", "auth.logout": "mutation",
  "account.registerOptions": "mutation", "account.register": "mutation", "account.prepare": "mutation",
  "account.submit": "mutation", "account.opStatus": "query",
  "account.get": "query", "account.settings": "mutation", "account.claimNumber": "mutation",
  "card.create": "mutation", "card.get": "query", "card.secrets": "mutation", "card.freeze": "mutation", "card.unfreeze": "mutation",
  "card.types": "query", "card.otp": "mutation", "card.applePayCode": "mutation",
  "card.payBuild": "mutation", "card.topupQuote": "query", "card.topup": "mutation", "card.payment": "query",
  "reload.quote": "query", "reload.build": "mutation", "reload.status": "query", "reload.refund": "mutation",
  "autoreload.get": "query", "autoreload.set": "mutation", "autoreload.clear": "mutation",
  "rewards.menu": "query", "rewards.getMix": "query", "rewards.setMix": "mutation", "rewards.history": "query", "rewards.claimBuild": "mutation",
  "fund.routes": "query", "pay.lookup": "query", "pay.build": "mutation",
  "statements.list": "query", "statements.csv": "query",
  "hyper.get": "query", "hyper.linkChallenge": "mutation", "hyper.link": "mutation", "hyper.unlink": "mutation",
  "status.public": "query",
};

/** `api["card.topupQuote"]({ amount })`. */
export const api = new Proxy({} as ApiClient, {
  get: (_t, name: string) => (input?: unknown, opt?: CallOptions) =>
    call(name, KINDS[name as keyof ApiShapes] ?? "query", input, opt),
});
