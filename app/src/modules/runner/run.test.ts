import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { setupTestDb, type TestDb } from '../../../test/db-setup';
import { accounts, epochFiles, epochs, kv, rewardLeaves } from '../../db/schema';
import { AppError } from '../../lib/errors';
import { closeQueues, getQueue } from '../../lib/queue';
import { getRedis } from '../../lib/redis';
import { computeCore } from '../rewards/engine';
import { NATIVE } from '../rewards/leaves';
import { acct, addrOf, idOf } from '../rewards/testkit';
import { rewardSettings } from '../rewards/tiers';
import type { EngineResult, EpochWindow, Mix } from '../rewards/types';
import { QUOTE_BELOW_FLOOR } from './kyber';
import { advanceRun, executions, LOCK_KEY, loadState, runToEnd, STEPS, startRun } from './run';
import { runnerDeps, runnerJobId } from './steps';
import { fakeChain } from './testkit';

let t: TestDb;
const saved = { ...runnerDeps };
const LAUNCH = '2026-12-11T15:00:00.000Z';
const NOW = new Date('2026-12-12T15:30:00.000Z'); // epoch 1 closed
const N = 6;

function engine(w: EpochWindow, pool: bigint): EngineResult {
  const accts = Array.from({ length: N }, (_, i) => acct(i, BigInt(10_000_000 + i * 1_000_003)));
  accts[0] = { ...accts[0], creditMicros: 2_000_000n } as (typeof accts)[0];
  const mixes = new Map<string, Mix>(
    accts.map((a, i) => [
      a.accountId,
      i % 3 === 0 ? { HYPE: 50, kHYPE: 30, USDC: 20 } : i % 3 === 1 ? { HYPE: 100 } : { kHYPE: 60, USDC: 40 },
    ]),
  );
  return { window: w, ...computeCore(accts, mixes, pool, 2_000_000_000n) };
}

let chain: ReturnType<typeof fakeChain>;
beforeAll(async () => {
  t = await setupTestDb();
  rewardSettings.launchEpochStart = LAUNCH;
});
beforeEach(async () => {
  await t.reset();
  await getRedis().del(LOCK_KEY);
  Object.assign(runnerDeps, saved);
  chain = fakeChain();
  Object.assign(runnerDeps, chain.deps, {
    now: () => NOW,
    compute: async (w: EpochWindow, p: bigint) => engine(w, p),
  });
  for (let i = 0; i < N; i++) await t.db.insert(accounts).values({ id: idOf(i), address: addrOf(i) });
  // a carried fallback credit from epoch 0 for account 0
  await t.db.insert(epochs).values({ epoch: 0, status: 'published' });
  await t.db.insert(rewardLeaves).values({
    epoch: 0,
    accountId: idOf(0),
    route: 'hypercore:USDC',
    usd: '2000000',
    units: '0',
    status: 'fallback',
  });
});
afterAll(async () => {
  await closeQueues();
  Object.assign(runnerDeps, saved);
  await t.close();
});

const start = async () => (await startRun({ now: NOW })).epoch;

describe('runner state machine', () => {
  test('a run completes: one draw per route, one swap per asset, one post, file published', async () => {
    const epoch = await start();
    expect(await runToEnd(epoch)).toBe('hypercore_handed_off');
    expect(chain.counts).toMatchObject({ draw: 3, swap: 2, post: 1 });
    const [e] = await t.db.select().from(epochs).where(eq(epochs.epoch, epoch));
    expect(e?.status).toBe('published');
    const [f] = await t.db.select().from(epochFiles).where(eq(epochFiles.epoch, epoch));
    expect(e?.publishedCid).toBe(`sha256:${f?.sha256}`);
    const [credit] = await t.db.select().from(rewardLeaves).where(eq(rewardLeaves.epoch, 0));
    expect(credit?.status).toBe('fallback_paid');
  });

  test('BACKLOG 58: the hand-off enqueues hypercore:deliver on real BullMQ, once across a crash and retry', async () => {
    runnerDeps.enqueue = saved.enqueue;
    // one linked account takes its share on HyperCore, so the run has a hypercore:USDC total to hand off
    runnerDeps.compute = async (w: EpochWindow, p: bigint) => {
      const accts = Array.from({ length: N }, (_, i) =>
        acct(i, BigInt(10_000_000 + i * 1_000_003), i === 1 ? { linked: true } : {}),
      );
      const mixes = new Map<string, Mix>(
        accts.map((a, i) => [a.accountId, i === 1 ? { USDC_HL: 100 } : { HYPE: 50, USDC: 50 }]),
      );
      return { window: w, ...computeCore(accts, mixes, p, 2_000_000_000n) };
    };
    const epoch = await start();
    const id = runnerJobId('hypercore:deliver', { epoch });
    await (await getQueue('money').getJob(id))?.remove();
    let crashed = false;
    runnerDeps.beforeCommit = (s) => {
      if (s === 'hypercore_handed_off' && !crashed) {
        crashed = true;
        throw new Error('crash');
      }
    };
    try {
      // the enqueue ran, then the step's commit crashed; the retry enqueues the same id again
      await expect(runToEnd(epoch)).rejects.toThrow('crash');
      expect(await runToEnd(epoch)).toBe('hypercore_handed_off');
      const jobs = await getQueue('money').getJobs(['waiting', 'delayed', 'prioritized']);
      const mine = jobs.filter((j) => j.name === 'hypercore:deliver' && j.data?.epoch === epoch);
      expect(mine).toHaveLength(1);
      expect(mine[0]?.id).toBe(id);
    } finally {
      await (await getQueue('money').getJob(id))?.remove();
    }
  });

  for (let i = 0; i < STEPS.length; i++) {
    const step = STEPS[i] as string;
    test(`resume after crash at ${step}`, async () => {
      const epoch = await start();
      let crashed = false;
      runnerDeps.beforeCommit = (s) => {
        if (s === step && !crashed) {
          crashed = true;
          throw new Error('crash');
        }
      };
      await expect(runToEnd(epoch)).rejects.toThrow('crash');
      expect(crashed).toBe(true);
      // a restart (fresh process: only Postgres and the chain survive)
      expect(await runToEnd(epoch)).toBe('hypercore_handed_off');
      expect(chain.counts).toMatchObject({ draw: 3, swap: 2, post: 1 });
      const s = await loadState(epoch);
      expect(s?.done).toEqual([...STEPS]);
    });
  }

  test('SR-L1: a claim in the swap block neither stalls the run nor shrinks the units (Claimed logs added back)', async () => {
    // a claimer takes more HYPE out of the distributor in the swap's block than the swap delivers: the raw balance
    // delta is negative (below minOut, which stalled the run before); the claim is added back from the logs
    chain.add(NATIVE, chain.deps.addrs?.().distributor as string, 10n ** 21n);
    chain.claims.next = { asset: NATIVE, amount: 5n * 10n ** 20n };
    const epoch = await start();
    expect(await runToEnd(epoch)).toBe('hypercore_handed_off');
    const st = (await loadState(epoch))?.swaps.HYPE;
    const want = (st?.parts ?? []).reduce((x, p) => x + (BigInt(p.usd) * 10n ** 18n) / chain.price.HYPE, 0n);
    const got = (st?.parts ?? []).reduce((x, p) => x + BigInt(p.units ?? '0'), 0n);
    expect(want).toBeGreaterThan(0n);
    expect(got).toBe(want);
    expect(chain.claims.next).toBeNull(); // the claim did land in the swap's block
  });

  test('SR-L2: a split swap whose later part fails its guard pays only the unswapped part in USDC', async () => {
    let now = NOW;
    runnerDeps.maxPerSwapMicros = () => 1_000_000n; // 1 USD parts
    const okGuard = runnerDeps.guard;
    let calls = 0;
    Object.assign(runnerDeps, {
      now: () => now,
      guard: (async (...args: Parameters<typeof okGuard>) =>
        calls++ === 0
          ? okGuard(...args)
          : { ok: false as const, reason: 'pools_disagree' as const }) as typeof okGuard,
    });
    try {
      const epoch = await start();
      expect(await runToEnd(epoch)).toBe('drawn'); // inside the retry window: delayed
      now = new Date(NOW.getTime() + 86_400_000 + 1000);
      expect(await runToEnd(epoch)).toBe('hypercore_handed_off'); // was stuck on RunDelayed for good
      const state = await loadState(epoch);
      const st = state?.swaps.HYPE;
      expect(st?.status).toBe('partial_fallback');
      const done = (st?.parts ?? []).filter((p) => p.units !== undefined);
      const left = (st?.parts ?? []).filter((p) => p.units === undefined);
      expect(done.length).toBe(1);
      expect(left.length).toBeGreaterThan(0);
      const ex = executions(state as NonNullable<typeof state>).find((e) => e.route === 'elysium:HYPE');
      const leftUsd = left.reduce((x, p) => x + BigInt(p.usd), 0n);
      expect(ex).toMatchObject({
        status: 'executed',
        fallbackUsd: leftUsd,
        units: BigInt(done[0]?.units ?? '0'),
      });
      // the published file pays the swapped part in HYPE and the rest on the USDC leaves, never more than moved
      const [f] = await t.db.select().from(epochFiles).where(eq(epochFiles.epoch, epoch));
      const body = f?.body as { routes: { route: string; status: string; usdMicros: string }[] };
      const hype = body.routes.find((r) => r.route === 'elysium:HYPE');
      expect(hype?.status).toBe('executed');
      expect(BigInt(hype?.usdMicros ?? '0')).toBeGreaterThanOrEqual(BigInt(done[0]?.usd ?? '0'));
      expect(BigInt(hype?.usdMicros ?? '0')).toBeLessThanOrEqual(BigInt(done[0]?.usd ?? '0') + 6n);
      expect(body.routes.find((r) => r.route === 'elysium:USDC')?.status).toBe('moved_in');
    } finally {
      runnerDeps.maxPerSwapMicros = saved.maxPerSwapMicros;
    }
  });

  test('concurrent start does one run', async () => {
    const [a, b, c] = await Promise.all([start(), start(), start()]);
    expect(a).toBe(b);
    expect(b).toBe(c);
    expect((await t.db.select().from(kv)).filter((r) => r.key.startsWith('runner:run:')).length).toBe(1);
    const results = await Promise.all([runToEnd(a), runToEnd(a)]);
    expect(results.filter((r) => r === null).length).toBe(1); // the second caller found the lock held
    await runToEnd(a);
    expect(chain.counts).toMatchObject({ draw: 3, swap: 2, post: 1 });
  });

  test('vetoed epoch not re-posted', async () => {
    const epoch = await start();
    await runToEnd(epoch);
    const s = await loadState(epoch);
    chain.dist.vetoed.add(s?.post?.chainEpoch as number);
    await advanceRun(epoch);
    // vetoed after publish: published -> vetoed is the indexer's edge (EPOCH_TRANSITIONS, publish.test.ts), the
    // runner only stops; a veto before publish is the runner's posted -> vetoed
    const [e] = await t.db.select().from(epochs).where(eq(epochs.epoch, epoch));
    expect(e?.status).toBe('published');
    await runToEnd(epoch);
    await advanceRun(epoch);
    expect(chain.counts.post).toBe(1);
    expect((await loadState(epoch))?.vetoed).toBe(true);
  });

  test('guard failure waits, then pays the asset in USDC after the window', async () => {
    let now = NOW;
    Object.assign(runnerDeps, {
      now: () => now,
      guard: async () => ({ ok: false as const, reason: 'pools_disagree' as const }),
    });
    const epoch = await start();
    expect(await runToEnd(epoch)).toBe('drawn');
    expect(chain.counts.swap).toBe(0);
    now = new Date(NOW.getTime() + 86_400_000 + 1000);
    expect(await runToEnd(epoch)).toBe('hypercore_handed_off');
    expect(chain.counts.swap).toBe(0);
    expect(chain.counts.transfer).toBe(2);
    const rows = await t.db.select().from(rewardLeaves).where(eq(rewardLeaves.status, 'route_fallback'));
    expect(rows.length).toBeGreaterThan(0);
  });

  for (const [name, fail] of [
    ['kyber down', new AppError('UPSTREAM_UNAVAILABLE', 'kyber: unreachable (fetch failed)')],
    ['quote below the TWAP floor', new AppError('CHAIN_STATE', QUOTE_BELOW_FLOOR)],
  ] as const)
    test(`${name} acts like a guard failure: waits, then USDC`, async () => {
      let now = NOW;
      Object.assign(runnerDeps, {
        now: () => now,
        kyberRoute: async () => {
          throw fail;
        },
      });
      const epoch = await start();
      expect(await runToEnd(epoch)).toBe('drawn');
      expect(chain.counts.swap).toBe(0);
      now = new Date(NOW.getTime() + 86_400_000 + 1000);
      expect(await runToEnd(epoch)).toBe('hypercore_handed_off');
      expect(chain.counts.swap).toBe(0);
      expect(chain.counts.transfer).toBe(2);
    });

  test('an unsafe build is not retried quietly', async () => {
    runnerDeps.kyberRoute = async () => {
      throw new AppError('CHAIN_STATE', 'unsafe kyber build: recipient');
    };
    const epoch = await start();
    await expect(runToEnd(epoch)).rejects.toThrow('unsafe kyber build');
    expect(chain.counts.swap).toBe(0);
  });

  test('underfunded epoch is not posted', async () => {
    const epoch = await start();
    runnerDeps.balance = async () => 0n;
    await expect(runToEnd(epoch)).rejects.toThrow('epoch_underfunded');
    expect(chain.counts.post).toBe(0);
    expect((await loadState(epoch))?.done.includes('posted')).toBe(false);
  });
});
