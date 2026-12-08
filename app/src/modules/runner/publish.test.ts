import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { sql as dsql, eq } from 'drizzle-orm';
import { setupTestDb, type TestDb } from '../../../test/db-setup';
import { call, data, ORIGIN, signIn, testApp } from '../../api/testing';
import { accounts, epochs } from '../../db/schema';
import { getRedis } from '../../lib/redis';
import { sha256Hex } from '../../shared/canonical';
import { HANDLERS, type IndexedLog } from '../indexer/handlers';
import { computeCore } from '../rewards/engine';
import { acct, addrOf, idOf } from '../rewards/testkit';
import { rewardSettings } from '../rewards/tiers';
import type { EpochWindow, Mix } from '../rewards/types';
import { claimDeps } from './claims';
import { assertTransition, ownerOf } from './epochStatus';
import { setStatus } from './publish';
import { LOCK_KEY, runToEnd, startRun } from './run';
import { runnerDeps } from './steps';
import { fakeChain } from './testkit';

let t: TestDb;
const saved = { ...runnerDeps };
const savedClaim = { ...claimDeps };
const NOW = new Date('2026-12-12T15:30:00.000Z');
beforeAll(async () => {
  t = await setupTestDb();
  rewardSettings.launchEpochStart = '2026-12-11T15:00:00.000Z';
});
beforeEach(async () => {
  await t.reset();
  await getRedis().del(LOCK_KEY);
  Object.assign(runnerDeps, saved, fakeChain().deps, {
    now: () => NOW,
    compute: async (w: EpochWindow, p: bigint) => {
      const accts = [0, 1, 2].map((i) => acct(i, 5_000_000n * BigInt(i + 1)));
      const mixes = new Map<string, Mix>(accts.map((a) => [a.accountId, { HYPE: 40, kHYPE: 30, USDC: 30 }]));
      return { window: w, ...computeCore(accts, mixes, p, 2_000_000_000n) };
    },
  });
  for (let i = 0; i < 3; i++) await t.db.insert(accounts).values({ id: idOf(i), address: addrOf(i) });
});
afterAll(async () => {
  Object.assign(runnerDeps, saved);
  Object.assign(claimDeps, savedClaim);
  await t.close();
});

describe('leaves file', () => {
  test('file hash matches header', async () => {
    const { epoch } = await startRun({ now: NOW });
    await runToEnd(epoch);
    const app = testApp();
    const res = await app.request(`/v1/epochs/${epoch}/leaves.json`, {
      headers: { 'x-forwarded-for': '2001:db8::7' },
    });
    expect(res.status).toBe(200);
    const body = await res.text();
    const sha = sha256Hex(body);
    expect(res.headers.get('x-content-sha256')).toBe(sha);
    expect(res.headers.get('cache-control')).toBe('public, max-age=60');
    const [e] = await t.db.select().from(epochs).where(eq(epochs.epoch, epoch));
    expect(e?.publishedCid).toBe(`sha256:${sha}`);
    const file = JSON.parse(body);
    expect(file.onchain.chainEpoch).toBe(1);
    expect(
      file.routes.find((r: { route: string }) => r.route === 'elysium:HYPE').execPriceMicros,
    ).not.toBeNull();
    // tRPC epochs.leaves returns the same hash; an unpublished epoch is 404
    const q = await call(app, 'epochs.leaves', { epoch }, { type: 'query' });
    expect(data<{ sha256: string }>(q).sha256).toBe(sha);
    expect(
      (await app.request('/v1/epochs/9/leaves.json', { headers: { 'x-forwarded-for': '2001:db8::8' } }))
        .status,
    ).toBe(404);
  });

  test('rewards.claimBuild batches every asset leaf of the account', async () => {
    const { epoch } = await startRun({ now: NOW });
    await runToEnd(epoch);
    const { cookie } = await signIn(t.db, { address: addrOf(1), accountId: idOf(1) });
    let calls: Array<{ to: string; data: string }> = [];
    Object.assign(claimDeps, {
      isClaimed: async () => false,
      prepare: async (_id: string, c: Array<{ to: string; data: string }>) => {
        calls = c;
        return {
          id: 'prep-1',
          userOp: { sender: addrOf(1), nonce: 0n },
          hash: '0x01',
          challenge: 'c',
          sponsored: true,
        };
      },
    });
    const r = await call(testApp(), 'rewards.claimBuild', { epoch }, { cookie, origin: ORIGIN });
    const d = data<{ prepId: string; assets: Array<{ asset: string }> }>(r);
    expect(d.prepId).toBe('prep-1');
    expect(d.assets.length).toBe(3);
    expect(calls.length).toBe(1);
    expect(calls[0]?.data.slice(0, 10)).not.toBe('0x');
  });
});

/** Replays one RewardDistributor log through the indexer handler, as the worker's indexer pass does. */
async function replay(
  eventName: 'EpochPosted' | 'EpochVetoed' | 'Claimed',
  chainEpoch: number,
  more: Record<string, unknown> = {},
): Promise<void> {
  const handler = HANDLERS[`distributor:${eventName}`];
  if (!handler) throw new Error(`no ${eventName} handler`);
  const log: IndexedLog = {
    contract: 'distributor',
    address: '0x00000000000000000000000000000000000000a2',
    eventName,
    args: { epoch: BigInt(chainEpoch), ...more },
    blockNumber: 9,
    blockHash: `0x${'33'.repeat(32)}`, // not-a-key: fake block hash
    logIndex: 0,
    transactionHash: `0x${'44'.repeat(32)}`, // not-a-key: fake tx hash
  };
  const ctx = {
    blockTime: () => NOW,
    reads: new Map(),
    tokens: { usdc: addrOf(9), khype: addrOf(8) },
    chainId: 31337,
  };
  await t.db.transaction(async (tx) => {
    await handler(log, tx as never, ctx);
  });
}
const statusOf = async (epoch: number) =>
  (await t.db.select({ s: epochs.status }).from(epochs).where(eq(epochs.epoch, epoch)))[0]?.s ?? null;

describe('epoch status only moves forward (BACKLOG 74)', () => {
  test('one writer per edge, never backwards', () => {
    expect(ownerOf('posted', 'published')).toBe('runner');
    expect(ownerOf('posted', 'vetoed')).toBe('runner');
    expect(ownerOf('published', 'vetoed')).toBe('indexer');
    for (const [from, to] of [
      ['published', 'posted'],
      ['vetoed', 'published'],
      ['posted', 'posted'],
      ['posted', 'draft'],
    ] as const)
      expect(ownerOf(from, to)).toBeNull();
    expect(() => assertTransition('published', 'vetoed', 'runner')).toThrow('belongs to the indexer');
    expect(() => assertTransition('posted', 'vetoed', 'indexer')).toThrow('belongs to the runner');
    expect(() => assertTransition('published', 'posted', 'indexer')).toThrow('is not allowed');
  });

  test('indexer replays EpochPosted after the runner published: status stays published, claimBuild works', async () => {
    const { epoch } = await startRun({ now: NOW });
    await runToEnd(epoch);
    expect(await statusOf(epoch)).toBe('published');
    await replay('EpochPosted', 1);
    expect(await statusOf(epoch)).toBe('published');
    const { cookie } = await signIn(t.db, { address: addrOf(1), accountId: idOf(1) });
    Object.assign(claimDeps, {
      isClaimed: async () => false,
      prepare: async () => ({ id: 'prep-2', userOp: {}, hash: '0x01', challenge: 'c', sponsored: true }),
    });
    const r = await call(testApp(), 'rewards.claimBuild', { epoch }, { cookie, origin: ORIGIN });
    expect(data<{ prepId: string }>(r).prepId).toBe('prep-2');
  });

  test('indexer EpochPosted before the runner commit does not collide with draft -> posted', async () => {
    await t.db.insert(epochs).values({ epoch: 3, status: 'draft' });
    await replay('EpochPosted', 3);
    expect(await statusOf(3)).toBe('draft');
    await t.db.transaction((q) => setStatus(q as never, 3, 'posted'));
    expect(await statusOf(3)).toBe('posted');
    // a posted log for an epoch the runner never drafted creates no row
    await replay('EpochPosted', 77);
    expect(await statusOf(77)).toBeNull();
  });

  test('EpochVetoed after publish marks the app epoch (looked up by chain epoch) vetoed, once', async () => {
    const { epoch } = await startRun({ now: NOW });
    await runToEnd(epoch);
    // chain epochs drift from app epochs after a no-root run: pretend this one went on chain as epoch 5
    await t.db.execute(
      dsql`update epoch_files set body = jsonb_set(body, '{onchain,chainEpoch}', '5') where epoch = ${epoch}`,
    );
    await replay('EpochVetoed', epoch);
    expect(await statusOf(epoch)).toBe('published');
    await replay('EpochVetoed', 5);
    expect(await statusOf(epoch)).toBe('vetoed');
    await replay('EpochVetoed', 5);
    await replay('EpochPosted', 5);
    expect(await statusOf(epoch)).toBe('vetoed');
  });
});

describe('rewards.history shows the executed price and tx (BACKLOG 75)', () => {
  test('swap rows carry price and swap tx; a claim replaces the tx with the claim tx', async () => {
    const { epoch } = await startRun({ now: NOW });
    await runToEnd(epoch);
    const { cookie } = await signIn(t.db, { address: addrOf(1), accountId: idOf(1) });
    type Row = {
      route: string;
      executedPrice: string | null;
      tx: string | null;
      claimTx: string | null;
      status: string;
    };
    const read = async () =>
      data<Row[]>(await call(testApp(), 'rewards.history', undefined, { cookie, type: 'query' }));
    const rows = await read();
    const hype = rows.find((r) => r.route === 'elysium:HYPE');
    const usdc = rows.find((r) => r.route === 'elysium:USDC');
    expect(hype?.executedPrice).toMatch(/^\d+(\.\d+)?$/);
    expect(hype?.tx).toMatch(/^0x[0-9a-f]{64}$/);
    expect(usdc?.executedPrice).toBeNull();
    expect(usdc?.tx).toMatch(/^0x[0-9a-f]{64}$/); // the root post tx until claimed
    await replay('Claimed', 1, {
      account: addrOf(1),
      asset: '0x0000000000000000000000000000000000000000',
      amount: 1n,
    });
    const after = (await read()).find((r) => r.route === 'elysium:HYPE');
    expect(after?.status).toBe('claimed');
    expect(after?.claimTx).toBe(`0x${'44'.repeat(32)}`);
    expect(after?.tx).toBe(after?.claimTx ?? 'missing');
  });
});
