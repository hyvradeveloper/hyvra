import { expect, test } from 'bun:test';
import { computeCore } from './engine';
import { leavesFile, type RouteExecution, treeRows } from './leaves';
import { buildRewardTree } from './merkle';
import { acct, randomMix, rng } from './testkit';
import { mixSlots, owedFor } from './tiers';
import {
  type AccountValue,
  type EngineResult,
  type EpochWindow,
  MIX_ASSETS,
  type Mix,
  ROUTES,
  type Route,
  type Tier,
} from './types';

const N = 10_000;
const MAX = 2_000_000_000n;
const W1: EpochWindow = {
  epoch: 1,
  start: new Date('2026-12-14T00:00:00Z'),
  end: new Date('2026-12-15T00:00:00Z'),
};
const W2: EpochWindow = { epoch: 2, start: W1.end, end: new Date('2026-12-16T00:00:00Z') };
const sum = (xs: bigint[]) => xs.reduce((s, x) => s + x, 0n);

function population(seed: number) {
  const r = rng(seed);
  const accts: AccountValue[] = [];
  const mixes = new Map<string, Mix>();
  for (let i = 0; i < N; i++) {
    const tier = r.int(0, 3) as Tier;
    const spend = BigInt(r.int(0, 40_000_000)); // 0..40 USD
    const a = acct(i, owedFor(spend, tier), { spendMicros: spend, tier, linked: r.next() < 0.5 });
    accts.push(a);
    mixes.set(a.accountId, randomMix(r, mixSlots(tier), MIX_ASSETS));
  }
  return { accts, mixes };
}

/** Every reconciliation the spec asks for (spec 11), to the micro. */
function reconcile(res: EngineResult, exec: RouteExecution[]) {
  const paid = sum(res.perAccount.map((a) => a.paidMicros));
  expect(paid + res.dustMicros).toBe(res.payableMicros);
  expect(res.dustMicros < BigInt(res.perAccount.length)).toBe(true);
  for (const a of res.perAccount) expect(sum(ROUTES.map((k) => a.byRoute[k]))).toBe(a.paidMicros);
  // route totals = what the runner draws from the vault = payable - dust + credits
  expect(sum(ROUTES.map((k) => res.routeTotals[k]))).toBe(
    res.payableMicros - res.dustMicros + res.creditsMicros,
  );
  for (const k of ROUTES)
    expect(
      sum(res.perAccount.map((a) => a.byRoute[k])) + (k === 'elysium:USDC' ? res.creditsMicros : 0n),
    ).toBe(res.routeTotals[k]);
  const f = leavesFile(res, exec);
  // leaves per route add up to the route row; all routes together equal the draws (a guard failure only moves value)
  const leafUsd = new Map<Route, bigint>(ROUTES.map((k) => [k, 0n]));
  for (const l of f.leaves) leafUsd.set(l.route, (leafUsd.get(l.route) ?? 0n) + BigInt(l.usdMicros));
  for (const row of f.routes) expect(leafUsd.get(row.route)).toBe(BigInt(row.usdMicros));
  expect(sum([...leafUsd.values()])).toBe(sum(ROUTES.map((k) => res.routeTotals[k])));
  // swap units: leaves + unit dust = executed units
  for (const row of f.routes) {
    const units = sum(f.leaves.filter((l) => l.route === row.route).map((l) => BigInt(l.units)));
    expect(units + BigInt(row.unitDust)).toBe(BigInt(row.units));
  }
  return f;
}

test('10k accounts reconcile to the cent', () => {
  const t0 = performance.now();
  const { accts, mixes } = population(20261214);
  const demand = sum(accts.map((a) => a.owedMicros));
  const pool = (demand * 63n) / 100n; // short by 37%
  expect(pool < MAX).toBe(true);
  const r1 = computeCore(accts, mixes, pool, MAX);
  const res1: EngineResult = { window: W1, ...r1 };
  expect(r1.demandMicros).toBe(demand);
  expect(r1.payableMicros).toBe(pool);
  expect(r1.scaleE18 < 10n ** 18n).toBe(true);
  // kHYPE fails its price guard (spec 6.2: value moves to USDC); HYPE executes at some price
  const exec: RouteExecution[] = [
    {
      route: 'elysium:HYPE',
      status: 'executed',
      units: (r1.routeTotals['elysium:HYPE'] * 10n ** 18n) / 57_123_456n,
    },
    { route: 'elysium:kHYPE', status: 'guard_failed', units: 0n },
  ];
  const f1 = reconcile(res1, exec);
  expect(f1.routes.find((r) => r.route === 'elysium:kHYPE')?.usdMicros).toBe('0');
  expect(f1.leaves.some((l) => l.route === 'elysium:kHYPE')).toBe(false);
  expect(BigInt(f1.routes.find((r) => r.route === 'elysium:USDC')?.usdMicros ?? '0')).toBe(
    r1.routeTotals['elysium:USDC'] + r1.routeTotals['elysium:kHYPE'],
  );
  // the on-chain tree builds from the file (HyperCore rows excluded)
  const tree = buildRewardTree(treeRows(f1));
  expect(tree.root).toMatch(/^0x[0-9a-f]{64}$/);

  // one HyperCore delivery fails (todo 15): its USDC moves to that account's next-epoch USDC leaf
  const failed = r1.perAccount.find((a) => a.byRoute['hypercore:USDC'] > 0n);
  if (!failed) throw new Error('simulation has no HyperCore leaf');
  const credit = failed.byRoute['hypercore:USDC'];
  const next = population(20261215).accts.map((a, i) =>
    i === Number.parseInt(failed.accountId.slice(-12), 16) - 1 ? { ...a, creditMicros: credit } : a,
  );
  const demand2 = sum(next.map((a) => a.owedMicros));
  const r2 = computeCore(next, mixes, (demand2 * 63n) / 100n, MAX);
  const res2: EngineResult = { window: W2, ...r2 };
  expect(r2.creditsMicros).toBe(credit);
  const f2 = reconcile(res2, [
    {
      route: 'elysium:HYPE',
      status: 'executed',
      units: (r2.routeTotals['elysium:HYPE'] * 10n ** 18n) / 58_000_000n,
    },
    {
      route: 'elysium:kHYPE',
      status: 'executed',
      units: (r2.routeTotals['elysium:kHYPE'] * 10n ** 18n) / 59_000_000n,
    },
  ]);
  const row2 = r2.perAccount.find((a) => a.accountId === failed.accountId);
  const usdcLeaf = f2.leaves.find(
    (l) => l.account === failed.address.toLowerCase() && l.route === 'elysium:USDC',
  );
  expect(BigInt(usdcLeaf?.usdMicros ?? '0')).toBe((row2?.byRoute['elysium:USDC'] ?? 0n) + credit);
  // the cent check: every total in cents matches the sum of the cents it is built from
  expect((r1.payableMicros - r1.dustMicros) / 10_000n).toBe(
    sum(r1.perAccount.map((a) => a.paidMicros)) / 10_000n,
  );
  expect(performance.now() - t0).toBeLessThan(10_000);
});
