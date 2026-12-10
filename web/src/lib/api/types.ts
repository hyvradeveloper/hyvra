/**
 * Response shapes, written from the real procedures in app/src/api/root.ts and the routers it mounts (BACKLOG 38):
 * the API wins. The one procedure with no spec, account.settings, does not exist; the UI keeps its stated
 * "not available" state when it 404s.
 */
import type { Amount } from "./amounts";

export type Hex = `0x${string}`;
export type CardView = { id: string; last4: string; status: "issued" | "frozen" | string; cardRef: string; cardType?: string | null; notice: string | null; soft?: boolean };
/** BACKLOG 108: card number, expiry and CVV. Component state only: never stored, cached or logged. */
export type CardDetails = { number: string; expMonth: string; expYear: string; cvv: string };
/** BACKLOG 108: recent card codes (email OTP or Apple Pay), newest first. */
export type CardCodes = { codes: { code: string; kind: string | null; receivedAt: string | null }[]; windowMinutes: number | null;
  /** Issue fee design 8: which team cardholder email (its number, never the address) and the card's last 4. */
  label?: { emailNumber: number | null; last4: string | null } };
/** Issue fee design 3 step 4: card.create while the issue invoice waits on the account's own payment. USD micros. */
export type PendingIssue = { status: "pending_payment" | "processing"; paymentId: string; issueFee: string; relayFeeMax: string; invoiceExpiresAt: string };
/** card.payBuild: the one operation that pays a card invoice from the account; `lines` are that operation's own numbers. */
export type CardPayBuilt = { id: string; userOp: Record<string, unknown>; hash: Hex; challenge: string; sponsored: boolean; notice: BuildNotice | null;
  lines: { issueFee?: string; topupAmount?: string; hyvraFee?: string; relayFee: string; total: string }; invoiceExpiresAt: string };
/** card.topupQuote (design 4 step 1): `amount` is what izipay charges; USD / USDC micros. */
export type TopupQuote = { amount: string; onCard: string; izipayFeeBps: number; izipayFee: string; networkFee: string; hyvraFeeBps: number; hyvraFee: string;
  feeCredit: string; relayFee: string; total: string; maxTotal: string };
export type TopupAnswer = { status: "pending_payment" | "processing" | "done"; paymentId: string; amount: string; onCard: string; hyvraFee: string; maxTotal: string; invoiceExpiresAt: string };
export type CardPaymentState = "invoiced" | "deposited" | "processing" | "done" | "refunded" | "expired" | "review";
export type CardPayment = { status: CardPaymentState; kind: "issue" | "topup"; invoiceExpiresAt: string; supportId: string | null };
export type Me = { accountId: string; address: Hex; number: string | number | null; tier: number; frozen: boolean };
export type QuoteView = { amount: string; fee: string; total: string; capLeftAccountDay: string; capLeftGlobalDay: string; deadlineSec: number; sponsored: boolean;
  /** BACKLOG 108: izipay top-up lines in USD micros (fee_pct as basis points, fee_usd, network_fee, amount_on_card). */
  cardFeeBps?: number; cardFee?: string; networkFee?: string; amountOnCard?: string;
  /** BACKLOG 111: the izipay top-up and the Relay fee that pays its invoice (USD micros, live quote). */
  topup?: string; relayFee?: string };
/** What every money call returns before the passkey signs it (account.prepare, reload.build, autoreload.set, pay.build). */
/** The sponsor/gate notice a build returns: a machine code and the server's own message. */
export type BuildNotice = { code: string; message: string };
export type BuiltUserOp = { prepId?: string; id?: string; challenge?: string; hash: Hex; userOp?: Record<string, unknown>; sponsored?: boolean; notice?: BuildNotice | null; orderRef?: string; quote?: QuoteView };
export type ReloadStatus = { id: string | null; status: "none" | "open" | "filled" | "refunded" | string; source: "index" | "chain" };
export type MenuItem = { asset: string; route: string; offered: boolean; reason?: "needs_link" | "not_offered" };
export type HistoryRow = { epoch: number; route: string; usdMicros: string; units: string; status: string; scaleE18: string | null; epochStatus: string | null; scaled: boolean; executedPrice?: string | null; executedPriceMicros?: string | null; swapTxs?: string[]; postTx?: string | null; claimTx?: string | null; tx?: string | null };
export type AutoReloadView = {
  /** Issue fee step 10: false while auto-reload is off on the server (the panel is hidden). Absent on older servers. */
  enabled?: boolean;
  rule: null | { cardId: string; floor: string; target: string; dailyCap: string; maxPerReload: string; status: string; expiresAt: string; sessionKeyAddress: Hex; lastSkip: string | null };
  onChain: null | { installed: boolean | null }; todaySpent: string;
};
/** account.get (app/src/modules/accountview): the signed-in account, balances as raw base-unit strings. */
export type AccountGet = {
  address: Hex; number: string | null; tier: number; frozen: boolean;
  balances: { USDC: Amount; HYPE: Amount };
};
/** fund.routes: one entry per route; an unavailable one says why. Extra fields depend on the route. */
export type FundRoute = {
  id: "usdc_address" | "hyperevm_usdc_relay" | "swap_hype" | "swap_khype";
  available: boolean; reason?: string; feeEstimate?: string; etaSec?: number;
  address?: Hex; url?: string; asset?: "HYPE" | "kHYPE";
};
/** pay.lookup echoes the number asked for; `found` says whether it exists, `display` is the masked address. */
export type PayLookup = { number: string; found: boolean; display?: string };
/** Rows carry their real asset (USDC, HYPE, ...) and the account's chain. */
export type StatementRow = { id: string; date: string; title: string; category: string; amount: Amount; status: string; kind?: string; ref?: string };
/** hyper.link and hyper.unlink build a UserOp: send it with account.submit (the challenge is derived from `hash`). */
export type HyperBuilt = { prepId: string; userOp: Record<string, unknown>; hash: Hex };
export type LinkTypedData = {
  domain: { name: string; version: string; chainId: number; verifyingContract: Hex };
  types: Record<string, { name: string; type: string }[]>;
  primaryType: "LinkHyperAddress";
  message: { account: Hex; hyperAddress: Hex; nonce: string };
};
export type HyperLink = { linked: Hex | null; verified: boolean; pending: null | { address: Hex; availableAt: string } };
/** status.public: public, aggregate numbers only. Money is raw USDC micros strings; `stale` marks a held chain read. */
export type StatusPublic = {
  program: { active: "primary" | "backup" | "paused"; bin: string | null; note: string };
  floats: { chain: string; asset: string; balance: string; at: string }[];
  pool: { vaultUsdc: string; at: string; stale?: true };
  lastRun: null | { epoch: number; status: string; postedTx: string | null; leavesUrl: string };
  escrow: { openOrders: number; openUsdc: string; at: string; stale?: true };
  caps: { perReload: string; perAccountDay: string; globalDay: string; globalDayLeft: string; stale?: true };
  sponsor: { leftToday: string };
  /** BACKLOG 111: izipay invoices sent through Relay and not yet settled. */
  relayPayments?: { inFlight: number; usdcIn: string };
  /** Issue fee step 11: direct card payments by state. */
  cardPayments?: Partial<Record<CardPaymentState, number>>;
  /** The $HYVR token address once the team has set it; null before. */
  token: { address: string | null };
  /** Seconds since the indexer's last pass; -1 when it has never run. */
  indexerLagSec: number;
  generatedAt: string;
};

type Q<I, O> = { in: I; out: O };
export type ApiShapes = {
  "auth.me": Q<undefined, Me>;
  /** BACKLOG 71.9: public; signed out is { signedIn: false, me: null } with a 200. */
  "auth.session": Q<undefined, { signedIn: boolean; me: Me | null }>;
  "auth.loginOptions": Q<{ address?: Hex } | undefined, Record<string, unknown> & { challenge: string }>;
  "auth.login": Q<{ assertion: unknown }, { accountId: string; address: Hex }>;
  "auth.logout": Q<undefined, { ok: true }>;
  "account.registerOptions": Q<undefined, Record<string, unknown> & { challenge: string }>;
  "account.register": Q<unknown, { accountId: string; address: Hex }>;
  "account.prepare": Q<{ calls: { to: Hex; value?: string; data?: Hex }[]; purpose: string }, BuiltUserOp>;
  "account.submit": Q<{ id: string; assertion: unknown }, { userOpHash: Hex } & Record<string, unknown>>;
  "account.opStatus": Q<{ userOpHash: Hex }, { status: string }>;
  "account.get": Q<undefined, AccountGet>;
  /** pay: claims the next free HYVRA number for the account (a passkey-signed UserOp, like pay.build). */
  "account.claimNumber": Q<undefined, BuiltUserOp & { number: string }>;
  /** No spec and no procedure: always answers "not found". The site keeps its stated unavailable state. */
  "account.settings": Q<{ name: string; notifications: boolean }, { ok: true }>;
  "card.create": Q<{ cardType?: string } | undefined, CardView | PendingIssue>;
  "card.payBuild": Q<{ paymentId: string }, CardPayBuilt>;
  "card.topupQuote": Q<{ amount: string }, TopupQuote>;
  "card.topup": Q<{ amount: string; maxTotal: string }, TopupAnswer>;
  "card.payment": Q<{ paymentId: string }, CardPayment>;
  "card.types": Q<undefined, { types: string[]; defaultType: string }>;
  "card.otp": Q<undefined, CardCodes>;
  "card.applePayCode": Q<undefined, CardCodes>;
  "card.get": Q<undefined, CardView | null>;
  "card.secrets": Q<undefined, CardDetails>;
  "card.freeze": Q<undefined, CardView>;
  "card.unfreeze": Q<undefined, CardView>;
  "reload.quote": Q<{ amount: string }, QuoteView>;
  "reload.build": Q<{ cardId: string; amount: string }, BuiltUserOp & { quote: QuoteView }>;
  /** BACKLOG 71.2: the orderRef reload.build returned, or the escrow's decimal orderId. */
  "reload.status": Q<{ orderRef: string } | { orderId: string }, ReloadStatus>;
  /** Builds ReloadEscrow.refund(id) for the caller's own order, once its deadline has passed. */
  "reload.refund": Q<{ orderRef: string } | { orderId: string }, BuiltUserOp>;
  "autoreload.get": Q<undefined, AutoReloadView>;
  "autoreload.set": Q<{ cardId: string; floor: string; target: string; dailyCap: string; maxPerReload: string }, BuiltUserOp>;
  "autoreload.clear": Q<undefined, BuiltUserOp>;
  "rewards.menu": Q<undefined, MenuItem[]>;
  /** BACKLOG 71.8: the saved mix (`saved` false: none stored, the server default applies); `slots` for the tier. */
  "rewards.getMix": Q<undefined, { mix: Record<string, number>; saved: boolean; slots: number }>;
  "rewards.setMix": Q<{ mix: Record<string, number> }, { mix: Record<string, number>; appliesFromEpoch: number }>;
  "rewards.history": Q<undefined, HistoryRow[]>;
  /** Builds RewardDistributor.claimMany over every unclaimed leaf of the account in a published epoch (passkey UserOp). */
  "rewards.claimBuild": Q<{ epoch: number }, BuiltUserOp & { assets: { asset: string; amount: string }[] }>;
  "fund.routes": Q<undefined, FundRoute[]>;
  "pay.lookup": Q<{ number: string }, PayLookup>;
  "pay.build": Q<{ number: string; amount: string }, BuiltUserOp>;
  "statements.list": Q<undefined, StatementRow[]>;
  "statements.csv": Q<{ from: string; to: string } | undefined, { csv: string; filename: string }>;
  "hyper.get": Q<undefined, HyperLink>;
  "hyper.linkChallenge": Q<{ hyperAddress: Hex }, LinkTypedData>;
  "hyper.link": Q<{ hyperAddress: Hex; signature: Hex; nonce: string }, HyperBuilt>;
  "hyper.unlink": Q<undefined, HyperBuilt>;
  "status.public": Q<undefined, StatusPublic>;
};
