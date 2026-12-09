import { decodeFunctionData, type Hex, parseAbi } from 'viem';
import { z } from 'zod';

/**
 * BACKLOG 47 (audit r2-L1): bind a Relay deposit to its recipient before anything is signed.
 *
 * Relay settles the deposit by the `bytes32 id` passed to the depository (`protocol.v2.orderId`, Relay API reference
 * "Get Requests": "the protocol-level deposit identifier passed as bytes32 id to the Relay Depository"). `details.recipient`
 * is only an echo, so it is not trusted alone. No free endpoint states the recipient before the deposit is sent
 * (checked live 2026-12-08, chain-facts F31/F33): GET /intents/status/v3?requestId= returns only
 * `{status: "waiting", quoteCreatedAt}`, GET /requests/v3 needs an API key and only indexes a request once it is
 * deposited, and /requests/v2 is gone (404). So the check decodes the deposit transaction itself and the order it
 * commits to: depositErc20(depositor = the signer, token = origin USDC, amount = exact input, id = orderId), and the
 * order's single input, single output payment (recipient, currency, chain, minimum amount), refund recipients and
 * empty output calls. What remains trusted is that Relay's solver honours the order behind that orderId (SECURITY.md).
 */
const depositoryAbi = parseAbi([
  'function depositErc20(address depositor, address token, uint256 amount, bytes32 id)',
]);

const Amount = z.string().regex(/^\d+$/);
const RelayOrder = z.object({
  orderId: z.string().regex(/^0x[0-9a-fA-F]{64}$/),
  hubType: z.literal('onchain'),
  orderData: z.object({
    inputs: z
      .array(
        z.object({
          payment: z.object({ chainId: z.string(), currency: z.string(), amount: Amount }),
          refunds: z.array(z.object({ chainId: z.string(), recipient: z.string(), currency: z.string() })),
        }),
      )
      .length(1),
    output: z.object({
      chainId: z.string(),
      payments: z
        .array(z.object({ recipient: z.string(), currency: z.string(), minimumAmount: Amount }))
        .length(1),
      calls: z.array(z.unknown()).length(0),
    }),
  }),
  paymentDetails: z.object({
    chainId: z.string(),
    depository: z.string(),
    currency: z.string(),
    amount: Amount,
  }),
});

/** Relay's protocol chain names (verified live 2026-12-08, chain-facts F31/F33). */
export const RELAY_CHAIN_NAMES = {
  elysium: 'elysium',
  hyperevm: 'hyperevm',
  hypercore: 'hyperliquid',
  /** izipay invoice destinations (chain-facts F37) */
  bsc: 'bnb',
  tron: 'tron',
} as const;

export type RelayOrderExpect = {
  /** the address that signs and deposits (refunds may go here) */
  user: string;
  recipient: string;
  amountMicros: bigint;
  originChain: string;
  destinationChain: string;
  originCurrency: string;
  destinationCurrency: string;
  /** destination-currency units per input micro (100 for HyperCore perp USDC, 8 decimals) */
  outScale: bigint;
  maxFeeBps: bigint;
  allowedTargets: string[];
  /**
   * EXACT_OUTPUT (an izipay invoice, BACKLOG 111): the order must commit to at least this many destination units; the
   * input cap is checked by the caller, so the fee-bps bound does not apply.
   */
  minOutUnits?: bigint;
};

type Tx = { to: string; data: string };

/**
 * Throws through `refuse` unless the quote's deposit call and its committed order pay exactly `recipient` the
 * expected output for exactly `amountMicros` from `user`.
 */
export function assertRelayOrderBinds(
  q: { protocol?: unknown },
  txs: Tx[],
  e: RelayOrderExpect,
  refuse: (why: string) => never,
): void {
  // hex addresses compare case-insensitively; a Tron base58 address is case-sensitive and must match exactly
  const eq = (a: string, b: string) =>
    a.startsWith('0x') && b.startsWith('0x') ? a.toLowerCase() === b.toLowerCase() : a === b;
  const parsed = RelayOrder.safeParse((q.protocol as { v2?: unknown } | undefined)?.v2);
  if (!parsed.success) refuse('order missing or not a single plain payment');
  const o = parsed.data;
  const pd = o.paymentDetails;
  if (
    pd.chainId !== e.originChain ||
    !eq(pd.currency, e.originCurrency) ||
    BigInt(pd.amount) !== e.amountMicros
  )
    refuse('order payment details differ');
  if (!e.allowedTargets.includes(pd.depository.toLowerCase())) refuse('order depository unknown');

  // every call that is not the USDC approve must be this one deposit (no second deposit, no other depository call)
  const deposits = txs.filter((t) => !eq(t.to, e.originCurrency));
  if (deposits.length !== 1) refuse('not exactly one deposit call');
  const dep = deposits[0] as Tx;
  if (!eq(dep.to, pd.depository)) refuse('deposit to another depository');
  let args: readonly [string, string, bigint, string];
  try {
    args = decodeFunctionData({ abi: depositoryAbi, data: dep.data as Hex }).args as typeof args;
  } catch {
    refuse('deposit call does not decode');
  }
  const [depositor, token, amount, id] = args;
  if (!eq(depositor, e.user)) refuse('deposit depositor is not the signer');
  if (!eq(token, e.originCurrency)) refuse('deposit token differs');
  if (amount !== e.amountMicros) refuse('deposit amount differs');
  if (!eq(id, o.orderId)) refuse('deposit id is not the order');

  const input = o.orderData.inputs[0] as (typeof o.orderData.inputs)[number];
  if (
    input.payment.chainId !== e.originChain ||
    !eq(input.payment.currency, e.originCurrency) ||
    BigInt(input.payment.amount) !== e.amountMicros
  )
    refuse('order input differs');
  for (const r of input.refunds)
    if (!eq(r.recipient, e.user) && !eq(r.recipient, e.recipient)) refuse('order refunds to a third party');

  const out = o.orderData.output;
  const pay = out.payments[0] as (typeof out.payments)[number];
  if (out.chainId !== e.destinationChain) refuse('order output chain differs');
  if (!eq(pay.recipient, e.recipient)) refuse('order recipient differs');
  if (!eq(pay.currency, e.destinationCurrency)) refuse('order output currency differs');
  if (e.minOutUnits !== undefined) {
    if (BigInt(pay.minimumAmount) < e.minOutUnits) refuse('order minimum output below the invoice');
  } else if ((BigInt(pay.minimumAmount) / e.outScale) * 10_000n < e.amountMicros * (10_000n - e.maxFeeBps))
    refuse('order minimum output too low');
}
