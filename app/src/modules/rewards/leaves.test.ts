import { expect, test } from 'bun:test';
import { computeCore } from './engine';
import { leavesFile, leavesJson, NATIVE, type RouteExecution, routeAsset, treeRows } from './leaves';
import { acct } from './testkit';
import type { EpochWindow, Mix } from './types';

const W: EpochWindow = {
  epoch: 3,
  start: new Date('2026-12-16T00:00:00Z'),
  end: new Date('2026-12-17T00:00:00Z'),
};

function build(order: number[]) {
  const accts = order.map((i) =>
    acct(i, BigInt(1_000_000 * (i + 1) + i), { linked: i % 2 === 0, creditMicros: i === 2 ? 77n : 0n }),
  );
  const mixes = new Map<string, Mix>(
    accts.map((a, k) => [
      a.accountId,
      [{ HYPE: 40, USDC: 60 }, { kHYPE: 100 }, { USDC_HL: 30, HYPE: 70 }][(order[k] as number) % 3] as Mix,
    ]),
  );
  const core = computeCore(accts, mixes, 9_000_000n, 2_000_000_000n);
  const exec: RouteExecution[] = [
    {
      route: 'elysium:kHYPE',
      status: 'executed',
      units: 123_456_789_000_000_000n,
      execPriceMicros: 58_000_000n,
      txs: ['0xAB'],
    },
    {
      route: 'elysium:HYPE',
      status: 'executed',
      units: 98_765_000_000_000_000n,
      execPriceMicros: 57_000_000n,
      txs: ['0xcd'],
    },
  ];
  return leavesFile({ window: W, ...core }, order.length % 2 ? exec : [...exec].reverse());
}

test('deterministic file hash', () => {
  const a = leavesJson(build([0, 1, 2, 3, 4, 5]));
  const b = leavesJson(build([5, 3, 1, 0, 4, 2])); // same inputs in another order
  expect(b.json).toBe(a.json);
  expect(b.sha256).toBe(a.sha256);
  expect(a.sha256).toMatch(/^[0-9a-f]{64}$/);
  // keys sorted, rows sorted by account
  const f = JSON.parse(a.json);
  expect(Object.keys(f)).toEqual([...Object.keys(f)].sort());
  const accts = f.leaves.map((l: { account: string }) => l.account);
  expect(accts).toEqual([...accts].sort());
  // a one-micro change moves the hash
  const c = leavesJson(build([0, 1, 2, 3, 4]));
  expect(c.sha256).not.toBe(a.sha256);
});

test('leaves: units per account, unit dust, guard failure moves to USDC, credits on USDC', () => {
  const accts = [acct(0, 1_000_000n), acct(1, 2_000_000n, { creditMicros: 500n })];
  const mixes = new Map<string, Mix>([
    [accts[0]?.accountId as string, { HYPE: 50, kHYPE: 50 }],
    [accts[1]?.accountId as string, { HYPE: 100 }],
  ]);
  const core = computeCore(accts, mixes, 10_000_000n, 2_000_000_000n);
  const f = leavesFile({ window: W, ...core }, [
    { route: 'elysium:HYPE', status: 'executed', units: 1_000n },
    { route: 'elysium:kHYPE', status: 'guard_failed', units: 0n },
  ]);
  const hype = f.leaves.filter((l) => l.route === 'elysium:HYPE');
  expect(hype.map((l) => [l.usdMicros, l.units])).toEqual([
    ['500000', '200'],
    ['2000000', '800'],
  ]);
  const usdc = f.leaves.filter((l) => l.route === 'elysium:USDC');
  expect(usdc.map((l) => l.usdMicros)).toEqual(['500000', '500']); // kHYPE moved in; credit added
  expect(f.routes.find((r) => r.route === 'elysium:kHYPE')).toMatchObject({
    status: 'guard_failed',
    usdMicros: '0',
  });
  expect(f.routes.find((r) => r.route === 'elysium:USDC')).toMatchObject({
    status: 'moved_in',
    usdMicros: '500500',
  });
  expect(f.routes.find((r) => r.route === 'elysium:HYPE')).toMatchObject({ units: '1000', unitDust: '0' });
  expect(routeAsset('elysium:HYPE')).toBe(NATIVE);
  expect(treeRows(f).every((r) => r.amount > 0n)).toBe(true);
  // a swap route with value but no execution is refused
  expect(() => leavesFile({ window: W, ...core }, [])).toThrow('no execution');
});
