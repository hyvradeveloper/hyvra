import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { accountLimitKey, authedProcedure, freshProcedure, limit, t } from '../../api/trpc';
import { db } from '../../db/client';
import { autoreloadRules } from '../../db/schema';
import { opToJson } from '../accounts/userop';
import { accountAddress } from '../reload/quote';
import { buildClear, buildInstall, chainConfig } from './install';
import { todaySpent } from './keeper';

/** Integer USDC micros (R2): digits only, so a fraction or a negative never reaches planning. */
const micros = z.string().regex(/^\d{1,12}$/);
export const autoreloadSetLimit = limit('autoreload.set', 20, 60, accountLimitKey);

const built = (r: Awaited<ReturnType<typeof buildInstall>>) => ({
  // signed with the passkey and sent with account.submit({ id: prepId, assertion })
  prepId: r.prepId,
  userOp: opToJson(r.userOp),
  hash: r.hash,
  challenge: r.challenge,
  sponsored: r.sponsored,
});

export const autoreloadRouter = t.router({
  set: freshProcedure
    .input(
      z.object({ cardId: z.uuid(), floor: micros, target: micros, dailyCap: micros, maxPerReload: micros }),
    )
    .use(autoreloadSetLimit)
    .mutation(async ({ ctx, input }) =>
      built(
        await buildInstall(ctx.session.accountId, {
          cardId: input.cardId,
          floor: BigInt(input.floor),
          target: BigInt(input.target),
          dailyCap: BigInt(input.dailyCap),
          maxPerReload: BigInt(input.maxPerReload),
        }),
      ),
    ),
  clear: freshProcedure
    .use(autoreloadSetLimit)
    .mutation(async ({ ctx }) => built(await buildClear(ctx.session.accountId))),
  /** The rule, the on-chain permission state and today's spend. Never the session key (R5). */
  get: authedProcedure.query(async ({ ctx }) => {
    const [rule] = await db
      .select()
      .from(autoreloadRules)
      .where(eq(autoreloadRules.accountId, ctx.session.accountId));
    if (!rule) return { rule: null, onChain: null, todaySpent: '0' };
    const address = await accountAddress(ctx.session.accountId);
    let installed: boolean | null = null;
    try {
      installed = (await chainConfig(address)).installed;
    } catch {
      installed = null; // chain unreadable: the stored status still answers
    }
    return {
      rule: {
        cardId: rule.cardId,
        floor: rule.floor,
        target: rule.target,
        dailyCap: rule.dailyCap,
        maxPerReload: rule.maxPerReload,
        status: rule.status,
        expiresAt: rule.expiresAt.toISOString(),
        sessionKeyAddress: rule.sessionKeyAddress,
        lastSkip: rule.lastSkip,
      },
      onChain: { installed },
      todaySpent: (await todaySpent(address)).toString(),
    };
  }),
});
