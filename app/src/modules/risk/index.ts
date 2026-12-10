import { and, eq, gte } from 'drizzle-orm';
import { type Address, getAddress } from 'viem';
import { config } from '../../config';
import { db } from '../../db/client';
import { accounts, eligibility, riskEvents, usdcInflows } from '../../db/schema';
import { logger } from '../../lib/logger';
import { cardCountryAllowed, stockCountryOpen } from './geofence';
import { screenFor } from './screening';
import { getProgramState } from './state';
import { checkVelocity } from './velocity';

export type RiskReason =
  | 'sanctioned'
  | 'exploit'
  | 'velocity_day'
  | 'velocity_global'
  | 'frozen'
  | 'country'
  | 'program_paused'
  /** BACKLOG 49: the inflow screen could not read its sources (DB or RPC); retryable, the account is not frozen */
  | 'screening_unavailable';

type Ctx = { ipCountry: string | null };
export type AllowReload = { ok: true } | { ok: false; reason: RiskReason; leftMicros?: bigint };

/** R4: the inflow screening window, by block timestamp (Elysium RPC blocks are about 0.106 s, chain-facts F32). */
export const INFLOW_WINDOW_MS = 24 * 60 * 60 * 1000;

export const riskDeps = {
  /**
   * Distinct USDC senders into the account whose transfer block is at most 24 h old (R4). Read from `usdc_inflows`,
   * which the indexer fills from USDC Transfer logs into known accounts (reorg-safe). No cap: a dust flood from many
   * clean senders must not push a listed sender out of the screened set.
   */
  async inflowSources(account: Address): Promise<Address[]> {
    const since = new Date(Date.now() - INFLOW_WINDOW_MS);
    const rows = await db
      .selectDistinct({ from: usdcInflows.fromAddress })
      .from(usdcInflows)
      .where(
        and(
          eq(usdcInflows.chainId, config.CHAIN_ID),
          eq(usdcInflows.toAddress, account.toLowerCase() as `0x${string}`),
          gte(usdcInflows.at, since),
        ),
      );
    return rows.map((r) => getAddress(r.from));
  },
};

async function accountRow(accountId: string) {
  const [a] = await db
    .select({ frozen: accounts.frozen, address: accounts.address })
    .from(accounts)
    .where(eq(accounts.id, accountId));
  return a;
}

/**
 * The account-level gate shared by reload open, auto-reload and the HL send: frozen, card program paused, then screening
 * of the account's own address and of the USDC senders into it over the last 24 h (R4). A hit freezes the account.
 */
async function accountGate(accountId: string, where: string, screenInflow: boolean): Promise<AllowReload> {
  const a = await accountRow(accountId);
  if (!a || a.frozen) return { ok: false, reason: 'frozen' };
  if ((await getProgramState()).active === 'paused') return { ok: false, reason: 'program_paused' };
  const own = await screenFor(accountId, a.address, where);
  if (own) return { ok: false, reason: own };
  if (screenInflow) {
    let sources: Address[];
    try {
      sources = await riskDeps.inflowSources(getAddress(a.address));
    } catch (err) {
      // BACKLOG 49: a safety check fails closed. Refuse with a retryable reason (no freeze) and record it.
      logger.warn({ err: String(err), accountId }, 'risk: inflow sources unreadable, refused');
      await db
        .insert(riskEvents)
        .values({
          accountId,
          kind: 'screening_unavailable',
          detail: { for: where, check: 'inflow', error: String(err).slice(0, 200) },
          action: 'blocked',
        })
        .catch((e) =>
          logger.error({ err: String(e), accountId }, 'risk: screening_unavailable event not written'),
        );
      return { ok: false, reason: 'screening_unavailable' };
    }
    for (const s of sources) {
      const hit = await screenFor(accountId, s, `${where}:inflow`);
      if (hit) return { ok: false, reason: hit };
    }
  }
  return { ok: true };
}

/** R4, R5, R6: a new reload (manual). `ctx.ipCountry` is logged context only; reloads are not geofenced. */
export async function allowReload(
  accountId: string,
  amountMicros: bigint,
  _ctx: Ctx = { ipCountry: null },
): Promise<AllowReload> {
  const gate = await accountGate(accountId, 'reload', true);
  if (!gate.ok) return gate;
  const v = await checkVelocity(accountId, amountMicros);
  if (!v.ok) return { ok: false, reason: v.reason, leftMicros: v.left };
  return { ok: true };
}

/** Auto-reload keeper: the same gate without an amount (the on-chain policy and caps bound the amount). */
export async function allowAutoReload(accountId: string): Promise<AllowReload> {
  return accountGate(accountId, 'autoreload', false);
}

/** The filler's check on an order already open on chain: frozen or paused skips the fill, and the escrow refunds (R5). */
export async function allowFill(accountId: string): Promise<boolean> {
  const a = await accountRow(accountId);
  if (!a || a.frozen) return false;
  return (await getProgramState()).active !== 'paused';
}

type AddrResult = { ok: true } | { ok: false; reason: 'sanctioned' | 'exploit' };

/** R4: HyperCore destination, before every send. `accountId` (when known) is frozen on a hit. */
export async function allowHyperDestination(
  addr: Address,
  accountId: string | null = null,
): Promise<AddrResult> {
  const hit = await screenFor(accountId, addr, 'hyper_destination');
  return hit ? { ok: false, reason: hit } : { ok: true };
}

/** The delivery job's full check: a frozen account gets no HL send (R5), then the destination screen. */
export async function allowHyperSend(
  accountId: string,
  addr: Address,
): Promise<AddrResult | { ok: false; reason: 'frozen' }> {
  const a = await accountRow(accountId);
  if (!a || a.frozen) return { ok: false, reason: 'frozen' };
  return allowHyperDestination(addr, accountId);
}

/** R4: a fund-route source or a USDC inflow source (17's fund routes and the indexer). */
export async function allowFundingSource(
  addr: Address,
  accountId: string | null = null,
): Promise<AddrResult> {
  const hit = await screenFor(accountId, addr, 'funding_source');
  return hit ? { ok: false, reason: hit } : { ok: true };
}

/**
 * R7: card ordering. A blocked country is refused ('country'). An unknown country (no database answer) is refused
 * with 'country_unknown' when the geofence fails closed (F12: the default in production), else allowed and logged.
 */
export async function allowCardOrder(
  ctx: Ctx & { accountId?: string | null },
): Promise<{ ok: true } | { ok: false; reason: 'country' | 'country_unknown' | 'program_paused' }> {
  const st = await getProgramState();
  if (st.ordersPaused || st.active === 'paused') return { ok: false, reason: 'program_paused' };
  if (!cardCountryAllowed(ctx.ipCountry)) {
    await db.insert(riskEvents).values({
      accountId: ctx.accountId ?? null,
      kind: ctx.ipCountry === null ? 'geo_unknown' : 'geo_blocked',
      detail: { country: ctx.ipCountry, for: 'card_order' },
      action: 'blocked',
    });
    return { ok: false, reason: ctx.ipCountry === null ? 'country_unknown' : 'country' };
  }
  if (ctx.ipCountry === null)
    await db.insert(riskEvents).values({
      accountId: ctx.accountId ?? null,
      kind: 'geo_unknown',
      detail: { for: 'card_order' },
      action: 'allowed',
    });
  return { ok: true };
}

/** R8: the stock-token option. Always false while STOCK_ROUTE=off; otherwise needs an open country and a signed statement. */
export async function stockEligible(accountId: string, ctx: Ctx): Promise<boolean> {
  if (!stockCountryOpen(ctx.ipCountry)) return false;
  const [e] = await db
    .select({ sig: eligibility.residenceSig })
    .from(eligibility)
    .where(eq(eligibility.accountId, accountId));
  if (!e?.sig) return false;
  const a = await accountRow(accountId);
  return !!a && !a.frozen;
}
