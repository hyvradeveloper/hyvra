import { decimal, decimalToUnits } from './domain';
import { cardSettings } from './settings';

/**
 * izipay top-up fee (BACKLOG 108: the team keeps izipay's 3% + network fee on top of Hyvra's 1.5%). The reload quote
 * shows these lines and the filler checks izipay's own answer against them (quote equals execution).
 *
 * Rule read from the sandbox on 2026-12-09 (amounts 5.10, 5.50, 5.55, 5.555, 8.50, 20, 5 on polygon and trc20):
 *   amount   = the top-up rounded half up to whole cents (izipay answers amount_usd in cents)
 *   fee      = amount * fee_pct, shown rounded half up to cents (5.10 -> 0.15, 5.50 -> 0.17, 5.55 -> 0.17)
 *   on card  = amount - exact fee - network fee, rounded half up to cents (5.50 -> 5.24, 8.50 -> 8.15)
 */
export const NETWORK_FEE_MICROS: Record<string, bigint> = {
  trc20: 2_000_000n,
  bsc: 100_000n,
  polygon: 100_000n,
  eth: 2_000_000n,
};

export type SupplierFee = {
  /** izipay fee_pct as basis points (300 = 3%). */
  feeBps: number;
  feeMicros: bigint;
  networkFeeMicros: bigint;
  network: string;
  /** What lands on the card (izipay amount_on_card). */
  onCardMicros: bigint;
};

const CENT = 10_000n;
/** Rounds micros half up to whole cents; `scale` lets callers pass values with extra precision (micros * scale). */
const halfUpCents = (value: bigint, scale = 1n): bigint => {
  if (value <= 0n) return 0n;
  const unit = CENT * scale;
  return ((value + unit / 2n) / unit) * CENT;
};

export function supplierFeeOf(
  amountMicros: bigint,
  opts: { feeBps?: number; network?: string } = {},
): SupplierFee {
  const feeBps = opts.feeBps ?? cardSettings.topupFeeBps;
  const network = opts.network ?? cardSettings.topupNetwork;
  const networkFeeMicros = NETWORK_FEE_MICROS[network] ?? 0n;
  const amount = halfUpCents(amountMicros);
  // exact fee in micros * 10_000 (no rounding until the end)
  const feeScaled = amount * BigInt(feeBps);
  const onCardScaled = amount * 10_000n - feeScaled - networkFeeMicros * 10_000n;
  return {
    feeBps,
    feeMicros: halfUpCents(feeScaled, 10_000n),
    networkFeeMicros,
    network,
    onCardMicros: halfUpCents(onCardScaled, 10_000n),
  };
}

/** izipay's own top-up answer (fee_pct, fee_usd, network_fee, amount_on_card), or null when a field is missing. */
export function supplierFeeFromResponse(data: Record<string, unknown>): Omit<SupplierFee, 'network'> | null {
  const fees = (data.fees && typeof data.fees === 'object' ? data.fees : data) as Record<string, unknown>;
  const pick = (k: string) => decimal(fees[k] ?? data[k]);
  const pct = pick('fee_pct');
  const fee = pick('fee_usd');
  const net = pick('network_fee');
  const onCard = pick('amount_on_card');
  if (pct === null || fee === null || net === null || onCard === null) return null;
  return {
    feeBps: Number(decimalToUnits(pct, 2)),
    feeMicros: decimalToUnits(fee, 6),
    networkFeeMicros: decimalToUnits(net, 6),
    onCardMicros: decimalToUnits(onCard, 6),
  };
}
