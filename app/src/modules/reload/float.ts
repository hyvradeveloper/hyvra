import { decimal, decimalToUnits, record, type StoredInvoice } from '../cards/domain';
import { provider } from '../cards/provider';
import { cardSettings } from '../cards/settings';

/** Crypto invoices (pay_currency other than "balance") need an on-chain payer; not wired, so they refund. */
export class FloatError extends Error {
  constructor(public readonly code: 'FLOAT_PAYER_NOT_CONFIGURED' | 'FLOAT_LOW') {
    super(code);
    this.name = 'FloatError';
  }
}

/**
 * Before any supplier call: can the float pay this order? Mock: the stand-in supplier needs no float. Live: top-ups
 * are paid with pay_currency "balance" (sandbox 2026-12-09), so the float IS the izipay account balance: the order
 * goes ahead only when GET /balance shows at least the order amount. Any read failure refuses (the order refunds).
 */
export async function floatReady(
  amountMicros: bigint,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (cardSettings.mode === 'mock') return { ok: true };
  let usd: string | null;
  try {
    usd = decimal(record(record(await provider.balance()).account_balance).balance_usd);
  } catch {
    return { ok: false, reason: 'FLOAT_UNKNOWN' };
  }
  if (usd === null) return { ok: false, reason: 'FLOAT_UNKNOWN' };
  return decimalToUnits(usd, 6) >= amountMicros ? { ok: true } : { ok: false, reason: 'FLOAT_LOW' };
}

/** Pays a supplier invoice from the float. Live: refused until the runbook's float wallet and payer exist. */
export async function payInvoice(_invoice: StoredInvoice): Promise<'paid'> {
  throw new FloatError('FLOAT_PAYER_NOT_CONFIGURED');
}
