import { getAddress } from 'viem';
import { AppError } from '../../lib/errors';
import { getRedis } from '../../lib/redis';
import { topupInvoiceNetwork } from '../cards/adapter';
import { cardSettings, izipaySandbox } from '../cards/settings';
import { INVOICE_DEST, type InvoiceNetwork, quoteInvoicePay } from '../relay/client';
import { payDeps } from './invoicePay';

/**
 * BACKLOG 111 rule 3: the reload quote is card amount + izipay fee + the Relay fee from a live quote, and the filler
 * executes exactly that plan. The escrow holds `amount`; izipay is asked to top up `topupMicros` = amount less the Relay
 * fee line (whole cents), so the Relay input that pays the invoice fits inside the escrow-released `amount`.
 */
export type ReloadPlan = { amountMicros: bigint; topupMicros: bigint; relayFeeMicros: bigint };
export type IssuePlan = { issueFeeMicros: bigint; relayFeeMicros: bigint; totalMicros: bigint };

const CENT = 10_000n;
const ceilCents = (v: bigint) => (v <= 0n ? 0n : ((v + CENT - 1n) / CENT) * CENT);
const floorCents = (v: bigint) => (v <= 0n ? 0n : (v / CENT) * CENT);

/** Quote-only recipients (no funds move): a valid address on each invoice chain (chain-facts F37). */
const PROBE_RECIPIENT: Record<InvoiceNetwork, string> = {
  bsc: '0x000000000000000000000000000000000000dEaD',
  tron: 'TKzxdSv2FZKQrEqkKVgp5DcwEXBEKMg2Ax',
};
const PROBE_USER = '0x000000000000000000000000000000000000dEaD';

export const planDeps = { quote: quoteInvoicePay };

/**
 * Live Relay fee (micros of USDC in above the output) to deliver `outMicros` USD of USDT on `network`, quoted for
 * `user` (issue fee design 4: a direct payment quotes with the paying account; with none, the settlement payer or a
 * probe address).
 */
async function liveRelayFee(
  network: InvoiceNetwork,
  outMicros: bigint,
  user: string | null = null,
): Promise<bigint> {
  const outUnits = outMicros * 10n ** BigInt(INVOICE_DEST[network].decimals - 6);
  let amountIn: bigint;
  try {
    const q = await planDeps.quote({
      user: user ? getAddress(user) : (payDeps.payerAddress() ?? getAddress(PROBE_USER)),
      recipient: PROBE_RECIPIENT[network],
      network,
      outUnits,
    });
    if (BigInt(q.details.currencyOut.amount) < outUnits) throw new Error('short');
    amountIn = BigInt(q.details.currencyIn.amount);
  } catch {
    throw new AppError(
      'UPSTREAM_UNAVAILABLE',
      'Card payments are unavailable right now. Please try again later.',
      503,
    );
  }
  return amountIn > outMicros ? amountIn - outMicros : 0n;
}

const noRelay = () => cardSettings.mode === 'mock' || izipaySandbox();

/** The reload plan for an escrow amount (mock and sandbox: no Relay leg). */
export async function reloadPlan(amountMicros: bigint): Promise<ReloadPlan> {
  if (noRelay()) return { amountMicros, topupMicros: amountMicros, relayFeeMicros: 0n };
  const fee = await liveRelayFee(topupInvoiceNetwork(), amountMicros);
  const relayFeeMicros = ceilCents(fee) + cardSettings.relayHeadroomMicros;
  return { amountMicros, topupMicros: floorCents(amountMicros - relayFeeMicros), relayFeeMicros };
}

/** Card issue price: izipay's issue fee plus the live Relay fee to pay its BSC invoice (quoted for `user`). */
export async function issuePlan(user: string | null = null): Promise<IssuePlan> {
  const issueFeeMicros = cardSettings.issueFeeMicros;
  const relayFeeMicros = noRelay() ? 0n : ceilCents(await liveRelayFee('bsc', issueFeeMicros, user));
  return { issueFeeMicros, relayFeeMicros, totalMicros: issueFeeMicros + relayFeeMicros };
}

/**
 * Issue fee design 4: the Relay fee line of a direct top-up of `amountMicros` (USD izipay invoices), quoted live with
 * the paying account as `user`, rounded up to the cent. Zero in mock and sandbox.
 */
export async function topupRelayFee(user: string, amountMicros: bigint): Promise<bigint> {
  if (noRelay()) return 0n;
  return ceilCents(await liveRelayFee(topupInvoiceNetwork(), amountMicros, user));
}

const planKey = (account: string, amount: bigint) =>
  `reload:plan:${getAddress(account)}:${amount.toString()}`;
const ser = (p: ReloadPlan) =>
  JSON.stringify({
    a: p.amountMicros.toString(),
    t: p.topupMicros.toString(),
    r: p.relayFeeMicros.toString(),
  });
const de = (raw: string): ReloadPlan => {
  const o = JSON.parse(raw) as { a: string; t: string; r: string };
  return { amountMicros: BigInt(o.a), topupMicros: BigInt(o.t), relayFeeMicros: BigInt(o.r) };
};

/** The quote stores the plan it showed; the order the user opens from that quote is filled with it. */
export async function rememberPlan(account: string, plan: ReloadPlan): Promise<void> {
  await getRedis().set(planKey(account, plan.amountMicros), ser(plan), 'EX', 3600);
}

/**
 * The plan for an order: once chosen it is pinned to the order (a resumed fill uses the same top-up); first the plan
 * its quote showed, else (an auto-reload with no quote) a fresh live plan.
 */
export async function planForOrder(
  orderId: bigint,
  account: string,
  amountMicros: bigint,
): Promise<ReloadPlan> {
  if (noRelay()) return { amountMicros, topupMicros: amountMicros, relayFeeMicros: 0n };
  const redis = getRedis();
  const pinned = await redis.get(`reload:plan:order:${orderId}`);
  if (pinned) {
    const p = de(pinned);
    if (p.amountMicros === amountMicros) return p;
  }
  const shown = await redis.get(planKey(account, amountMicros));
  const fromQuote = shown ? de(shown) : null;
  const plan = fromQuote?.amountMicros === amountMicros ? fromQuote : await reloadPlan(amountMicros);
  await redis.set(`reload:plan:order:${orderId}`, ser(plan), 'EX', 7 * 86_400);
  return plan;
}
