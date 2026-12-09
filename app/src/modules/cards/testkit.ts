import type { Address } from 'viem';
import { accounts, cards } from '../../db/schema';
import type { Db } from '../../db/types';
import { mockControl } from './adapter';
import { cardRefOf, cardSettings, providerScope } from './settings';

/** Test helpers for cards and reloads (not imported by app code). */
export const randomAddress = (): Address =>
  `0x${crypto.randomUUID().replaceAll('-', '')}${crypto.randomUUID().replaceAll('-', '').slice(0, 8)}` as Address;

export async function seedCard(
  db: Db,
  opts: { accountId?: string; address?: Address; status?: string; providerCardId?: string } = {},
) {
  let accountId = opts.accountId;
  const address = (opts.address ?? randomAddress()).toLowerCase() as Address;
  if (!accountId) {
    const [a] = await db.insert(accounts).values({ address }).returning({ id: accounts.id });
    accountId = (a as { id: string }).id;
  }
  const providerCardId =
    opts.providerCardId ?? `mock_${crypto.randomUUID().replaceAll('-', '').slice(0, 24)}`;
  const [card] = await db
    .insert(cards)
    .values({
      accountId,
      provider: providerScope(),
      providerCardId,
      cardRef: cardRefOf(providerCardId),
      status: opts.status ?? 'issued',
      last4: '4242',
    })
    .returning();
  return { accountId, address, card: card as typeof cards.$inferSelect };
}

const saved = { ...cardSettings };
export function resetCardSettings(): void {
  Object.assign(cardSettings, saved);
  mockControl.reset();
}

// ---------------------------------------------------------------- a fake ReloadEscrow with the contract's rules

import type { Hex } from 'viem';
import { getRedis } from '../../lib/redis';
import type { Escrow, EscrowLimits, EscrowOrder } from '../reload/escrow';
import { feeOf } from '../reload/quote';

/** The fake escrow's settlement address (the invoice payer in tests). */
export const FAKE_SETTLEMENT = '0x5e771e0000000000000000000000000000005e77' as const;

export function fakeEscrow() {
  const state = {
    now: 1_800_000_000n,
    timeout: 900n,
    feeBps: 50,
    limits: {
      minReload: 1_000_000n,
      maxPerReload: 250_000_000n,
      maxPerAccountDay: 250_000_000n,
      maxGlobalDay: 5_000_000_000n,
    } as EscrowLimits,
    usedAccount: new Map<string, bigint>(),
    usedGlobal: 0n,
    orders: new Map<bigint, EscrowOrder>(),
    refs: new Map<bigint, Hex>(),
    owners: new Map<string, `0x${string}`>(),
    nextId: 1n,
    fills: [] as bigint[],
    refunds: [] as bigint[],
    /** Throw from the next N fill calls (a crash before the tx is sent). */
    failFill: 0,
  };
  const tx = (status: 'success' | 'reverted' = 'success') => ({
    hash: `0x${'ab'.repeat(32)}` as Hex,
    status,
    gasUsed: 1n,
    effectiveGasPrice: 1n,
  });
  const usdcAddress = '0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65' as const;
  const e: Escrow = {
    address: '0x00000000000000000000000000000000000e5c20',
    quote: async (amount) => {
      const fee = feeOf(amount, state.feeBps);
      return { fee, total: amount + fee };
    },
    feeBps: async () => state.feeBps,
    limits: async () => state.limits,
    usedAccountDay: async (account) => state.usedAccount.get(account.toLowerCase()) ?? 0n,
    usedGlobalDay: async () => state.usedGlobal,
    usdc: async () => usdcAddress,
    settlement: async () => FAKE_SETTLEMENT,
    nextId: async () => state.nextId,
    order: async (id) =>
      state.orders.get(id) ?? {
        account: '0x0000000000000000000000000000000000000000',
        cardRef: `0x${'00'.repeat(32)}`,
        amount: 0n,
        fee: 0n,
        deadline: 0n,
        day: 0,
        status: 0,
      },
    orders: async (ids) => Promise.all(ids.map((id) => e.order(id))),
    orderRef: async (id) => state.refs.get(id) ?? null,
    cardOwner: async (cardRef) => state.owners.get(cardRef) ?? '0x0000000000000000000000000000000000000000',
    chainNow: async () => state.now,
    fill: async (id) => {
      if (state.failFill > 0) {
        state.failFill--;
        throw new Error('crash before fill');
      }
      const o = state.orders.get(id);
      if (o?.status !== 1 || state.now >= o.deadline) return tx('reverted');
      o.status = 2;
      state.fills.push(id);
      return tx();
    },
    refund: async (id) => {
      const o = state.orders.get(id);
      if (o?.status !== 1 || state.now < o.deadline) return tx('reverted');
      o.status = 3;
      state.refunds.push(id);
      return tx();
    },
    bindCard: async (cardRef, account) => {
      state.owners.set(cardRef, account);
      return tx();
    },
  };
  /** Opens an order the way the contract does (no transfer). */
  const open = (account: `0x${string}`, cardRef: Hex, amount: bigint): bigint => {
    const id = state.nextId++;
    state.orders.set(id, {
      account,
      cardRef,
      amount,
      fee: feeOf(amount, state.feeBps),
      deadline: state.now + state.timeout,
      day: Number(state.now / 86_400n),
      status: 1,
    });
    state.refs.set(id, `0x${id.toString(16).padStart(64, '0')}`);
    return id;
  };
  return { e, state, open };
}

/** Deletes this module's Redis keys (never FLUSHDB: other suites may share the server). */
export async function clearCardKeys(): Promise<void> {
  const redis = getRedis();
  for (const pattern of ['cards:*', 'reload:*', 'alert:*']) {
    let cursor = '0';
    do {
      const [next, keys] = await redis.scan(cursor, 'MATCH', pattern, 'COUNT', 500);
      cursor = next;
      if (keys.length > 0) await redis.del(...keys);
    } while (cursor !== '0');
  }
}
