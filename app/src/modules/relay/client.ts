import { decodeFunctionData, erc20Abi, type Hex } from 'viem';
import { z } from 'zod';
import { config } from '../../config';
import { AppError } from '../../lib/errors';
import { logger } from '../../lib/logger';
import { assertRelayOrderBinds, RELAY_CHAIN_NAMES } from './order';

/**
 * Relay client, ported from the base project's relay client and quote check, cut down to the one
 * use Hyvra has: the reserve bridge moving drawn USDC from Elysium (99901) to the rewards account on HyperCore
 * (Relay chain 1337, perp USDC, chain-facts F31). Public API, no key.
 */
const Currency = z
  .object({ amount: z.string().regex(/^\d+$/), amountUsd: z.string().optional() })
  .passthrough();
const Item = z.object({
  data: z
    .object({ to: z.string(), data: z.string(), value: z.string().default('0'), chainId: z.number().int() })
    .passthrough(),
  check: z.object({ endpoint: z.string(), method: z.string().optional() }).optional(),
});
const Step = z
  .object({ id: z.string(), kind: z.string(), items: z.array(Item).min(1), requestId: z.string().optional() })
  .passthrough();
export const RelayQuoteResponse = z
  .object({
    steps: z.array(Step).min(1),
    fees: z.record(z.string(), z.object({ amountUsd: z.string().optional() }).passthrough()).default({}),
    details: z
      .object({
        recipient: z.string().optional(),
        currencyIn: Currency,
        currencyOut: Currency,
        timeEstimate: z.number().optional(),
      })
      .passthrough(),
    // checked by assertRelayOrderBinds (BACKLOG 47)
    protocol: z.unknown().optional(),
  })
  .passthrough();
export type RelayQuote = z.infer<typeof RelayQuoteResponse>;

/** Relay ids (F31): HyperCore is chain 1337; its perp USDC currency id is the zero 16-byte address. */
export const RELAY_HYPERCORE_CHAIN_ID = 1337;
export const RELAY_HYPERCORE_USDC = '0x00000000000000000000000000000000';

export const relaySettings = {
  url: config.RELAY_API_URL,
  originChainId: config.ELYSIUM_CHAIN_ID,
  usdc: config.USDC_ADDRESS.toLowerCase(),
  allowedTargets: config.RELAY_ALLOWED_TARGETS as string[],
};

export const relayDeps = { fetch: (input: string, init?: RequestInit) => fetch(input, init) };

/** EXACT_INPUT quote: `amountMicros` of Elysium USDC from `user` to the HyperCore perp balance of `recipient`. */
export async function quoteToHyperCore(p: {
  user: string;
  recipient: string;
  amountMicros: bigint;
}): Promise<RelayQuote> {
  let res: Response;
  try {
    res = await relayDeps.fetch(`${relaySettings.url}/quote`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        user: p.user,
        recipient: p.recipient,
        refundTo: p.user,
        originChainId: relaySettings.originChainId,
        destinationChainId: RELAY_HYPERCORE_CHAIN_ID,
        originCurrency: relaySettings.usdc,
        destinationCurrency: RELAY_HYPERCORE_USDC,
        amount: p.amountMicros.toString(),
        tradeType: 'EXACT_INPUT',
      }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new AppError('UPSTREAM_UNAVAILABLE', 'Relay is unreachable');
  }
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new AppError('UPSTREAM_UNAVAILABLE', `Relay quote failed (${res.status})`);
  const parsed = RelayQuoteResponse.safeParse(body);
  if (!parsed.success) throw new AppError('UPSTREAM_UNAVAILABLE', 'Relay quote has an unexpected shape');
  return parsed.data;
}

/** Most the bridge may lose to fees (bps of the amount) before the refill is refused (F31: about 0.36% to an existing account). */
export const MAX_REFILL_FEE_BPS = 300n;

/**
 * R14 (the base project's quote check): the reserve bridge signs what a live quote returns, so a wrong or hostile Relay
 * response must not get through: exact input amount, recipient = the rewards account, only `approve` on USDC to an
 * allowed spender up to the amount and calls to allowed Relay contracts, no native value, our chain only, and an
 * output no worse than MAX_REFILL_FEE_BPS below the input.
 */
export function assertRefillQuoteIsSafe(
  q: RelayQuote,
  amountMicros: bigint,
  recipient: string,
  user: string,
): void {
  const refuse = (why: string): never => {
    logger.error({ why }, 'relay refill quote refused');
    throw new AppError('UPSTREAM_UNAVAILABLE', `Relay quote refused: ${why}`);
  };
  if (BigInt(q.details.currencyIn.amount) !== amountMicros) refuse('input amount differs');
  if (!q.details.recipient || q.details.recipient.toLowerCase() !== recipient.toLowerCase())
    refuse('recipient is not the rewards account');
  // currencyOut is HyperCore perp USDC with 8 decimals (F31)
  const outMicros = BigInt(q.details.currencyOut.amount) / 100n;
  if (outMicros * 10_000n < amountMicros * (10_000n - MAX_REFILL_FEE_BPS)) refuse('output too low');
  const allowed = relaySettings.allowedTargets;
  for (const step of q.steps) {
    for (const { data: tx } of step.items) {
      const to = tx.to.toLowerCase();
      if (tx.chainId !== relaySettings.originChainId) refuse('wrong chain');
      if (BigInt(tx.value || '0') !== 0n) refuse('sends native value');
      if (to === relaySettings.usdc) {
        const call = decodeApprove(tx.data);
        if (!call) refuse('USDC call other than approve');
        else if (!allowed.includes(call.spender)) refuse('approve for an unknown spender');
        else if (call.amount > amountMicros) refuse('approve above the amount');
      } else if (!allowed.includes(to)) refuse('call to an unknown contract');
    }
  }
  // BACKLOG 47: the deposit call and the order it commits to, not only the echoed details.recipient
  assertRelayOrderBinds(
    q,
    q.steps.flatMap((s) => s.items.map((i) => i.data)),
    {
      user,
      recipient,
      amountMicros,
      originChain: RELAY_CHAIN_NAMES.elysium,
      destinationChain: RELAY_CHAIN_NAMES.hypercore,
      originCurrency: relaySettings.usdc,
      destinationCurrency: RELAY_HYPERCORE_USDC,
      outScale: 100n,
      maxFeeBps: MAX_REFILL_FEE_BPS,
      allowedTargets: allowed,
    },
    refuse,
  );
}

function decodeApprove(data: string): { spender: string; amount: bigint } | null {
  try {
    const d = decodeFunctionData({ abi: erc20Abi, data: data as Hex });
    if (d.functionName !== 'approve') return null;
    const [spender, amount] = d.args as readonly [string, bigint];
    return { spender: spender.toLowerCase(), amount };
  } catch {
    return null;
  }
}

/** The transactions of a checked quote, in order. */
export function quoteTxs(q: RelayQuote): Array<{ to: Hex; data: Hex; value: bigint }> {
  return q.steps.flatMap((s) =>
    s.items.map((i) => ({
      to: i.data.to as Hex,
      data: i.data.data as Hex,
      value: BigInt(i.data.value || '0'),
    })),
  );
}

// ---------------------------------------------------------------- izipay invoices (BACKLOG 111)

/**
 * Where an izipay invoice is paid (chain-facts F37; the networks the base project uses): card issue on BSC USDT
 * (18 decimals), top-up on Tron USDT (6 decimals). The invoice is paid by Relay from Elysium USDC, never from the
 * izipay account balance.
 */
export const INVOICE_DEST = {
  bsc: {
    chainId: 56,
    relayChain: RELAY_CHAIN_NAMES.bsc,
    currency: '0x55d398326f99059ff775485246999027b3197955',
    decimals: 18,
  },
  tron: {
    chainId: 728126428,
    relayChain: RELAY_CHAIN_NAMES.tron,
    currency: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t',
    decimals: 6,
  },
} as const;
export type InvoiceNetwork = keyof typeof INVOICE_DEST;

/** Destination units of a decimal invoice amount ("10.5" USDT on Tron -> 10500000). Refuses more decimals than the token has. */
export function invoiceUnits(payAmount: string, network: InvoiceNetwork): bigint {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(payAmount);
  if (!m) throw new AppError('UPSTREAM_UNAVAILABLE', 'invoice amount is not a decimal');
  const d = INVOICE_DEST[network].decimals;
  const frac = m[2] ?? '';
  if (frac.length > d) throw new AppError('UPSTREAM_UNAVAILABLE', 'invoice amount has too many decimals');
  return BigInt(m[1] as string) * 10n ** BigInt(d) + BigInt(frac.padEnd(d, '0') || '0');
}

/** EXACT_OUTPUT quote: exactly `outUnits` of the invoice token to `recipient` (the izipay payAddress), paid from `user`. */
export async function quoteInvoicePay(p: {
  user: string;
  recipient: string;
  network: InvoiceNetwork;
  outUnits: bigint;
}): Promise<RelayQuote> {
  const dest = INVOICE_DEST[p.network];
  let res: Response;
  try {
    res = await relayDeps.fetch(`${relaySettings.url}/quote`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        user: p.user,
        recipient: p.recipient,
        refundTo: p.user,
        originChainId: relaySettings.originChainId,
        destinationChainId: dest.chainId,
        originCurrency: relaySettings.usdc,
        destinationCurrency: dest.currency,
        amount: p.outUnits.toString(),
        tradeType: 'EXACT_OUTPUT',
      }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new AppError('UPSTREAM_UNAVAILABLE', 'Relay is unreachable');
  }
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new AppError('UPSTREAM_UNAVAILABLE', `Relay quote failed (${res.status})`);
  const parsed = RelayQuoteResponse.safeParse(body);
  if (!parsed.success) throw new AppError('UPSTREAM_UNAVAILABLE', 'Relay quote has an unexpected shape');
  return parsed.data;
}

export class InvoiceQuoteRefused extends Error {
  constructor(public readonly why: string) {
    super(`Relay invoice quote refused: ${why}`);
    this.name = 'InvoiceQuoteRefused';
  }
}

/**
 * BACKLOG 111 rule 2 (fail closed): the payer signs what a live quote returns, so it must pay exactly the invoice:
 * recipient = the invoice payAddress (exact, Tron base58 is case-sensitive), output token and chain = the invoice
 * network, output >= the invoice amount, input <= `maxInMicros` (the escrow-released amount for a top-up), only
 * approve on USDC to an allowed spender up to the input, one deposit to the allowed depository bound to this order.
 * Returns the input the payer spends. A short quote throws `InvoiceQuoteRefused`.
 */
export function assertInvoiceQuoteIsSafe(
  q: RelayQuote,
  e: { user: string; recipient: string; network: InvoiceNetwork; outUnits: bigint; maxInMicros: bigint },
): bigint {
  const refuse = (why: string): never => {
    logger.error({ why }, 'relay invoice quote refused');
    throw new InvoiceQuoteRefused(why);
  };
  const dest = INVOICE_DEST[e.network];
  const amountIn = BigInt(q.details.currencyIn.amount);
  if (amountIn <= 0n) refuse('no input');
  if (amountIn > e.maxInMicros) refuse('quote short: input above the budget');
  if (BigInt(q.details.currencyOut.amount) < e.outUnits) refuse('quote short: output below the invoice');
  if (q.details.recipient !== e.recipient) refuse('recipient is not the invoice address');
  const allowed = relaySettings.allowedTargets;
  for (const step of q.steps) {
    for (const { data: tx } of step.items) {
      const to = tx.to.toLowerCase();
      if (tx.chainId !== relaySettings.originChainId) refuse('wrong chain');
      if (BigInt(tx.value || '0') !== 0n) refuse('sends native value');
      if (to === relaySettings.usdc) {
        const call = decodeApprove(tx.data);
        if (!call) refuse('USDC call other than approve');
        else if (!allowed.includes(call.spender)) refuse('approve for an unknown spender');
        else if (call.amount > amountIn) refuse('approve above the input');
      } else if (!allowed.includes(to)) refuse('call to an unknown contract');
    }
  }
  assertRelayOrderBinds(
    q,
    q.steps.flatMap((s) => s.items.map((i) => i.data)),
    {
      user: e.user,
      recipient: e.recipient,
      amountMicros: amountIn,
      originChain: RELAY_CHAIN_NAMES.elysium,
      destinationChain: dest.relayChain,
      originCurrency: relaySettings.usdc,
      destinationCurrency: dest.currency,
      outScale: 1n,
      maxFeeBps: 0n,
      allowedTargets: allowed,
      minOutUnits: e.outUnits,
    },
    refuse,
  );
  return amountIn;
}

/** The Relay request id of a quote (every step carries the same one), or null. */
export function quoteRequestId(q: RelayQuote): string | null {
  const ids = new Set(q.steps.map((s) => s.requestId).filter((x): x is string => typeof x === 'string'));
  if (ids.size !== 1) return null;
  const [id] = [...ids];
  return id && /^0x[0-9a-fA-F]{64}$/.test(id) ? id : null;
}

export type RelayRequestState = 'waiting' | 'pending' | 'success' | 'refund' | 'failure' | 'unknown';

/**
 * GET /intents/status/v3?requestId=: the outgoing transaction hashes Relay names for this request (for a refund, the
 * refund transactions), lowercased. Any read failure is an empty list (nothing is matched to Relay).
 */
export async function relayRequestTxHashes(requestId: string): Promise<string[]> {
  try {
    const res = await relayDeps.fetch(
      `${relaySettings.url}/intents/status/v3?requestId=${encodeURIComponent(requestId)}`,
      { method: 'GET', signal: AbortSignal.timeout(10_000) },
    );
    if (!res.ok) return [];
    const tx = ((await res.json()) as { txHashes?: unknown })?.txHashes;
    if (!Array.isArray(tx)) return [];
    return tx
      .filter((h): h is string => typeof h === 'string' && /^0x[0-9a-fA-F]{64}$/.test(h))
      .map((h) => h.toLowerCase());
  } catch {
    return [];
  }
}

/** GET /intents/status/v3?requestId= (public). Any read failure is 'unknown' (the caller keeps polling or stops). */
export async function relayRequestStatus(requestId: string): Promise<RelayRequestState> {
  try {
    const res = await relayDeps.fetch(
      `${relaySettings.url}/intents/status/v3?requestId=${encodeURIComponent(requestId)}`,
      { method: 'GET', signal: AbortSignal.timeout(10_000) },
    );
    if (!res.ok) return 'unknown';
    const status = String(((await res.json()) as { status?: unknown })?.status ?? '').toLowerCase();
    if (status === 'success') return 'success';
    if (status === 'refund' || status === 'refunded') return 'refund';
    if (status === 'failure' || status === 'failed') return 'failure';
    if (status === 'waiting') return 'waiting';
    if (status === 'pending' || status === 'submitted' || status === 'delayed') return 'pending';
    return 'unknown';
  } catch {
    return 'unknown';
  }
}
