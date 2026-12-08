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
import { buildDeps, buildReload } from './build';
import { setEscrow } from './escrow';
import { quoteDeps } from './quote';

let t: TestDb;
let f: ReturnType<typeof fakeEscrow>;
let captured: Call[][] = [];
const saved = { prepare: buildDeps.prepare, sponsored: quoteDeps.sponsored };
beforeAll(async () => {
  t = await setupTestDb();
  quoteDeps.sponsored = async () => false;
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
  f = fakeEscrow();
  setEscrow(f.e);
});
afterAll(async () => {
  setEscrow(undefined);
  Object.assign(buildDeps, { prepare: saved.prepare });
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
});
