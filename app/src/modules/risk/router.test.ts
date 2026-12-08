import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { setupTestDb, type TestDb } from '../../../test/db-setup';
import { ROUTE_AUTH } from '../../api/root';
import { call, data, signIn, testApp } from '../../api/testing';
import { accounts, auditLog, riskEvents } from '../../db/schema';
import { closeRedis } from '../../lib/redis';
import { settings } from '../auth/constants';
import { createCard } from '../cards/service';
import { telegramSettings } from '../notifier/telegram';
import { allowCardOrder } from './index';
import { makeAccount } from './testkit';

let t: TestDb;
const app = testApp();
const ADMIN = `0x${'ad'.repeat(20)}`;
const savedAdmins = [...settings.adminAddresses];
const sent: string[] = [];
const savedFetch = telegramSettings.fetch;
const saved = { token: telegramSettings.token, chat: telegramSettings.chatId };
beforeAll(async () => {
  t = await setupTestDb();
});
beforeEach(async () => {
  await t.reset();
  settings.adminAddresses = [...savedAdmins, ADMIN];
  sent.length = 0;
  telegramSettings.token = `123456789:${'A'.repeat(35)}`;
  telegramSettings.chatId = '-100123';
  telegramSettings.fetch = async (_u, init) => {
    sent.push(String(init.body));
    return new Response('{}');
  };
});
afterAll(async () => {
  settings.adminAddresses = savedAdmins;
  telegramSettings.fetch = savedFetch;
  telegramSettings.token = saved.token;
  telegramSettings.chatId = saved.chat;
  await t.close();
  await closeRedis();
});

const ROUTES = [
  ['admin.risk.state', 'query', undefined],
  ['admin.risk.pauseCardOrders', 'mutation', { reason: 'BIN problem' }],
  ['admin.risk.resumeCardOrders', 'mutation', undefined],
  ['admin.risk.switchProgram', 'mutation', { to: 'backup' }],
  ['admin.risk.freezeAccount', 'mutation', { accountId: crypto.randomUUID(), reason: 'review' }],
  ['admin.risk.unfreezeAccount', 'mutation', { accountId: crypto.randomUUID() }],
] as const;

describe('risk router', () => {
  test('admin routes 403 for users', async () => {
    const user = await signIn(t.db, { fresh: true });
    for (const [path, type, input] of ROUTES) {
      expect([path, ROUTE_AUTH[path]]).toEqual([path, 'admin']);
      expect([path, (await call(app, path, input, { type })).status]).toEqual([path, 401]);
      expect([path, (await call(app, path, input, { type, cookie: user.cookie })).status]).toEqual([
        path,
        403,
      ]);
    }
    expect(await t.db.select().from(auditLog)).toHaveLength(0);
  });

  test('pause then resume card orders, audit logged', async () => {
    const admin = await signIn(t.db, { kind: 'admin', address: ADMIN });
    const user = await signIn(t.db);
    const a = { cookie: admin.cookie };
    const paused = data<{ ordersPaused: boolean; note: string }>(
      await call(app, 'admin.risk.pauseCardOrders', { reason: 'BIN suspended by issuer' }, a),
    );
    expect(paused).toMatchObject({ ordersPaused: true, note: 'BIN suspended by issuer' });
    expect(await allowCardOrder({ ipCountry: 'FR' })).toEqual({ ok: false, reason: 'program_paused' });
    // the card route refuses before any supplier call
    const create = await call(app, 'card.create', undefined, { cookie: user.cookie });
    expect(create.status).toBe(503);
    await expect(createCard(user.accountId as string)).rejects.toThrow('paused');
    const resumed = data<{ ordersPaused: boolean }>(
      await call(app, 'admin.risk.resumeCardOrders', undefined, a),
    );
    expect(resumed.ordersPaused).toBe(false);
    expect(await allowCardOrder({ ipCountry: 'FR' })).toEqual({ ok: true });
    const sw = data<{ active: string; note: string }>(
      await call(app, 'admin.risk.switchProgram', { to: 'backup' }, a),
    );
    expect(sw.active).toBe('backup');
    const rows = await t.db.select().from(auditLog).orderBy(auditLog.createdAt);
    expect(rows.map((r) => r.action)).toEqual([
      'risk.pause_card_orders',
      'risk.resume_card_orders',
      'risk.switch_program',
    ]);
    expect(rows.map((r) => r.actor?.toLowerCase())).toEqual([ADMIN, ADMIN, ADMIN]);
    // each one went to the team Telegram
    expect(sent).toHaveLength(3);
    expect(sent[0]).toContain('PAUSED');
    // the public status shows the program
    const st = data<{ program: { active: string; note: string } }>(
      await call(app, 'status.public', undefined, { type: 'query' }),
    );
    expect(st.program.active).toBe('backup');
  });

  test('freeze and unfreeze an account, audit logged', async () => {
    const admin = await signIn(t.db, { kind: 'admin', address: ADMIN });
    const acct = await makeAccount(t.db, 9);
    const a = { cookie: admin.cookie };
    expect(
      data(await call(app, 'admin.risk.freezeAccount', { accountId: acct.id, reason: 'review' }, a)),
    ).toEqual({ ok: true, frozen: true });
    expect((await t.db.select().from(accounts).where(eq(accounts.id, acct.id)))[0]?.frozen).toBe(true);
    expect(data(await call(app, 'admin.risk.unfreezeAccount', { accountId: acct.id }, a))).toEqual({
      ok: true,
      frozen: false,
    });
    expect((await t.db.select().from(accounts).where(eq(accounts.id, acct.id)))[0]?.frozen).toBe(false);
    expect(
      (await call(app, 'admin.risk.freezeAccount', { accountId: crypto.randomUUID(), reason: 'review' }, a))
        .status,
    ).toBe(404);
    expect((await t.db.select().from(auditLog)).map((r) => r.action).sort()).toEqual([
      'risk.freeze_account',
      'risk.unfreeze_account',
    ]);
    expect((await t.db.select().from(riskEvents)).map((r) => r.kind).sort()).toEqual([
      'admin_freeze',
      'admin_unfreeze',
    ]);
  });
});
