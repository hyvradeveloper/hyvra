import { desc, eq } from 'drizzle-orm';
import type { Address, Hex } from 'viem';
import { z } from 'zod';
import { accountLimitKey, authedProcedure, freshProcedure, limit, t } from '../../api/trpc';
import { db } from '../../db/client';
import { hlDeliveries } from '../../db/schema';
import { AppError } from '../../lib/errors';
import { opToJson } from '../accounts/userop';
import { buildLink, buildUnlink, type LinkBuilt, linkChallenge, linkState } from './link';

/** BACKLOG 71.3: sponsored and the sponsor notice go to the site, as reload.build and account.claimNumber do. */
const linkView = (r: LinkBuilt) => ({
  prepId: r.prepId,
  userOp: opToJson(r.userOp),
  hash: r.hash,
  challenge: r.challenge,
  sponsored: r.sponsored,
  notice: r.notice ?? null,
});

const addr = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
const sig = z.string().regex(/^0x[0-9a-fA-F]{130}$/);
export const hyperLinkLimit = limit('hyper.link', 20, 60, accountLimitKey);

/** hyper.*: Hyperliquid link (spec 3.7) and the account's last HyperCore deliveries. */
export const hyperRouter = t.router({
  linkChallenge: authedProcedure
    .use(hyperLinkLimit)
    .input(z.object({ hyperAddress: addr }))
    .mutation(async ({ ctx, input }) => {
      const { typedData } = await linkChallenge(ctx.session.accountId, input.hyperAddress as Address);
      return { ...typedData, message: { ...typedData.message, nonce: typedData.message.nonce.toString() } };
    }),
  link: freshProcedure
    .use(hyperLinkLimit)
    // `signature` and `nonce` are accepted for the site's shape (wt-web types.ts); `sig` is the todo's name
    .input(
      z
        .object({
          hyperAddress: addr,
          sig: sig.optional(),
          signature: sig.optional(),
          nonce: z
            .string()
            .regex(/^\d{1,30}$/)
            .optional(),
        })
        .refine((x) => !!(x.sig ?? x.signature), { message: 'sig required' }),
    )
    .mutation(async ({ ctx, input }) => {
      if (input.nonce !== undefined) {
        const { nonce } = await linkChallenge(ctx.session.accountId, input.hyperAddress as Address);
        if (BigInt(input.nonce) !== nonce)
          throw new AppError('CONFLICT', 'The link request is out of date. Sign it again.');
      }
      const r = await buildLink(
        ctx.session.accountId,
        input.hyperAddress as Address,
        (input.sig ?? input.signature) as Hex,
      );
      // signed and sent with account.submit({ id: prepId, assertion })
      return linkView(r);
    }),
  unlink: freshProcedure.use(hyperLinkLimit).mutation(async ({ ctx }) => {
    return linkView(await buildUnlink(ctx.session.accountId));
  }),
  /** Site shape (wt-web HyperLink): { linked, verified, pending: { address, availableAt } | null }. */
  get: authedProcedure.query(async ({ ctx }) => {
    const s = await linkState(ctx.session.accountId);
    return {
      linked: s.address,
      verified: s.verified,
      pending: s.pending ? { address: s.pending, availableAt: s.pendingUntil?.toISOString() ?? '' } : null,
    };
  }),
  state: authedProcedure.query(async ({ ctx }) => {
    const s = await linkState(ctx.session.accountId);
    const deliveries = await db
      .select({
        epoch: hlDeliveries.epoch,
        amountMicros: hlDeliveries.amount,
        status: hlDeliveries.status,
        hlHash: hlDeliveries.hlHash,
      })
      .from(hlDeliveries)
      .where(eq(hlDeliveries.accountId, ctx.session.accountId))
      .orderBy(desc(hlDeliveries.epoch))
      .limit(10);
    return { ...s, pendingUntil: s.pendingUntil?.toISOString() ?? null, deliveries };
  }),
});
