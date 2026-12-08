/**
 * Response shapes, written from app/src/api/root.ts (todos 10 to 14). Procedures marked STUB do not exist in
 * the API yet: integrator: API missing. The UI degrades to a stated "not available" state when they 404.
 */
import type { Amount } from "./amounts";

export type Hex = `0x${string}`;
export type CardView = { id: string; last4: string; status: "issued" | "frozen" | string; cardRef: string; notice: string | null; soft?: boolean };
export type Me = { accountId: string; address: Hex; number: string | number; tier: number; frozen: boolean };
export type QuoteView = { amount: string; fee: string; total: string; capLeftAccountDay: string; capLeftGlobalDay: string; deadlineSec: number; sponsored: boolean };
/** What every money call returns before the passkey signs it (account.prepare, reload.build, autoreload.set, pay.build). */
export type BuiltUserOp = { prepId?: string; id?: string; challenge: string; hash: Hex; sponsored: boolean; notice?: string | null; orderRef?: string; quote?: QuoteView };
export type ReloadStatus = { id: string; status: "none" | "open" | "filled" | "refunded" | string; source: "index" | "chain" };
export type MenuItem = { asset: string; route: string; offered: boolean; reason?: "needs_link" | "not_offered" };
export type HistoryRow = { epoch: number; route: string; usdMicros: string; units: string; status: string; scaleE18: string | null; epochStatus: string | null; scaled: boolean; executedPrice?: string; tx?: string };
export type AutoReloadView = {
  rule: null | { cardId: string; floor: string; target: string; dailyCap: string; maxPerReload: string; status: string; expiresAt: string; sessionKeyAddress: Hex; lastSkip: string | null };
  onChain: null | { installed: boolean | null }; todaySpent: string;
};
/** STUB: account.get */
export type AccountGet = { balance: Amount; number: string };
/** STUB: fund.routes */
export type FundRoutes = { ownAddress: Hex; relayFromHyperEvm: { url: string }; swap: { assets: string[]; url: string } };
/** STUB: pay.lookup / pay.build */
export type PayLookup = { number: string; display: string };
export type StatementRow = { id: string; date: string; title: string; category: string; amount: Amount; status: string };
export type LinkTypedData = {
  domain: { name: string; version: string; chainId: number };
  types: Record<string, { name: string; type: string }[]>;
  primaryType: "LinkHyperAddress";
  message: { account: Hex; hyperAddress: Hex; nonce: string };
};
export type HyperLink = { linked: Hex | null; verified: boolean; pending: null | { address: Hex; availableAt: string } };
export type StatusPublic = {
  binState: string; reloadsPaused: boolean; pauseReason?: string | null;
  float: { asset: string; raw: string; decimals: number }[];
  lastRun: null | { epoch: number; at: string; routeTotals: { route: string; raw: string; decimals: number }[]; txHashes: Hex[]; leavesUrl: string };
  poolSize: Amount; caps: { perReload: Amount; perDay: Amount };
  paymasterLeftToday: Amount; programStopText: string;
};

type Q<I, O> = { in: I; out: O };
export type ApiShapes = {
  "auth.me": Q<undefined, Me>;
  "auth.loginOptions": Q<{ address?: Hex } | undefined, Record<string, unknown> & { challenge: string }>;
  "auth.login": Q<{ assertion: unknown }, { accountId: string; address: Hex }>;
  "auth.logout": Q<undefined, { ok: true }>;
  "account.registerOptions": Q<undefined, Record<string, unknown> & { challenge: string }>;
  "account.register": Q<unknown, { accountId: string; address: Hex }>;
  "account.prepare": Q<{ calls: { to: Hex; value?: string; data?: Hex }[]; purpose: string }, BuiltUserOp>;
  "account.submit": Q<{ id: string; assertion: unknown }, { userOpHash: Hex } & Record<string, unknown>>;
  "account.opStatus": Q<{ userOpHash: Hex }, { status: string }>;
  "account.get": Q<undefined, AccountGet>;
  "account.settings": Q<{ name: string; notifications: boolean }, { ok: true }>;
  "card.create": Q<undefined, CardView>;
  "card.get": Q<undefined, CardView | null>;
  "card.secrets": Q<undefined, { hostedUrl?: string; encrypted?: string }>;
  "card.freeze": Q<undefined, CardView>;
  "card.unfreeze": Q<undefined, CardView>;
  "reload.quote": Q<{ amount: string }, QuoteView>;
  "reload.build": Q<{ cardId: string; amount: string }, BuiltUserOp & { quote: QuoteView }>;
  "reload.status": Q<{ orderId: string }, ReloadStatus>;
  /** STUB: reload.refund builds refund(id) for the escrow. integrator: API missing */
  "reload.refund": Q<{ orderId: string }, BuiltUserOp>;
  "autoreload.get": Q<undefined, AutoReloadView>;
  "autoreload.set": Q<{ cardId: string; floor: string; target: string; dailyCap: string; maxPerReload: string }, BuiltUserOp>;
  "autoreload.clear": Q<undefined, BuiltUserOp>;
  "rewards.menu": Q<undefined, MenuItem[]>;
  "rewards.setMix": Q<{ mix: Record<string, number> }, { mix: Record<string, number>; appliesFromEpoch: number }>;
  "rewards.history": Q<undefined, HistoryRow[]>;
  "fund.routes": Q<undefined, FundRoutes>;
  "pay.lookup": Q<{ number: string }, PayLookup>;
  "pay.build": Q<{ number: string; amount: string }, BuiltUserOp>;
  "statements.list": Q<undefined, StatementRow[]>;
  "statements.csv": Q<undefined, { csv: string }>;
  "hyper.get": Q<undefined, HyperLink>;
  "hyper.linkChallenge": Q<{ hyperAddress: Hex }, LinkTypedData>;
  "hyper.link": Q<{ hyperAddress: Hex; signature: Hex; nonce: string }, HyperLink>;
  "hyper.unlink": Q<undefined, HyperLink>;
  "status.public": Q<undefined, StatusPublic>;
};
