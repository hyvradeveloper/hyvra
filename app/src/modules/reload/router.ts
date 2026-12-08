import { eq } from 'drizzle-orm';
import type { Address } from 'viem';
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
import { ORDER_STATUS } from './escrow';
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
};

const micros = z.string().regex(/^\d{1,15}$/);
export const reloadBuildLimit = limit('reload.build', 20, 60, accountLimitKey);

const quoteView = (q: Awaited<ReturnType<typeof quoteReload>>) => ({
  amount: q.amountMicros.toString(),
  fee: q.feeMicros.toString(),
  total: q.totalMicros.toString(),
  capLeftAccountDay: q.capLeftAccountDay.toString(),
  capLeftGlobalDay: q.capLeftGlobalDay.toString(),
  deadlineSec: q.deadlineSec,
  sponsored: q.sponsored,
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
  status: authedProcedure
    .input(
      z
        .object({
          orderId: z
            .string()
            .regex(/^\d{1,30}$/)
            .optional(),
          id: z
            .string()
            .regex(/^\d{1,30}$/)
            .optional(),
        })
        .refine((v) => (v.orderId ?? v.id) !== undefined),
    )
    .query(async ({ ctx, input }) => {
      const raw = (input.orderId ?? input.id) as string;
      const id = BigInt(raw);
      const [row] = await db.select().from(reloadOrders).where(eq(reloadOrders.id, id));
      // a settled order in the index is final for this account
      if (row && row.accountId === ctx.session.accountId && row.status !== 'open')
        return { id: raw, status: row.status, source: 'index' as const };
      // missing, still open, or the index lags: the escrow's own state answers
      let o: ChainOrder | null;
      try {
        o = await reloadDeps.readOrder(id);
      } catch {
        throw new AppError(
          'UPSTREAM_UNAVAILABLE',
          'The network is not responding. Please try again shortly.',
        );
      }
      if (!o || o.status === 0 || o.account.toLowerCase() !== ctx.session.address.toLowerCase())
        throw new AppError('NOT_FOUND', 'Reload not found.');
      return { id: raw, status: ORDER_STATUS[o.status] ?? 'none', source: 'chain' as const };
    }),
});
