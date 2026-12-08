import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { setupTestDb, type TestDb } from '../../../test/db-setup';
import { call, data, ORIGIN, signIn, testApp } from '../../api/testing';
import { accounts, epochs } from '../../db/schema';
import { getRedis } from '../../lib/redis';
import { sha256Hex } from '../../shared/canonical';
import { computeCore } from '../rewards/engine';
import { acct, addrOf, idOf } from '../rewards/testkit';
import { rewardSettings } from '../rewards/tiers';
import type { EpochWindow, Mix } from '../rewards/types';
import { claimDeps } from './claims';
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
