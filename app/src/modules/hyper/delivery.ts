import { and, asc, sql as dsql, eq, ne } from 'drizzle-orm';
import { type Address, getAddress, isAddress } from 'viem';
import { config } from '../../config';
import { db } from '../../db/client';
import { accounts, epochFiles, epochs, hlDeliveries, notifications, rewardLeaves } from '../../db/schema';
import { AppError } from '../../lib/errors';
import { logger } from '../../lib/logger';
import { allowHyperDestination, allowHyperSend } from '../risk';
import { fileBytes } from '../runner/publish';
import { floatBalance, refillIfNeeded } from './float';
import {
  createHlClient,
  formatUsd,
  type HlClient,
  HlUnclearError,
  hlSettings,
  isNewHyperAccount,
  loadRewardsSigner,
} from './hlClient';
import { type LinkState, linkState } from './link';

export const HL_ROUTE = 'hypercore:USDC';
/** The truncated remainder of a sent amount is credited on this route (status fallback) for the next USDC leaf. */
export const HL_REMAINDER_ROUTE = 'hypercore:USDC:rem';
export const MAX_ATTEMPTS = 3;
/** Safety table: after this long without a readable float or a working refill, every pending row falls back. */
export const FLOAT_GIVE_UP_MS = 6 * 3_600_000;
export const FALLBACK_MESSAGE =
  'We could not send your USDC to Hyperliquid; it is in your Hyvra USDC rewards for the next run.';

export const deliverySettings = {
  activationBudgetMicros: config.HL_ACTIVATION_BUDGET_MICROS,
  activationFeeMicros: config.HL_ACTIVATION_FEE_MICROS,
};

let cachedHl: HlClient | null = null;
/** Hooks (swapped in tests). The production client signs with the rewards key from HL_REWARDS_KEYSTORE (R12). */
export const deliveryDeps = {
  now: () => new Date(),
  hl: (): HlClient => {
    if (!cachedHl) {
      const signer = loadRewardsSigner();
      cachedHl = createHlClient({ user: signer.address, signer });
    }
    return cachedHl;
  },
  /** SR-L3: the registry only, never the indexer cache (a read failure waits for the next pass). */
  link: (accountId: string): Promise<LinkState> => linkState(accountId, { cache: false }),
  /** Todo 16: a frozen account gets no HL send, and the destination is screened (a hit also freezes the account). */
  allowDestination: async (addr: Address, accountId?: string): Promise<boolean> =>
    (accountId ? await allowHyperSend(accountId, addr) : await allowHyperDestination(addr)).ok,
  floatBalance: () => floatBalance(deliveryDeps.hl()),
  refill: refillIfNeeded,
};

type Row = typeof hlDeliveries.$inferSelect;
export type DeliveryResult = { sent: number; fallback: number; skipped: number };

const pk = (r: Pick<Row, 'epoch' | 'accountId'>) =>
  and(eq(hlDeliveries.epoch, r.epoch), eq(hlDeliveries.accountId, r.accountId));

/** R8: reserves the new-account fee under one advisory lock, so parallel reservations never pass the cap. */
export async function reserveActivation(r: Pick<Row, 'epoch' | 'accountId'>): Promise<boolean> {
  const fee = deliverySettings.activationFeeMicros;
  return db.transaction(async (q) => {
    await q.execute(dsql`select pg_advisory_xact_lock(hashtext('hyvra:hl-activation'))`);
    const [u] = await q
      .select({ s: dsql<string>`coalesce(sum(${hlDeliveries.activationMicros}), 0)` })
      .from(hlDeliveries)
      .where(ne(hlDeliveries.status, 'fallback'));
    if (BigInt(u?.s ?? '0') + fee > deliverySettings.activationBudgetMicros) return false;
    await q.update(hlDeliveries).set({ activationMicros: fee.toString() }).where(pk(r));
    return true;
  });
}

/** Spec 5 / R5 / R6: the amount becomes next epoch's USDC credit (13 reads leaf status 'fallback'), user told. */
async function fallback(r: Row, reason: string): Promise<void> {
  await db.transaction(async (q) => {
    const done = await q
      .update(hlDeliveries)
      .set({ status: 'fallback', lastError: reason, activationMicros: '0', updatedAt: deliveryDeps.now() })
      .where(and(pk(r), eq(hlDeliveries.status, 'pending')))
      .returning({ e: hlDeliveries.epoch });
    if (done.length === 0) return;
    await q
      .update(rewardLeaves)
      .set({ status: 'fallback', ref: `hl:${reason}` })
      .where(
        and(
          eq(rewardLeaves.epoch, r.epoch),
          eq(rewardLeaves.accountId, r.accountId),
          eq(rewardLeaves.route, HL_ROUTE),
        ),
      );
    await q.insert(notifications).values({
      accountId: r.accountId,
      kind: 'hyper_fallback',
      body: { epoch: r.epoch, amountMicros: r.amount, message: FALLBACK_MESSAGE },
    });
  });
  logger.warn({ epoch: r.epoch, accountId: r.accountId, reason }, 'hyper: delivery fell back to USDC');
}

async function markSent(r: Row, hash: string | null): Promise<void> {
  const status = hash ? 'confirmed' : 'sent';
  await db.transaction(async (q) => {
    const done = await q
      .update(hlDeliveries)
      .set({ status, hlHash: hash, lastError: null, updatedAt: deliveryDeps.now() })
      .where(and(pk(r), eq(hlDeliveries.status, 'pending')))
      .returning({ e: hlDeliveries.epoch });
    if (done.length === 0) return;
    await q
      .update(rewardLeaves)
      .set({ status: 'delivered', ref: hash })
      .where(
        and(
          eq(rewardLeaves.epoch, r.epoch),
          eq(rewardLeaves.accountId, r.accountId),
          eq(rewardLeaves.route, HL_ROUTE),
        ),
      );
    const rem = BigInt(r.remainder);
    if (rem > 0n)
      await q
        .insert(rewardLeaves)
        .values({
          epoch: r.epoch,
          accountId: r.accountId,
          route: HL_REMAINDER_ROUTE,
          usd: rem.toString(),
          units: rem.toString(),
          status: 'fallback',
          ref: 'hl:remainder',
        })
        .onConflictDoNothing();
  });
}

/** Leaves of the route become hl_deliveries rows once, nonce fixed at insert (R3, R4). */
async function ensureRows(epoch: number): Promise<void> {
  const leaves = await db
    .select({ accountId: rewardLeaves.accountId, usd: rewardLeaves.usd })
    .from(rewardLeaves)
    .where(
      and(eq(rewardLeaves.epoch, epoch), eq(rewardLeaves.route, HL_ROUTE), eq(rewardLeaves.status, 'posted')),
    )
    .orderBy(asc(rewardLeaves.accountId));
  if (leaves.length === 0) return;
  const base = deliveryDeps.now().getTime();
  await db
    .insert(hlDeliveries)
    .values(
      leaves.map((l, i) => ({
        epoch,
        accountId: l.accountId,
        amount: l.usd,
        nonceMs: base + i,
        status: 'pending',
      })),
    )
    .onConflictDoNothing();
}

const rowsOf = (epoch: number) =>
  db.select().from(hlDeliveries).where(eq(hlDeliveries.epoch, epoch)).orderBy(asc(hlDeliveries.accountId));

/** Steps 1 to 3: link (verified, no change pending), screening, new-account budget, amount format. */
async function prepare(hl: HlClient, r: Row): Promise<Row | 'fallback' | 'wait'> {
  const fb = async (reason: string) => {
    await fallback(r, reason);
    return 'fallback' as const;
  };
  let link: LinkState;
  try {
    link = await deliveryDeps.link(r.accountId);
  } catch (err) {
    logger.warn(
      { accountId: r.accountId, err: (err as Error).message },
      'hyper: link unreadable, retry next pass',
    );
    return 'wait';
  }
  if (link.pending) return fb('link_change_pending');
  if (!link.verified || !link.address) return fb('not_linked');
  if (!isAddress(link.address, { strict: false })) return fb('bad_address');
  const dest = getAddress(link.address);
  if (!(await deliveryDeps.allowDestination(dest, r.accountId))) return fb('screening');
  const { amount, remainder } = formatUsd(BigInt(r.amount), hlSettings.usdDecimals);
  if (amount === '0') return fb('below_min');
  let isNew: boolean;
  try {
    isNew = await isNewHyperAccount(hl, dest);
  } catch {
    return 'wait';
  }
  if (isNew) {
    if (!(await reserveActivation(r))) return fb('activation_budget');
  }
  const [u] = await db
    .update(hlDeliveries)
    .set({ destination: dest.toLowerCase() as `0x${string}`, remainder: remainder.toString() })
    .where(and(pk(r), eq(hlDeliveries.status, 'pending')))
    .returning();
  return u ?? 'wait';
}

/**
 * SR-L5: this row's own send on the ledger: its destination, its amount (as sent: whole USD at the HL decimals) and
 * nonce time, skipping hashes already credited to another row (two accounts may link one HyperCore address).
 */
async function findOwnSend(hl: HlClient, r: Row): Promise<{ hash: string } | null> {
  const dest = r.destination as Address;
  const others = await db
    .select({ h: hlDeliveries.hlHash })
    .from(hlDeliveries)
    .where(
      and(
        eq(hlDeliveries.destination, dest.toLowerCase() as `0x${string}`),
        dsql`${hlDeliveries.hlHash} is not null`,
        dsql`not (${hlDeliveries.epoch} = ${r.epoch} and ${hlDeliveries.accountId} = ${r.accountId})`,
      ),
    );
  const amountUsd = formatUsd(BigInt(r.amount), hlSettings.usdDecimals).amount;
  return hl.findSend(
    r.nonceMs,
    dest,
    amountUsd,
    others.flatMap((o) => (o.h ? [o.h] : [])),
  );
}

/**
 * SR-L4: a row that was ever attempted is checked with a final findSend before it falls back to USDC, whatever the
 * last answer was (a later clear refusal does not prove an earlier unclear send never landed). Found: it is sent,
 * never paid twice. Ledger unreadable: wait for the next pass. Never attempted: falls back directly.
 */
async function checkedFallback(hl: HlClient, r: Row, reason: string): Promise<'sent' | 'fallback' | 'wait'> {
  if (r.attempts > 0 && r.destination) {
    let found: { hash: string } | null;
    try {
      found = await findOwnSend(hl, r);
    } catch {
      return 'wait';
    }
    if (found) {
      await markSent(r, found.hash);
      return 'sent';
    }
  }
  await fallback(r, reason);
  return 'fallback';
}

/** Step 5: write before send, findSend before any retry, same nonce only, 3 failures -> fallback. */
async function send(hl: HlClient, r0: Row): Promise<'sent' | 'fallback' | 'wait'> {
  let r = r0;
  const dest = r.destination as Address;
  const amountUsd = formatUsd(BigInt(r.amount), hlSettings.usdDecimals).amount;
  let unclear = r.attempts > 0;
  for (;;) {
    if (unclear) {
      let found: { hash: string } | null;
      try {
        found = await findOwnSend(hl, r);
      } catch {
        return 'wait';
      }
      if (found) {
        await markSent(r, found.hash);
        return 'sent';
      }
    }
    if (r.attempts >= MAX_ATTEMPTS)
      return checkedFallback(hl, r, `send_failed: ${r.lastError ?? 'unknown'}`.slice(0, 300));
    // claim the attempt (only one worker can move attempts from n to n+1)
    const [c] = await db
      .update(hlDeliveries)
      .set({ attempts: r.attempts + 1, updatedAt: deliveryDeps.now() })
      .where(and(pk(r), eq(hlDeliveries.status, 'pending'), eq(hlDeliveries.attempts, r.attempts)))
      .returning();
    if (!c) return 'wait';
    r = c;
    try {
      const res = await hl.usdSend({ destination: dest, amountUsd, nonceMs: r.nonceMs });
      if (res.status === 'ok') {
        let hash: string | null = null;
        try {
          hash = (await findOwnSend(hl, r))?.hash ?? null;
        } catch {
          // 'sent' is upgraded to 'confirmed' by a later pass
        }
        await markSent(r, hash);
        return 'sent';
      }
      unclear = false;
      r = { ...r, lastError: JSON.stringify(res.response ?? null).slice(0, 200) };
    } catch (err) {
      unclear = err instanceof HlUnclearError || !(err instanceof AppError);
      r = { ...r, lastError: (err as Error).message.slice(0, 200) };
    }
    await db.update(hlDeliveries).set({ lastError: r.lastError }).where(pk(r));
  }
}

/** A 'sent' row (accepted, hash not seen yet) becomes 'confirmed' once the ledger shows it. */
async function confirm(hl: HlClient, r: Row): Promise<void> {
  try {
    const f = await findOwnSend(hl, r);
    if (!f) return;
    await db.update(hlDeliveries).set({ status: 'confirmed', hlHash: f.hash }).where(pk(r));
    await db
      .update(rewardLeaves)
      .set({ ref: f.hash })
      .where(
        and(
          eq(rewardLeaves.epoch, r.epoch),
          eq(rewardLeaves.accountId, r.accountId),
          eq(rewardLeaves.route, HL_ROUTE),
        ),
      );
  } catch {
    // next pass
  }
}

/** Spec 5 delivery for one epoch (after 14's hypercore_handed_off). Idempotent on (epoch, account) (R3). */
export async function deliverEpoch(epoch: number): Promise<DeliveryResult> {
  await ensureRows(epoch);
  const out: DeliveryResult = { sent: 0, fallback: 0, skipped: 0 };
  const rows = await rowsOf(epoch);
  const pending = rows.filter((r) => r.status === 'pending');
  out.skipped = rows.length - pending.length;
  if (pending.length === 0) {
    await finishFile(epoch);
    return out;
  }
  const tally = (res: 'sent' | 'fallback' | 'wait') => {
    if (res === 'sent') out.sent++;
    else if (res === 'fallback') out.fallback++;
    else out.skipped++;
  };
  // R11: route off pays USDC (SR-L4: an attempted row is checked on the ledger first)
  if (!hlSettings.enabled) {
    const hlOff = pending.some((r) => r.attempts > 0) ? deliveryDeps.hl() : null;
    for (const r of pending)
      if (hlOff) tally(await checkedFallback(hlOff, r, 'route_off'));
      else {
        await fallback(r, 'route_off');
        out.fallback++;
      }
    await finishFile(epoch);
    return out;
  }
  const hl = deliveryDeps.hl();
  for (const r of rows.filter((x) => x.status === 'sent')) await confirm(hl, r);

  const ready: Row[] = [];
  for (const r of pending) {
    // a row already tried keeps its destination (findSend first); an untried row re-checks the link every pass
    if (r.destination && r.attempts > 0) {
      ready.push(r);
      continue;
    }
    const p = await prepare(hl, r);
    if (p === 'fallback') out.fallback++;
    else if (p === 'wait') out.skipped++;
    else ready.push(p);
  }
  if (ready.length === 0) {
    await finishFile(epoch);
    return out;
  }

  // Step 4: float, refilled through the vault's ReserveBridge route when short (spec 6.3)
  const need = ready.reduce(
    (s, r) => s + BigInt(r.amount) - BigInt(r.remainder) + BigInt(r.activationMicros),
    0n,
  );
  const oldest = Math.min(...ready.map((r) => r.createdAt.getTime()));
  const giveUp = deliveryDeps.now().getTime() - oldest > FLOAT_GIVE_UP_MS;
  let covered = false;
  try {
    let bal = await deliveryDeps.floatBalance();
    if (bal < need) {
      const res = await deliveryDeps.refill(epoch, need);
      if (res === 'refilled') bal = await deliveryDeps.floatBalance();
    }
    covered = bal >= need;
  } catch (err) {
    logger.warn({ epoch, err: (err as Error).message }, 'hyper: float unreadable');
  }
  if (!covered) {
    if (!giveUp) {
      out.skipped += ready.length;
      logger.warn({ epoch, need: need.toString() }, 'hyper: float short, no sends this pass');
      return out;
    }
    for (const r of ready) tally(await checkedFallback(hl, r, 'float_unavailable'));
    await finishFile(epoch);
    return out;
  }

  for (const r of ready) {
    const res = await send(hl, r);
    if (res === 'sent') out.sent++;
    else if (res === 'fallback') out.fallback++;
    else out.skipped++;
  }
  await finishFile(epoch);
  return out;
}

/** Totals of an epoch's route (R10): sent + fallback == route total once nothing is pending. */
export async function routeSummary(epoch: number) {
  const rows = await rowsOf(epoch);
  let sent = 0n;
  let fb = 0n;
  let pending = 0;
  for (const r of rows) {
    if (r.status === 'fallback') fb += BigInt(r.amount);
    else if (r.status === 'pending') pending++;
    else {
      sent += BigInt(r.amount) - BigInt(r.remainder);
      fb += BigInt(r.remainder);
    }
  }
  return { rows, sentMicros: sent, fallbackMicros: fb, pending };
}

/** R10: once no row is pending, the published leaves file carries each delivery's HL hash (sha256 recomputed). */
async function finishFile(epoch: number): Promise<void> {
  const s = await routeSummary(epoch);
  if (s.pending > 0 || s.rows.length === 0) return;
  const [f] = await db.select().from(epochFiles).where(eq(epochFiles.epoch, epoch));
  if (!f) return;
  const ids = await db.select({ id: accounts.id, address: accounts.address }).from(accounts);
  const addr = new Map(ids.map((a) => [a.id, a.address.toLowerCase()]));
  const body = {
    ...(f.body as Record<string, unknown>),
    hypercore: {
      sentMicros: s.sentMicros.toString(),
      fallbackMicros: s.fallbackMicros.toString(),
      deliveries: s.rows.map((r) => ({
        account: addr.get(r.accountId) ?? r.accountId,
        status: r.status,
        amountMicros: r.amount,
        remainderMicros: r.remainder,
        hlHash: r.hlHash,
      })),
    },
  };
  const { sha256 } = fileBytes(body);
  if (sha256 === f.sha256) return;
  await db.transaction(async (q) => {
    await q.update(epochFiles).set({ body, sha256 }).where(eq(epochFiles.epoch, epoch));
    await q
      .update(epochs)
      .set({ publishedCid: `sha256:${sha256}` })
      .where(eq(epochs.epoch, epoch));
  });
}

/** Epochs with work left: posted route leaves without a row, or pending/sent rows. */
export async function openEpochs(): Promise<number[]> {
  const a = await db
    .selectDistinct({ e: rewardLeaves.epoch })
    .from(rewardLeaves)
    .where(and(eq(rewardLeaves.route, HL_ROUTE), eq(rewardLeaves.status, 'posted')));
  const b = await db
    .selectDistinct({ e: hlDeliveries.epoch })
    .from(hlDeliveries)
    .where(dsql`${hlDeliveries.status} in ('pending', 'sent')`);
  return [...new Set([...a, ...b].map((x) => x.e))].sort((x, y) => x - y);
}
