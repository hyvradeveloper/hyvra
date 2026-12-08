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
const Step = z.object({ id: z.string(), kind: z.string(), items: z.array(Item).min(1) }).passthrough();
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
