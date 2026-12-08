import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { eq } from 'drizzle-orm';
import fc from 'fast-check';
import type { Address } from 'viem';
import { setupTestDb, type TestDb } from '../../../test/db-setup';
import {
  accounts,
  auditLog,
  cardBalances,
  cardOperations,
  cards,
  cardTxns,
  epochRoutes,
  epochs,
  hyperLinks,
  reloadOrders,
  rewardLeaves,
} from '../../db/schema';
import { HANDLERS, type HandlerCtx, type IndexedLog } from '../indexer/handlers';
import {
  computeCore,
  computeEpoch,
  E18,
  engineDeps,
  finalWindow,
  lastClosedWindow,
  linkedAccounts,
  minTiers,
  openEpoch,
  readPool,
  windowFor,
} from './engine';
import { storeMix } from './mix';
import { cardSpend } from './spend';
import { acct } from './testkit';
import { resetRewardSettings, rewardSettings } from './tiers';
import { ROUTES } from './types';

let t: TestDb;
const savedDeps = { ...engineDeps };
beforeAll(async () => {
  t = await setupTestDb();
});
beforeEach(async () => {
  await t.reset();
});
afterEach(() => {
  resetRewardSettings();
  Object.assign(engineDeps, savedDeps);
});
afterAll(async () => {
  await t.close();
});

const MAX = 2_000_000_000n;

test('scaling fuzz', () => {
  fc.assert(
    fc.property(
      fc.array(fc.bigInt({ min: 0n, max: 5_000_000_000n }), { minLength: 1, maxLength: 2000 }),
      fc.bigInt({ min: 0n, max: 20_000_000_000n }),
      (owed, pool) => {
        const accts = owed.map((o, i) => acct(i, o));
        const r = computeCore(accts, new Map(), pool, MAX);
        const sum = r.perAccount.reduce((s, a) => s + a.paidMicros, 0n);
        const demand = owed.reduce((s, o) => s + o, 0n);
        // biome-ignore lint/complexity/useMathMinMax: bigint operands (Math.min is for numbers)
        let payable = pool < demand ? pool : demand;
        if (MAX < payable) payable = MAX;
        // the same scale for everyone: paid_i = floor(owed_i * payable / demand)
        const sameScale = r.perAccount.every(
          (a) => a.paidMicros === (demand > payable ? (a.owedMicros * payable) / demand : a.owedMicros),
        );
        return (
          r.payableMicros === payable &&
          sum <= payable &&
          r.perAccount.every((a) => a.paidMicros <= a.owedMicros && a.paidMicros >= 0n) &&
          payable - sum < BigInt(accts.length) &&
          r.dustMicros === payable - sum &&
          sameScale &&
          r.scaleE18 <= E18 &&
          r.perAccount.every((a) => ROUTES.reduce((s, k) => s + a.byRoute[k], 0n) === a.paidMicros)
        );
      },
    ),
    { numRuns: 1000 },
  );
});

test('run capped at 2000 USDC', () => {
  // pool 10,000 USDC, demand 5,000 USDC: payable 2,000, scale 0.4
  const accts = [acct(0, 3_000_000_000n), acct(1, 1_500_000_000n), acct(2, 500_000_000n)];
  const r = computeCore(accts, new Map(), 10_000_000_000n, MAX);
  expect(r.demandMicros).toBe(5_000_000_000n);
  expect(r.payableMicros).toBe(2_000_000_000n);
  expect(r.scaleE18).toBe(400_000_000_000_000_000n);
  expect(r.perAccount.map((a) => a.paidMicros)).toEqual([1_200_000_000n, 600_000_000n, 200_000_000n]);
  expect(r.dustMicros).toBe(0n);
  // no shortage: scale 1, everyone paid in full
  const full = computeCore(accts, new Map(), 10_000_000_000n, 10_000_000_000n);
  expect(full.scaleE18).toBe(E18);
  expect(full.payableMicros).toBe(5_000_000_000n);
  // empty pool pays nothing; credits still ride on USDC
  const none = computeCore([acct(0, 10n, { creditMicros: 7n })], new Map(), 0n, MAX);
  expect(none.perAccount[0]?.paidMicros).toBe(0n);
  expect(none.routeTotals['elysium:USDC']).toBe(7n);
});

test('pool source is the vault only', async () => {
  const VAULT = '0x00000000000000000000000000000000000000aa' as Address;
  const calls: string[] = [];
  engineDeps.vaultAddress = () => VAULT;
  engineDeps.usdcBalanceOf = async (holder) => {
    calls.push(holder);
    return 5_000_000_000n;
  };
  // reserved: an unpaid fallback credit (15) and a drawn-but-unposted epoch's route total
  const [a] = await t.db
    .insert(accounts)
    .values({ address: '0x00000000000000000000000000000000000000b1' })
    .returning();
  const id = (a as { id: string }).id;
  await t.db.insert(rewardLeaves).values({
    epoch: 1,
    accountId: id,
    route: 'hypercore:USDC',
    usd: '3000000',
    units: '3000000',
    status: 'fallback',
  });
  await t.db.insert(rewardLeaves).values({
    epoch: 1,
    accountId: id,
    route: 'elysium:USDC',
    usd: '9000000',
    units: '9000000',
    status: 'posted',
  });
  await t.db.insert(epochs).values([
    { epoch: 2, status: 'drawn' },
    { epoch: 1, status: 'published' },
  ]);
  await t.db.insert(epochRoutes).values([
    { epoch: 2, route: 'elysium:HYPE', usd: '100000000', units: '0', tx: '0x01' },
    { epoch: 2, route: 'elysium:USDC', usd: '50000000', units: '0' }, // not drawn yet
    { epoch: 1, route: 'elysium:USDC', usd: '70000000', units: '70000000', tx: '0x02' }, // posted
  ]);
  expect(await readPool(3, t.db)).toBe(5_000_000_000n - 3_000_000n - 100_000_000n);
  expect(calls).toEqual([VAULT]);
  // RPC failure: fail closed
  engineDeps.usdcBalanceOf = async () => {
    throw new Error('rpc down');
  };
  await expect(readPool(3, t.db)).rejects.toThrow('vault balance read failed');
  engineDeps.vaultAddress = () => null;
  await expect(readPool(3, t.db)).rejects.toThrow('REWARD_VAULT_ADDRESS');
  // static: no reward code reads escrow or account balances as a pool source
  const dir = new URL('.', import.meta.url).pathname;
  for (const f of readdirSync(dir).filter(
    (n) => n.endsWith('.ts') && !n.includes('.test.') && n !== 'testkit.ts',
  )) {
    const src = readFileSync(`${dir}${f}`, 'utf8');
    expect(src).not.toMatch(/reload\/escrow|ReloadEscrow|reloadEscrowAbi|escrowAbi/);
    if (f !== 'spend.ts') expect(src).not.toMatch(/cardBalances|card_balances|getBalance\(/);
  }
  const engineSrc = readFileSync(`${dir}engine.ts`, 'utf8');
  expect(engineSrc.match(/functionName: '(\w+)'/g)).toEqual(["functionName: 'balanceOf'"]);
});

test('epoch windows and final run', () => {
  const L = '2026-12-14T15:00:00Z';
  const l = Date.parse(L);
  const H = 3_600_000;
  expect(windowFor(1, L)).toEqual({ epoch: 1, start: new Date(l), end: new Date(l + 24 * H) });
  expect(windowFor(2, L).start).toEqual(new Date(l + 24 * H));
  expect(openEpoch(new Date(l - 1), L)).toBe(0);
  expect(openEpoch(new Date(l), L)).toBe(1);
  expect(openEpoch(new Date(l + 24 * H), L)).toBe(2);
  expect(lastClosedWindow(new Date(l + 23 * H), L)).toBeNull();
  expect(lastClosedWindow(new Date(l + 30 * H), L)?.epoch).toBe(1);
  // epoch = floor((end - L) / 24h) for a full window
  const w2 = windowFor(2, L);
  expect(Math.floor((w2.end.getTime() - l) / (24 * H))).toBe(2);
  // final run: closes the open window at shutdown (shorter window)
  const shut = new Date(l + 40 * H);
  expect(finalWindow(shut, L)).toEqual({ epoch: 2, start: new Date(l + 24 * H), end: shut, final: true });
  // shutdown exactly on a boundary: the window that just closed, marked final
  expect(finalWindow(new Date(l + 48 * H), L)).toEqual({
    epoch: 2,
    start: new Date(l + 24 * H),
    end: new Date(l + 48 * H),
    final: true,
  });
  expect(() => windowFor(0, L)).toThrow();
  expect(() => windowFor(1, '')).toThrow('LAUNCH_EPOCH_START');
  expect(() => finalWindow(new Date(l), L)).toThrow();
});

test('computeEpoch reads feed, spent-reload, tiers, links, credits and mixes from the database', async () => {
  rewardSettings.launchEpochStart = '2026-12-14T00:00:00Z';
  const w = windowFor(1);
  const at = (min: number) => new Date(w.start.getTime() + min * 60_000);
  const mk = async (n: number, tier: number) => {
    const [a] = await t.db
      .insert(accounts)
      .values({ address: `0x${n.toString(16).padStart(40, '0')}`, tier })
      .returning();
    const id = (a as { id: string }).id;
    // the tier comes from staking events (minimum over the epoch), so stake it before the window opens
    if (tier > 0)
      await t.db.insert(auditLog).values({
        actor: 'indexer',
        action: 'staking.Staked',
        subject: `0x${n.toString(16).padStart(40, '0')}`,
        details: { tier, at: new Date(w.start.getTime() - 60_000).toISOString(), block: 1, logIndex: 0 },
      });
    const [c] = await t.db
      .insert(cards)
      .values({ accountId: id, provider: 'mock', status: 'issued' })
      .returning();
    return { id, card: (c as { id: string }).id };
  };
  // A: tier 2, feed (synced hourly), 200 USD spend - 20 refund = 180 -> 1.5% = 2.70 USD, mix HYPE 50 / USDC 50
  const A = await mk(0xa1, 2);
  for (let h = 1; h <= 24; h++)
    await t.db.insert(cardBalances).values({ cardId: A.card, at: at(h * 60), balance: '0' });
  await t.db.insert(cardTxns).values([
    {
      id: 'a1',
      cardId: A.card,
      at: at(10),
      amount: '-200000000',
      currency: 'USD',
      mcc: '5411',
      status: 'completed',
    },
    {
      id: 'a2',
      cardId: A.card,
      at: at(20),
      amount: '20000000',
      currency: 'USD',
      mcc: '5411',
      status: 'completed',
    },
  ]);
  await storeMix(A.id, { HYPE: 50, USDC: 50 }, at(5));
  // B: tier 0, no feed: reload 100 at 60 min with balance 0 before, 40 at window end -> 60 spent -> 0.60 USD
  const B = await mk(0xb2, 0);
  await t.db.insert(cardBalances).values([
    { cardId: B.card, at: at(30), balance: '0' },
    { cardId: B.card, at: at(600), balance: '40000000' },
  ]);
  await t.db.insert(reloadOrders).values({
    id: 1n,
    accountId: B.id,
    cardId: B.card,
    amount: '100000000',
    fee: '0',
    status: 'filled',
    deadline: at(75),
  });
  await t.db.insert(cardOperations).values({
    cardId: B.card,
    accountId: B.id,
    reloadOrderId: 1n,
    kind: 'reload',
    amount: '100000000',
    status: 'filled',
    updatedAt: at(60),
  });
  // B picked USDC_HL but has no verified link: goes to elysium:USDC
  rewardSettings.hypercoreRoute = true;
  await storeMix(B.id, { USDC_HL: 100 }, at(1));
  // C: nothing spent, but an unpaid HyperCore fallback credit of 5 USD from epoch 0
  const C = await mk(0xc3, 1);
  await t.db.insert(rewardLeaves).values({
    epoch: 0,
    accountId: C.id,
    route: 'hypercore:USDC',
    usd: '5000000',
    units: '5000000',
    status: 'fallback',
  });
  // D: linked Hyperliquid, feed 10 USD at tier 3 -> 0.20 USD to hypercore
  const D = await mk(0xd4, 3);
  for (let h = 1; h <= 24; h++)
    await t.db.insert(cardBalances).values({ cardId: D.card, at: at(h * 60), balance: '0' });
  await t.db.insert(cardTxns).values({
    id: 'd1',
    cardId: D.card,
    at: at(100),
    amount: '-10000000',
    currency: 'USD',
    mcc: '5812',
    status: 'settled',
  });
  await t.db
    .insert(hyperLinks)
    .values({ accountId: D.id, hyperAddress: '0x00000000000000000000000000000000000000d4', linkedAt: at(0) });
  await storeMix(D.id, { USDC_HL: 100 }, at(2));
  // E: spent nothing, no credit: left out
  await mk(0xe5, 0);

  const r = await computeEpoch(w, 1_000_000_000n, t.db);
  const by = new Map(r.perAccount.map((a) => [a.accountId, a]));
  expect(r.perAccount.length).toBe(4);
  expect(by.get(A.id)).toMatchObject({
    spendMicros: 180_000_000n,
    owedMicros: 2_700_000n,
    method: 'feed',
    tier: 2,
  });
  expect(by.get(A.id)?.byRoute).toMatchObject({ 'elysium:HYPE': 1_350_000n, 'elysium:USDC': 1_350_000n });
  expect(by.get(B.id)).toMatchObject({
    spendMicros: 60_000_000n,
    owedMicros: 600_000n,
    method: 'spent_reload',
    linked: false,
  });
  expect(by.get(B.id)?.byRoute['elysium:USDC']).toBe(600_000n);
  expect(by.get(C.id)).toMatchObject({ owedMicros: 0n, creditMicros: 5_000_000n });
  expect(by.get(D.id)).toMatchObject({ owedMicros: 200_000n, linked: true });
  expect(by.get(D.id)?.byRoute['hypercore:USDC']).toBe(200_000n);
  expect(r.demandMicros).toBe(3_500_000n);
  expect(r.scaleE18).toBe(E18);
  expect(r.routeTotals).toEqual({
    'elysium:HYPE': 1_350_000n,
    'elysium:kHYPE': 0n,
    'elysium:USDC': 1_350_000n + 600_000n + 5_000_000n,
    'hypercore:USDC': 200_000n,
  });
});

// BACKLOG 40: with the HyperCore route off, a saved Hyperliquid share is computed as USDC (delivery pays USDC on route_off).
test('computeEpoch moves a saved Hyperliquid share to USDC when the HyperCore route is off, keeps it when on', async () => {
  rewardSettings.launchEpochStart = '2026-12-14T00:00:00Z';
  const w = windowFor(1);
  const at = (min: number) => new Date(w.start.getTime() + min * 60_000);
  const [a] = await t.db
    .insert(accounts)
    .values({ address: `0x${'d4'.padStart(40, '0')}`, tier: 0 })
    .returning();
  const id = (a as { id: string }).id;
  const [c] = await t.db
    .insert(cards)
    .values({ accountId: id, provider: 'mock', status: 'issued' })
    .returning();
  const card = (c as { id: string }).id;
  for (let h = 1; h <= 24; h++)
    await t.db.insert(cardBalances).values({ cardId: card, at: at(h * 60), balance: '0' });
  await t.db.insert(cardTxns).values({
    id: 'hl1',
    cardId: card,
    at: at(10),
    amount: '-100000000',
    currency: 'USD',
    mcc: '5411',
    status: 'completed',
  });
  await t.db
    .insert(hyperLinks)
    .values({ accountId: id, hyperAddress: '0x00000000000000000000000000000000000000d4', linkedAt: at(0) });
  await storeMix(id, { USDC: 40, USDC_HL: 60 }, at(1)); // stored while the route was on
  rewardSettings.hypercoreRoute = false;
  expect((await linkedAccounts([id], t.db)).size).toBe(0);
  const off = (await computeEpoch(w, 1_000_000_000n, t.db)).perAccount[0];
  expect(off?.owedMicros).toBe(1_000_000n);
  expect(off?.byRoute['hypercore:USDC']).toBe(0n);
  expect(off?.byRoute['elysium:USDC']).toBe(1_000_000n);
  rewardSettings.hypercoreRoute = true;
  expect((await linkedAccounts([id], t.db)).has(id)).toBe(true);
  const on = (await computeEpoch(w, 1_000_000_000n, t.db)).perAccount[0];
  expect(on?.byRoute['hypercore:USDC']).toBe(600_000n);
  expect(on?.byRoute['elysium:USDC']).toBe(400_000n);
});

// ------------------------------------------------------------------ ind2-L1: minimum tier over the epoch
// SECURITY.md (HYVRStaking unstake delay row): "Tiers in the reward engine use the minimum active stake over the epoch
// from staking events, so a short delay cannot be used to game a snapshot".

const STAKER = '0x00000000000000000000000000000000000057a1' as const;
let nextBlock = 10;

/** Runs the real indexer handler for a staking event at `at` whose tierOf read after the block is `tier`. */
async function stakingEvent(eventName: 'Staked' | 'UnstakeStarted' | 'Unstaked', tier: number, at: Date) {
  const blockNumber = nextBlock++;
  const log: IndexedLog = {
    contract: 'staking',
    address: '0x0000000000000000000000000000000000005a4e',
    eventName,
    args: { account: STAKER, amount: 1n },
    blockNumber,
    blockHash: `0x${blockNumber.toString(16).padStart(64, '0')}`,
    logIndex: 0,
    transactionHash: `0x${(blockNumber + 1000).toString(16).padStart(64, '0')}`,
  };
  const ctx: HandlerCtx = {
    blockTime: () => at,
    chainId: 31337,
    reads: new Map([[`tier:${STAKER}:${blockNumber}`, tier]]),
    tokens: {
      usdc: '0x0000000000000000000000000000000000000001',
      khype: '0x0000000000000000000000000000000000000002',
    },
  };
  const h = HANDLERS[`staking:${eventName}`];
  if (!h) throw new Error('no handler');
  await t.db.transaction((tx) => h(log, tx, ctx));
}

async function staker(): Promise<string> {
  const [a] = await t.db.insert(accounts).values({ address: STAKER }).returning();
  return (a as { id: string }).id;
}

test('ind2-L1: the staking handler records the tier after the event and the block time', async () => {
  rewardSettings.launchEpochStart = '2026-12-14T00:00:00Z';
  const id = await staker();
  const at = new Date('2026-12-13T12:00:00Z');
  await stakingEvent('Staked', 2, at);
  const [row] = await t.db.select().from(auditLog).where(eq(auditLog.action, 'staking.Staked'));
  expect(row?.subject).toBe(STAKER);
  expect(row?.details).toMatchObject({ tier: 2, at: at.toISOString() });
  const [a] = await t.db.select({ tier: accounts.tier }).from(accounts).where(eq(accounts.id, id));
  expect(a?.tier).toBe(2);
});

test('ind2-L1: stake just before the run, unstake after: the lower tier', async () => {
  rewardSettings.launchEpochStart = '2026-12-14T00:00:00Z';
  await staker();
  const w = windowFor(1);
  // window closed, the run has not computed yet: stake tier 3, unstake once the run is done
  await stakingEvent('Staked', 3, new Date(w.end.getTime() + 5 * 60_000));
  expect((await minTiers([STAKER], w, t.db)).get(STAKER)).toBe(0);
  await stakingEvent('UnstakeStarted', 0, new Date(w.end.getTime() + 30 * 60_000));
  expect((await minTiers([STAKER], w, t.db)).get(STAKER)).toBe(0);
  // the same trick with the stake one minute before the window closes: still the lower tier
  await stakingEvent('Staked', 3, new Date(windowFor(2).end.getTime() - 60_000));
  expect((await minTiers([STAKER], windowFor(2), t.db)).get(STAKER)).toBe(0);
});

test('ind2-L1: a stake held all epoch keeps its tier; an unstake mid-epoch drops it', async () => {
  rewardSettings.launchEpochStart = '2026-12-14T00:00:00Z';
  await staker();
  const w1 = windowFor(1);
  await stakingEvent('Staked', 2, new Date(w1.start.getTime() - 3_600_000));
  expect((await minTiers([STAKER], w1, t.db)).get(STAKER)).toBe(2);
  const w2 = windowFor(2);
  await stakingEvent('UnstakeStarted', 0, new Date(w2.start.getTime() + 3_600_000));
  await stakingEvent('Staked', 2, new Date(w2.start.getTime() + 2 * 3_600_000));
  expect((await minTiers([STAKER], w1, t.db)).get(STAKER)).toBe(2);
  expect((await minTiers([STAKER], w2, t.db)).get(STAKER)).toBe(0);
  expect((await minTiers([STAKER], windowFor(3), t.db)).get(STAKER)).toBe(2);
});

test('ind2-L1: a stake added mid-epoch counts only from the epoch after', async () => {
  rewardSettings.launchEpochStart = '2026-12-14T00:00:00Z';
  const id = await staker();
  const w1 = windowFor(1);
  await stakingEvent('Staked', 1, new Date(w1.start.getTime() - 60_000));
  await stakingEvent('Staked', 3, new Date(w1.start.getTime() + 6 * 3_600_000));
  expect((await minTiers([STAKER], w1, t.db)).get(STAKER)).toBe(1);
  expect((await minTiers([STAKER], windowFor(2), t.db)).get(STAKER)).toBe(3);
  // accounts.tier says 3 now, but the engine pays epoch 1 at tier 1: 100 USD spend -> 1.25 USD, not 2.00
  const [c] = await t.db
    .insert(cards)
    .values({ accountId: id, provider: 'mock', status: 'issued' })
    .returning();
  const card = (c as { id: string }).id;
  const at = (min: number) => new Date(w1.start.getTime() + min * 60_000);
  for (let h = 1; h <= 24; h++)
    await t.db.insert(cardBalances).values({ cardId: card, at: at(h * 60), balance: '0' });
  await t.db.insert(cardTxns).values({
    id: 's1',
    cardId: card,
    at: at(400),
    amount: '-100000000',
    currency: 'USD',
    mcc: '5411',
    status: 'completed',
  });
  const r = await computeEpoch(w1, 1_000_000_000n, t.db);
  expect(r.perAccount[0]).toMatchObject({ accountId: id, tier: 1, owedMicros: 1_250_000n });
});

test('ind2-L1: no staking events is tier 0, whatever accounts.tier says', async () => {
  rewardSettings.launchEpochStart = '2026-12-14T00:00:00Z';
  await t.db.insert(accounts).values({ address: STAKER, tier: 3 });
  expect((await minTiers([STAKER], windowFor(1), t.db)).get(STAKER)).toBe(0);
  expect((await minTiers([], windowFor(1), t.db)).size).toBe(0);
});

// ------------------------------------------------------------------ SR-L6: a refund after the run is netted next run
test('SR-L6: a purchase paid in run 1 and refunded in window 2 is netted against later spend', async () => {
  rewardSettings.launchEpochStart = '2026-12-14T00:00:00Z';
  const w1 = windowFor(1);
  const w2 = windowFor(2);
  const w3 = windowFor(3);
  const [a] = await t.db
    .insert(accounts)
    .values({ address: `0x${'e6'.padStart(40, '0')}`, tier: 0 })
    .returning();
  const [c] = await t.db
    .insert(cards)
    .values({ accountId: (a as { id: string }).id, provider: 'mock', status: 'issued' })
    .returning();
  const card = (c as { id: string }).id;
  const hourly = (w: { start: Date }) =>
    Array.from({ length: 24 }, (_, h) => ({
      cardId: card,
      at: new Date(w.start.getTime() + (h + 1) * 3_600_000),
      balance: '0',
    }));
  await t.db.insert(cardBalances).values([...hourly(w1), ...hourly(w2), ...hourly(w3)]);
  const txn = (id: string, w: { start: Date }, amount: string) => ({
    id,
    cardId: card,
    at: new Date(w.start.getTime() + 600_000),
    amount,
    currency: 'USD',
    mcc: '5411',
    status: 'completed',
  });
  await t.db.insert(cardTxns).values([
    txn('l6-buy', w1, '-100000000'), // 100 USD bought in window 1: run 1 pays cashback on it
    txn('l6-refund', w2, '100000000'), // refunded in window 2, nothing else bought there
    txn('l6-buy3', w3, '-150000000'), // 150 USD bought in window 3
  ]);
  expect((await cardSpend(card, w1, t.db)).micros).toBe(100_000_000n);
  expect((await cardSpend(card, w2, t.db)).micros).toBe(0n);
  // before SR-L6 window 3 counted 150 and the refunded 100 kept its cashback; now 150 - 100 carried
  expect((await cardSpend(card, w3, t.db)).micros).toBe(50_000_000n);
});
