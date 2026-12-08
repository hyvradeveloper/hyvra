import type { StoredInvoice } from '../cards/domain';
import { cardSettings } from '../cards/settings';

/** Live invoices are paid from the operator float; not wired in this build, so live reloads refund (runbook 11). */
export class FloatError extends Error {
  constructor(public readonly code: 'FLOAT_PAYER_NOT_CONFIGURED' | 'FLOAT_LOW') {
    super(code);
    this.name = 'FloatError';
  }
}

/** Before any supplier call: can the float pay this order? Mock: the stand-in supplier needs no float. */
export async function floatReady(
  _amountMicros: bigint,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (cardSettings.mode === 'mock') return { ok: true };
  return { ok: false, reason: 'FLOAT_PAYER_NOT_CONFIGURED' };
}

/** Pays a supplier invoice from the float. Live: refused until the runbook's float wallet and payer exist. */
export async function payInvoice(_invoice: StoredInvoice): Promise<'paid'> {
  throw new FloatError('FLOAT_PAYER_NOT_CONFIGURED');
}
