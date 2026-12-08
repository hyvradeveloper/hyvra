import type { Address, Hex } from 'viem';
import { config } from '../../config';
import { canonicalJson, sha256Hex } from '../../shared/canonical';
import type { RewardRow } from './merkle';
import { type EngineResult, ROUTES, type Route, type RouteMap, zeroRoutes } from './types';

export const NATIVE: Address = '0x0000000000000000000000000000000000000000';

/** On-chain asset of each Elysium route (RewardDistributor: address(0) = native HYPE); HyperCore has none. */
export function routeAsset(route: Route): Address | null {
  switch (route) {
    case 'elysium:HYPE':
      return NATIVE;
    case 'elysium:kHYPE':
      return (config.KHYPE_ADDRESS as Address).toLowerCase() as Address;
    case 'elysium:USDC':
      return (config.USDC_ADDRESS as Address).toLowerCase() as Address;
    case 'hypercore:USDC':
      return null;
  }
}

/** What the runner (14) executed for a route. USDC routes need no entry (units = USD micros, 1:1). */
export type RouteExecution = {
  route: Route;
  /** guard_failed: spec 6.2, the route's USD moves to elysium:USDC. */
  status: 'executed' | 'guard_failed';
  /** Base units received for the route's whole USD total (balance delta, never the quote). */
  units: bigint;
  /** USD micros per whole asset unit, as executed. */
  execPriceMicros?: bigint;
  txs?: Hex[];
  /**
   * SR-L2: on an executed route, the USD of the split-swap parts that never ran (their guard failed after the retry
   * window) and was moved to the distributor in USDC instead (spec 6.2). Each account's share of it is paid on its
   * elysium:USDC leaf (floored, so the shares never exceed the USDC moved); `units` cover the rest.
   */
  fallbackUsd?: bigint;
};

export type LeavesFile = {
  version: 1;
  epoch: number;
  final: boolean;
  window: { start: string; end: string };
  poolMicros: string;
  demandMicros: string;
  payableMicros: string;
  scaleE18: string;
  dustMicros: string;
  creditsMicros: string;
  routes: Array<{
    route: Route;
    asset: string | null;
    status: 'executed' | 'guard_failed' | 'moved_in';
    usdMicros: string;
    units: string;
    unitDust: string;
    execPriceMicros: string | null;
    txs: string[];
  }>;
  accounts: Array<{
    account: string;
    tier: number;
    method: string;
    spendMicros: string;
    owedMicros: string;
    paidMicros: string;
    creditMicros: string;
  }>;
  leaves: Array<{ account: string; route: Route; asset: string | null; usdMicros: string; units: string }>;
};

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const isSwap = (r: Route) => r === 'elysium:HYPE' || r === 'elysium:kHYPE';

/**
 * R9: the leaves file, canonical (rows sorted by account then route; canonicalJson sorts keys). Guard-failed swap
 * routes move to elysium:USDC; swap units per account = floor(usd_i * executedUnits / routeUsd), the remainder is
 * the route's unitDust. Fallback credits are added to the account's elysium:USDC leaf.
 */
export function leavesFile(result: EngineResult, exec: RouteExecution[]): LeavesFile {
  const ex = new Map<Route, RouteExecution>();
  for (const e of exec) {
    if (ex.has(e.route)) throw new Error(`duplicate execution for ${e.route}`);
    if (e.units < 0n) throw new Error('executed units below zero');
    ex.set(e.route, e);
  }
  const failed = new Set(exec.filter((e) => e.status === 'guard_failed').map((e) => e.route));
  for (const r of failed) if (!isSwap(r)) throw new Error(`only swap routes can fail their guard (${r})`);
  const partial = exec.filter((e) => e.status === 'executed' && (e.fallbackUsd ?? 0n) > 0n);
  for (const e of partial)
    if (!isSwap(e.route)) throw new Error(`only swap routes can fall back (${e.route})`);
  const routeUsd = zeroRoutes();
  for (const a of result.perAccount) for (const r of ROUTES) routeUsd[r] += a.byRoute[r];
  for (const e of partial)
    if ((e.fallbackUsd ?? 0n) > routeUsd[e.route])
      throw new Error(`fallback above the route total (${e.route})`);

  const per = result.perAccount.map((a) => {
    const m: RouteMap = { ...a.byRoute };
    for (const r of failed) {
      m['elysium:USDC'] += m[r];
      m[r] = 0n;
    }
    for (const e of partial) {
      const moved = (a.byRoute[e.route] * (e.fallbackUsd ?? 0n)) / routeUsd[e.route];
      m['elysium:USDC'] += moved;
      m[e.route] -= moved;
    }
    m['elysium:USDC'] += a.creditMicros ?? 0n;
    return { a, m, address: a.address.toLowerCase() };
  });
  per.sort((x, y) => cmp(x.address, y.address) || cmp(x.a.accountId, y.a.accountId));
  for (let i = 1; i < per.length; i++)
    if (per[i]?.address === per[i - 1]?.address)
      throw new Error(`duplicate account address ${per[i]?.address}`);

  const usd = zeroRoutes();
  for (const p of per) for (const r of ROUTES) usd[r] += p.m[r];
  for (const r of ROUTES)
    if (isSwap(r) && !failed.has(r) && usd[r] > 0n && ex.get(r)?.status !== 'executed')
      throw new Error(`no execution for ${r}`);

  const unitsGiven = zeroRoutes();
  const leaves: LeavesFile['leaves'] = [];
  for (const p of per)
    for (const r of ROUTES) {
      const u = p.m[r];
      if (u === 0n) continue;
      const units = isSwap(r) ? (u * (ex.get(r)?.units ?? 0n)) / usd[r] : u;
      unitsGiven[r] += units;
      leaves.push({
        account: p.address,
        route: r,
        asset: routeAsset(r),
        usdMicros: u.toString(),
        units: units.toString(),
      });
    }

  const routes: LeavesFile['routes'] = ROUTES.map((r) => {
    const e = ex.get(r);
    const total = isSwap(r) ? (failed.has(r) ? 0n : (e?.units ?? 0n)) : usd[r];
    return {
      route: r,
      asset: routeAsset(r),
      status: failed.has(r)
        ? 'guard_failed'
        : r === 'elysium:USDC' && (failed.size > 0 || partial.length > 0)
          ? 'moved_in'
          : 'executed',
      usdMicros: usd[r].toString(),
      units: total.toString(),
      unitDust: (total - unitsGiven[r]).toString(),
      execPriceMicros: e?.execPriceMicros === undefined ? null : e.execPriceMicros.toString(),
      txs: [...(e?.txs ?? [])].map((t) => t.toLowerCase()),
    };
  });

  return {
    version: 1,
    epoch: result.window.epoch,
    final: result.window.final === true,
    window: { start: result.window.start.toISOString(), end: result.window.end.toISOString() },
    poolMicros: result.poolMicros.toString(),
    demandMicros: result.demandMicros.toString(),
    payableMicros: result.payableMicros.toString(),
    scaleE18: result.scaleE18.toString(),
    dustMicros: result.dustMicros.toString(),
    creditsMicros: result.creditsMicros.toString(),
    routes,
    accounts: per.map((p) => ({
      account: p.address,
      tier: p.a.tier,
      method: p.a.method ?? 'feed',
      spendMicros: p.a.spendMicros.toString(),
      owedMicros: p.a.owedMicros.toString(),
      paidMicros: p.a.paidMicros.toString(),
      creditMicros: (p.a.creditMicros ?? 0n).toString(),
    })),
    leaves,
  };
}

/** Canonical bytes of the file and its sha256 (epochs.published_cid = `sha256:<hex>`). */
export function leavesJson(file: LeavesFile): { json: string; sha256: string } {
  const json = canonicalJson(file);
  return { json, sha256: sha256Hex(json) };
}

/** On-chain leaves (HyperCore rows are delivered by todo 15, not claimed). */
export function treeRows(file: LeavesFile): RewardRow[] {
  return file.leaves
    .filter((l) => l.asset !== null && l.units !== '0')
    .map((l) => ({ account: l.account as Address, asset: l.asset as Address, amount: BigInt(l.units) }));
}
