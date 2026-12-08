import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { decodeFunctionData, erc20Abi, maxUint256 } from 'viem';
import { setupTestDb, type TestDb } from '../../../test/db-setup';
import { cards } from '../../db/schema';
import type { AppError } from '../../lib/errors';
import { closeRedis } from '../../lib/redis';
import { reloadEscrowAbi } from '../../shared/abi';
import type { Call } from '../accounts/userop';
import { clearCardKeys, fakeEscrow, seedCard } from '../cards/testkit';
import { riskDeps } from '../risk';
import { buildDeps, buildReload } from './build';
import { setEscrow } from './escrow';
import { quoteDeps } from './quote';

let t: TestDb;
let f: ReturnType<typeof fakeEscrow>;
let captured: Call[][] = [];
/** A one-account USDC allowance ledger standing in for the chain (owner -> escrow). */
let allowance = 0n;
let allowanceReads: unknown[][] = [];
const saved = {
  prepare: buildDeps.prepare,
  allowance: buildDeps.allowance,
  sponsored: quoteDeps.sponsored,
};
beforeAll(async () => {
  t = await setupTestDb();
  quoteDeps.sponsored = async () => false;
  buildDeps.allowance = async (...args) => {
    allowanceReads.push(args);
    return allowance;
  };
  buildDeps.prepare = (async (_accountId: string, calls: Call[]) => {
    captured.push(calls);
    return {
      id: crypto.randomUUID(),
      userOp: {},
      hash: `0x${'12'.repeat(32)}`,
      challenge: 'c',
      sponsored: false,
    };
  }) as unknown as typeof buildDeps.prepare;
});
beforeEach(async () => {
  await t.reset();
  await clearCardKeys();
  captured = [];
  allowance = 0n;
  allowanceReads = [];
  f = fakeEscrow();
  setEscrow(f.e);
});
afterAll(async () => {
  setEscrow(undefined);
  Object.assign(buildDeps, { prepare: saved.prepare, allowance: saved.allowance });
  quoteDeps.sponsored = saved.sponsored;
  await t.close();
  await closeRedis();
});

describe('buildReload', () => {
  test('exact approve, single batch', async () => {
    const { accountId, card } = await seedCard(t.db);
    const r = await buildReload(accountId, card.id, 20_000_000n, false);
    expect(captured).toHaveLength(1);
    const [approve, open] = captured[0] as Call[];
    expect(captured[0]).toHaveLength(2);
    expect(approve?.to).toBe(await f.e.usdc());
    const a = decodeFunctionData({ abi: erc20Abi, data: approve?.data as `0x${string}` });
    expect(a.functionName).toBe('approve');
    expect(a.args?.[0]).toBe(f.e.address);
    expect(a.args?.[1]).toBe(20_100_000n);
    expect(a.args?.[1]).not.toBe(maxUint256);
    expect(open?.to).toBe(f.e.address);
    const o = decodeFunctionData({ abi: reloadEscrowAbi, data: open?.data as `0x${string}` });
    expect(o.functionName).toBe('open');
    expect(o.args).toEqual([card.cardRef as `0x${string}`, 20_000_000n, r.orderRef]);
    expect(r.quote.totalMicros).toBe(20_100_000n);
    // a fresh orderRef every build
    const r2 = await buildReload(accountId, card.id, 20_000_000n, false);
    expect(r2.orderRef).not.toBe(r.orderRef);
  });

  test("other account's card refused", async () => {
    const mine = await seedCard(t.db);
    const theirs = await seedCard(t.db);
    const err = (await buildReload(mine.accountId, theirs.card.id, 5_000_000n, false).catch(
      (e) => e,
    )) as AppError;
    expect(err.code).toBe('FORBIDDEN');
    // not issued yet, and frozen, are refused too
    await t.db.update(cards).set({ status: 'pending' }).where(eq(cards.id, mine.card.id));
    expect(
      ((await buildReload(mine.accountId, mine.card.id, 5_000_000n, false).catch((e) => e)) as AppError).code,
    ).toBe('CONFLICT');
    expect(captured).toHaveLength(0);
  });

  test('BACKLOG 49: an unreadable inflow screen refuses the build as retryable (503), nothing is prepared', async () => {
    const { accountId, card } = await seedCard(t.db);
    const savedSources = riskDeps.inflowSources;
    riskDeps.inflowSources = async () => {
      throw new Error('rpc down');
    };
    try {
      const err = (await buildReload(accountId, card.id, 5_000_000n, false).catch((e) => e)) as AppError;
      expect(err.code).toBe('UPSTREAM_UNAVAILABLE');
      expect(err.status).toBe(503);
      expect(captured).toHaveLength(0);
    } finally {
      riskDeps.inflowSources = savedSources;
    }
    await buildReload(accountId, card.id, 5_000_000n, false);
    expect(captured).toHaveLength(1);
  });

  /** Runs a captured batch against the ledger: approve sets, open spends (an infinite approval is never spent). */
  const execute = (calls: Call[]) => {
    for (const c of calls) {
      if (c.to === f.e.address) {
        const o = decodeFunctionData({ abi: reloadEscrowAbi, data: c.data as `0x${string}` });
        const amount = (o.args as readonly unknown[])[1] as bigint;
        const total = amount + (amount * 50n) / 10_000n;
        if (allowance < total) throw new Error('ERC20InsufficientAllowance');
        if (allowance !== maxUint256) allowance -= total;
      } else {
        const a = decodeFunctionData({ abi: erc20Abi, data: c.data as `0x${string}` });
        if (a.functionName === 'approve') allowance = a.args?.[1] as bigint;
      }
    }
  };
  const fns = (calls: Call[]) =>
    calls.map((c) =>
      c.to === f.e.address
        ? decodeFunctionData({ abi: reloadEscrowAbi, data: c.data as `0x${string}` }).functionName
        : decodeFunctionData({ abi: erc20Abi, data: c.data as `0x${string}` }).functionName,
    );
  /** The auto-reload install's standing approval (install.ts approves the escrow for max). */
  const installAutoReload = () => {
    allowance = maxUint256;
  };

  test('reads the allowance of the account to the escrow', async () => {
    const { accountId, address, card } = await seedCard(t.db);
    await buildReload(accountId, card.id, 5_000_000n, false);
    expect(allowanceReads).toHaveLength(1);
    const [usdc, owner, spender] = allowanceReads[0] as string[];
    expect(usdc).toBe(await f.e.usdc());
    expect(owner?.toLowerCase()).toBe(address.toLowerCase());
    expect(spender).toBe(f.e.address);
  });

  test('approve only when the allowance is below the total', async () => {
    const { accountId, card } = await seedCard(t.db);
    allowance = 20_100_000n - 1n;
    await buildReload(accountId, card.id, 20_000_000n, false);
    expect(fns(captured[0] as Call[])).toEqual(['approve', 'open']);
    allowance = 20_100_000n;
    await buildReload(accountId, card.id, 20_000_000n, false);
    expect(fns(captured[1] as Call[])).toEqual(['open']);
  });

  test('auto then manual: a manual reload never lowers the auto-reload approval', async () => {
    const { accountId, card } = await seedCard(t.db);
    installAutoReload();
    await buildReload(accountId, card.id, 20_000_000n, false);
    const batch = captured[0] as Call[];
    expect(fns(batch)).toEqual(['open']);
    execute(batch);
    expect(allowance).toBe(maxUint256);
    // a second manual reload still leaves it alone, so the keeper never skips with reason "allowance"
    await buildReload(accountId, card.id, 100_000_000n, false);
    execute(captured[1] as Call[]);
    expect(fns(captured[1] as Call[])).toEqual(['open']);
    expect(allowance).toBe(maxUint256);
  });

  test('manual then auto: the manual approve is exact and auto-reload keeps its approval after', async () => {
    const { accountId, card } = await seedCard(t.db);
    await buildReload(accountId, card.id, 20_000_000n, false);
    const first = captured[0] as Call[];
    expect(fns(first)).toEqual(['approve', 'open']);
    execute(first);
    expect(allowance).toBe(0n); // the exact approve is spent by open, nothing left over
    installAutoReload();
    await buildReload(accountId, card.id, 20_000_000n, false);
    const second = captured[1] as Call[];
    expect(fns(second)).toEqual(['open']);
    execute(second);
    expect(allowance).toBe(maxUint256);
  });

  test('BACKLOG 61: the sponsor notice reaches the caller with sponsored false', async () => {
    const { accountId, card } = await seedCard(t.db);
    const savedPrepare = buildDeps.prepare;
    const notice = { code: 'SPONSOR_RELOAD_COOLDOWN' as const, message: 'cooldown' };
    buildDeps.prepare = (async () => ({
      id: crypto.randomUUID(),
      userOp: {},
      hash: `0x${'12'.repeat(32)}`,
      challenge: 'c',
      sponsored: false,
      notice,
    })) as unknown as typeof buildDeps.prepare;
    try {
      const r = await buildReload(accountId, card.id, 20_000_000n, false);
      expect(r.sponsored).toBe(false);
      expect(r.notice).toEqual(notice);
    } finally {
      buildDeps.prepare = savedPrepare;
    }
    // sponsored: no notice key
    const ok = await buildReload(accountId, card.id, 20_000_000n, false);
    expect(ok.notice).toBeUndefined();
  });
});
