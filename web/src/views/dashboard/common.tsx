"use client";
import { S } from "@/content/new-strings";
import { api, ApiError } from "@/lib/api/client";
import { signIn } from "@/lib/passkey";
import type { StatusPublic } from "@/lib/api/types";
import { useQuery } from "./state";

export type PanelProps = { account: import("./state").AccountView; refresh: () => void; notify: (m: string) => void; online: boolean };

/** The server's own message and code, shown as it came (overdraft, cap, frozen...). */
export const errText = (e: unknown): string => e instanceof ApiError ? `${e.message} (${e.code})` : "REQUEST_FAILED";

/** A `fresh` route that answers REAUTH_REQUIRED gets one passkey sign-in, then one retry. */
export async function withFresh<T>(fn: () => Promise<T>): Promise<T> {
  try { return await fn(); } catch (e) {
    if (e instanceof ApiError && e.code === "REAUTH_REQUIRED") { await signIn(); return fn(); }
    throw e;
  }
}

/** An account that has not claimed a number yet (account.claimNumber) has none to show. */
export const accountNumber = (n: string | number | null) => n === null ? S.unavailable : `HYVRA-${String(n).padStart(8, "0")}`;

/** Program caps from status.public (null until known; the server still enforces them). */
export function useCaps(): StatusPublic["caps"] | null {
  const s = useQuery(() => api["status.public"](), { every: false });
  return s.state === "ready" ? s.data.caps : null;
}
