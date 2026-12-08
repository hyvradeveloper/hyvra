import { and, eq, type SQL } from 'drizzle-orm';
import { type Address, zeroAddress } from 'viem';
import {
  accounts,
  auditLog,
  cards,
  floats,
  hyperLinks,
  reloadOrders,
  rewardLeaves,
  usdcInflows,
} from '../../db/schema';
import type { Tx } from '../../db/types';
import { appEpochOf, lockStatus, ownerOf, setStatus } from '../runner/epochStatus';
import type { IndexedLog, SourceKey } from './abis';
import { snapshot, type Undo } from './pending';

export type { IndexedLog } from './abis';
export type { Undo } from './pending';

/** Everything a handler may need that is read from the chain BEFORE the DB transaction (kept short and pure). */
export type HandlerCtx = {
  /** Block timestamp of a block that holds a log. */
  blockTime: (blockNumber: number) => Date;
  /** Prefetched chain reads by key (`tier:<account>:<block>`, `float:<block>`). */
  reads: Map<string, unknown>;
  tokens: { usdc: Address; khype: Address };
  chainId: number;
};

/** A log we decided not to apply (unknown account or order). Recorded as risk_events kind indexer_skip. */
export class SkipError extends Error {}

export type Handler = (log: IndexedLog, tx: Tx, ctx: HandlerCtx) => Promise<Undo[]>;

const hex = (v: unknown) => String(v).toLowerCase() as `0x${string}`;
const big = (v: unknown) => BigInt(v as bigint);

async function accountId(tx: Tx, address: unknown): Promise<string> {
  const [row] = await tx
    .select({ id: accounts.id })
    .from(accounts)
    .where(eq(accounts.address, hex(address)));
  if (!row) throw new SkipError('unknown account');
  return row.id;
}

/** audit_log row for an event the app only records (the keeper reads that state on chain). */
/**
 * BACKLOG 71.5: bigints become decimal strings at any depth. A top-level-only conversion left the nested
 * AutoReloadPolicy.PolicyInstalled `config` tuple (uint128 floor, target, dailyCap) as bigints, and the jsonb insert
 * threw "JSON.stringify cannot serialize BigInt" in the worker on every policy install.
 */
export function jsonSafe(v: unknown): unknown {
  if (typeof v === 'bigint') return v.toString();
  if (Array.isArray(v)) return v.map(jsonSafe);
  if (v && typeof v === 'object')
    return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, jsonSafe(x)]));
  return v;
}

async function audit(
  tx: Tx,
  log: IndexedLog,
  subject?: unknown,
  extra: Record<string, unknown> = {},
): Promise<Undo[]> {
  const details = jsonSafe(log.args) as Record<string, unknown>;
  const [row] = await tx
    .insert(auditLog)
    .values({
      actor: 'indexer',
      action: `${log.contract}.${log.eventName}`,
      subject: subject === undefined ? null : String(subject).toLowerCase(),
      details: {
        ...details,
        ...extra,
        block: log.blockNumber,
        tx: log.transactionHash,
        logIndex: log.logIndex,
      },
    })
    .returning({ id: auditLog.id });
  return row ? [{ table: 'audit_log', key: { id: row.id }, before: null }] : [];
}

async function setOrderStatus(tx: Tx, log: IndexedLog, status: 'filled' | 'refunded'): Promise<Undo[]> {
  const id = big(log.args.id);
  const u = await snapshot(tx, 'reload_orders', { id });
  if (!u.before) throw new SkipError('unknown reload order');
  await tx
    .update(reloadOrders)
    .set({ status, settledTx: hex(log.transactionHash) })
    .where(eq(reloadOrders.id, id));
  return [u];
}

/** Guardian veto: the only epoch edge the indexer owns is published -> vetoed (runner/epochStatus.ts). */
async function vetoEpoch(tx: Tx, chainEpoch: number): Promise<Undo[]> {
  const epoch = await appEpochOf(tx, chainEpoch);
  if (epoch === null) return []; // not published yet: the runner's checkVeto owns posted -> vetoed
  if (ownerOf(await lockStatus(tx, epoch), 'vetoed') !== 'indexer') return []; // already vetoed
  const u = await snapshot(tx, 'epochs', { epoch });
  await setStatus(tx, epoch, 'vetoed', 'indexer');
  return [u];
}

async function setLink(
  tx: Tx,
  log: IndexedLog,
  set: Partial<typeof hyperLinks.$inferInsert>,
): Promise<Undo[]> {
  const id = await accountId(tx, log.args.account);
  const u = await snapshot(tx, 'hyper_links', { accountId: id });
  if (u.before) await tx.update(hyperLinks).set(set).where(eq(hyperLinks.accountId, id));
  else await tx.insert(hyperLinks).values({ accountId: id, ...set });
  return [u];
}

async function setTier(log: IndexedLog, tx: Tx, ctx: HandlerCtx): Promise<Undo[]> {
  const id = await accountId(tx, log.args.account);
  const tier = ctx.reads.get(`tier:${hex(log.args.account)}:${log.blockNumber}`);
  if (typeof tier !== 'number') throw new SkipError('tierOf read failed');
  const u = await snapshot(tx, 'accounts', { id });
  await tx.update(accounts).set({ tier }).where(eq(accounts.id, id));
  // tier after the event and the block time: the reward engine takes the minimum over the epoch from these rows (ind2-L1)
  const at = ctx.blockTime(log.blockNumber).toISOString();
  return [u, ...(await audit(tx, log, log.args.account, { tier, at }))];
}

/** Route of a claimed asset (native HYPE is the zero address). */
export function routeOfAsset(asset: unknown, tokens: HandlerCtx['tokens']): string | null {
  const a = hex(asset);
  if (a === zeroAddress) return 'elysium:HYPE';
  if (a === tokens.usdc.toLowerCase()) return 'elysium:USDC';
  if (a === tokens.khype.toLowerCase()) return 'elysium:kHYPE';
  return null;
}

export const HANDLERS: Partial<Record<`${SourceKey}:${string}`, Handler>> = {
  // ---------------- ReloadEscrow
  'escrow:Opened': async (log, tx) => {
    const account = await accountId(tx, log.args.account);
    const id = big(log.args.id);
    const [card] = await tx
      .select({ id: cards.id })
      .from(cards)
      .where(eq(cards.cardRef, hex(log.args.cardRef)));
    const u = await snapshot(tx, 'reload_orders', { id });
    const row = {
      accountId: account,
      cardId: card?.id ?? null,
      amount: big(log.args.amount).toString(),
      fee: big(log.args.fee).toString(),
      status: 'open',
      openedTx: hex(log.transactionHash),
      deadline: new Date(Number(big(log.args.deadline)) * 1000),
    };
    await tx
      .insert(reloadOrders)
      .values({ id, ...row })
      .onConflictDoUpdate({ target: reloadOrders.id, set: row });
    return [u];
  },
  'escrow:Filled': (log, tx) => setOrderStatus(tx, log, 'filled'),
  'escrow:Refunded': (log, tx) => setOrderStatus(tx, log, 'refunded'),
  'escrow:CardBound': (log, tx) => audit(tx, log, log.args.account),
  'escrow:Paused': (log, tx) => audit(tx, log),
  'escrow:Unpaused': (log, tx) => audit(tx, log),

  // ---------------- RewardDistributor
  // BACKLOG 74: audit only. The runner owns draft -> posted (after its own receipt); a replayed Posted log must never
  // move a published epoch back to posted.
  'distributor:EpochPosted': (log, tx) => audit(tx, log),
  'distributor:EpochVetoed': async (log, tx) => [
    ...(await vetoEpoch(tx, Number(log.args.epoch))),
    ...(await audit(tx, log)),
  ],
  'distributor:Claimed': async (log, tx, ctx) => {
    const id = await accountId(tx, log.args.account);
    // log.args.epoch is the CHAIN epoch; reward_leaves are keyed by the app epoch
    const epoch = await appEpochOf(tx, Number(log.args.epoch));
    const route = routeOfAsset(log.args.asset, ctx.tokens);
    const undo: Undo[] = [];
    if (route && epoch !== null) {
      const key = { epoch, accountId: id, route };
      const u = await snapshot(tx, 'reward_leaves', key);
      if (u.before) {
        const w = and(
          eq(rewardLeaves.epoch, epoch),
          eq(rewardLeaves.accountId, id),
          eq(rewardLeaves.route, route),
        ) as SQL;
        await tx.update(rewardLeaves).set({ status: 'claimed' }).where(w);
        undo.push(u);
      }
    }
    return [...undo, ...(await audit(tx, log, log.args.account))];
  },
  'distributor:Swept': (log, tx) => audit(tx, log),

  // ---------------- RewardVault
  'vault:Draw': async (log, tx, ctx) => {
    const balance = ctx.reads.get(`float:${log.blockNumber}`);
    const undo: Undo[] = [];
    if (typeof balance === 'bigint') {
      const row = {
        chain: 'elysium',
        asset: 'USDC',
        balance: balance.toString(),
        at: ctx.blockTime(log.blockNumber),
      };
      await tx.insert(floats).values(row);
      undo.push({ table: 'floats', key: row, before: null });
    }
    return [...undo, ...(await audit(tx, log))];
  },
  'vault:Paused': (log, tx) => audit(tx, log),
  'vault:Unpaused': (log, tx) => audit(tx, log),

  // ---------------- FeeSplitter
  'splitter:Split': (log, tx) => audit(tx, log),

  // ---------------- HyperAddressRegistry
  'registry:Linked': (log, tx, ctx) =>
    setLink(tx, log, {
      hyperAddress: hex(log.args.hyperAddress),
      linkedAt: ctx.blockTime(log.blockNumber),
      pendingAddress: null,
      pendingUntil: null,
    }),
  'registry:ChangeRequested': (log, tx) =>
    setLink(tx, log, {
      pendingAddress: hex(log.args.hyperAddress),
      pendingUntil: new Date(Number(big(log.args.pendingUntil)) * 1000),
    }),
  'registry:ChangeConfirmed': (log, tx, ctx) =>
    setLink(tx, log, {
      hyperAddress: hex(log.args.hyperAddress),
      linkedAt: ctx.blockTime(log.blockNumber),
      pendingAddress: null,
      pendingUntil: null,
    }),
  'registry:ChangeCancelled': (log, tx) => setLink(tx, log, { pendingAddress: null, pendingUntil: null }),
  'registry:Unlinked': (log, tx) =>
    setLink(tx, log, {
      hyperAddress: null,
      sig: null,
      linkedAt: null,
      pendingAddress: null,
      pendingUntil: null,
    }),

  // ---------------- NumberRegistry
  'numbers:NumberRegistered': async (log, tx) => {
    const id = await accountId(tx, log.args.account);
    const u = await snapshot(tx, 'accounts', { id });
    await tx
      .update(accounts)
      .set({ number: String(log.args.number).padStart(8, '0') })
      .where(eq(accounts.id, id));
    return [u];
  },

  // ---------------- AutoReloadPolicy (the keeper reads the policy on chain; the app only records it)
  'autoreload:PolicyInstalled': (log, tx) => audit(tx, log, log.args.account),
  'autoreload:PolicyUninstalled': (log, tx) => audit(tx, log, log.args.account),

  // ---------------- HYVRStaking (phase 2: registered only when STAKING_ADDRESS is set)
  'staking:Staked': setTier,
  'staking:UnstakeStarted': setTier,
  'staking:Unstaked': setTier,
  'staking:PerksFunded': (log, tx) => audit(tx, log),

  // ---------------- USDC Transfer into a known account (R4 inflow screening, BACKLOG 42)
  'usdc:Transfer': async (log, tx, ctx) => {
    await accountId(tx, log.args.to); // the fetch filters on known accounts; a removed one is skipped
    const key = { chainId: ctx.chainId, txHash: hex(log.transactionHash), logIndex: log.logIndex };
    const fresh = await tx
      .insert(usdcInflows)
      .values({
        ...key,
        blockNumber: log.blockNumber,
        fromAddress: hex(log.args.from),
        toAddress: hex(log.args.to),
        amount: big(log.args.value).toString(),
        at: ctx.blockTime(log.blockNumber),
      })
      .onConflictDoNothing()
      .returning({ n: usdcInflows.logIndex });
    return fresh.length ? [{ table: 'usdc_inflows', key, before: null }] : [];
  },
};

/** Events whose handler needs `tierOf(account)` at the log's block. */
export const TIER_EVENTS = ['Staked', 'UnstakeStarted', 'Unstaked'];
