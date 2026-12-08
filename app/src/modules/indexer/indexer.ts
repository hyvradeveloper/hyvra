import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import { type Address, erc20Abi, getAddress, type Hex, type Log, parseAbiItem } from 'viem';
import { config } from '../../config';
import { db as defaultDb } from '../../db/client';
import { accounts, indexedLogs, riskEvents } from '../../db/schema';
import type { Db } from '../../db/types';
import { sendAlert } from '../../lib/alerts';
import { type ContractKey, contractAddresses } from '../../lib/contracts';
import { logger as defaultLogger } from '../../lib/logger';
import { getRedis } from '../../lib/redis';
import { logsClient } from '../../lib/viem';
import { hyvrStakingAbi } from '../../shared/abi';
import { decodeLog, type IndexedLog, type SourceKey, USDC_KEY } from './abis';
import { type BlockRef, pushRecent, RECENT_KEEP, readCursor, writeCursor, writeStatus } from './cursor';
import { HANDLERS, type HandlerCtx, SkipError, TIER_EVENTS } from './handlers';
import { encodeUndo, rollbackAbove } from './pending';

/** Spec section 1: no pending-tx subscriptions on Elysium, so the indexer polls logs every 250 ms. */
export const POLL_MS = 250;
export const MIN_CHUNK = 10;
export const MAX_BACKOFFS = 5;
export const LOCK_KEY = 'lock:indexer';
export const LOCK_TTL_MS = 15_000;
/** No new block for this long raises `indexer_stall` and the API marks reads stale. */
export const STALL_MS = 10_000;
/** Recipients per USDC Transfer getLogs call (an OR list on the `to` topic). */
export const INFLOW_TO_BATCH = 100;
const TRANSFER = parseAbiItem('event Transfer(address indexed from, address indexed to, uint256 value)');

/** The slice of a viem public client the indexer needs (mockable). */
export interface IndexerClient {
  getBlockNumber(): Promise<bigint>;
  getBlock(args: {
    blockNumber: bigint;
  }): Promise<{ number: bigint | null; hash: Hex | null; timestamp: bigint }>;
  getLogs(args: { address: Address[]; fromBlock: bigint; toBlock: bigint }): Promise<Log[]>;
  /** `token` Transfer logs whose `to` is in the list (R4 inflow screening). */
  getTransfersTo(args: { token: Address; to: Address[]; fromBlock: bigint; toBlock: bigint }): Promise<Log[]>;
  readTier(account: Address, blockNumber: bigint): Promise<number>;
  readBalance(token: Address, holder: Address, blockNumber: bigint): Promise<bigint>;
}

type Logger = Pick<typeof defaultLogger, 'info' | 'warn' | 'error'>;

export interface IndexerDeps {
  client: IndexerClient;
  db: Db;
  redis: Pick<Redis, 'set' | 'eval'>;
  /** Contracts by key; `addresses` is their list (getLogs filter). */
  contracts: Partial<Record<ContractKey, Address>>;
  addresses: Address[];
  chainId: number;
  deployBlock: number;
  confirmations: number;
  logChunk: number;
  tokens: HandlerCtx['tokens'];
  sleep?: (ms: number) => Promise<void>;
  logger?: Logger;
  lockKey?: string;
  lockTtlMs?: number;
  pollMs?: number;
  /** Throws when the lock was lost; checked before every commit. */
  guard?: () => void;
}

export type RunResult = { from: number; to: number; logs: number; reorg: boolean; head: number };

export function viemIndexerClient(
  contracts = contractAddresses(),
  c: Pick<typeof logsClient, 'getBlockNumber' | 'getBlock' | 'getLogs' | 'readContract'> = logsClient,
): IndexerClient {
  const logsClient = c;
  return {
    getBlockNumber: () => logsClient.getBlockNumber({ cacheTime: 0 }),
    getBlock: ({ blockNumber }) => logsClient.getBlock({ blockNumber }),
    getLogs: ({ address, fromBlock, toBlock }) =>
      logsClient.getLogs({ address, fromBlock, toBlock }) as Promise<Log[]>,
    getTransfersTo: ({ token, to, fromBlock, toBlock }) =>
      // the generic event typing does not survive the Pick<> above; the call shape is viem's getLogs with an event
      logsClient.getLogs({
        address: token,
        event: TRANSFER,
        args: { to },
        fromBlock,
        toBlock,
      } as never) as Promise<Log[]>,
    async readTier(account, blockNumber) {
      if (!contracts.staking) throw new Error('staking not configured');
      const tier = await logsClient.readContract({
        address: contracts.staking,
        abi: hyvrStakingAbi,
        functionName: 'tierOf',
        args: [account],
        blockNumber,
      });
      return Number(tier);
    },
    readBalance: (token, holder, blockNumber) =>
      logsClient.readContract({
        address: token,
        abi: erc20Abi,
        functionName: 'balanceOf',
        args: [holder],
        blockNumber,
      }),
  };
}

export function defaultDeps(): IndexerDeps {
  const contracts = contractAddresses();
  return {
    client: viemIndexerClient(contracts),
    db: defaultDb,
    redis: getRedis(),
    contracts,
    addresses: Object.values(contracts),
    chainId: config.CHAIN_ID,
    deployBlock: config.DEPLOY_BLOCK,
    confirmations: config.INDEXER_CONFIRMATIONS,
    logChunk: config.LOG_CHUNK,
    tokens: { usdc: getAddress(config.USDC_ADDRESS), khype: getAddress(config.KHYPE_ADDRESS) },
  };
}

// ---------------------------------------------------------------- RPC errors

/** Rate limiting: back off and retry the same range (never shrink). */
const RATE_ERR = /429|rate.?limit|too many requests|compute units|throttl/i;
/** Range / result-size limits: halve the window. */
const RANGE_ERR =
  /block range|range (is )?too (large|wide|big)|query returned more than|-32005|too many results|log response size|response size (exceeded|limit)|exceed(s|ed)? (the )?max(imum)? (block )?range|up to a \d+ block/i;
const errText = (e: unknown) =>
  e instanceof Error ? `${e.message} ${(e as { details?: string }).details ?? ''}` : String(e);
export const isRateLimitError = (e: unknown) => RATE_ERR.test(errText(e));
export const isRangeError = (e: unknown) => !isRateLimitError(e) && RANGE_ERR.test(errText(e));

export class LockLostError extends Error {
  constructor() {
    super('indexer lock lost');
  }
}

const sleeper = (deps: IndexerDeps) =>
  deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

/**
 * R3: getLogs for [from, min(from+chunk-1, head)], halving on a range error, backing off on 429. `inflowTo` adds the
 * USDC Transfer logs into those accounts over the same range (BACKLOG 42), under the same retry rules.
 */
export async function fetchChunk(
  deps: IndexerDeps,
  from: number,
  head: number,
  size: number,
  inflowTo: Address[] = [],
) {
  let chunk = size;
  let backoffs = 0;
  for (;;) {
    deps.guard?.();
    const to = Math.min(from + chunk - 1, head);
    try {
      const logs = await deps.client.getLogs({
        address: deps.addresses,
        fromBlock: BigInt(from),
        toBlock: BigInt(to),
      });
      for (let i = 0; i < inflowTo.length; i += INFLOW_TO_BATCH) {
        deps.guard?.();
        logs.push(
          ...(await deps.client.getTransfersTo({
            token: deps.tokens.usdc,
            to: inflowTo.slice(i, i + INFLOW_TO_BATCH),
            fromBlock: BigInt(from),
            toBlock: BigInt(to),
          })),
        );
      }
      return { logs, to, chunk };
    } catch (err) {
      if (isRateLimitError(err)) {
        if (backoffs >= MAX_BACKOFFS) throw err;
        const wait = Math.min(250 * 2 ** backoffs++, 8_000);
        deps.logger?.warn({ wait }, 'indexer: rate limited; retrying the same range');
        await sleeper(deps)(wait);
        continue;
      }
      if (!isRangeError(err) || chunk <= MIN_CHUNK) throw err;
      chunk = Math.max(MIN_CHUNK, Math.floor(chunk / 2));
      deps.logger?.warn({ chunk }, 'indexer: halving the getLogs range');
    }
  }
}

async function hashAt(deps: IndexerDeps, n: number): Promise<string | null> {
  try {
    const b = await deps.client.getBlock({ blockNumber: BigInt(n) });
    return b.hash?.toLowerCase() ?? null;
  } catch {
    return null;
  }
}

/** Newest stored block whose hash still matches the chain. */
async function findAncestor(deps: IndexerDeps, recent: BlockRef[], head: number): Promise<number | null> {
  for (const ref of [...recent].reverse()) {
    if (ref.number > head) continue;
    if ((await hashAt(deps, ref.number)) === ref.hash.toLowerCase()) return ref.number;
  }
  return null;
}

type Decoded = { raw: Log; log: IndexedLog | null; error?: string };

/**
 * One indexing pass: reorg check against the stored hash window, then every log up to the head. Logs within
 * `confirmations` of the head are applied provisionally; each handler returns its undo journal so a reorg rolls the
 * rows back. Call it under the indexer lock (runLoop does).
 */
export async function runOnce(deps: IndexerDeps): Promise<RunResult> {
  const { client, db } = deps;
  const head = Number(await client.getBlockNumber());
  let cursor = await readCursor(db, deps.deployBlock);
  let reorg = false;

  const top = cursor.recent[cursor.recent.length - 1];
  if (top && (top.number > head || (await hashAt(deps, top.number)) !== top.hash.toLowerCase())) {
    const ancestor = await findAncestor(deps, cursor.recent, head);
    if (ancestor === null) {
      await sendAlert(
        'indexer_no_ancestor',
        'critical',
        'indexer: reorg deeper than the hash window; halted',
        {
          oldest: cursor.recent[0]?.number,
          top: top.number,
        },
      );
      throw new Error('indexer: no common ancestor in the stored window');
    }
    const base = cursor;
    cursor = await db.transaction(async (tx) => {
      const undone = await rollbackAbove(tx, deps.chainId, ancestor);
      const next = { last: ancestor, recent: base.recent.filter((r) => r.number <= ancestor) };
      await writeCursor(tx, next);
      deps.guard?.();
      deps.logger?.warn({ ancestor, from: top.number, undone }, 'indexer: reorg, rolled back');
      return next;
    });
    reorg = true;
  }

  const byAddress = new Map<string, SourceKey>(
    Object.entries(deps.contracts).map(([k, a]) => [String(a).toLowerCase(), k as ContractKey]),
  );
  byAddress.set(deps.tokens.usdc.toLowerCase(), USDC_KEY);
  // R4 (BACKLOG 42): USDC transfers into the accounts known at the start of the pass are indexed with their block time
  const inflowTo = (await db.select({ a: accounts.address }).from(accounts)).map((r) => getAddress(r.a));
  const first = cursor.last + 1;
  let from = first;
  let total = 0;
  let size = deps.logChunk;
  while (from <= head) {
    const { logs, to, chunk } = await fetchChunk(deps, from, head, size, inflowTo);
    size = chunk;

    // the dense hash window for reorg detection, and block times
    const blocks = new Map<number, { hash: string; time: Date }>();
    const getB = async (n: number) => {
      const b = await client.getBlock({ blockNumber: BigInt(n) });
      if (!b.hash) throw new Error(`indexer: block ${n} has no hash yet`);
      const v = { hash: b.hash.toLowerCase(), time: new Date(Number(b.timestamp) * 1000) };
      blocks.set(n, v);
      return v;
    };
    let recent = cursor.recent;
    for (let n = Math.max(from, to - RECENT_KEEP + 1); n <= to; n++)
      recent = pushRecent(recent, { number: n, ...(await getB(n)) });
    recent = recent.map((r) => ({ number: r.number, hash: r.hash }));
    // a log whose block hash differs from the block we just read means a reorg is in flight: retry next pass
    for (const l of logs) {
      const b = blocks.get(Number(l.blockNumber));
      if (b && b.hash !== String(l.blockHash).toLowerCase()) {
        deps.logger?.warn(
          { block: Number(l.blockNumber) },
          'indexer: block changed during the pass; retrying',
        );
        return { from: first, to: from - 1, logs: total, reorg, head };
      }
    }

    const sorted = [...logs].sort(
      (a, b) =>
        Number((a.blockNumber ?? 0n) - (b.blockNumber ?? 0n)) || (a.logIndex ?? 0) - (b.logIndex ?? 0),
    );
    const decoded: Decoded[] = sorted.map((raw) => {
      try {
        return { raw, log: decodeLog(raw, byAddress) };
      } catch (err) {
        return { raw, log: null, error: err instanceof Error ? err.name : 'decode' };
      }
    });

    // chain reads first, so the transaction stays short
    const reads = new Map<string, unknown>();
    for (const d of decoded) {
      const l = d.log;
      if (!l) continue;
      if (!blocks.has(l.blockNumber)) await getB(l.blockNumber);
      if (l.contract === 'staking' && TIER_EVENTS.includes(l.eventName)) {
        const k = `tier:${String(l.args.account).toLowerCase()}:${l.blockNumber}`;
        if (!reads.has(k))
          await client
            .readTier(getAddress(String(l.args.account)), BigInt(l.blockNumber))
            .then((v) => reads.set(k, v))
            .catch((err) => deps.logger?.warn({ err: String(err) }, 'indexer: tierOf read failed'));
      }
      if (l.contract === 'vault' && l.eventName === 'Draw' && deps.contracts.vault) {
        const k = `float:${l.blockNumber}`;
        if (!reads.has(k))
          await client
            .readBalance(deps.tokens.usdc, deps.contracts.vault, BigInt(l.blockNumber))
            .then((v) => reads.set(k, v))
            .catch((err) => deps.logger?.warn({ err: String(err) }, 'indexer: vault balance read failed'));
      }
    }
    const ctx: HandlerCtx = {
      blockTime: (n) => blocks.get(n)?.time ?? new Date(0),
      reads,
      tokens: deps.tokens,
      chainId: deps.chainId,
    };

    deps.guard?.();
    cursor = await db.transaction(async (tx) => {
      for (const d of decoded) {
        const raw = d.raw;
        const l = d.log;
        const base = {
          chainId: deps.chainId,
          blockNumber: Number(raw.blockNumber),
          blockHash: String(raw.blockHash).toLowerCase(),
          logIndex: Number(raw.logIndex),
          txHash: String(raw.transactionHash).toLowerCase(),
          contract: l?.contract ?? String(raw.address).toLowerCase(),
          event: l?.eventName ?? '?',
        };
        // R6: the unique key makes a second apply a no-op
        const fresh = await tx
          .insert(indexedLogs)
          .values(base)
          .onConflictDoNothing()
          .returning({ n: indexedLogs.logIndex });
        if (fresh.length === 0) continue;
        const handler = l ? HANDLERS[`${l.contract}:${l.eventName}`] : undefined;
        let reason: string | null = l ? null : `undecodable log (${d.error})`;
        if (l && handler) {
          try {
            // savepoint: a failing handler leaves nothing behind and the pass continues (KEEP-1)
            const undo = await tx.transaction((sp) => handler(l, sp, ctx));
            await tx
              .update(indexedLogs)
              .set({ undo: encodeUndo(undo) })
              .where(
                and(
                  eq(indexedLogs.chainId, base.chainId),
                  eq(indexedLogs.txHash, base.txHash),
                  eq(indexedLogs.logIndex, base.logIndex),
                ),
              );
          } catch (err) {
            reason = err instanceof SkipError ? err.message : 'handler error';
            if (!(err instanceof SkipError))
              deps.logger?.error({ err, event: base.event }, 'indexer: handler failed');
          }
        }
        if (reason) {
          // R7: recorded and skipped; the rest of the pass applies
          await tx.insert(riskEvents).values({
            kind: 'indexer_skip',
            action: 'skipped',
            detail: {
              reason,
              block: base.blockNumber,
              tx: base.txHash,
              logIndex: base.logIndex,
              event: base.event,
            },
          });
        }
      }
      const next = { last: to, recent };
      await writeCursor(tx, next);
      deps.guard?.(); // lock still ours -> commit; otherwise throw and roll back
      return next;
    });
    total += decoded.length;
    from = to + 1;
  }
  return { from: first, to: cursor.last, logs: total, reorg, head };
}

const RENEW = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], ARGV[2]) else return 0 end`;
const RELEASE = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end`;

/**
 * R8: polls every POLL_MS while holding `lock:indexer` (renewed every third of its TTL). A second instance waits for
 * the lock. Raises `indexer_stall` when the head does not move for STALL_MS and keeps `indexer:status` current.
 */
export async function runLoop(deps: IndexerDeps, signal: AbortSignal): Promise<void> {
  const key = deps.lockKey ?? LOCK_KEY;
  const ttl = deps.lockTtlMs ?? LOCK_TTL_MS;
  const poll = deps.pollMs ?? POLL_MS;
  const sleep = sleeper(deps);
  const log = deps.logger ?? defaultLogger;
  let lastHead = -1;
  let headAt = Date.now();
  let stalled = false;
  let statusAt = 0;
  while (!signal.aborted) {
    const token = randomUUID();
    if ((await deps.redis.set(key, token, 'PX', ttl, 'NX')) !== 'OK') {
      await sleep(poll);
      continue;
    }
    log.info({ key }, 'indexer: lock acquired');
    let lost = false;
    const timer = setInterval(
      () => {
        Promise.resolve(deps.redis.eval(RENEW, 1, key, token, String(ttl)))
          .then((r) => {
            if (Number(r) !== 1) lost = true;
          })
          .catch(() => {
            lost = true;
          });
      },
      Math.max(50, Math.floor(ttl / 3)),
    );
    const guarded: IndexerDeps = {
      ...deps,
      logger: log,
      guard: () => {
        if (lost) throw new LockLostError();
      },
    };
    let failures = 0;
    try {
      while (!signal.aborted && !lost) {
        try {
          const r = await runOnce(guarded);
          failures = 0;
          const now = Date.now();
          if (r.head !== lastHead) {
            lastHead = r.head;
            headAt = now;
            stalled = false;
          } else if (!stalled && now - headAt > STALL_MS) {
            stalled = true;
            void sendAlert('indexer_stall', 'warning', 'indexer: no new block for 10 s', { head: r.head });
          }
          if (r.logs > 0 || r.reorg) log.info(r, 'indexer: applied');
          if (now - statusAt >= 1000 || r.logs > 0) {
            statusAt = now;
            await writeStatus(deps.db, {
              head: r.head,
              headAt: new Date(headAt).toISOString(),
              last: r.to,
              at: new Date(now).toISOString(),
            });
          }
          await sleep(poll);
        } catch (err) {
          if (err instanceof LockLostError) break;
          failures++;
          log.error({ err: String(err) }, 'indexer: pass failed');
          await sleep(Math.min(poll * 2 ** failures, 10_000));
        }
      }
    } finally {
      clearInterval(timer);
      await Promise.resolve(deps.redis.eval(RELEASE, 1, key, token)).catch(() => undefined);
    }
  }
}

/** Number of logs applied so far (tests and status). */
export async function appliedCount(db: Db, chainId: number): Promise<number> {
  return (
    await db.select({ n: indexedLogs.logIndex }).from(indexedLogs).where(eq(indexedLogs.chainId, chainId))
  ).length;
}
