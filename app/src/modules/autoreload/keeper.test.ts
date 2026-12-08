import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import type { Hex } from 'viem';
import { setupTestDb, type TestDb } from '../../../test/db-setup';
import { autoreloadRules, cardBalances, cards, notifications, reloadOrders } from '../../db/schema';
import { closeRedis } from '../../lib/redis';
import { seedRefund } from '../accounts/testkit';
import { clearCardKeys, fakeEscrow, resetCardSettings } from '../cards/testkit';
import { setEscrow } from '../reload/escrow';
import { autoreloadPass, EXPIRED_NOTICE, EXPIRY_NOTICE, keeperDeps, PAUSED_NOTICE } from './keeper';
import { seedRule } from './testkit';

let t: TestDb;
let f: ReturnType<typeof fakeEscrow>;
const saved = { ...keeperDeps };
const sent: { accountId: string; amount: bigint; day: number }[] = [];
let balances: Map<string, { balanceMicros: bigint; at: Date }>;
let sendResult: 'sent' | 'no_budget';
const NOW = () => new Date();

beforeAll(async () => {
  t = await setupTestDb();
});
beforeEach(async () => {
  await t.reset();
  await clearCardKeys();
  resetCardSettings();
  f = fakeEscrow();
  setEscrow(f.e);
  sent.length = 0;
  balances = new Map();
  sendResult = 'sent';
  Object.assign(keeperDeps, saved, {
    enabled: () => true,
    maxPerPass: () => 50,
    escrow: () => f.e,
    balance: async (id: string) => balances.get(id) ?? { balanceMicros: 5_000_000n, at: new Date() },
    spentOnDay: async () => 0n,
    usdcState: async () => ({ balance: 1_000_000_000n, allowance: 2n ** 255n }),
    risk: async () => ({ ok: true as const }),
    installed: async () => true,
    receipt: async () => null,
    send: async (i: { accountId: string; amount: bigint; day: number }) => {
      if (sendResult === 'no_budget') return { status: 'no_budget' as const, reason: 'sponsor' };
      sent.push({ accountId: i.accountId, amount: i.amount, day: i.day });
      return { status: 'sent' as const, opHash: `0x${'cd'.repeat(32)}` as Hex, prepId: crypto.randomUUID() };
    },
  });
});
afterAll(async () => {
  Object.assign(keeperDeps, saved);
  setEscrow(undefined);
  await t.close();
  await closeRedis();
});

const ruleOf = async (accountId: string) =>
  (await t.db.select().from(autoreloadRules).where(eq(autoreloadRules.accountId, accountId)))[0];

describe('keeper', () => {
  test('reloads below the floor up to the caps', async () => {
    const s = await seedRule(t.db);
    const r = await autoreloadPass(NOW());
    expect(r).toMatchObject({ planned: 1, sent: 1 });
    expect(sent[0]?.amount).toBe(50_000_000n); // min(target - balance = 95, maxPerReload = 50)
    expect((await ruleOf(s.accountId))?.pendingOpHash).toBeTruthy();
    expect(await t.db.select().from(cardBalances).where(eq(cardBalances.cardId, s.card.id))).toHaveLength(1);
    // the in-flight op blocks a second send (R7)
    expect((await autoreloadPass(NOW())).skipped.op_pending).toBe(1);
    expect(sent).toHaveLength(1);
  });

  test('cleared rule never reloads', async () => {
    const s = await seedRule(t.db, { status: 'cleared' });
    keeperDeps.installed = async () => true; // the user has not sent the uninstall yet
    const r = await autoreloadPass(NOW());
    expect(r.sent).toBe(0);
    expect(r.skipped.cleared).toBe(1);
    expect((await ruleOf(s.accountId))?.sessionKeyEnc).not.toBeNull();
    // the uninstall confirms: the stored key is deleted, and the rule is never looked at again
    keeperDeps.installed = async () => false;
    await autoreloadPass(NOW());
    expect((await ruleOf(s.accountId))?.sessionKeyEnc).toBeNull();
    expect((await autoreloadPass(NOW())).skipped).toEqual({});
    expect(sent).toHaveLength(0);
  });

  test('one open order per card', async () => {
    const s = await seedRule(t.db);
    await t.db.insert(reloadOrders).values({
      id: 7n,
      accountId: s.accountId,
      cardId: s.card.id,
      amount: '10000000',
      fee: '50000',
      status: 'open',
      auto: false, // a manual order also blocks
      deadline: new Date(Date.now() + 600_000),
    });
    const r = await autoreloadPass(NOW());
    expect(r.skipped.order_open).toBe(1);
    expect(sent).toHaveLength(0);
    await t.db.update(reloadOrders).set({ status: 'filled' }).where(eq(reloadOrders.id, 7n));
    expect((await autoreloadPass(NOW())).sent).toBe(1);
    // a confirmed auto op marks its order auto = true and frees the card again
    const opened = `0x${'ef'.repeat(32)}` as Hex;
    const id = f.open(s.address, s.card.cardRef as Hex, 50_000_000n);
    const rule = await ruleOf(s.accountId);
    f.state.refs.set(id, rule?.pendingOrderRef as Hex);
    await t.db.insert(reloadOrders).values({
      id,
      accountId: s.accountId,
      cardId: s.card.id,
      amount: '50000000',
      fee: '250000',
      status: 'open',
      openedTx: opened,
      deadline: new Date(Date.now() + 600_000),
    });
    keeperDeps.receipt = async () => ({ success: true, txHash: opened, actualGasCost: 1n });
    const r2 = await autoreloadPass(NOW());
    expect(r2.skipped.order_open).toBe(1); // settled, but the order it opened is still open
    expect((await t.db.select().from(reloadOrders).where(eq(reloadOrders.id, id)))[0]?.auto).toBe(true);
    expect((await ruleOf(s.accountId))?.pendingOpHash).toBeNull();
    expect(sent).toHaveLength(1);
  });

  test('BACKLOG 56: a refund in the last hour holds the autoreload back', async () => {
    const s = await seedRule(t.db);
    const row = {
      accountId: s.accountId,
      cardId: s.card.id,
      amount: '10000000',
      fee: '50000',
      status: 'refunded',
      deadline: new Date(Date.now() - 600_000),
    };
    await t.db.insert(reloadOrders).values({ id: 8n, ...row });
    await seedRefund(t.db, 8n, new Date(Date.now() - 30 * 60_000));
    const r = await autoreloadPass(NOW());
    expect(r.skipped.refund_cooldown).toBe(1);
    expect(sent).toHaveLength(0);
    // the cooldown ends 60 minutes after the refund
    await seedRefund(t.db, 8n, new Date(Date.now() - 61 * 60_000));
    expect((await autoreloadPass(NOW())).sent).toBe(1);
  });

  test('quota', async () => {
    for (let i = 0; i < 5; i++) await seedRule(t.db);
    keeperDeps.maxPerPass = () => 3;
    const r = await autoreloadPass(NOW());
    expect(r.sent).toBe(3);
    expect(r.planned).toBe(5);
    expect(r.skipped.quota).toBe(2);
  });

  test('bad rule first, others reload', async () => {
    const bad = await seedRule(t.db);
    await t.db
      .update(autoreloadRules)
      .set({ sessionKeyEnc: `v1.${Buffer.alloc(60).toString('base64')}`, updatedAt: new Date(0) })
      .where(eq(autoreloadRules.accountId, bad.accountId));
    const gone = await seedRule(t.db);
    balances.set(gone.card.providerCardId as string, { balanceMicros: 0n, at: new Date() });
    keeperDeps.balance = async (id: string) => {
      if (id === gone.card.providerCardId) throw new Error('card gone at the supplier');
      return { balanceMicros: 5_000_000n, at: new Date() };
    };
    await t.db
      .update(autoreloadRules)
      .set({ updatedAt: new Date(1) })
      .where(eq(autoreloadRules.accountId, gone.accountId));
    const good = await seedRule(t.db);
    const r = await autoreloadPass(NOW());
    expect(r.skipped.bad_rule).toBe(2);
    expect(r.sent).toBe(1);
    expect(sent[0]?.accountId).toBe(good.accountId);
    expect((await ruleOf(bad.accountId))?.lastSkip).toBe('bad_rule');
  });

  test('stale balance skips', async () => {
    const s = await seedRule(t.db);
    balances.set(s.card.providerCardId as string, { balanceMicros: 0n, at: new Date(Date.now() - 121_000) });
    const r = await autoreloadPass(NOW());
    expect(r.skipped.stale_balance).toBe(1);
    expect(sent).toHaveLength(0);
  });

  test('no budget pauses with notice', async () => {
    const s = await seedRule(t.db);
    sendResult = 'no_budget';
    expect((await autoreloadPass(NOW())).skipped.no_budget).toBe(1);
    await autoreloadPass(NOW());
    const n = await t.db.select().from(notifications).where(eq(notifications.accountId, s.accountId));
    expect(n).toHaveLength(1); // once per pause
    expect((n[0]?.body as { message: string } | undefined)?.message).toBe(PAUSED_NOTICE);
    expect(sent).toHaveLength(0);
    sendResult = 'sent';
    expect((await autoreloadPass(NOW())).sent).toBe(1);
    expect((await ruleOf(s.accountId))?.pausedNoticeAt).toBeNull();
  });

  test('expired rule stops', async () => {
    const soon = await seedRule(t.db, { expiresAt: new Date(Date.now() + 6 * 86_400_000) });
    const past = await seedRule(t.db, { expiresAt: new Date(Date.now() - 1000) });
    const r = await autoreloadPass(NOW());
    expect(r.skipped.expired).toBe(1);
    expect(sent.map((x) => x.accountId)).toEqual([soon.accountId]);
    const p = await ruleOf(past.accountId);
    expect(p?.status).toBe('expired');
    expect(p?.sessionKeyEnc).toBeNull();
    const msgs = async (id: string) =>
      (await t.db.select().from(notifications).where(eq(notifications.accountId, id))).map(
        (n) => (n.body as { message: string }).message,
      );
    expect(await msgs(soon.accountId)).toEqual([EXPIRY_NOTICE]);
    expect(await msgs(past.accountId)).toEqual([EXPIRED_NOTICE]);
    await autoreloadPass(NOW());
    expect(await msgs(soon.accountId)).toEqual([EXPIRY_NOTICE]); // told once
  });

  test('frozen card skips', async () => {
    const s = await seedRule(t.db);
    await t.db.update(cards).set({ status: 'frozen' }).where(eq(cards.id, s.card.id));
    expect((await autoreloadPass(NOW())).skipped.card_frozen).toBe(1);
    await t.db.update(cards).set({ status: 'issued' }).where(eq(cards.id, s.card.id));
    keeperDeps.risk = async () => ({ ok: false as const, reason: 'geofence' });
    expect((await autoreloadPass(NOW())).skipped['risk:geofence']).toBe(1);
    expect(sent).toHaveLength(0);
  });

  test('global kill sends nothing', async () => {
    await seedRule(t.db);
    keeperDeps.enabled = () => false;
    expect((await autoreloadPass(NOW())).skipped).toEqual({ disabled: 1 });
    expect(sent).toHaveLength(0);
  });

  test('pending rule becomes active once installed', async () => {
    const s = await seedRule(t.db, { status: 'pending' });
    keeperDeps.installed = async () => false;
    expect((await autoreloadPass(NOW())).skipped.not_installed).toBe(1);
    keeperDeps.installed = async () => true;
    expect((await autoreloadPass(NOW())).sent).toBe(1);
    expect((await ruleOf(s.accountId))?.status).toBe('active');
  });

  test('daily cap left bounds the plan', async () => {
    await seedRule(t.db);
    keeperDeps.spentOnDay = async () => 190_000_000n; // dailyCap 200: 10 left
    await autoreloadPass(NOW());
    expect(sent[0]?.amount).toBe(10_000_000n);
  });
});
