import { and, desc, eq, inArray } from 'drizzle-orm';
import { type Address, erc20Abi, getAddress, type Hex } from 'viem';
import { config } from '../../config';
import { db } from '../../db/client';
import {
  accounts,
  auditLog,
  autoreloadRules,
  cardBalances,
  cards,
  notifications,
  reloadOrders,
} from '../../db/schema';
import { contractAddresses } from '../../lib/contracts';
import { logger } from '../../lib/logger';
import { publicClient } from '../../lib/viem';
import { autoReloadPolicyAbi } from '../../shared/abi';
import { reloadOpenRefusal } from '../accounts/reloadGate';
import { currentBundler } from '../accounts/service';
import { adapter } from '../cards/adapter';
import { orderRefOf } from '../reload/build';
import { type Escrow, requireEscrow, utcDayOf } from '../reload/escrow';
import { allowAutoReload } from '../risk';
import { chainConfig, PERMISSION_ID_32 } from './install';
import { planReload } from './planner';
import { loadSessionKey, type RuleRow } from './sessionKeys';
import { type SendResult, sendSessionOpen } from './sessionOp';

/** R9: a balance older than this is not used. */
export const BALANCE_MAX_AGE_MS = 120_000;
/** R11: the user is told this long before the permission expires. */
export const EXPIRY_NOTICE_MS = 7 * 86_400_000;
/** An in-flight session op with no receipt after this long is treated as dropped. */
export const PENDING_OP_TIMEOUT_MS = 10 * 60_000;
export const PAUSED_NOTICE = 'Auto-reload paused: gas budget reached';
export const EXPIRY_NOTICE = 'Auto-reload stops in 7 days. Turn it on again to keep it.';
export const EXPIRED_NOTICE = 'Auto-reload has expired. Turn it on again to keep it.';

export const keeperDeps = {
  enabled: (): boolean => config.AUTORELOAD_ENABLED,
  maxPerPass: (): number => config.AUTORELOAD_MAX_PER_PASS,
  minReload: (): bigint => config.AUTORELOAD_MIN_RELOAD_MICROS,
  escrow: (): Escrow => requireEscrow(),
  balance: (providerCardId: string) => adapter().getCardBalance(providerCardId),
  /** The policy's own day spend (on chain), so the keeper never plans past the cap the chain enforces. */
  async spentOnDay(account: Address, day: number): Promise<bigint> {
    const policy = contractAddresses().autoreload;
    if (!policy) throw new Error('AUTORELOAD_POLICY_ADDRESS is not set');
    return publicClient.readContract({
      address: policy,
      abi: autoReloadPolicyAbi,
      functionName: 'spentOnDay',
      args: [PERMISSION_ID_32, account, day],
    });
  },
  async usdcState(
    usdc: Address,
    account: Address,
    spender: Address,
  ): Promise<{ balance: bigint; allowance: bigint }> {
    const [balance, allowance] = await Promise.all([
      publicClient.readContract({ address: usdc, abi: erc20Abi, functionName: 'balanceOf', args: [account] }),
      publicClient.readContract({
        address: usdc,
        abi: erc20Abi,
        functionName: 'allowance',
        args: [account, spender],
      }),
    ]);
    return { balance, allowance };
  },
  /** Todo 16's risk gate: frozen, card program paused, screening. Amounts are bounded by the on-chain policy and caps. */
  risk: async (accountId: string): Promise<{ ok: true } | { ok: false; reason: string }> =>
    allowAutoReload(accountId),
  installed: async (account: Address): Promise<boolean> => (await chainConfig(account)).installed,
  receipt: (hash: Hex) => currentBundler().receipt(hash),
  send: sendSessionOpen as (input: Parameters<typeof sendSessionOpen>[0]) => Promise<SendResult>,
};

/** bigint min/max (Math.min does not take bigint). */
function bigMin(a: bigint, b: bigint): bigint {
  if (b < a) return b;
  return a;
}
function bigMax(a: bigint, b: bigint): bigint {
  if (b > a) return b;
  return a;
}

export type PassResult = { planned: number; sent: number; skipped: Record<string, number> };

async function notify(accountId: string, kind: string, message: string): Promise<void> {
  await db.insert(notifications).values({ accountId, kind, body: { message } });
}

const setRule = (accountId: string, v: Partial<typeof autoreloadRules.$inferInsert>) =>
  db
    .update(autoreloadRules)
    .set({ ...v, updatedAt: new Date() })
    .where(eq(autoreloadRules.accountId, accountId));

/** pending → active once the chain shows the permission; cleared → key deleted once the uninstall confirms. */
async function reconcileInstallState(rule: RuleRow, address: Address): Promise<RuleRow['status']> {
  if (rule.status === 'pending') {
    if (!(await keeperDeps.installed(address))) return 'pending';
    const [log] = await db
      .select({ details: auditLog.details })
      .from(auditLog)
      .where(
        and(eq(auditLog.action, 'autoreload.PolicyInstalled'), eq(auditLog.subject, address.toLowerCase())),
      )
      .orderBy(desc(auditLog.createdAt))
      .limit(1);
    const tx = (log?.details as { tx?: string } | null)?.tx;
    await setRule(rule.accountId, { status: 'active', installedTx: (tx as Hex | undefined) ?? null });
    return 'active';
  }
  if (rule.status === 'cleared' && rule.sessionKeyEnc && !(await keeperDeps.installed(address)))
    await setRule(rule.accountId, { sessionKeyEnc: null });
  return rule.status;
}

/** Settles the in-flight op: marks its order `auto` on success, clears it on failure or timeout. */
async function settlePending(rule: RuleRow, now: Date): Promise<'busy' | 'done'> {
  if (!rule.pendingOpHash) return 'done';
  const r = await keeperDeps.receipt(rule.pendingOpHash);
  if (!r) {
    if (rule.pendingAt && now.getTime() - rule.pendingAt.getTime() > PENDING_OP_TIMEOUT_MS) {
      await setRule(rule.accountId, {
        pendingOpHash: null,
        pendingOrderRef: null,
        pendingAt: null,
        lastSkip: 'op_dropped',
      });
      return 'done';
    }
    return 'busy';
  }
  if (r.success) {
    const rows = await db
      .select({ id: reloadOrders.id })
      .from(reloadOrders)
      .where(
        and(eq(reloadOrders.cardId, rule.cardId), eq(reloadOrders.openedTx, r.txHash.toLowerCase() as Hex)),
      );
    if (rows.length === 0) return 'busy'; // the indexer has not seen the Opened log yet
    const e = keeperDeps.escrow();
    for (const row of rows)
      if ((await e.orderRef(row.id))?.toLowerCase() === rule.pendingOrderRef?.toLowerCase())
        await db.update(reloadOrders).set({ auto: true }).where(eq(reloadOrders.id, row.id));
  }
  await setRule(rule.accountId, {
    pendingOpHash: null,
    pendingOrderRef: null,
    pendingAt: null,
    ...(r.success ? {} : { lastSkip: 'op_failed' }),
  });
  return 'done';
}

/**
 * One keeper pass (every AUTORELOAD_PASS_MS). For each active rule with no open order for its card: read the card
 * balance (written to card_balances), plan with R1, and send `ReloadEscrow.open` from the user's account signed by the
 * session key, sponsored under purpose `reload`. Each rule is isolated (KEEP-1); at most AUTORELOAD_MAX_PER_PASS
 * sends per pass (KEEP-3).
 */
export async function autoreloadPass(now: Date): Promise<PassResult> {
  const out: PassResult = { planned: 0, sent: 0, skipped: {} };
  const skip = async (rule: RuleRow | null, reason: string) => {
    out.skipped[reason] = (out.skipped[reason] ?? 0) + 1;
    if (rule && rule.lastSkip !== reason) await setRule(rule.accountId, { lastSkip: reason }).catch(() => {});
  };
  if (!keeperDeps.enabled()) {
    out.skipped.disabled = 1;
    return out;
  }
  const rules = await db
    .select()
    .from(autoreloadRules)
    .where(inArray(autoreloadRules.status, ['pending', 'active', 'cleared']))
    .orderBy(autoreloadRules.updatedAt);
  const live = rules.filter((r) => r.status !== 'cleared' || r.sessionKeyEnc !== null);
  for (const rule of live) {
    try {
      const [acct] = await db
        .select({ address: accounts.address, frozen: accounts.frozen })
        .from(accounts)
        .where(eq(accounts.id, rule.accountId));
      if (!acct) {
        await skip(rule, 'account_gone');
        continue;
      }
      const address = getAddress(acct.address);
      // R11: expiry first (no chain call needed)
      if (rule.status !== 'cleared' && rule.expiresAt.getTime() <= now.getTime()) {
        await setRule(rule.accountId, { status: 'expired', sessionKeyEnc: null });
        await notify(rule.accountId, 'autoreload_expired', EXPIRED_NOTICE);
        await skip(null, 'expired');
        continue;
      }
      if (
        rule.status === 'active' &&
        !rule.expiryNoticeAt &&
        rule.expiresAt.getTime() - now.getTime() <= EXPIRY_NOTICE_MS
      ) {
        await setRule(rule.accountId, { expiryNoticeAt: now });
        await notify(rule.accountId, 'autoreload_expiring', EXPIRY_NOTICE);
      }
      const status = await reconcileInstallState(rule, address);
      if (status !== 'active') {
        await skip(null, status === 'cleared' ? 'cleared' : 'not_installed');
        continue;
      }
      if ((await settlePending(rule, now)) === 'busy') {
        await skip(rule, 'op_pending');
        continue;
      }
      // R12: frozen card, frozen account or a risk refusal
      const [card] = await db.select().from(cards).where(eq(cards.id, rule.cardId));
      if (!card?.cardRef || !card.providerCardId) {
        await skip(rule, 'card_gone');
        continue;
      }
      if (card.status === 'frozen' || acct.frozen) {
        await skip(rule, 'card_frozen');
        continue;
      }
      if (card.status !== 'issued') {
        await skip(rule, 'card_not_issued');
        continue;
      }
      const risk = await keeperDeps.risk(rule.accountId);
      if (!risk.ok) {
        await skip(rule, `risk:${risk.reason}`);
        continue;
      }
      // R7: never with an open order (manual or auto) for this card
      const [open] = await db
        .select({ id: reloadOrders.id })
        .from(reloadOrders)
        .where(and(eq(reloadOrders.cardId, card.id), eq(reloadOrders.status, 'open')))
        .limit(1);
      if (open) {
        await skip(rule, 'order_open');
        continue;
      }
      // BACKLOG 56: the sponsor's reload gate (any open order of the account, or a recent refund)
      const gate = await reloadOpenRefusal(rule.accountId, now);
      if (gate) {
        await skip(rule, gate.code === 'SPONSOR_RELOAD_OPEN' ? 'order_open' : 'refund_cooldown');
        continue;
      }
      // R9: a fresh balance or nothing
      const bal = await keeperDeps.balance(card.providerCardId);
      await db
        .insert(cardBalances)
        .values({ cardId: card.id, at: bal.at, balance: bal.balanceMicros.toString() })
        .onConflictDoNothing();
      if (now.getTime() - bal.at.getTime() > BALANCE_MAX_AGE_MS) {
        await skip(rule, 'stale_balance');
        continue;
      }
      const e = keeperDeps.escrow();
      const [lim, chainNow] = await Promise.all([e.limits(), e.chainNow()]);
      const day = utcDayOf(chainNow);
      const [usedA, usedG, spent] = await Promise.all([
        e.usedAccountDay(address, day),
        e.usedGlobalDay(day),
        keeperDeps.spentOnDay(address, day),
      ]);
      const left = (cap: bigint, used: bigint) => (cap > used ? cap - used : 0n);
      const minCfg = keeperDeps.minReload();
      const amount = planReload({
        balance: bal.balanceMicros,
        floor: BigInt(rule.floor),
        target: BigInt(rule.target),
        maxPerReload: bigMin(BigInt(rule.maxPerReload), lim.maxPerReload),
        dailyCapLeft: left(BigInt(rule.dailyCap), spent),
        accountDayCapLeft: left(lim.maxPerAccountDay, usedA),
        globalDayCapLeft: left(lim.maxGlobalDay, usedG),
        minReload: bigMax(lim.minReload, minCfg),
      });
      if (amount === 0n) {
        await skip(rule, 'no_reload');
        continue;
      }
      out.planned++;
      if (out.sent >= keeperDeps.maxPerPass()) {
        await skip(rule, 'quota');
        continue;
      }
      const q = await e.quote(amount);
      const usdc = await keeperDeps.usdcState(await e.usdc(), address, e.address);
      if (usdc.balance < q.total) {
        await skip(rule, 'usdc_low');
        continue;
      }
      if (usdc.allowance < q.total) {
        await skip(rule, 'allowance');
        continue;
      }
      const key = loadSessionKey(rule); // throws on a bad row: KEEP-1 isolates it below
      const orderRef = orderRefOf(rule.accountId, card.id);
      const res = await keeperDeps.send({
        accountId: rule.accountId,
        sender: address,
        key,
        escrow: e.address,
        cardRef: card.cardRef,
        amount,
        orderRef,
        day,
        now,
      });
      if (res.status === 'no_budget') {
        // R10: paused, never an unsponsored op; tell the user once per pause
        if (!rule.pausedNoticeAt) {
          await setRule(rule.accountId, { pausedNoticeAt: now });
          await notify(rule.accountId, 'autoreload_paused', PAUSED_NOTICE);
        }
        await skip(rule, 'no_budget');
        continue;
      }
      if (res.status === 'refused') {
        logger.warn({ accountId: rule.accountId, reason: res.reason }, 'autoreload: op refused');
        // safety table: a paused escrow makes `open` revert; record it and retry next pass
        await skip(rule, /paused/i.test(res.reason) ? 'escrow_paused' : 'op_refused');
        continue;
      }
      await setRule(rule.accountId, {
        pendingOpHash: res.opHash,
        pendingOrderRef: orderRef,
        pendingAt: now,
        pausedNoticeAt: null,
        lastSkip: null,
      });
      out.sent++;
    } catch (err) {
      logger.warn({ accountId: rule.accountId, err: (err as Error).message }, 'autoreload: rule skipped');
      await skip(rule, 'bad_rule');
    }
  }
  if (out.sent > 0 || Object.keys(out.skipped).length > 0) logger.info({ ...out }, 'autoreload: pass');
  return out;
}

/** autoreload.get: today's on-chain spend for the account (0 when unreadable). */
export async function todaySpent(address: Address): Promise<bigint> {
  try {
    const e = keeperDeps.escrow();
    return await keeperDeps.spentOnDay(address, utcDayOf(await e.chainNow()));
  } catch {
    return 0n;
  }
}
