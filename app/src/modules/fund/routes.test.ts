import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { type Address, type Log, pad, toEventSelector, toHex } from 'viem';
import { setupTestDb, type TestDb } from '../../../test/db-setup';
import { call, data, signIn, testApp } from '../../api/testing';
import { accounts, accountTransfers, riskEvents } from '../../db/schema';
import { closeRedis } from '../../lib/redis';
import { screeningDeps } from '../risk/screening';
import { addr, makeAccount } from '../risk/testkit';
import { indexTransfers, transferDeps } from '../statements/transfers';
import { type FundRoute, fundDeps, fundRoutes, resetRelayHealth } from './routes';

let t: TestDb;
const app = testApp();
const savedFund = { ...fundDeps };
const savedTransfers = { ...transferDeps };
const savedExploit = screeningDeps.exploit;
const ok = { ok: true as const, twapUsdPerUnitE18: 58_500_000n, poolsAgreeBps: 3 };

beforeAll(async () => {
  t = await setupTestDb();
});
beforeEach(async () => {
  await t.reset();
  resetRelayHealth();
  Object.assign(fundDeps, { relayUp: async () => true, guard: async () => ok });
});
afterEach(() => {
  Object.assign(fundDeps, savedFund);
  Object.assign(transferDeps, savedTransfers);
  screeningDeps.exploit = savedExploit;
});
afterAll(async () => {
  await t.close();
  await closeRedis();
});

const byId = (rs: FundRoute[]) => Object.fromEntries(rs.map((r) => [r.id, r]));

describe('fund routes', () => {
  test('routes.test.ts: unavailable with reason', async () => {
    expect((await call(app, 'fund.routes', undefined, { type: 'query' })).status).toBe(401);
    const u = await signIn(t.db);
    const all = byId(
      data<FundRoute[]>(await call(app, 'fund.routes', undefined, { type: 'query', cookie: u.cookie })),
    );
    expect(Object.keys(all)).toEqual(['usdc_address', 'hyperevm_usdc_relay', 'swap_hype', 'swap_khype']);
    expect(Object.values(all).every((r) => r.available)).toBe(true);
    expect(all.usdc_address?.address?.toLowerCase()).toBe(u.address);

    // Relay down: only the bridge route
    fundDeps.relayUp = async () => false;
    let r = byId(await fundRoutes(u.accountId as string));
    expect(r.hyperevm_usdc_relay).toMatchObject({ available: false, reason: 'relay_down' });
    expect(r.swap_hype?.available && r.usdc_address?.available).toBe(true);

    // Kyber guard failing for kHYPE only: that swap route pauses, the rest stay
    fundDeps.relayUp = async () => true;
    fundDeps.guard = async (a) => (a === 'kHYPE' ? { ok: false, reason: 'pools_disagree' } : ok);
    r = byId(await fundRoutes(u.accountId as string));
    expect(r.swap_khype).toMatchObject({ available: false, reason: 'price_guard_pools_disagree' });
    expect(r.swap_hype?.available).toBe(true);

    // frozen: no swaps; receiving USDC still works
    fundDeps.guard = async () => ok;
    await t.db
      .update(accounts)
      .set({ frozen: true })
      .where(eq(accounts.id, u.accountId as string));
    r = byId(await fundRoutes(u.accountId as string));
    expect(r.swap_hype).toMatchObject({ available: false, reason: 'frozen' });
    expect(r.swap_khype).toMatchObject({ available: false, reason: 'frozen' });
    expect(r.usdc_address?.available).toBe(true);
    expect(r.hyperevm_usdc_relay?.available).toBe(true);
  });

  test('routes.test.ts: screened source freezes', async () => {
    const a = await makeAccount(t.db, 1);
    const b = await makeAccount(t.db, 2);
    const BAD = addr(0xbad);
    const ESCROW = addr(0xe5c);
    screeningDeps.exploit = new Set([BAD]);
    const TOPIC = toEventSelector('Transfer(address,address,uint256)');
    const log = (from: Address, to: Address, value: bigint, i: number): Log =>
      ({
        address: transferDeps.usdc(),
        topics: [TOPIC, pad(from), pad(to)],
        data: toHex(value, { size: 32 }),
        blockNumber: 100n,
        logIndex: i,
        transactionHash: `0x${String(i).padStart(64, '0')}`,
        blockHash: `0x${'00'.repeat(32)}`,
        transactionIndex: 0,
        removed: false,
      }) as unknown as Log;
    const logs = [
      log(BAD, addr(1), 5_000_000n, 1), // fund_in from an exploit-listed address
      log(addr(2), addr(1), 1_000_000n, 2), // pay from B to A
      log(ESCROW, addr(1), 7n, 3), // a refund from a program contract: not a transfer row
      log(addr(3), addr(2), 9n, 4), // plain fund_in to B
    ];
    Object.assign(transferDeps, {
      chainId: () => 99901,
      confirmations: () => 2,
      chunk: () => 1000,
      startBlock: () => 90,
      programAddresses: () => [ESCROW.toLowerCase()],
      client: {
        getBlockNumber: async () => 110n,
        getBlock: async () => ({ timestamp: 1_800_000_000n }),
        getLogs: async (q: { args: { from?: Address[]; to?: Address[] } }) =>
          logs.filter((l) => {
            const [, f, to] = l.topics as string[];
            const side = q.args.from ? f : to;
            const want = (q.args.from ?? q.args.to ?? []).map((x) => pad(x.toLowerCase() as Address));
            return want.includes(side as `0x${string}`);
          }),
      },
    });
    expect(await indexTransfers()).toEqual({ from: 90, to: 108, rows: 4 });
    expect(await indexTransfers()).toBeNull(); // cursor at the safe head
    const rows = await t.db.select().from(accountTransfers);
    const kinds = rows.map((r) => [r.accountId === a.id ? 'A' : 'B', r.kind, r.amount]).sort();
    expect(kinds).toEqual([
      ['A', 'fund_in', '5000000'],
      ['A', 'pay_in', '1000000'],
      ['B', 'fund_in', '9'],
      ['B', 'pay_out', '1000000'],
    ]);
    const [fa] = await t.db.select().from(accounts).where(eq(accounts.id, a.id));
    const [fb] = await t.db.select().from(accounts).where(eq(accounts.id, b.id));
    expect(fa?.frozen).toBe(true);
    expect(fb?.frozen).toBe(false);
    const ev = await t.db.select().from(riskEvents).where(eq(riskEvents.accountId, a.id));
    expect(ev.some((e) => e.kind === 'screening_hit')).toBe(true);
    // the freeze shows up in fund.routes
    expect(byId(await fundRoutes(a.id)).swap_hype).toMatchObject({ available: false, reason: 'frozen' });
  });
});
