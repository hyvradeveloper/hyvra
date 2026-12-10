import { and, eq } from 'drizzle-orm';
import type { Address } from 'viem';
import { accounts, cardPayments, cardPayOps, cards } from '../../db/schema';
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

// ---------------------------------------------------------------- a Relay EXACT_OUTPUT invoice quote (live shape)

import { encodeFunctionData, erc20Abi, parseAbi } from 'viem';
import { INVOICE_DEST, type InvoiceNetwork, type RelayQuote, relaySettings } from '../relay/client';

export const FAKE_DEPOSITORY = '0x4cd00e387622c35bddb9b4c962c136462338bc31';
/**
 * Fake chain read for cardPayDeps.inboundUsdc: one Relay refund log (from the depository, the full deposit back) for
 * every landed card pay build of the account `to`, each with its own tx hash, plus any `extra` transfers into `to`.
 */
export function fakeRelayRefunds(
  db: Db,
  extra: () => { from: Address; value: bigint; txHash?: Hex }[] = () => [],
) {
  return async (_depositTx: Hex, to: Address) => {
    const ops = await db
      .select({ id: cardPayOps.id, amountIn: cardPayOps.amountIn })
      .from(cardPayOps)
      .innerJoin(cardPayments, eq(cardPayments.id, cardPayOps.paymentId))
      .innerJoin(accounts, eq(accounts.id, cardPayments.accountId))
      .where(and(eq(accounts.address, to.toLowerCase() as Address), eq(cardPayOps.result, 'landed')));
    const refunds = ops.map((o) => ({
      from: FAKE_DEPOSITORY as Address,
      to,
      value: BigInt(o.amountIn),
      txHash: `0x${o.id.replaceAll('-', '').padEnd(64, 'f')}` as Hex,
      logIndex: 0,
      blockNumber: 101n,
    }));
    const others = extra().map((x, i) => ({
      from: x.from,
      to,
      value: x.value,
      txHash: x.txHash ?? (`0x${(i + 1).toString(16).padStart(64, '9')}` as Hex),
      logIndex: 1,
      blockNumber: 101n,
    }));
    return { depositBlock: 100n, transfers: [...refunds, ...others] };
  };
}

export const FAKE_REQUEST_ID = `0x${'cd'.repeat(32)}`;

/**
 * Relay's answer to an invoice quote (same shape as reload/invoicePay.test.ts): approve then depositErc20 on the
 * depository, `user` as depositor and refund target. Options bend one field for the refusal tests.
 */
export function invoiceRelayQuote(p: {
  user: string;
  network: InvoiceNetwork;
  recipient: string;
  outUnits: bigint;
  amountIn: bigint;
  requestId?: string;
  depositor?: string;
  secondDeposit?: boolean;
}): RelayQuote {
  const dest = INVOICE_DEST[p.network];
  const usdc = relaySettings.usdc;
  const orderId = `0x${'ab'.repeat(32)}` as Hex;
  const requestId = p.requestId ?? FAKE_REQUEST_ID;
  const approve = encodeFunctionData({
    abi: erc20Abi,
    functionName: 'approve',
    args: [FAKE_DEPOSITORY as Hex, p.amountIn],
  });
  const deposit = encodeFunctionData({
    abi: parseAbi(['function depositErc20(address depositor, address token, uint256 amount, bytes32 id)']),
    functionName: 'depositErc20',
    args: [(p.depositor ?? p.user) as Hex, usdc as Hex, p.amountIn, orderId],
  });
  const item = (to: string, data: string) => ({ data: { to, data, value: '0', chainId: 99901 } });
  const depositItems = p.secondDeposit
    ? [item(FAKE_DEPOSITORY, deposit), item(FAKE_DEPOSITORY, deposit)]
    : [item(FAKE_DEPOSITORY, deposit)];
  return {
    steps: [
      { id: 'approve', kind: 'transaction', requestId, items: [item(usdc, approve)] },
      { id: 'deposit', kind: 'transaction', requestId, items: depositItems },
    ],
    fees: {},
    details: {
      recipient: p.recipient,
      currencyIn: { amount: p.amountIn.toString() },
      currencyOut: { amount: p.outUnits.toString() },
    },
    protocol: {
      v2: {
        orderId,
        hubType: 'onchain',
        orderData: {
          inputs: [
            {
              payment: { chainId: 'elysium', currency: usdc, amount: p.amountIn.toString() },
              refunds: [
                { chainId: 'elysium', recipient: p.user, currency: usdc },
                { chainId: dest.relayChain, recipient: p.recipient, currency: dest.currency },
              ],
            },
          ],
          output: {
            chainId: dest.relayChain,
            payments: [
              { recipient: p.recipient, currency: dest.currency, minimumAmount: p.outUnits.toString() },
            ],
            calls: [],
          },
        },
        paymentDetails: {
          chainId: 'elysium',
          depository: FAKE_DEPOSITORY,
          currency: usdc,
          amount: p.amountIn.toString(),
        },
      },
    },
  } as RelayQuote;
}
