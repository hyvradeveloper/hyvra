import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { and, eq } from 'drizzle-orm';
import type { Address } from 'viem';
import { setupTestDb, type TestDb } from '../../../test/db-setup';
import { accounts, epochFiles, epochs, hlDeliveries, notifications, rewardLeaves } from '../../db/schema';
import { creditsBefore } from '../rewards/engine';
import { menuFor } from '../rewards/menu';
import { addrOf, idOf } from '../rewards/testkit';
import { rewardSettings } from '../rewards/tiers';
import { fileBytes, readLeavesFile } from '../runner/publish';
import {
  deliverEpoch,
  deliveryDeps,
  deliverySettings,
  FALLBACK_MESSAGE,
  HL_REMAINDER_ROUTE,
  HL_ROUTE,
  reserveActivation,
  routeSummary,
} from './delivery';
import { hlSettings } from './hlClient';
import { fakeHl, linked } from './testkit';

let t: TestDb;
const saved = { ...deliveryDeps };
const savedHl = { ...hlSettings };
const savedSet = { ...deliverySettings };
const E = 3;
const hyperOf = (i: number) => `0x${(0xa000 + i).toString(16).padStart(40, 'c')}` as Address;

async function seed(n: number, amount = (i: number) => BigInt(1_000_000 + i * 10_007)) {
  for (let i = 0; i < n; i++) {
    await t.db.insert(accounts).values({ id: idOf(i), address: addrOf(i).toLowerCase() as `0x${string}` });
    await t.db.insert(rewardLeaves).values({
      epoch: E,
      accountId: idOf(i),
      route: HL_ROUTE,
      usd: amount(i).toString(),
      units: amount(i).toString(),
      status: 'posted',
    });
  }
}

function useHl(f: ReturnType<typeof fakeHl>, links?: (id: string) => ReturnType<typeof linked>) {
  deliveryDeps.hl = () => f.hl;
  deliveryDeps.link = async (id: string) =>
    links ? links(id) : linked(hyperOf(Number.parseInt(id.slice(-12), 16) - 1));
}

const leafStatus = async (i: number) =>
  (
    await t.db
      .select()
      .from(rewardLeaves)
      .where(
        and(eq(rewardLeaves.epoch, E), eq(rewardLeaves.accountId, idOf(i)), eq(rewardLeaves.route, HL_ROUTE)),
      )
  )[0];

beforeAll(async () => {
  t = await setupTestDb();
});
beforeEach(async () => {
  await t.reset();
  Object.assign(deliveryDeps, saved);
  Object.assign(hlSettings, savedHl, { enabled: true, usdDecimals: 6 });
  Object.assign(deliverySettings, savedSet, {
    activationBudgetMicros: 50_000_000n,
    activationFeeMicros: 1_000_000n,
  });
  deliveryDeps.floatBalance = async () => 10n ** 15n;
  deliveryDeps.refill = async () => 'skipped_sufficient';
  deliveryDeps.now = () => new Date();
});
afterAll(async () => {
  Object.assign(deliveryDeps, saved);
  Object.assign(hlSettings, savedHl);
  await t.close();
});

describe('delivery', () => {
  test('second run sends nothing', async () => {
    await seed(4);
    const f = fakeHl();
    useHl(f);
    expect(await deliverEpoch(E)).toEqual({ sent: 4, fallback: 0, skipped: 0 });
    expect(await deliverEpoch(E)).toEqual({ sent: 0, fallback: 0, skipped: 4 });
    expect(f.calls.usdSend.length).toBe(4);
    expect(f.ledger.length).toBe(4);
    const rows = await t.db.select().from(hlDeliveries);
    expect(rows.every((r) => r.status === 'confirmed' && r.hlHash)).toBe(true);
    expect((await leafStatus(0))?.status).toBe('delivered');
  });

  test('timeout then found counts as sent', async () => {
    await seed(2);
    // account 0: the send lands but the response times out; account 1: times out without landing, then ok
    const f = fakeHl({
      mode: (d, n) =>
        d.toLowerCase() === hyperOf(0).toLowerCase() ? 'timeout_sent' : n === 1 ? 'timeout' : 'ok',
    });
    useHl(f);
    expect(await deliverEpoch(E)).toEqual({ sent: 2, fallback: 0, skipped: 0 });
    const to0 = f.calls.usdSend.filter((c) => c.dest === hyperOf(0).toLowerCase());
    const to1 = f.calls.usdSend.filter((c) => c.dest === hyperOf(1).toLowerCase());
    expect(to0.length).toBe(1); // found by findSend: never sent again
    expect(to1.length).toBe(2);
    expect(to1[0]?.nonce).toBe(to1[1]?.nonce as number); // retry with the same nonce only
    expect(f.ledger.length).toBe(2);
  });

  test('SR-L5: findSend gets the row amount and skips a hash credited to another row on the same address', async () => {
    await seed(2);
    const f = fakeHl();
    useHl(f);
    expect(await deliverEpoch(E)).toEqual({ sent: 2, fallback: 0, skipped: 0 });
    const [r0, r1] = await t.db.select().from(hlDeliveries).orderBy(hlDeliveries.accountId);
    expect(r0?.hlHash).toBeTruthy();
    // account 1 links the same HyperCore address as account 0; its tried send is checked on the ledger first
    await t.db
      .update(hlDeliveries)
      .set({ destination: r0?.destination ?? null, status: 'pending', hlHash: null, attempts: 1 })
      .where(eq(hlDeliveries.accountId, r1?.accountId as string));
    const asked: Array<{ amount: string; exclude: readonly string[] }> = [];
    f.hl.findSend = async (_n, _d, amountUsd, exclude = []) => {
      asked.push({ amount: amountUsd, exclude });
      return null;
    };
    await deliverEpoch(E);
    expect(asked.length).toBeGreaterThan(0);
    expect(asked[0]?.exclude).toContain(r0?.hlHash as string);
    expect(asked[0]?.amount).toBe(f.calls.usdSend.find((c) => c.dest !== r0?.destination)?.amount as string);
  });

  test('timeout with the ledger unreadable waits, never resends blind', async () => {
    await seed(1);
    const f = fakeHl({ mode: () => 'timeout_sent' });
    useHl(f);
    f.hl.findSend = async () => {
      throw new Error('info down');
    };
    expect(await deliverEpoch(E)).toEqual({ sent: 0, fallback: 0, skipped: 1 });
    expect(f.calls.usdSend.length).toBe(1);
    const [r] = await t.db.select().from(hlDeliveries);
    expect(r?.status).toBe('pending');
    expect(r?.attempts).toBe(1);
  });

  test('SR-L4: an unclear first send that lands late is found before the USDC fallback, never paid twice', async () => {
    await seed(1);
    // attempt 1 times out without landing yet, attempts 2 and 3 are clear refusals; the first send then shows up in
    // the ledger: the final findSend before the fallback sees it
    const f = fakeHl({
      mode: (d, n) => {
        if (n === 1) return 'timeout';
        if (n === 3) {
          const first = f.calls.usdSend[0];
          f.ledger.push({
            nonce: first?.nonce as number,
            dest: d.toLowerCase(),
            amount: first?.amount ?? '',
            hash: '0xab',
          });
        }
        return 'err';
      },
    });
    useHl(f);
    expect(await deliverEpoch(E)).toEqual({ sent: 1, fallback: 0, skipped: 0 });
    expect(f.calls.usdSend.length).toBe(3);
    const [r] = await t.db.select().from(hlDeliveries);
    expect(r?.status).not.toBe('fallback');
    expect((await leafStatus(0))?.status).not.toBe('fallback');
  });

  test('forced failure moves to USDC leaf', async () => {
    await seed(2);
    const f = fakeHl({ mode: (d) => (d.toLowerCase() === hyperOf(1).toLowerCase() ? 'err' : 'ok') });
    useHl(f);
    expect(await deliverEpoch(E)).toEqual({ sent: 1, fallback: 1, skipped: 0 });
    expect(f.calls.usdSend.filter((c) => c.dest === hyperOf(1).toLowerCase()).length).toBe(3);
    const leaf = await leafStatus(1);
    expect(leaf?.status).toBe('fallback');
    const n = await t.db
      .select()
      .from(notifications)
      .where(eq(notifications.accountId, idOf(1)));
    expect(n.length).toBe(1);
    expect((n[0]?.body as { message: string } | undefined)?.message).toBe(FALLBACK_MESSAGE);
    // 13's next computation reads it as a USDC credit
    const credits = await creditsBefore(E + 1, t.db as never);
    expect(credits.get(idOf(1))).toBe(BigInt(leaf?.usd as string));
    expect(credits.has(idOf(0))).toBe(false);
    // a later pass does not retry a fallback row
    expect(await deliverEpoch(E)).toEqual({ sent: 0, fallback: 0, skipped: 2 });
  });

  test('pending change pays USDC', async () => {
    await seed(2);
    const f = fakeHl();
    useHl(f, (id) =>
      id === idOf(0)
        ? {
            address: hyperOf(0),
            pending: hyperOf(9),
            pendingUntil: new Date(Date.now() + 3_600_000),
            verified: true,
          }
        : linked(hyperOf(1)),
    );
    expect(await deliverEpoch(E)).toEqual({ sent: 1, fallback: 1, skipped: 0 });
    expect(
      f.calls.usdSend.some((c) => c.dest === hyperOf(0).toLowerCase() || c.dest === hyperOf(9).toLowerCase()),
    ).toBe(false);
    expect((await leafStatus(0))?.status).toBe('fallback');
    expect((await leafStatus(0))?.ref).toBe('hl:link_change_pending');
  });

  test('activation budget cap', async () => {
    await seed(30);
    deliverySettings.activationBudgetMicros = 10_000_000n; // 10 new-account fees
    // 30 parallel reservations
    const now = Date.now();
    await t.db.insert(hlDeliveries).values(
      Array.from({ length: 30 }, (_, i) => ({
        epoch: 99,
        accountId: idOf(i),
        amount: '1000000',
        nonceMs: now + i,
        status: 'pending',
      })),
    );
    const got = await Promise.all(
      Array.from({ length: 30 }, (_, i) => reserveActivation({ epoch: 99, accountId: idOf(i) })),
    );
    expect(got.filter(Boolean).length).toBe(10);
    await t.db.delete(hlDeliveries).where(eq(hlDeliveries.epoch, 99));
    // and through the delivery: every destination new
    const f = fakeHl({
      newAccounts: new Set(Array.from({ length: 30 }, (_, i) => hyperOf(i).toLowerCase())),
    });
    useHl(f);
    expect(await deliverEpoch(E)).toEqual({ sent: 10, fallback: 20, skipped: 0 });
    const rows = await t.db.select().from(hlDeliveries);
    expect(rows.reduce((s, r) => s + BigInt(r.activationMicros), 0n)).toBe(10_000_000n);
    expect(rows.filter((r) => r.lastError === 'activation_budget').length).toBe(20);
  });

  test('bad row first, others sent', async () => {
    await seed(3);
    const f = fakeHl();
    useHl(f, (id) =>
      id === idOf(0) ? linked('0xnot-an-address') : linked(hyperOf(Number.parseInt(id.slice(-12), 16) - 1)),
    );
    expect(await deliverEpoch(E)).toEqual({ sent: 2, fallback: 1, skipped: 0 });
    const [bad] = await t.db
      .select()
      .from(hlDeliveries)
      .where(eq(hlDeliveries.accountId, idOf(0)));
    expect(bad?.lastError).toBe('bad_address');
  });

  test('route reconciles', async () => {
    hlSettings.usdDecimals = 2; // amounts lose their last 4 digits, credited back as USDC
    await seed(5, (i) => BigInt(2_345_678 + i * 1_111));
    await t.db.insert(epochs).values({ epoch: E, status: 'published' });
    const body = { epoch: E, leaves: [] };
    await t.db.insert(epochFiles).values({ epoch: E, sha256: fileBytes(body).sha256, body });
    const f = fakeHl({ mode: (d) => (d.toLowerCase() === hyperOf(2).toLowerCase() ? 'err' : 'ok') });
    useHl(f);
    await deliverEpoch(E);
    const total = (await t.db.select().from(rewardLeaves).where(eq(rewardLeaves.route, HL_ROUTE))).reduce(
      (s, l) => s + BigInt(l.usd),
      0n,
    );
    const sum = await routeSummary(E);
    expect(sum.pending).toBe(0);
    expect(sum.sentMicros + sum.fallbackMicros).toBe(total);
    const sentOnHl = f.ledger.reduce((s, l) => s + BigInt(Math.round(Number(l.amount) * 100)) * 10_000n, 0n);
    expect(sentOnHl).toBe(sum.sentMicros);
    // remainders are next epoch's credit too
    const rem = await t.db.select().from(rewardLeaves).where(eq(rewardLeaves.route, HL_REMAINDER_ROUTE));
    expect(rem.length).toBe(4);
    const credits = await creditsBefore(E + 1, t.db as never);
    expect([...credits.values()].reduce((s, v) => s + v, 0n)).toBe(sum.fallbackMicros);
    // the leaves file carries the HL hashes and still serves with a matching sha256
    const file = await readLeavesFile(E, t.db as never);
    const parsed = JSON.parse(file?.json as string) as {
      hypercore: { deliveries: Array<{ hlHash: string | null }> };
    };
    expect(parsed.hypercore.deliveries.filter((d) => d.hlHash).length).toBe(4);
    const [ep] = await t.db.select().from(epochs).where(eq(epochs.epoch, E));
    expect(ep?.publishedCid).toBe(`sha256:${file?.sha256}`);
  });

  test('route off pays USDC', async () => {
    await seed(2);
    hlSettings.enabled = false;
    const f = fakeHl();
    useHl(f);
    expect(await deliverEpoch(E)).toEqual({ sent: 0, fallback: 2, skipped: 0 });
    expect(f.calls.usdSend.length).toBe(0);
    expect((await leafStatus(0))?.ref).toBe('hl:route_off');
    const before = rewardSettings.hypercoreRoute;
    rewardSettings.hypercoreRoute = false;
    const hl = menuFor(true).find((m) => m.route === HL_ROUTE);
    rewardSettings.hypercoreRoute = before;
    expect(hl?.offered).toBe(false);
  });

  test('float unreadable: no sends, then everything falls back after 6 h', async () => {
    await seed(2);
    const f = fakeHl();
    useHl(f);
    deliveryDeps.floatBalance = async () => {
      throw new Error('info down');
    };
    expect(await deliverEpoch(E)).toEqual({ sent: 0, fallback: 0, skipped: 2 });
    deliveryDeps.now = () => new Date(Date.now() + 6 * 3_600_000 + 60_000);
    expect(await deliverEpoch(E)).toEqual({ sent: 0, fallback: 2, skipped: 0 });
    expect(f.calls.usdSend.length).toBe(0);
  });

  test('link change between passes: untried row pays USDC', async () => {
    await seed(1);
    const f = fakeHl();
    let pending = false;
    useHl(f, () =>
      pending
        ? { address: hyperOf(0), pending: hyperOf(7), pendingUntil: new Date(), verified: true }
        : linked(hyperOf(0)),
    );
    deliveryDeps.floatBalance = async () => 0n;
    deliveryDeps.refill = async () => 'refill_failed';
    expect(await deliverEpoch(E)).toEqual({ sent: 0, fallback: 0, skipped: 1 });
    pending = true;
    deliveryDeps.floatBalance = async () => 10n ** 15n;
    expect(await deliverEpoch(E)).toEqual({ sent: 0, fallback: 1, skipped: 0 });
    expect(f.calls.usdSend.length).toBe(0);
  });

  test('float short: refill once, then send', async () => {
    await seed(2);
    const f = fakeHl();
    useHl(f);
    let bal = 0n;
    let refills = 0;
    deliveryDeps.floatBalance = async () => bal;
    deliveryDeps.refill = async () => {
      refills++;
      bal = 10_000_000n;
      return 'refilled' as const;
    };
    expect(await deliverEpoch(E)).toEqual({ sent: 2, fallback: 0, skipped: 0 });
    expect(refills).toBe(1);
  });
});
