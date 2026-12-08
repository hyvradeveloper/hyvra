import { z } from 'zod';
import { accountLimitKey, authedProcedure, ipLimitKey, limit, t } from '../../api/trpc';
import { opToJson } from '../accounts/userop';
import { buildClaimNumber } from './numbers';
import { buildPay, lookup, MAX_NOTE } from './pay';

// pay.* and account.claimNumber (todo 17). Built ops are signed and sent with account.submit({ id: prepId, assertion }).

/** R3 (API-1): number enumeration is bounded per account and per IP /64. */
export const lookupAccountLimit = limit('pay.lookup.acct', 20, 60, accountLimitKey);
export const lookupIpLimit = limit('pay.lookup.ip', 60, 60, ipLimitKey);
export const payBuildLimit = limit('pay.build', 20, 60, accountLimitKey);
export const claimLimit = limit('account.claimNumber', 10, 60, accountLimitKey);

const numberInput = z.string().min(8).max(20);
const micros = z.string().regex(/^\d{1,15}$/);

const built = (r: {
  prepId: string;
  userOp: Parameters<typeof opToJson>[0];
  hash: string;
  challenge: string;
  sponsored: boolean;
  notice?: { message: string };
}) => ({
  prepId: r.prepId,
  id: r.prepId,
  userOp: opToJson(r.userOp),
  hash: r.hash,
  challenge: r.challenge,
  sponsored: r.sponsored,
  notice: r.notice?.message ?? null,
});

export const payRouter = t.router({
  lookup: authedProcedure
    .use(lookupIpLimit)
    .use(lookupAccountLimit)
    .input(z.object({ number: numberInput }))
    // `number` echoes the input as given so the site can match it (web/src/views/dashboard/panels.tsx)
    .query(async ({ input }) => ({ number: input.number, ...(await lookup(input.number)) })),
  build: authedProcedure
    .use(payBuildLimit)
    .input(z.object({ number: numberInput, amount: micros, note: z.string().max(MAX_NOTE).optional() }))
    .mutation(async ({ ctx, input }) => {
      const r = await buildPay(ctx.session.accountId, input.number, BigInt(input.amount), input.note);
      return { ...built(r), recipient: r.recipient };
    }),
});

/** Merged into account.* by the root router. */
export const payAccountRouter = t.router({
  claimNumber: authedProcedure.use(claimLimit).mutation(async ({ ctx }) => {
    const r = await buildClaimNumber(ctx.session.accountId);
    return { ...built(r), number: r.number };
  }),
});
