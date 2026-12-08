import { and, desc, eq, inArray } from 'drizzle-orm';
import type { Address } from 'viem';
import { z } from 'zod';
import { accountLimitKey, authedProcedure, limit, t } from '../../api/trpc';
import { config } from '../../config';
import { db } from '../../db/client';
import { accounts, auditLog, epochFiles, epochs, rewardLeaves, rewardPrefs } from '../../db/schema';
import { AppError } from '../../lib/errors';
import { routeOfAsset } from '../indexer/handlers';
import type { PublishedFile } from '../runner/publish';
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

/** "12.345678" from integer USD micros (no float). */
export function usdOfMicros(micros: string): string {
  const m = BigInt(micros);
  const whole = m / 1_000_000n;
  const frac = (m % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : `${whole}`;
}

/** Elysium route to the asset key the distributor pays (native HYPE is the zero address in Claimed). */
function assetOfRoute(route: string): string | null {
  return { 'elysium:HYPE': 'HYPE', 'elysium:kHYPE': 'kHYPE', 'elysium:USDC': 'USDC' }[route] ?? null;
}

/** `<chainEpoch>:<asset>` -> claim tx, from the indexer's distributor.Claimed audit rows for this account. */
async function claimTxs(accountId: string): Promise<Map<string, string>> {
  const [a] = await db.select({ address: accounts.address }).from(accounts).where(eq(accounts.id, accountId));
  if (!a) return new Map();
  const rows = await db
    .select({ details: auditLog.details })
    .from(auditLog)
    .where(and(eq(auditLog.action, 'distributor.Claimed'), eq(auditLog.subject, a.address.toLowerCase())));
  const tokens = { usdc: config.USDC_ADDRESS as Address, khype: config.KHYPE_ADDRESS as Address };
  const out = new Map<string, string>();
  for (const r of rows) {
    const d = r.details as { epoch?: string; asset?: string; tx?: string };
    const route = d.asset ? routeOfAsset(d.asset, tokens) : null;
    const asset = route ? assetOfRoute(route) : null;
    if (d.epoch && d.tx && asset) out.set(`${d.epoch}:${asset}`, d.tx);
  }
  return out;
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
  /**
   * Per-epoch rows of this account's leaves (BACKLOG 75, spec 6.5 "executed at $X, tx ..."). From the published file the
   * runner stored: `executedPriceMicros` (USD micros per whole unit, swap routes only) and the route's swap txs and root
   * post tx; from the indexer's Claimed audit rows: `claimTx`. `tx` is the one to show: claim, else swap, else post.
   */
  history: authedProcedure.query(async ({ ctx }) => {
    const id = ctx.session.accountId;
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
      .where(and(eq(rewardLeaves.accountId, id)))
      .orderBy(desc(rewardLeaves.epoch), rewardLeaves.route)
      .limit(500);
    const ids = [...new Set(rows.map((r) => r.epoch))];
    const files = new Map(
      (ids.length ? await db.select().from(epochFiles).where(inArray(epochFiles.epoch, ids)) : []).map(
        (f) => [f.epoch, f.body as PublishedFile],
      ),
    );
    const claims = await claimTxs(id);
    return rows.map((r) => {
      const file = files.get(r.epoch);
      const exec = file?.routes.find((x) => x.route === r.route);
      const swapTx = exec?.txs.at(-1) ?? null;
      const chainEpoch = file?.onchain?.chainEpoch ?? null;
      const asset = r.route.startsWith('elysium:') ? assetOfRoute(r.route) : null;
      const claimTx = chainEpoch && asset ? (claims.get(`${chainEpoch}:${asset}`) ?? null) : null;
      const executedPriceMicros = exec?.execPriceMicros ?? null;
      return {
        epoch: r.epoch,
        route: r.route,
        usdMicros: r.usd,
        units: r.units,
        status: r.status,
        scaleE18: r.scale,
        epochStatus: r.epochStatus,
        scaled: r.scale !== null && BigInt(r.scale) < 10n ** 18n,
        executedPriceMicros,
        executedPrice: executedPriceMicros === null ? null : usdOfMicros(executedPriceMicros),
        swapTxs: exec?.txs ?? [],
        postTx: file?.onchain?.postTx ?? null,
        claimTx,
        tx: claimTx ?? swapTx ?? file?.onchain?.postTx ?? null,
      };
    });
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
