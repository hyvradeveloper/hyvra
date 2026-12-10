import { eq, like } from 'drizzle-orm';
import { type Address, createWalletClient, custom, erc20Abi, getAddress, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { secrets } from '../../config';
import { db } from '../../db/client';
import { kv } from '../../db/schema';
import { sendAlert } from '../../lib/alerts';
import { logger } from '../../lib/logger';
import { rpc } from '../../lib/rpcPool';
import { appChain, publicClient } from '../../lib/viem';
import type { StoredInvoice } from '../cards/domain';
import { cardSettings, izipaySandbox } from '../cards/settings';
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
  | 'PAYER_NOT_SETTLEMENT'
  | 'PAYER_UNKNOWN'
  | 'PAYER_LOW'
  | 'INVOICE_EXPIRED'
  | 'QUOTE_SHORT'
  | 'QUOTE_REFUSED'
  | 'RELAY_UNAVAILABLE'
  | 'RELAY_REFUNDED'
  | 'RELAY_FAILED'
  | 'RELAY_TIMEOUT'
  | 'PAY_OUTCOME_UNKNOWN';

export class PayError extends Error {
  constructor(public readonly code: PayCode) {
    super(code);
    this.name = 'PayError';
  }
}

/** Thrown by `payDeps.send`; `depositMayBeSent` false means nothing that moves funds reached the chain. */
export class PaySendError extends Error {
  constructor(public readonly depositMayBeSent: boolean) {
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
  async send(q: RelayQuote): Promise<Hex[]> {
    const acct = settlementAccount();
    if (!acct) throw new PaySendError(false);
    const wallet = createWalletClient({
      account: acct,
      chain: appChain,
      transport: custom({ request: ({ method, params }) => rpc(method, (params as unknown[]) ?? []) }),
    });
    const out: Hex[] = [];
    const usdc = relaySettings.usdc;
    for (const tx of quoteTxs(q)) {
      const isDeposit = tx.to.toLowerCase() !== usdc;
      try {
        const hash = await wallet.sendTransaction({ account: acct, chain: appChain, ...tx } as never);
        const r = await publicClient.waitForTransactionReceipt({ hash, timeout: 120_000 });
        if (r.status !== 'success') throw new PaySendError(false);
        out.push(hash);
      } catch (err) {
        if (err instanceof PaySendError && !isDeposit) throw err;
        // a deposit whose send or receipt failed may still land: never pay this invoice again
        throw new PaySendError(isDeposit);
      }
    }
    return out;
  },
  status: (requestId: string): Promise<RelayRequestState> => relayRequestStatus(requestId),
  now: () => Date.now(),
  sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)),
  pollMs: 2_000,
  /** Least time an invoice must have left before the payer starts paying it. */
  minInvoiceLeftMs: 120_000,
};

/**
 * Before any supplier call: can the settlement wallet pay an invoice of up to `budgetMicros`? Mock and the izipay
 * sandbox need no payer (the sandbox confirm path). Live: the payer key is set, is the escrow's settlement address,
 * and holds at least the budget in USDC on Elysium. Any read failure refuses (the order refunds).
 */
export async function payerReady(
  budgetMicros: bigint,
): Promise<{ ok: true } | { ok: false; reason: PayCode }> {
  if (cardSettings.mode === 'mock' || izipaySandbox()) return { ok: true };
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

/**
 * Pays `invoice` exactly through Relay (EXACT_OUTPUT to the invoice payAddress) spending at most `maxInMicros` of USDC.
 * Idempotent per izipay paymentId: a paid invoice is never paid twice, and a send whose outcome is unknown is never
 * retried (ops reconcile). Polls Relay until success, refund or `untilMs` (wall clock).
 */
export async function payInvoice(
  invoice: StoredInvoice,
  maxInMicros: bigint,
  opts: { untilMs: number },
): Promise<{ requestId: string; amountIn: bigint }> {
  let st = await readState(invoice.paymentId);
  if (st?.status === 'sending') {
    await sendAlert(`relay:pay:unknown:${invoice.paymentId}`, 'critical', 'invoice payment outcome unknown', {
      paymentId: invoice.paymentId,
    });
    throw new PayError('PAY_OUTCOME_UNKNOWN');
  }
  if (st?.status === 'refund') throw new PayError('RELAY_REFUNDED');
  if (st?.status === 'failure') throw new PayError('RELAY_FAILED');
  if (!st) {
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
    st = {
      status: 'sending',
      paymentId: invoice.paymentId,
      network: invoice.network,
      payAddress: invoice.payAddress,
      payAmount: invoice.payAmount,
      requestId,
      amountIn: amountIn.toString(),
      at: '',
    };
    // written before the first transaction: a crash from here on is never paid a second time
    await writeState(st);
    try {
      const txs = await payDeps.send(q);
      st = { ...st, status: 'sent', txs };
      await writeState(st);
    } catch (err) {
      if (err instanceof PaySendError && !err.depositMayBeSent) {
        st = { ...st, status: 'failure' };
        await writeState(st);
        throw new PayError('RELAY_FAILED');
      }
      await sendAlert(
        `relay:pay:unknown:${invoice.paymentId}`,
        'critical',
        'invoice payment outcome unknown',
        {
          paymentId: invoice.paymentId,
        },
      );
      throw new PayError('PAY_OUTCOME_UNKNOWN');
    }
    logger.info(
      { paymentId: invoice.paymentId, requestId, amountIn: st.amountIn },
      'relay: invoice paid, waiting',
    );
  }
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
  const rows = await db.select().from(kv).where(like(kv.key, 'relay:pay:%')).limit(500);
  return rows.map((r) => r.value as PayState).filter((s) => s.status === 'sending' || s.status === 'sent');
}
