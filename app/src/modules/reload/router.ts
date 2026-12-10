import { desc, eq } from 'drizzle-orm';
import type { Address, Hex } from 'viem';
import { z } from 'zod';
import { accountLimitKey, authedProcedure, limit, t } from '../../api/trpc';
import { db } from '../../db/client';
import { reloadOrders } from '../../db/schema';
import { contractAddresses } from '../../lib/contracts';
import { AppError } from '../../lib/errors';
import { publicClient } from '../../lib/viem';
import { reloadEscrowAbi } from '../../shared/abi';
import { opToJson } from '../accounts/userop';
import { buildReload } from './build';
import { escrow, ORDER_STATUS } from './escrow';
import { quoteReload } from './quote';

export type ChainOrder = { account: Address; status: number; amount: bigint; fee: bigint; deadline: bigint };
/** reload.status reads the escrow when the index lags (R9 of todo 10 / KEEP-6). */
export const reloadDeps = {
  async readOrder(id: bigint): Promise<ChainOrder | null> {
    const escrowAddress = contractAddresses().escrow;
    if (!escrowAddress) return null;
    const o = await publicClient.readContract({
      address: escrowAddress,
      abi: reloadEscrowAbi,
      functionName: 'orders',
      args: [id],
    });
    return o as ChainOrder;
  },
  /** The orderRef of an escrow order, from its Opened log (cached by the escrow). null: not readable now. */
  async refOf(id: bigint): Promise<Hex | null> {
    return (await escrow()?.orderRef(id)) ?? null;
  },
};

/** How many of the account's newest indexed orders an orderRef is matched against (BACKLOG 71.2). */
export const REF_SCAN = 20;
const decimalId = z.string().regex(/^\d{1,30}$/);
const refHex = z.string().regex(/^0x[0-9a-fA-F]{64}$/);
/**
 * BACKLOG 71.2: the site only learns the orderRef reload.build returns (the escrow id is assigned on chain), so
 * reload.status and reload.refund accept either: `orderRef`, a decimal `orderId`/`id`, or an orderRef sent as
 * `orderId` (what the site sent before). The ref is matched against the caller's own newest indexed orders only,
 * so another account's ref never resolves.
 */
export const orderKeyInput = z
  .object({
    orderId: z.union([decimalId, refHex]).optional(),
    id: decimalId.optional(),
    orderRef: refHex.optional(),
  })
  .refine((v) => (v.orderRef ?? v.orderId ?? v.id) !== undefined);
export type OrderKey = z.infer<typeof orderKeyInput>;

/** The decimal id or the ref the caller named. */
export function orderKeyOf(v: OrderKey): { id: bigint } | { ref: Hex } {
  const raw = (v.orderRef ?? v.orderId ?? v.id) as string;
  return raw.startsWith('0x') ? { ref: raw.toLowerCase() as Hex } : { id: BigInt(raw) };
}

/** The escrow id of the caller's order with this orderRef, or null while the indexer has not seen it. */
export async function orderIdForRef(accountId: string, ref: Hex): Promise<bigint | null> {
  const rows = await db
    .select({ id: reloadOrders.id })
    .from(reloadOrders)
    .where(eq(reloadOrders.accountId, accountId))
    .orderBy(desc(reloadOrders.id))
    .limit(REF_SCAN);
  for (const r of rows) {
    let got: Hex | null;
    try {
      got = await reloadDeps.refOf(r.id);
    } catch {
      throw new AppError('UPSTREAM_UNAVAILABLE', 'The network is not responding. Please try again shortly.');
    }
    if (got?.toLowerCase() === ref) return r.id;
  }
  return null;
}

const micros = z.string().regex(/^\d{1,15}$/);
export const DIRECT_TOPUP_NOTICE = 'Top-ups are paid directly from your account.';
/** reload.build is off for manual use (issue fee step 10); a test may turn it back on to reach buildReload. */
export const reloadRouteSettings = { manualEscrow: (): boolean => false };
export const reloadBuildLimit = limit('reload.build', 20, 60, accountLimitKey);

const quoteView = (q: Awaited<ReturnType<typeof quoteReload>>) => ({
  amount: q.amountMicros.toString(),
  fee: q.feeMicros.toString(),
  total: q.totalMicros.toString(),
  capLeftAccountDay: q.capLeftAccountDay.toString(),
  capLeftGlobalDay: q.capLeftGlobalDay.toString(),
  deadlineSec: q.deadlineSec,
  sponsored: q.sponsored,
  // BACKLOG 108: izipay top-up lines (USD micros), matching izipay's fee_pct, fee_usd, network_fee, amount_on_card
  cardFeeBps: q.supplier.feeBps,
  cardFee: q.supplier.feeMicros.toString(),
  networkFee: q.supplier.networkFeeMicros.toString(),
  amountOnCard: q.supplier.onCardMicros.toString(),
  // BACKLOG 111: the izipay top-up and the Relay fee that pays its invoice from Elysium USDC (live quote)
  topup: q.topupMicros.toString(),
  relayFee: q.relayFeeMicros.toString(),
});

export const reloadRouter = t.router({
  quote: authedProcedure
    .input(z.object({ amount: micros }))
    .query(async ({ ctx, input }) =>
      quoteView(await quoteReload(ctx.session.accountId, BigInt(input.amount))),
    ),
  build: authedProcedure
    .use(reloadBuildLimit)
    .input(z.object({ cardId: z.uuid(), amount: micros }))
    .mutation(async ({ ctx, input }) => {
      // issue fee step 10: a manual top-up is paid directly from the account (card.topup), never through the escrow
      if (!reloadRouteSettings.manualEscrow()) throw new AppError('CONFLICT', DIRECT_TOPUP_NOTICE, 409);
      const r = await buildReload(ctx.session.accountId, input.cardId, BigInt(input.amount), false, {
        ipCountry: ctx.ipCountry ?? null,
      });
      // signed and sent with account.submit({ id: prepId, assertion })
      return {
        prepId: r.prepId,
        userOp: opToJson(r.userOp),
        hash: r.hash,
        challenge: r.challenge,
        orderRef: r.orderRef,
        sponsored: r.sponsored,
        // BACKLOG 61: the reason an op is not sponsored, so the site can say "pay the gas in HYPE" and why
        notice: r.notice ?? null,
        quote: quoteView(r.quote),
      };
    }),
  status: authedProcedure.input(orderKeyInput).query(async ({ ctx, input }) => {
    const key = orderKeyOf(input);
    const id = 'id' in key ? key.id : await orderIdForRef(ctx.session.accountId, key.ref);
    // the op is sent but the indexer has not seen the Opened log yet: still pending
    if (id === null) return { id: null, status: 'open', source: 'index' as const };
    const raw = id.toString();
    const [row] = await db.select().from(reloadOrders).where(eq(reloadOrders.id, id));
    // a settled order in the index is final for this account
    if (row && row.accountId === ctx.session.accountId && row.status !== 'open')
      return { id: raw, status: row.status, source: 'index' as const };
    // missing, still open, or the index lags: the escrow's own state answers
    let o: ChainOrder | null;
    try {
      o = await reloadDeps.readOrder(id);
    } catch {
      throw new AppError('UPSTREAM_UNAVAILABLE', 'The network is not responding. Please try again shortly.');
    }
    if (!o || o.status === 0 || o.account.toLowerCase() !== ctx.session.address.toLowerCase())
      throw new AppError('NOT_FOUND', 'Reload not found.');
    return { id: raw, status: ORDER_STATUS[o.status] ?? 'none', source: 'chain' as const };
  }),
});
