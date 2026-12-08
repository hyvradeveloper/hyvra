import { and, desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { accountLimitKey, authedProcedure, limit, t } from '../../api/trpc';
import { db } from '../../db/client';
import { accounts, epochs, rewardLeaves, rewardPrefs } from '../../db/schema';
import { AppError } from '../../lib/errors';
import { linkedAccounts, openEpoch, windowFor } from './engine';
import { menuFor } from './menu';
import { DEFAULT_MIX, mixesAt, parseStoredMix, splitByMix, storeMix, validateMix } from './mix';
import { eligibleSpend } from './spend';
import { asTier, mixSlots, owedFor, rewardSettings } from './tiers';

export const rewardsSetMixLimit = limit('rewards.setMix', 10, 60, accountLimitKey);

async function tierOf(accountId: string) {
  const [a] = await db.select({ tier: accounts.tier }).from(accounts).where(eq(accounts.id, accountId));
  if (!a) throw new AppError('NOT_FOUND', 'account not found');
  return asTier(a.tier);
}

const launched = () => rewardSettings.launchEpochStart !== '';

export const rewardsRouter = t.router({
  /** R13: every reward asset with whether this account can pick it. */
  menu: authedProcedure.query(async ({ ctx }) => {
    const linked = (await linkedAccounts([ctx.session.accountId])).has(ctx.session.accountId);
    return menuFor(linked);
  }),
  /**
   * BACKLOG 71.8: the saved mix, so the site's picker opens on it (todo 21 finding 8: it always showed HYPE 100).
   * `saved` false = nothing stored yet, the default applies. `slots` = how many assets this tier may mix.
   */
  getMix: authedProcedure.query(async ({ ctx }) => {
    const tier = await tierOf(ctx.session.accountId);
    const [row] = await db
      .select({ mix: rewardPrefs.mix })
      .from(rewardPrefs)
      .where(eq(rewardPrefs.accountId, ctx.session.accountId));
    return {
      mix: row ? parseStoredMix(row.mix) : { ...DEFAULT_MIX },
      saved: !!row,
      slots: mixSlots(tier),
    };
  }),
  /** R6: the mix is snapshotted at each epoch end, so a change applies from the open epoch. */
  setMix: authedProcedure
    .use(rewardsSetMixLimit)
    .input(z.object({ mix: z.record(z.string().max(16), z.number()) }))
    .mutation(async ({ ctx, input }) => {
      const tier = await tierOf(ctx.session.accountId);
      const mix = validateMix(input.mix, tier);
      const now = new Date();
      await storeMix(ctx.session.accountId, mix, now);
      return { mix, appliesFromEpoch: launched() ? Math.max(1, openEpoch(now)) : 1 };
    }),
  /** Per-epoch rows of this account's leaves. */
  history: authedProcedure.query(async ({ ctx }) => {
    const rows = await db
      .select({
        epoch: rewardLeaves.epoch,
        route: rewardLeaves.route,
        usd: rewardLeaves.usd,
        units: rewardLeaves.units,
        status: rewardLeaves.status,
        scale: epochs.scale,
        epochStatus: epochs.status,
      })
      .from(rewardLeaves)
      .leftJoin(epochs, eq(epochs.epoch, rewardLeaves.epoch))
      .where(and(eq(rewardLeaves.accountId, ctx.session.accountId)))
      .orderBy(desc(rewardLeaves.epoch), rewardLeaves.route)
      .limit(500);
    return rows.map((r) => ({
      epoch: r.epoch,
      route: r.route,
      usdMicros: r.usd,
      units: r.units,
      status: r.status,
      scaleE18: r.scale,
      epochStatus: r.epochStatus,
      scaled: r.scale !== null && BigInt(r.scale) < 10n ** 18n,
    }));
  }),
  /** Estimated owed for the open epoch so far, before any pool scaling. */
  preview: authedProcedure.query(async ({ ctx }) => {
    if (!launched())
      return { epoch: null, spendMicros: '0', owedMicros: '0', byRoute: null, method: null, tier: 0 };
    const now = new Date();
    const e = Math.max(1, openEpoch(now));
    const w = windowFor(e);
    const id = ctx.session.accountId;
    const tier = await tierOf(id);
    const s = await eligibleSpend(id, { ...w, end: now < w.end ? now : w.end });
    const owed = owedFor(s.micros, tier);
    const mix = (await mixesAt([id], now)).get(id) ?? { USDC: 100 };
    const linked = (await linkedAccounts([id])).has(id);
    const byRoute = splitByMix(owed, mix, linked, false);
    return {
      epoch: e,
      spendMicros: s.micros.toString(),
      owedMicros: owed.toString(),
      byRoute: Object.fromEntries(Object.entries(byRoute).map(([k, v]) => [k, v.toString()])),
      method: s.method,
      tier,
    };
  }),
});
