import { randomUUID } from 'node:crypto';
import { and, eq, like, sql } from 'drizzle-orm';
import { type Address, createWalletClient, custom, erc20Abi, getAddress, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { config, secrets } from '../../config';
import { db } from '../../db/client';
import { kv } from '../../db/schema';
import { sendAlert } from '../../lib/alerts';
import { logger } from '../../lib/logger';
import { getRedis } from '../../lib/redis';
import { rpc } from '../../lib/rpcPool';
import { appChain, publicClient } from '../../lib/viem';
import type { StoredInvoice } from '../cards/domain';
import { cardSettings, izipaySandbox, sandboxInProduction } from '../cards/settings';
import {
  assertInvoiceQuoteIsSafe,
  InvoiceQuoteRefused,
  invoiceUnits,
  quoteInvoicePay,
  quoteRequestId,
  quoteTxs,
  type RelayQuote,
  type RelayRequestState,
  relayRequestStatus,
  relaySettings,
} from '../relay/client';
import { escrow } from './escrow';

/**
 * BACKLOG 111: every live izipay invoice (card issue on BSC USDT, top-up on Tron USDT) is paid through Relay from the
 * escrow-released USDC on Elysium held by ReloadEscrow's fixed `settlement` address. Never the izipay account balance,
 * and no fallback to it anywhere: a payment that cannot be made exactly refuses, and the escrow order refunds the user
 * through the existing refund path (the filler never fills an order whose invoice was not paid).
 */
export type PayCode =
  | 'PAYER_NOT_CONFIGURED'
  /** auto-reload is off: settlement pays no izipay invoice, even for an escrow order opened on chain directly */
  | 'PAYER_AUTORELOAD_OFF'
  | 'PAYER_NOT_SETTLEMENT'
  | 'PAYER_UNKNOWN'
  | 'PAYER_LOW'
  | 'PAYER_SANDBOX_IN_PRODUCTION'
  | 'INVOICE_EXPIRED'
  | 'QUOTE_SHORT'
  | 'QUOTE_REFUSED'
  | 'RELAY_UNAVAILABLE'
  | 'RELAY_REFUNDED'
  | 'RELAY_FAILED'
  | 'RELAY_TIMEOUT'
  | 'PAY_TOO_LATE'
  | 'PAYER_BUSY'
  | 'PAY_OUTCOME_UNKNOWN';

export class PayError extends Error {
  constructor(public readonly code: PayCode) {
    super(code);
    this.name = 'PayError';
  }
}

/**
 * Thrown by `payDeps.send`; `depositMayBeSent` false means nothing that moves funds reached the chain; `tooLate` means
 * the caller's pay window closed before the deposit (F3).
 */
export class PaySendError extends Error {
  constructor(
    public readonly depositMayBeSent: boolean,
    public readonly tooLate = false,
  ) {
    super('relay pay send failed');
    this.name = 'PaySendError';
  }
}

export type PayState = {
  status: 'sending' | 'sent' | 'success' | 'refund' | 'failure';
  paymentId: string;
  network: string;
  payAddress: string;
  payAmount: string;
  requestId: string;
  amountIn: string;
  txs?: Hex[];
  at: string;
};
export const payStateKey = (paymentId: string) => `relay:pay:${paymentId}`;

function settlementAccount() {
  const k = secrets.SETTLEMENT_PRIVATE_KEY;
  if (!k) return null;
  return privateKeyToAccount((k.startsWith('0x') ? k : `0x${k}`) as Hex);
}

/** Chain and service hooks (swapped in tests). Nothing here runs at import. */
export const payDeps = {
  /** AUTORELOAD_ENABLED: off, the settlement wallet never pays an invoice (design 5: the filler skips, the order refunds). */
  autoreloadEnabled: (): boolean => config.AUTORELOAD_ENABLED,
  payerAddress: (): Address | null => settlementAccount()?.address ?? null,
  /** ReloadEscrow.settlement(): the payer must be this address (it holds the escrow-released USDC). */
  settlement: async (): Promise<Address | null> => {
    const e = escrow();
    return e ? e.settlement() : null;
  },
  usdcBalance: (owner: Address): Promise<bigint> =>
    publicClient.readContract({
      address: getAddress(relaySettings.usdc),
      abi: erc20Abi,
      functionName: 'balanceOf',
      args: [owner],
    }) as Promise<bigint>,
  quote: quoteInvoicePay,
  /** Settlement key sends the checked quote's transactions in order, each mined before the next. */
  send: (q: RelayQuote, canPay?: CanPay): Promise<Hex[]> => sendQuote(q, canPay),
  status: (requestId: string): Promise<RelayRequestState> => relayRequestStatus(requestId),
  now: () => Date.now(),
  sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)),
  pollMs: 2_000,
  /** Least time an invoice must have left before the payer starts paying it. */
  minInvoiceLeftMs: 120_000,
};

type QuoteTx = ReturnType<typeof quoteTxs>[number];
/** F3: the caller's pay window (a fresh chain time read); false, or any read error, refuses the payment. */
export type CanPay = () => Promise<boolean>;
const stillInWindow = (canPay?: CanPay): Promise<boolean> =>
  canPay ? canPay().catch(() => false) : Promise.resolve(true);

/** The settlement key's chain steps (swapped in tests). `sign` never broadcasts. */
export const sendDeps = {
  /** Fills nonce, gas and fees and signs: a throw here means nothing reached the chain. */
  async sign(tx: QuoteTx): Promise<Hex> {
    const acct = settlementAccount();
    if (!acct) throw new Error('settlement key not configured');
    const wallet = createWalletClient({
      account: acct,
      chain: appChain,
      transport: custom({ request: ({ method, params }) => rpc(method, (params as unknown[]) ?? []) }),
    });
    const req = await wallet.prepareTransactionRequest({ account: acct, chain: appChain, ...tx } as never);
    return wallet.signTransaction(req as never);
  },
  broadcast: (raw: Hex): Promise<Hex> => rpc<Hex>('eth_sendRawTransaction', [raw]),
  async receipt(hash: Hex): Promise<'success' | 'reverted'> {
    return (await publicClient.waitForTransactionReceipt({ hash, timeout: 120_000 })).status;
  },
};

/** Node answers that mean the transaction was refused before it was accepted (as lib/keeper.ts). */
const DEFINITE_REJECT =
  /insufficient funds|intrinsic gas too low|exceeds block gas limit|invalid sender|invalid chain id|nonce too low/i;

/**
 * F2/F21: one cross-process lock (Redis, shared by the API's card issue and the worker's filler) around every
 * settlement-key payment, from the balance check through the deposit receipt: no nonce or allowance race between
 * two payments. Renewed while `fn` runs; a wait past `waitMs` refuses with PAYER_BUSY (nothing sent).
 */
export const SETTLEMENT_LOCK_KEY = 'reload:settlement:pay-lock';
/** Lock timing (tests shrink it). A send step starts only while the lock is surely held for `marginMs` more. */
export const settlementLockSettings = { ttlMs: 60_000, marginMs: 5_000 };
const RELEASE_LUA = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end`;
const RENEW_LUA = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], ARGV[2]) else return 0 end`;
/**
 * money re-review (1): this process's hold on the lock. A renewal that fails (Redis down past the TTL) or finds the
 * key gone marks it lost, and sendQuote refuses to sign the next step: no nonce or allowance race after a lapse.
 */
let held: { token: string; validUntil: number; lost: boolean } | null = null;
export function settlementLockLapsed(now = Date.now()): boolean {
  return !!held && (held.lost || now + settlementLockSettings.marginMs >= held.validUntil);
}
export async function withSettlementLock<T>(fn: () => Promise<T>, waitMs: number): Promise<T> {
  const redis = getRedis();
  const token = randomUUID();
  const { ttlMs } = settlementLockSettings;
  const until = Date.now() + Math.max(0, waitMs);
  for (;;) {
    const at = Date.now();
    if ((await redis.set(SETTLEMENT_LOCK_KEY, token, 'PX', ttlMs, 'NX')) === 'OK') {
      held = { token, validUntil: at + ttlMs, lost: false };
      break;
    }
    if (Date.now() >= until) throw new PayError('PAYER_BUSY');
    await new Promise((r) => setTimeout(r, 50));
  }
  const mine = held;
  const timer = setInterval(() => {
    const at = Date.now();
    redis
      .eval(RENEW_LUA, 1, SETTLEMENT_LOCK_KEY, token, String(ttlMs))
      .then((r) => {
        if (Number(r) === 1) mine.validUntil = at + ttlMs;
        else mine.lost = true;
      })
      .catch(() => {}); // validUntil runs out on its own
  }, ttlMs / 4);
  try {
    return await fn();
  } finally {
    clearInterval(timer);
    if (held === mine) held = null;
    await redis.eval(RELEASE_LUA, 1, SETTLEMENT_LOCK_KEY, token).catch(() => {});
  }
}

async function sendQuote(q: RelayQuote, canPay?: CanPay): Promise<Hex[]> {
  const out: Hex[] = [];
  const usdc = relaySettings.usdc;
  for (const tx of quoteTxs(q)) {
    const isDeposit = tx.to.toLowerCase() !== usdc;
    // F3: the approve can take minutes to mine; never send the deposit once the pay window has closed
    if (isDeposit && !(await stillInWindow(canPay))) throw new PaySendError(false, true);
    // money re-review (1): the settlement lock lapsed (renewal failed): send nothing more in this payment
    if (settlementLockLapsed()) throw new PaySendError(false);
    // nothing broadcast yet: a failure to build or sign (gas estimate included) moved no funds
    let raw: Hex;
    try {
      raw = await sendDeps.sign(tx);
    } catch {
      throw new PaySendError(false);
    }
    let hash: Hex;
    try {
      hash = await sendDeps.broadcast(raw);
    } catch (err) {
      // the node refused it outright: definite; any other answer (timeout, dropped connection) may still land
      throw new PaySendError(isDeposit && !DEFINITE_REJECT.test((err as Error)?.message ?? ''));
    }
    let status: 'success' | 'reverted';
    try {
      status = await sendDeps.receipt(hash);
    } catch {
      throw new PaySendError(isDeposit);
    }
    // a mined revert moved no funds
    if (status !== 'success') throw new PaySendError(false);
    out.push(hash);
  }
  return out;
}

/**
 * Before any supplier call: can the settlement wallet pay an invoice of up to `budgetMicros`? Mock and the izipay
 * sandbox need no payer (the sandbox confirm path), except a sandbox key in production (F4, F26), which is refused.
 * Live: the payer key is set, is the escrow's settlement address, and holds at least the budget in USDC on Elysium.
 * Any read failure refuses (the order refunds).
 */
export async function payerReady(
  budgetMicros: bigint,
): Promise<{ ok: true } | { ok: false; reason: PayCode }> {
  if (sandboxInProduction()) return { ok: false, reason: 'PAYER_SANDBOX_IN_PRODUCTION' };
  if (cardSettings.mode === 'mock' || izipaySandbox()) return { ok: true };
  if (!payDeps.autoreloadEnabled()) return { ok: false, reason: 'PAYER_AUTORELOAD_OFF' };
  const payer = payDeps.payerAddress();
  if (!payer) return { ok: false, reason: 'PAYER_NOT_CONFIGURED' };
  let settlement: Address | null;
  let balance: bigint;
  try {
    settlement = await payDeps.settlement();
    balance = await payDeps.usdcBalance(payer);
  } catch {
    return { ok: false, reason: 'PAYER_UNKNOWN' };
  }
  if (!settlement || getAddress(settlement) !== getAddress(payer))
    return { ok: false, reason: 'PAYER_NOT_SETTLEMENT' };
  return balance >= budgetMicros ? { ok: true } : { ok: false, reason: 'PAYER_LOW' };
}

/** F1: a payment in these states reached the chain (or may have): its order is never skipped, only pending. */
export const SENT_PAY_STATES: readonly PayState['status'][] = ['sending', 'sent', 'success'];

/** The stored Relay payment state of an izipay invoice, or null when nothing was ever sent for it. */
export async function payStateOf(paymentId: string): Promise<PayState | null> {
  return readState(paymentId);
}

async function readState(paymentId: string): Promise<PayState | null> {
  const [row] = await db
    .select()
    .from(kv)
    .where(eq(kv.key, payStateKey(paymentId)));
  return (row?.value as PayState | undefined) ?? null;
}
async function writeState(s: PayState): Promise<void> {
  const value = { ...s, at: new Date(payDeps.now()).toISOString() };
  await db
    .insert(kv)
    .values({ key: payStateKey(s.paymentId), value })
    .onConflictDoUpdate({ target: kv.key, set: { value, updatedAt: new Date() } });
}

/** Under the settlement lock: the state again (another process may have just paid), then quote and send once. */
async function sendLocked(
  invoice: StoredInvoice,
  maxInMicros: bigint,
  opts: { untilMs: number; canPay?: CanPay },
): Promise<PayState> {
  const found = await readState(invoice.paymentId);
  if (found) return found;
  const expires = invoice.expiresAt ? Date.parse(invoice.expiresAt) : Number.NaN;
  if (!Number.isFinite(expires) || expires - payDeps.now() < payDeps.minInvoiceLeftMs)
    throw new PayError('INVOICE_EXPIRED');
  const ready = await payerReady(maxInMicros);
  if (!ready.ok) throw new PayError(ready.reason);
  const payer = payDeps.payerAddress() as Address;
  let outUnits: bigint;
  let q: RelayQuote;
  let amountIn: bigint;
  try {
    outUnits = invoiceUnits(invoice.payAmount, invoice.network);
    q = await payDeps.quote({
      user: payer,
      recipient: invoice.payAddress,
      network: invoice.network,
      outUnits,
    });
    amountIn = assertInvoiceQuoteIsSafe(q, {
      user: payer,
      recipient: invoice.payAddress,
      network: invoice.network,
      outUnits,
      maxInMicros,
    });
  } catch (err) {
    if (err instanceof InvoiceQuoteRefused)
      throw new PayError(err.why.startsWith('quote short') ? 'QUOTE_SHORT' : 'QUOTE_REFUSED');
    throw new PayError('RELAY_UNAVAILABLE');
  }
  const requestId = quoteRequestId(q);
  if (!requestId) throw new PayError('QUOTE_REFUSED');
  let st: PayState = {
    status: 'sending',
    paymentId: invoice.paymentId,
    network: invoice.network,
    payAddress: invoice.payAddress,
    payAmount: invoice.payAmount,
    requestId,
    amountIn: amountIn.toString(),
    at: '',
  };
  // F3: a fresh chain time read right before the first transaction
  if (!(await stillInWindow(opts.canPay))) throw new PayError('PAY_TOO_LATE');
  // written before the first transaction: a crash from here on is never paid a second time
  await writeState(st);
  try {
    const txs = await payDeps.send(q, opts.canPay);
    st = { ...st, status: 'sent', txs };
    await writeState(st);
  } catch (err) {
    if (err instanceof PaySendError && !err.depositMayBeSent) {
      st = { ...st, status: 'failure' };
      await writeState(st);
      throw new PayError(err.tooLate ? 'PAY_TOO_LATE' : 'RELAY_FAILED');
    }
    await sendAlert(`relay:pay:unknown:${invoice.paymentId}`, 'critical', 'invoice payment outcome unknown', {
      paymentId: invoice.paymentId,
    });
    throw new PayError('PAY_OUTCOME_UNKNOWN');
  }
  logger.info(
    { paymentId: invoice.paymentId, requestId, amountIn: st.amountIn },
    'relay: invoice paid, waiting',
  );
  return st;
}

/**
 * Pays `invoice` exactly through Relay (EXACT_OUTPUT to the invoice payAddress) spending at most `maxInMicros` of USDC.
 * Idempotent per izipay paymentId: a paid invoice is never paid twice, and a send whose outcome is unknown is never
 * retried (ops reconcile). Polls Relay until success, refund or `untilMs` (wall clock).
 */
export async function payInvoice(
  invoice: StoredInvoice,
  maxInMicros: bigint,
  opts: { untilMs: number; canPay?: CanPay },
): Promise<{ requestId: string; amountIn: bigint }> {
  let st = await readState(invoice.paymentId);
  // F2/F21: the payment itself runs under the settlement lock; the state is read again inside it
  if (!st)
    st = await withSettlementLock(
      () => sendLocked(invoice, maxInMicros, opts),
      Math.min(opts.untilMs - payDeps.now(), 5 * 60_000),
    );
  if (st.status === 'sending') {
    await sendAlert(`relay:pay:unknown:${invoice.paymentId}`, 'critical', 'invoice payment outcome unknown', {
      paymentId: invoice.paymentId,
    });
    throw new PayError('PAY_OUTCOME_UNKNOWN');
  }
  if (st.status === 'refund') throw new PayError('RELAY_REFUNDED');
  if (st.status === 'failure') throw new PayError('RELAY_FAILED');
  if (st.status === 'success') return { requestId: st.requestId, amountIn: BigInt(st.amountIn) };
  // sent: wait for Relay to fill (about 1 s, chain-facts F37) or refund
  for (;;) {
    const s = await payDeps.status(st.requestId);
    if (s === 'success') {
      await writeState({ ...st, status: 'success' });
      return { requestId: st.requestId, amountIn: BigInt(st.amountIn) };
    }
    if (s === 'refund' || s === 'failure') {
      await writeState({ ...st, status: s });
      // the USDC goes back to the settlement address (refundTo); the escrow order refunds the user
      logger.warn(
        { paymentId: invoice.paymentId, requestId: st.requestId, s },
        'relay: invoice payment refunded',
      );
      throw new PayError(s === 'refund' ? 'RELAY_REFUNDED' : 'RELAY_FAILED');
    }
    if (payDeps.now() + payDeps.pollMs >= opts.untilMs) throw new PayError('RELAY_TIMEOUT');
    await payDeps.sleep(payDeps.pollMs);
  }
}

/** Relay invoice payments sent and not yet settled (status page line, BACKLOG 111 rule 4). */
export async function relayPaymentsInFlight(): Promise<PayState[]> {
  // F10: the status filter runs in the query (settled rows are never deleted, so a bare limit would drop live ones)
  const rows = await db
    .select()
    .from(kv)
    .where(and(like(kv.key, 'relay:pay:%'), sql`${kv.value}->>'status' in ('sending', 'sent')`))
    .orderBy(kv.key)
    .limit(500);
  return rows.map((r) => r.value as PayState).filter((s) => s.status === 'sending' || s.status === 'sent');
}
