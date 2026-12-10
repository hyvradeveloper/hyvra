import { eq } from 'drizzle-orm';
import { type Address, getAddress } from 'viem';
import { db } from '../../db/client';
import { accounts } from '../../db/schema';
import { sendAlert } from '../../lib/alerts';
import { AppError } from '../../lib/errors';
import { publicClient } from '../../lib/viem';
import { reloadOpenRefusal } from '../accounts/reloadGate';
import { hypePrice, sponsorAllowed } from '../accounts/sponsor';
import { IZIPAY_MIN_TOPUP_MICROS } from '../cards/adapter';
import { microsToDecimal } from '../cards/domain';
import { supplierFeeOf } from '../cards/fees';
import { cardSettings } from '../cards/settings';
import { requireEscrow, utcDayOf } from './escrow';
import { reloadPlan, rememberPlan } from './plan';

export const DEADLINE_SEC = 900 as const;
export type ReloadQuote = {
  amountMicros: bigint;
  feeMicros: bigint;
  totalMicros: bigint;
  capLeftAccountDay: bigint;
  capLeftGlobalDay: bigint;
  deadlineSec: typeof DEADLINE_SEC;
  sponsored: boolean;
  /**
   * BACKLOG 108: izipay's own top-up lines, taken from `amount` after Hyvra's fee (3% + network fee). The card gets
   * `onCardMicros`; the filler checks izipay's answer against these (quote equals execution).
   */
  supplier: { feeBps: number; feeMicros: bigint; networkFeeMicros: bigint; onCardMicros: bigint };
  /**
   * BACKLOG 111: what izipay is asked to top up (amount less the Relay fee line) and the Relay fee to pay its invoice
   * from Elysium USDC (live quote, rounded up to the cent, plus RELAY_PAY_HEADROOM_MICROS). Zero in mock and sandbox.
   */
  topupMicros: bigint;
  relayFeeMicros: bigint;
};

/** The escrow's fee rule, ceil(amount * bps / 1e4). Only a cross-check: the quote's fee is the contract's own view. */
export const feeOf = (amount: bigint, bps: number): bigint => (amount * BigInt(bps) + 9_999n) / 10_000n;

/** Gas a reload UserOp (approve + open) is budgeted at for the sponsor pre-check. */
const RELOAD_GAS = 400_000n;

export const quoteDeps = {
  gasPrice: (): Promise<bigint> => publicClient.getGasPrice(),
  /**
   * BACKLOG 61: the same answer reload.build gives. The build's sponsor also refuses a reload open while the account
   * has an open order or a refund inside the cooldown (BACKLOG 56, reloadGate.ts); a quote that skipped that gate said
   * "sponsored" for a build that came back unsponsored.
   */
  async sponsored(accountId: string, now: Date): Promise<boolean> {
    try {
      if (await reloadOpenRefusal(accountId, now)) return false;
      const gasPrice = await quoteDeps.gasPrice();
      return (await sponsorAllowed(RELOAD_GAS * gasPrice, hypePrice(now).usdMicros, now, accountId)).ok;
    } catch {
      return false;
    }
  },
};

const usdc = (micros: bigint) => microsToDecimal(micros).replace(/\.?0+$/, '');

export async function accountAddress(accountId: string): Promise<Address> {
  const [row] = await db
    .select({ address: accounts.address })
    .from(accounts)
    .where(eq(accounts.id, accountId));
  if (!row) throw new AppError('NOT_FOUND', 'Account not found.');
  return getAddress(row.address);
}

/**
 * R1: fee, per-reload, per-account-day and global-day caps are read from ReloadEscrow (eth_call), never from config.
 * A quote above any cap is refused with the cap left.
 */
export async function quoteReload(
  accountId: string,
  amountMicros: bigint,
  now = new Date(),
): Promise<ReloadQuote> {
  if (amountMicros <= 0n) throw new AppError('VALIDATION', 'Enter an amount above zero.');
  const e = requireEscrow();
  const address = await accountAddress(accountId);
  const [q, bps, lim, chainNow] = await Promise.all([
    e.quote(amountMicros),
    e.feeBps(),
    e.limits(),
    e.chainNow(),
  ]);
  const day = utcDayOf(chainNow);
  const [usedA, usedG] = await Promise.all([e.usedAccountDay(address, day), e.usedGlobalDay(day)]);
  if (q.fee !== feeOf(amountMicros, bps) || q.total !== amountMicros + q.fee) {
    await sendAlert('reload:fee-mismatch', 'critical', 'escrow fee differs from the fee rule', {
      amount: amountMicros.toString(),
    });
    throw new AppError('UPSTREAM_UNAVAILABLE', 'Reloads are paused. Please try again later.', 503);
  }
  const capLeftAccountDay = lim.maxPerAccountDay > usedA ? lim.maxPerAccountDay - usedA : 0n;
  const capLeftGlobalDay = lim.maxGlobalDay > usedG ? lim.maxGlobalDay - usedG : 0n;
  const caps = {
    capLeftAccountDay: capLeftAccountDay.toString(),
    capLeftGlobalDay: capLeftGlobalDay.toString(),
    maxPerReload: lim.maxPerReload.toString(),
  };
  if (amountMicros < lim.minReload)
    throw new AppError('VALIDATION', `The smallest reload is ${usdc(lim.minReload)} USDC.`, 400, caps);
  if (amountMicros > lim.maxPerReload)
    throw new AppError('VALIDATION', `The most per reload is ${usdc(lim.maxPerReload)} USDC.`, 400, caps);
  if (amountMicros > capLeftAccountDay)
    throw new AppError('VALIDATION', `You can reload ${usdc(capLeftAccountDay)} USDC more today.`, 400, caps);
  if (amountMicros > capLeftGlobalDay)
    throw new AppError(
      'NO_CAPACITY',
      `Reloads are near today's limit: ${usdc(capLeftGlobalDay)} USDC left for everyone.`,
      503,
      caps,
    );
  // rule 3: card amount + izipay fee + Relay fee (live quote); the filler executes this same plan
  const plan = await reloadPlan(amountMicros);
  const { network: _network, ...supplier } = supplierFeeOf(plan.topupMicros);
  // izipay refuses a top-up under $5 (live): the filler would refund it, so the quote says so up front
  if (cardSettings.mode === 'live' && plan.topupMicros < IZIPAY_MIN_TOPUP_MICROS) {
    // F29: with a Relay leg the smallest amount that works is izipay's minimum plus the Relay fee line (to the cent)
    const fee = plan.relayFeeMicros;
    const smallest = ((IZIPAY_MIN_TOPUP_MICROS + fee + 9_999n) / 10_000n) * 10_000n;
    throw new AppError(
      'VALIDATION',
      fee > 0n
        ? `The smallest reload is ${usdc(smallest)} USDC: ${usdc(IZIPAY_MIN_TOPUP_MICROS)} USDC on the card plus the ${usdc(fee)} USDC Relay fee.`
        : `The smallest reload is ${usdc(IZIPAY_MIN_TOPUP_MICROS)} USDC.`,
      400,
      caps,
    );
  }
  if (supplier.onCardMicros <= 0n)
    throw new AppError('VALIDATION', 'This amount does not cover the card top-up fees.', 400, caps);
  await rememberPlan(address, plan);
  return {
    amountMicros,
    supplier,
    topupMicros: plan.topupMicros,
    relayFeeMicros: plan.relayFeeMicros,
    feeMicros: q.fee,
    totalMicros: q.total,
    capLeftAccountDay,
    capLeftGlobalDay,
    deadlineSec: DEADLINE_SEC,
    sponsored: await quoteDeps.sponsored(accountId, now),
  };
}
