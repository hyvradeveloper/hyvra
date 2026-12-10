import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { accountLimitKey, authedProcedure, freshProcedure, limit, t } from '../../api/trpc';
import { config } from '../../config';
import { db } from '../../db/client';
import { autoreloadRules } from '../../db/schema';
import { AppError } from '../../lib/errors';
import { opToJson } from '../accounts/userop';
import { accountAddress } from '../reload/quote';
import { buildClear, buildInstall, chainConfig } from './install';
import { todaySpent } from './keeper';

/** Integer USDC micros (R2): digits only, so a fraction or a negative never reaches planning. */
const micros = z.string().regex(/^\d{1,12}$/);
/** Issue fee step 10: auto-reload is off at launch (AUTORELOAD_ENABLED, BACKLOG 118). */
export const autoreloadSettings = { enabled: (): boolean => config.AUTORELOAD_ENABLED };
export const AUTORELOAD_OFF_MESSAGE = 'Auto-reload is not available yet.';
const requireEnabled = () => {
  if (!autoreloadSettings.enabled()) throw new AppError('CONFLICT', AUTORELOAD_OFF_MESSAGE, 409);
};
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
    .mutation(async ({ ctx, input }) => {
      requireEnabled();
      return built(
        await buildInstall(ctx.session.accountId, {
          cardId: input.cardId,
          floor: BigInt(input.floor),
          target: BigInt(input.target),
          dailyCap: BigInt(input.dailyCap),
          maxPerReload: BigInt(input.maxPerReload),
        }),
      );
    }),
  clear: freshProcedure
    .use(autoreloadSetLimit)
    .mutation(async ({ ctx }) => built(await buildClear(ctx.session.accountId))),
  /** The rule, the on-chain permission state and today's spend. Never the session key (R5). */
  get: authedProcedure.query(async ({ ctx }) => {
    const [rule] = await db
      .select()
      .from(autoreloadRules)
      .where(eq(autoreloadRules.accountId, ctx.session.accountId));
    // the site hides the auto-reload panel while this is false; clear stays open so a rule can always be removed
    const enabled = autoreloadSettings.enabled();
    if (!rule) return { enabled, rule: null, onChain: null, todaySpent: '0' };
    const address = await accountAddress(ctx.session.accountId);
    let installed: boolean | null = null;
    try {
      installed = (await chainConfig(address)).installed;
    } catch {
      installed = null; // chain unreadable: the stored status still answers
    }
    return {
      enabled,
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
