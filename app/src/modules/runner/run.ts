import { randomUUID } from 'node:crypto';
import { and, sql as dsql, eq, inArray } from 'drizzle-orm';
import { type Address, encodeFunctionData, erc20Abi, type Hex, keccak256, stringToHex } from 'viem';
import { config } from '../../config';
import { db } from '../../db/client';
import { epochRoutes, epochs, kv, rewardLeaves } from '../../db/schema';
import type { Tx } from '../../db/types';
import { AppError } from '../../lib/errors';
import { logger } from '../../lib/logger';
import { getRedis } from '../../lib/redis';
import { rewardDistributorAbi, rewardVaultAbi } from '../../shared/abi';
import { finalWindow, lastClosedWindow } from '../rewards/engine';
import { leavesFile, type RouteExecution, routeAsset, treeRows } from '../rewards/leaves';
import { buildRewardTree } from '../rewards/merkle';
import type { EngineResult, Route } from '../rewards/types';
import { lockStatus } from './epochStatus';
import { minOutFor } from './guard';
import { INDEXER_BEHIND } from './indexer-gate';
import { assertBuildSafe, isQuoteUnavailable } from './kyber';
import { KYBER_NATIVE } from './pools';
import { assertTransition, publishEpoch, setStatus } from './publish';
import { execPriceMicros, type Receipt, runnerDeps, splitParts, type TxIn, type Who } from './steps';

export type SwapAsset = 'HYPE' | 'kHYPE';
export type RunStep =
  | 'computed'
  | 'drawn'
  | `swapped:${SwapAsset}`
  | `deposited:${'HYPE' | 'kHYPE' | 'USDC'}`
  | 'posted'
  | 'published'
  | 'hypercore_handed_off';

/** Step order; restart resumes at the first one not done. */
export const STEPS: readonly RunStep[] = [
  'computed',
  'drawn',
  'swapped:HYPE',
  'swapped:kHYPE',
  'deposited:HYPE',
  'deposited:kHYPE',
  'deposited:USDC',
  'posted',
  'published',
  'hypercore_handed_off',
];

export { assertTransition } from './publish';

export type TxRec = { hash: Hex; raw: Hex; label: string; status?: 'success' | 'reverted'; block?: string };
type Part = {
  usd: string;
  twap: string;
  minOut: string;
  approve?: TxRec;
  swap?: TxRec;
  units?: string;
  /** Swap txs that reverted on chain (treated like a guard fail: retry, then USDC after the window). */
  reverted?: Hex[];
};
type SwapState = {
  status?: 'executed' | 'guard_failed' | 'partial_fallback';
  parts: Part[];
  move?: TxRec;
  firstFailAt?: number;
};
export type RunState = {
  epoch: number;
  final: boolean;
  window: { start: string; end: string };
  done: RunStep[];
  result?: string;
  creditKeys?: Array<{ epoch: number; accountId: string; route: string }>;
  draws: Partial<Record<Route, TxRec>>;
  swaps: Partial<Record<SwapAsset, SwapState>>;
  /** When the swap phase first ran (ms): the guard retry window counts from here for every asset. */
  swapsFrom?: number;
  post?: TxRec & { chainEpoch: number; root: Hex; totals: string[]; file: string };
  vetoed?: boolean;
};

const SWAP_ROUTE: Record<SwapAsset, Route> = { HYPE: 'elysium:HYPE', kHYPE: 'elysium:kHYPE' };
const VAULT_ROUTE: Record<string, number> = {
  'elysium:USDC': 0,
  'elysium:HYPE': 1,
  'elysium:kHYPE': 2,
  'hypercore:USDC': 3,
};
export const stateKey = (epoch: number) => `runner:run:${epoch}`;
export const LOCK_KEY = 'runner:lock';

// ------------------------------------------------------------------ (de)serialisation (bigints as "123n")

export function ser(v: unknown): string {
  return JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? `${x}n` : x));
}
export function deserResult(s: string): EngineResult {
  const r = JSON.parse(s, (_k, x) =>
    typeof x === 'string' && /^-?\d+n$/.test(x) ? BigInt(x.slice(0, -1)) : x,
  );
  r.window.start = new Date(r.window.start);
  r.window.end = new Date(r.window.end);
  return r as EngineResult;
}

export async function loadState(epoch: number, q: Tx = db): Promise<RunState | null> {
  const [row] = await q
    .select()
    .from(kv)
    .where(eq(kv.key, stateKey(epoch)));
  return row ? (row.value as RunState) : null;
}
async function saveState(s: RunState, q: Tx = db): Promise<void> {
  await q
    .insert(kv)
    .values({ key: stateKey(s.epoch), value: s })
    .onConflictDoUpdate({ target: kv.key, set: { value: s, updatedAt: new Date() } });
}

/** Commits a finished step: `writes` and the state in one transaction (the crash hook runs just before). */
async function commit(s: RunState, step: RunStep, writes?: (q: Tx) => Promise<void>): Promise<RunStep> {
  runnerDeps.beforeCommit(step);
  await db.transaction(async (q) => {
    if (writes) await writes(q);
    s.done.push(step);
    await saveState(s, q);
  });
  logger.info({ epoch: s.epoch, step }, 'runner: step done');
  return step;
}

// ------------------------------------------------------------------ transactions: persisted before broadcast

/**
 * Signs, persists the signed bytes in the run state, then broadcasts. A restart finds the record and only waits for
 * (or re-broadcasts the same bytes of) that tx, so a crash can never draw, swap or post twice.
 */
async function sendTx(
  s: RunState,
  who: Who,
  tx: TxIn,
  label: string,
  put: (r: TxRec) => void,
): Promise<TxRec> {
  const { raw, hash } = await runnerDeps.sign(who, tx);
  const rec: TxRec = { raw, hash, label };
  put(rec);
  await saveState(s);
  return settleTx(s, rec);
}

async function settleTx(s: RunState, rec: TxRec): Promise<TxRec> {
  if (rec.status) return rec;
  let r: Receipt | null = await runnerDeps.receipt(rec.hash);
  if (!r) {
    try {
      await runnerDeps.broadcast(rec.raw);
    } catch (err) {
      // already known / nonce too low: the same bytes are in flight or mined; the receipt decides
      logger.warn(
        { label: rec.label, hash: rec.hash, err: (err as Error).message },
        'runner: broadcast error',
      );
    }
    r = await runnerDeps.waitReceipt(rec.hash);
  }
  if (!r) throw new AppError('UPSTREAM_UNAVAILABLE', `runner tx ${rec.label} has no receipt yet`);
  rec.status = r.status;
  rec.block = r.blockNumber.toString();
  await saveState(s);
  if (r.status !== 'success') {
    await runnerDeps.alert('runner_tx_reverted', `runner tx reverted: ${rec.label}`, { hash: rec.hash });
    throw new AppError('CHAIN_STATE', `runner tx reverted: ${rec.label}`);
  }
  return rec;
}

/** Resume or send: a recorded tx is settled, never re-signed. */
async function once(
  s: RunState,
  get: () => TxRec | undefined,
  put: (r: TxRec) => void,
  who: Who,
  build: () => Promise<TxIn> | TxIn,
  label: string,
): Promise<TxRec> {
  const prev = get();
  if (prev) return settleTx(s, prev);
  return sendTx(s, who, await build(), label, put);
}

// ------------------------------------------------------------------ start and advance

/** Idempotent per epoch: the first caller creates the run state; everyone gets the same epoch back. */
export async function startRun(opts: { final?: boolean; now?: Date }): Promise<{ epoch: number }> {
  const now = opts.now ?? runnerDeps.now();
  let w: { epoch: number; start: Date; end: Date; final?: boolean } | null;
  if (opts.final) {
    const at = config.SHUTDOWN_AT ? new Date(config.SHUTDOWN_AT) : now;
    w = finalWindow(at.getTime() < now.getTime() ? at : now);
  } else w = lastClosedWindow(now);
  if (!w) throw new AppError('CHAIN_STATE', 'no closed reward window yet');
  const s: RunState = {
    epoch: w.epoch,
    final: !!opts.final,
    window: { start: w.start.toISOString(), end: w.end.toISOString() },
    done: [],
    draws: {},
    swaps: {},
  };
  await db
    .insert(kv)
    .values({ key: stateKey(w.epoch), value: s })
    .onConflictDoNothing();
  return { epoch: w.epoch };
}

export const lastDone = (s: RunState): RunStep | null => s.done[s.done.length - 1] ?? null;

/** Thrown (and caught by runToEnd) when a guard asks to wait: the job retries in 15 min. */
export class RunDelayed extends Error {}

/** Does ONE next step and returns it; when nothing can move (done, vetoed, delayed) returns the last done step. */
export async function advanceRun(epoch: number): Promise<RunStep> {
  const s = await loadState(epoch);
  if (!s) throw new AppError('NOT_FOUND', `no run for epoch ${epoch}`);
  if (s.vetoed) return lastDone(s) ?? 'computed';
  if (s.post?.status === 'success' && (await checkVeto(s))) return lastDone(s) ?? 'posted';
  const next = STEPS.find((x) => !s.done.includes(x));
  if (!next) return 'hypercore_handed_off';
  switch (next) {
    case 'computed':
      return stepCompute(s);
    case 'drawn':
      return stepDraw(s);
    case 'swapped:HYPE':
    case 'swapped:kHYPE':
      return stepSwap(s, next.slice(8) as SwapAsset);
    case 'deposited:HYPE':
    case 'deposited:kHYPE':
    case 'deposited:USDC':
      return stepDeposit(s, next.slice(10) as 'HYPE' | 'kHYPE' | 'USDC');
    case 'posted':
      return stepPost(s);
    case 'published':
      return commit(s, 'published', (q) => publishEpoch(q, s));
    case 'hypercore_handed_off':
      return stepHandOff(s);
  }
}

// ------------------------------------------------------------------ steps

async function stepCompute(s: RunState): Promise<RunStep> {
  const w = { epoch: s.epoch, start: new Date(s.window.start), end: new Date(s.window.end), final: s.final };
  // BACKLOG 37: never compute on a partial window (an unseen unstake would keep the higher tier); retried next tick
  const g = await runnerDeps.indexerSynced(w.end);
  if (!g.ok) {
    logger.warn(
      { epoch: s.epoch, end: s.window.end, ...g },
      'runner: indexer behind the window end, waiting',
    );
    throw new RunDelayed(INDEXER_BEHIND);
  }
  const pool = await runnerDeps.readPool(s.epoch);
  const r = await runnerDeps.compute(w, pool);
  // R10: the run never pays more than the run cap in USD, credits included
  const total = Object.values(r.routeTotals).reduce((a, b) => a + b, 0n);
  if (total > config.REWARD_MAX_PER_RUN_MICROS) {
    await runnerDeps.alert('run_cap', 'reward run total above the run cap', {
      epoch: s.epoch,
      total: `${total}`,
    });
    throw new AppError('CHAIN_STATE', 'run total above REWARD_MAX_PER_RUN_MICROS');
  }
  const creditIds = r.perAccount.filter((a) => (a.creditMicros ?? 0n) > 0n).map((a) => a.accountId);
  return commit(s, 'computed', async (q) => {
    s.result = ser(r);
    s.creditKeys =
      creditIds.length === 0
        ? []
        : (
            await q
              .select({
                epoch: rewardLeaves.epoch,
                accountId: rewardLeaves.accountId,
                route: rewardLeaves.route,
              })
              .from(rewardLeaves)
              .where(
                and(
                  eq(rewardLeaves.status, 'fallback'),
                  dsql`${rewardLeaves.epoch} < ${s.epoch}`,
                  inArray(rewardLeaves.accountId, creditIds),
                ),
              )
          ).map((k) => ({ ...k }));
    const [ex] = await q.select({ status: epochs.status }).from(epochs).where(eq(epochs.epoch, s.epoch));
    if (ex) throw new AppError('CONFLICT', `epoch ${s.epoch} already has a row (${ex.status})`);
    assertTransition(null, 'draft');
    await q.insert(epochs).values({
      epoch: s.epoch,
      poolUsd: r.poolMicros.toString(),
      demandUsd: r.demandMicros.toString(),
      scale: r.scaleE18.toString(),
      status: 'draft',
    });
    for (const [route, usd] of Object.entries(r.routeTotals))
      if (usd > 0n)
        await q.insert(epochRoutes).values({ epoch: s.epoch, route, usd: usd.toString(), units: '0' });
    for (const a of r.perAccount)
      for (const [route, usd] of Object.entries(a.byRoute))
        if (usd > 0n)
          await q.insert(rewardLeaves).values({
            epoch: s.epoch,
            accountId: a.accountId,
            route,
            usd: usd.toString(),
            units: '0',
            status: 'computed',
          });
  });
}

const resultOf = (s: RunState): EngineResult => deserResult(s.result as string);
const txRef = (epoch: number, route: Route): Hex => keccak256(stringToHex(`hyvra:reward:${epoch}:${route}`));

/** Draws exactly the USD totals of the three Elysium routes (hypercore:USDC is drawn by todo 15). */
async function stepDraw(s: RunState): Promise<RunStep> {
  const r = resultOf(s);
  const { vault } = runnerDeps.addrs();
  for (const route of ['elysium:HYPE', 'elysium:kHYPE', 'elysium:USDC'] as const) {
    const amount = r.routeTotals[route];
    if (amount <= 0n) continue;
    const rec = await once(
      s,
      () => s.draws[route],
      (x) => {
        s.draws[route] = x;
      },
      'runner',
      () => ({
        to: vault,
        data: encodeFunctionData({
          abi: rewardVaultAbi,
          functionName: 'draw',
          args: [VAULT_ROUTE[route], BigInt(s.epoch), amount, txRef(s.epoch, route)],
        } as never),
      }),
      `draw ${route}`,
    );
    await db
      .update(epochRoutes)
      .set({ tx: rec.hash })
      .where(and(eq(epochRoutes.epoch, s.epoch), eq(epochRoutes.route, route)));
  }
  return commit(s, 'drawn');
}

function guardDeadline(s: RunState, st: SwapState): number {
  if (s.final && config.SHUTDOWN_AT) return new Date(config.SHUTDOWN_AT).getTime();
  return (s.swapsFrom ?? st.firstFailAt ?? runnerDeps.now().getTime()) + config.GUARD_RETRY_WINDOW_SEC * 1000;
}

/** Guard -> route -> build -> assertBuildSafe -> send; units = recipient balance delta. Guard fail: wait or USDC. */
/** SR-L2: after the retry window, a swap with some parts executed falls back to USDC for the other parts only. */
const fallbackStatus = (st: SwapState): 'guard_failed' | 'partial_fallback' =>
  st.parts.some((p) => p.units !== undefined) ? 'partial_fallback' : 'guard_failed';
/** USD of the split-swap parts that never executed (no units). */
const unexecutedUsd = (st: SwapState): bigint =>
  st.parts.reduce((x, p) => (p.units === undefined ? x + BigInt(p.usd) : x), 0n);

async function stepSwap(s: RunState, asset: SwapAsset): Promise<RunStep> {
  const step = `swapped:${asset}` as RunStep;
  const r = resultOf(s);
  const usd = r.routeTotals[SWAP_ROUTE[asset]];
  s.swapsFrom ??= runnerDeps.now().getTime();
  const st: SwapState = s.swaps[asset] ?? { parts: [] };
  s.swaps[asset] = st;
  if (usd <= 0n) return commit(s, step);
  const a = runnerDeps.addrs();
  const tokenOut = asset === 'HYPE' ? KYBER_NATIVE : a.khype;
  const held = asset === 'HYPE' ? (routeAsset('elysium:HYPE') as Address) : a.khype;

  if (st.status !== 'guard_failed' && st.status !== 'partial_fallback') {
    if (st.parts.length === 0)
      st.parts = splitParts(usd, runnerDeps.maxPerSwapMicros()).map((p) => ({
        usd: `${p}`,
        twap: '',
        minOut: '',
      }));
    for (const part of st.parts) {
      if (part.units !== undefined) continue;
      const amount = BigInt(part.usd);
      if (!part.swap) {
        const g = await runnerDeps.guard(asset, config.GUARD_WINDOW_SEC, amount);
        if (!g.ok) {
          const now = runnerDeps.now().getTime();
          st.firstFailAt ??= now;
          await saveState(s);
          logger.warn({ epoch: s.epoch, asset, reason: g.reason }, 'runner: price guard failed');
          if (now < guardDeadline(s, st)) throw new RunDelayed(g.reason);
          st.status = fallbackStatus(st);
          break;
        }
        part.twap = g.twapUsdPerUnitE18.toString();
        part.minOut = minOutFor(amount, g.twapUsdPerUnitE18).toString();
        await saveState(s);
        await once(
          s,
          () => part.approve,
          (x) => {
            part.approve = x;
          },
          'swap',
          () => ({
            to: a.usdc,
            data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [a.router, amount] }),
          }),
          `approve ${asset}`,
        );
      }
      let rec: TxRec;
      try {
        rec = await once(
          s,
          () => part.swap,
          (x) => {
            part.swap = x;
          },
          'swap',
          async () => {
            const minOut = BigInt(part.minOut);
            const sum = await runnerDeps.kyberRoute(a.usdc, tokenOut, amount);
            const b = await runnerDeps.kyberBuild(sum, runnerDeps.address('swap'), a.distributor, minOut);
            assertBuildSafe(b, {
              router: a.router,
              recipient: a.distributor,
              tokenIn: a.usdc,
              amountIn: amount,
              minOut,
              tokenOut,
            });
            return { to: b.to, data: b.data, value: b.value };
          },
          `swap ${asset}`,
        );
      } catch (err) {
        let reason: string;
        if (!part.swap && isQuoteUnavailable(err)) {
          // nothing signed: Kyber down or its quote under our TWAP floor acts like a guard fail (spec 6.2 table)
          reason = 'quote_unavailable';
          st.firstFailAt ??= runnerDeps.now().getTime();
          logger.warn({ epoch: s.epoch, asset, err: (err as Error).message }, 'runner: no usable quote');
        } else if (part.swap?.status === 'reverted') {
          // the router refused (minReturn not met, quote expired, a pool call failed): no funds moved, fail closed
          reason = 'swap_reverted';
          part.reverted = [...(part.reverted ?? []), part.swap.hash];
          part.swap = undefined;
          part.approve = undefined;
        } else throw err;
        await saveState(s);
        if (runnerDeps.now().getTime() < guardDeadline(s, st)) throw new RunDelayed(reason);
        st.status = fallbackStatus(st);
        break;
      }
      // R7: executed units = the distributor's balance delta across the swap's block, never the quote. SR-L1: plus
      // what claimers took out of the same asset in that block (Claimed logs), so a same-block claim neither
      // under-pays the leaves nor drops the delta under minOut (which would leave the run stuck on a replayed check)
      const blk = BigInt(rec.block as string);
      const after = await runnerDeps.balanceAt(held, a.distributor, blk);
      const before = await runnerDeps.balanceAt(held, a.distributor, blk - 1n);
      const claimed = await runnerDeps.claimedInBlock(held, a.distributor, blk);
      const units = after - before + claimed;
      if (units < BigInt(part.minOut)) {
        await runnerDeps.alert('swap_below_min', 'swap delivered less than minOut', {
          epoch: s.epoch,
          asset,
        });
        throw new AppError('CHAIN_STATE', 'swap delivered less than minOut');
      }
      part.units = units.toString();
      await saveState(s);
    }
  }

  if (st.status === 'guard_failed' || st.status === 'partial_fallback') {
    // spec 6.2: after the retry window the asset's USD is paid in USDC; it already sits with the swap executor.
    // SR-L2: after a partial split swap only the parts that never ran move (their USD), the rest stays swapped.
    const moveUsd = st.status === 'guard_failed' ? usd : unexecutedUsd(st);
    await once(
      s,
      () => st.move,
      (x) => {
        st.move = x;
      },
      'swap',
      () => ({
        to: a.usdc,
        data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [a.distributor, moveUsd] }),
      }),
      `move ${asset} usd to distributor`,
    );
    await runnerDeps.alert('guard_fallback', `${asset} paid in USDC after the guard window`, {
      epoch: s.epoch,
      ...(st.status === 'partial_fallback' ? { partialUsd: moveUsd.toString() } : {}),
    });
    if (st.status === 'partial_fallback') return commit(s, step);
    return commit(s, step, async (q) => {
      await q
        .update(rewardLeaves)
        .set({ status: 'route_fallback' })
        .where(and(eq(rewardLeaves.epoch, s.epoch), eq(rewardLeaves.route, SWAP_ROUTE[asset])));
    });
  }
  st.status = 'executed';
  return commit(s, step);
}

/** The execution record of each route as the leaves file needs it. */
export function executions(s: RunState): RouteExecution[] {
  const out: RouteExecution[] = [];
  const r = resultOf(s);
  for (const asset of ['HYPE', 'kHYPE'] as const) {
    const st = s.swaps[asset];
    const route = SWAP_ROUTE[asset];
    if (!st || r.routeTotals[route] <= 0n) continue;
    if (st.status === 'guard_failed') {
      out.push({ route, status: 'guard_failed', units: 0n, txs: st.move ? [st.move.hash] : [] });
      continue;
    }
    const units = st.parts.reduce((x, p) => x + BigInt(p.units ?? '0'), 0n);
    // SR-L2: a partial fallback prices only the swapped USD; the rest is paid in USDC (fallbackUsd)
    const fallbackUsd = st.status === 'partial_fallback' ? unexecutedUsd(st) : 0n;
    out.push({
      route,
      status: 'executed',
      units,
      execPriceMicros: execPriceMicros(r.routeTotals[route] - fallbackUsd, units),
      txs: [
        ...st.parts.flatMap((p) => (p.swap && p.units !== undefined ? [p.swap.hash] : [])),
        ...(fallbackUsd > 0n && st.move ? [st.move.hash] : []),
      ],
      ...(fallbackUsd > 0n ? { fallbackUsd } : {}),
    });
  }
  return out;
}

/** Units are already in the distributor (Kyber recipient / USDC draw); record units and executed price per route. */
async function stepDeposit(s: RunState, asset: 'HYPE' | 'kHYPE' | 'USDC'): Promise<RunStep> {
  const route: Route = asset === 'USDC' ? 'elysium:USDC' : SWAP_ROUTE[asset];
  const r = resultOf(s);
  const ex = executions(s).find((e) => e.route === route);
  return commit(s, `deposited:${asset}`, async (q) => {
    if (r.routeTotals[route] <= 0n) return;
    const units = asset === 'USDC' ? r.routeTotals[route] : ex?.status === 'executed' ? ex.units : 0n;
    await q
      .update(epochRoutes)
      .set({
        units: units.toString(),
        execPrice: asset === 'USDC' ? '1000000' : (ex?.execPriceMicros?.toString() ?? null),
      })
      .where(and(eq(epochRoutes.epoch, s.epoch), eq(epochRoutes.route, route)));
  });
}

/** R9, R10: balance and cap checks on chain, then postEpoch under the next consecutive chain epoch. */
async function stepPost(s: RunState): Promise<RunStep> {
  if (!s.post) {
    const file = leavesFile(resultOf(s), executions(s));
    const rows = treeRows(file);
    if (rows.length === 0) {
      // nothing claimable on chain (e.g. every leaf is HyperCore): no root to post, chainEpoch 0 = none
      s.post = {
        raw: '0x',
        hash: '0x',
        label: 'no-root',
        status: 'success',
        chainEpoch: 0,
        root: '0x',
        totals: [],
        file: ser(file),
      };
      return commit(s, 'posted', (q) => setStatus(q, s.epoch, 'posted'));
    }
    const tree = buildRewardTree(rows);
    const d = await runnerDeps.distributor();
    const totals = d.assets.map(() => 0n);
    for (const row of rows) {
      const i = d.assets.indexOf(row.asset.toLowerCase() as Address);
      if (i < 0) throw new AppError('CHAIN_STATE', `asset ${row.asset} is not on the distributor allowlist`);
      totals[i] = (totals[i] as bigint) + row.amount;
    }
    const dist = runnerDeps.addrs().distributor;
    for (let i = 0; i < d.assets.length; i++) {
      const t = totals[i] as bigint;
      if (t === 0n) continue;
      const asset = d.assets[i] as Address;
      if (t > (await d.cap(asset))) {
        await runnerDeps.alert('run_cap', 'epoch total above the distributor cap', { epoch: s.epoch, asset });
        throw new AppError('CHAIN_STATE', 'epoch total above the distributor per-epoch cap');
      }
      const have = await runnerDeps.balance(asset, dist);
      if (have < (await d.reserved(asset)) + t) {
        await runnerDeps.alert('epoch_underfunded', 'distributor balance below the epoch totals', {
          epoch: s.epoch,
          asset,
          have: `${have}`,
          need: `${t}`,
        });
        throw new AppError('CHAIN_STATE', 'epoch_underfunded');
      }
    }
    const chainEpoch = d.lastEpoch + 1;
    const root = tree.root as Hex;
    const { raw, hash } = await runnerDeps.sign('publisher', {
      to: dist,
      data: encodeFunctionData({
        abi: rewardDistributorAbi,
        functionName: 'postEpoch',
        args: [BigInt(chainEpoch), root, totals],
      } as never),
    });
    s.post = { raw, hash, label: 'postEpoch', chainEpoch, root, totals: totals.map(String), file: ser(file) };
    await saveState(s);
  }
  await settleTx(s, s.post);
  const post = s.post;
  return commit(s, 'posted', async (q) => {
    await setStatus(q, s.epoch, 'posted');
    await q.update(epochRoutes).set({ root: post.root }).where(eq(epochRoutes.epoch, s.epoch));
    // todo 13 note: carried fallback credits are paid by this run's elysium:USDC leaves
    for (const k of s.creditKeys ?? [])
      await q
        .update(rewardLeaves)
        .set({ status: 'fallback_paid', ref: `epoch:${s.epoch}` })
        .where(
          and(
            eq(rewardLeaves.epoch, k.epoch),
            eq(rewardLeaves.accountId, k.accountId),
            eq(rewardLeaves.route, k.route),
            eq(rewardLeaves.status, 'fallback'),
          ),
        );
  });
}

async function stepHandOff(s: RunState): Promise<RunStep> {
  const r = resultOf(s);
  if (r.routeTotals['hypercore:USDC'] > 0n) await runnerDeps.enqueue('hypercore:deliver', { epoch: s.epoch });
  return commit(s, 'hypercore_handed_off');
}

/** R13: a vetoed epoch is marked once and never re-posted; the corrected run posts under the next chain epoch. */
async function checkVeto(s: RunState): Promise<boolean> {
  if (!s.post || s.post.chainEpoch === 0) return false;
  if (!(await runnerDeps.vetoed(s.post.chainEpoch))) return false;
  await db.transaction(async (q) => {
    // posted -> vetoed is the runner's edge; after publish the indexer owns published -> vetoed (EPOCH_TRANSITIONS)
    if ((await lockStatus(q, s.epoch)) === 'posted') await setStatus(q, s.epoch, 'vetoed');
    s.vetoed = true;
    await saveState(s, q);
  });
  await runnerDeps.alert('epoch_vetoed', 'reward epoch vetoed by the guardian', {
    epoch: s.epoch,
    chainEpoch: s.post.chainEpoch,
  });
  return true;
}

// ------------------------------------------------------------------ R12 lock and loop

const RELEASE = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end`;

/** One run at a time across processes: returns null when another holder has the lock. */
export async function withRunnerLock<T>(fn: () => Promise<T>, ttlMs = 15 * 60_000): Promise<T | null> {
  const redis = getRedis();
  const token = randomUUID();
  if ((await redis.set(LOCK_KEY, token, 'PX', ttlMs, 'NX')) !== 'OK') return null;
  try {
    return await fn();
  } finally {
    await redis.eval(RELEASE, 1, LOCK_KEY, token).catch(() => {});
  }
}

/** Advances until done, vetoed or delayed. Returns the last step reached (null when another runner holds the lock). */
export async function runToEnd(epoch: number): Promise<RunStep | null> {
  return withRunnerLock(async () => {
    let last: RunStep | null = null;
    for (let i = 0; i < STEPS.length + 1; i++) {
      let step: RunStep;
      try {
        step = await advanceRun(epoch);
      } catch (err) {
        if (err instanceof RunDelayed) return last;
        throw err;
      }
      const s = await loadState(epoch);
      if (!s || s.vetoed || step === last || s.done.length === STEPS.length) return step;
      last = step;
    }
    return last;
  });
}
