import { decodeFunctionData, erc20Abi, type Hex } from 'viem';
import { z } from 'zod';
import { config } from '../../config';
import { AppError } from '../../lib/errors';
import { logger } from '../../lib/logger';
import { assertRelayOrderBinds, RELAY_CHAIN_NAMES } from '../relay/order';

/**
 * Todo 17 R12: fund from HyperEVM. A Relay quote moves USDC on HyperEVM 999 to USDC on Elysium 99901, to the user's
 * own account (the Kernel account has the same address on both chains, chain-facts F21). The user signs the 999
 * transactions in their own wallet; the server only fetches and checks the quote (port of the base project's
 * assertQuoteIsSafe). Live shape: chain-facts F33 (approve on 999 USDC, then a deposit to the Relay depository).
 */
const Currency = z
  .object({
    currency: z.object({ chainId: z.number().int(), address: z.string() }).passthrough(),
    amount: z.string().regex(/^\d+$/),
  })
  .passthrough();
const Item = z.object({
  data: z
    .object({ to: z.string(), data: z.string(), value: z.string().default('0'), chainId: z.number().int() })
    .passthrough(),
});
export const RelayInQuote = z
  .object({
    steps: z
      .array(z.object({ id: z.string(), kind: z.string(), items: z.array(Item).min(1) }).passthrough())
      .min(1),
    fees: z.record(z.string(), z.object({ amountUsd: z.string().optional() }).passthrough()).default({}),
    details: z
      .object({
        recipient: z.string(),
        currencyIn: Currency,
        currencyOut: Currency,
        timeEstimate: z.number().optional(),
      })
      .passthrough(),
    // checked by assertRelayOrderBinds (BACKLOG 47)
    protocol: z.unknown().optional(),
  })
  .passthrough();
export type RelayInQuote = z.infer<typeof RelayInQuote>;

/** Relay quote validity (safety table): older than this is refused and the user re-quotes. */
export const RELAY_QUOTE_TTL_SEC = 300;
/** Most the bridge may keep before the quote is refused (F33: about 0.33% on 10 USDC). */
export const MAX_RELAY_IN_FEE_BPS = 300n;

export const relayInSettings = {
  url: () => config.RELAY_API_URL,
  originChainId: () => config.HYPEREVM_CHAIN_ID,
  destinationChainId: () => config.ELYSIUM_CHAIN_ID,
  originUsdc: () => config.HYPEREVM_USDC_ADDRESS.toLowerCase(),
  destinationUsdc: () => config.USDC_ADDRESS.toLowerCase(),
  allowedTargets: () => config.RELAY_IN_ALLOWED_TARGETS as string[],
};
export const relayInDeps = {
  fetch: (input: string, init?: RequestInit) => fetch(input, init),
  nowMs: () => Date.now(),
};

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

/**
 * R12: origin chain 999 and destination 99901, USDC on both (the configured addresses), exact input amount,
 * recipient = the user's account, every tx on 999 with no native value, only `approve` on 999 USDC to an allowed
 * spender up to the amount and calls to allowed Relay contracts, output within MAX_RELAY_IN_FEE_BPS, and at most
 * RELAY_QUOTE_TTL_SEC old.
 */
export function assertRelayInQuoteIsSafe(
  q: RelayInQuote,
  expect: { amountMicros: bigint; account: string; quotedAtMs: number; nowMs: number },
): void {
  const refuse = (why: string): never => {
    logger.warn({ why }, 'relay-in quote refused');
    throw new AppError('UPSTREAM_UNAVAILABLE', `Relay quote refused: ${why}`);
  };
  const s = relayInSettings;
  if (expect.nowMs - expect.quotedAtMs > RELAY_QUOTE_TTL_SEC * 1000 || expect.nowMs < expect.quotedAtMs)
    refuse('quote expired');
  const cin = q.details.currencyIn;
  const cout = q.details.currencyOut;
  if (cin.currency.chainId !== s.originChainId()) refuse('origin chain');
  if (cout.currency.chainId !== s.destinationChainId()) refuse('destination chain');
  if (cin.currency.address.toLowerCase() !== s.originUsdc()) refuse('origin currency');
  if (cout.currency.address.toLowerCase() !== s.destinationUsdc()) refuse('destination currency');
  if (BigInt(cin.amount) !== expect.amountMicros) refuse('input amount differs');
  if (q.details.recipient.toLowerCase() !== expect.account.toLowerCase())
    refuse('recipient is not the account');
  if (BigInt(cout.amount) * 10_000n < expect.amountMicros * (10_000n - MAX_RELAY_IN_FEE_BPS))
    refuse('output too low');
  const allowed = s.allowedTargets();
  for (const step of q.steps)
    for (const { data: tx } of step.items) {
      const to = tx.to.toLowerCase();
      if (tx.chainId !== s.originChainId()) refuse('wrong chain');
      if (BigInt(tx.value || '0') !== 0n) refuse('sends native value');
      if (to === s.originUsdc()) {
        const call = decodeApprove(tx.data);
        if (!call) refuse('USDC call other than approve');
        else if (!allowed.includes(call.spender)) refuse('approve for an unknown spender');
        else if (call.amount > expect.amountMicros) refuse('approve above the amount');
      } else if (!allowed.includes(to)) refuse('call to an unknown contract');
    }
  // BACKLOG 47: the deposit call and the order it commits to, not only the echoed details.recipient
  assertRelayOrderBinds(
    q,
    q.steps.flatMap((st) => st.items.map((i) => i.data)),
    {
      user: expect.account,
      recipient: expect.account,
      amountMicros: expect.amountMicros,
      originChain: RELAY_CHAIN_NAMES.hyperevm,
      destinationChain: RELAY_CHAIN_NAMES.elysium,
      originCurrency: s.originUsdc(),
      destinationCurrency: s.destinationUsdc(),
      outScale: 1n,
      maxFeeBps: MAX_RELAY_IN_FEE_BPS,
      allowedTargets: allowed,
    },
    refuse,
  );
}

export type RelayInView = {
  amountIn: string;
  amountOut: string;
  feeUsd: string | null;
  etaSec: number | null;
  quotedAt: string;
  expiresAt: string;
  chainId: number;
  txs: Array<{ to: string; data: string; value: string; chainId: number; label: string }>;
};

/** fund.relayQuote: a checked EXACT_INPUT quote for `amountMicros` HyperEVM USDC to the account on Elysium. */
export async function relayInQuote(account: string, amountMicros: bigint): Promise<RelayInView> {
  if (amountMicros <= 0n) throw new AppError('VALIDATION', 'Enter an amount above zero.');
  const s = relayInSettings;
  const quotedAtMs = relayInDeps.nowMs();
  let res: Response;
  try {
    res = await relayInDeps.fetch(`${s.url()}/quote`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        user: account,
        recipient: account,
        refundTo: account,
        originChainId: s.originChainId(),
        destinationChainId: s.destinationChainId(),
        originCurrency: s.originUsdc(),
        destinationCurrency: s.destinationUsdc(),
        amount: amountMicros.toString(),
        tradeType: 'EXACT_INPUT',
      }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new AppError('UPSTREAM_UNAVAILABLE', 'Relay is unreachable');
  }
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new AppError('UPSTREAM_UNAVAILABLE', `Relay quote failed (${res.status})`);
  const parsed = RelayInQuote.safeParse(body);
  if (!parsed.success) throw new AppError('UPSTREAM_UNAVAILABLE', 'Relay quote has an unexpected shape');
  const q = parsed.data;
  assertRelayInQuoteIsSafe(q, { amountMicros, account, quotedAtMs, nowMs: relayInDeps.nowMs() });
  const fee = Object.values(q.fees).reduce<number | null>((acc, f) => {
    const v = f.amountUsd === undefined ? Number.NaN : Number(f.amountUsd);
    return Number.isFinite(v) ? (acc ?? 0) + v : acc;
  }, null);
  return {
    amountIn: q.details.currencyIn.amount,
    amountOut: q.details.currencyOut.amount,
    // display only (USD from Relay); amounts that move money are the integer strings above
    feeUsd: fee === null ? null : fee.toFixed(6),
    etaSec: q.details.timeEstimate ?? null,
    quotedAt: new Date(quotedAtMs).toISOString(),
    expiresAt: new Date(quotedAtMs + RELAY_QUOTE_TTL_SEC * 1000).toISOString(),
    chainId: s.originChainId(),
    txs: q.steps.flatMap((st) =>
      st.items.map((i) => ({
        to: i.data.to,
        data: i.data.data,
        value: i.data.value,
        chainId: i.data.chainId,
        label: st.id,
      })),
    ),
  };
}
