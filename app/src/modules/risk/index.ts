import { eq } from 'drizzle-orm';
import { type Address, getAddress, parseAbiItem } from 'viem';
import { config } from '../../config';
import { db } from '../../db/client';
import { accounts, eligibility, riskEvents } from '../../db/schema';
import { logger } from '../../lib/logger';
import { publicClient } from '../../lib/viem';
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
  | 'program_paused';

type Ctx = { ipCountry: string | null };
export type AllowReload = { ok: true } | { ok: false; reason: RiskReason; leftMicros?: bigint };

const TRANSFER = parseAbiItem('event Transfer(address indexed from, address indexed to, uint256 value)');
const CHUNK = 10_000n;
const MAX_SOURCES = 50;

export const riskDeps = {
  /** USDC senders to the account in the last RISK_INFLOW_LOOKBACK_BLOCKS blocks (R4, about 24 h). */
  async inflowSources(account: Address): Promise<Address[]> {
    const back = BigInt(config.RISK_INFLOW_LOOKBACK_BLOCKS);
    if (back === 0n || !config.USDC_ADDRESS) return [];
    const head = await publicClient.getBlockNumber();
    const from = head > back ? head - back : 0n;
    const senders = new Set<Address>();
    for (let start = from; start <= head && senders.size < MAX_SOURCES; start += CHUNK) {
      const end = start + CHUNK - 1n > head ? head : start + CHUNK - 1n;
      const logs = await publicClient.getLogs({
        address: getAddress(config.USDC_ADDRESS),
        event: TRANSFER,
        args: { to: account },
        fromBlock: start,
        toBlock: end,
      });
      for (const l of logs) senders.add(getAddress(l.args.from as Address));
    }
    return [...senders].slice(0, MAX_SOURCES);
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
    let sources: Address[] = [];
    try {
      sources = await riskDeps.inflowSources(getAddress(a.address));
    } catch (err) {
      // the on-chain caps stay the limit; an RPC gap must not stop every reload
      logger.warn({ err: String(err), accountId }, 'risk: inflow sources unreadable, skipped');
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

/** R7: card ordering. Unknown country is allowed and logged. */
export async function allowCardOrder(
  ctx: Ctx & { accountId?: string | null },
): Promise<{ ok: true } | { ok: false; reason: 'country' | 'program_paused' }> {
  const st = await getProgramState();
  if (st.ordersPaused || st.active === 'paused') return { ok: false, reason: 'program_paused' };
  if (!cardCountryAllowed(ctx.ipCountry)) {
    await db.insert(riskEvents).values({
      accountId: ctx.accountId ?? null,
      kind: 'geo_blocked',
      detail: { country: ctx.ipCountry, for: 'card_order' },
      action: 'blocked',
    });
    return { ok: false, reason: 'country' };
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
