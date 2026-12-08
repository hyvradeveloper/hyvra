import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { setupTestDb, type TestDb } from '../../../test/db-setup';
import { call, data, signIn, testApp } from '../../api/testing';
import { notifications } from '../../db/schema';
import { closeRedis, getRedis } from '../../lib/redis';
import { notifyOps, notifySettings, notifyUser } from './notify';
import { sendTelegram, TELEGRAM_HOST, telegramSettings, telegramUrl } from './telegram';

let t: TestDb;
const app = testApp();
const saved = { ...telegramSettings };
const calls: Array<{ url: string; body: string }> = [];
const TOKEN = `123456789:${'A'.repeat(35)}`;
beforeAll(async () => {
  t = await setupTestDb();
});
beforeEach(async () => {
  await t.reset();
  const r = getRedis();
  for (const k of await r.keys('notify:*')) await r.del(k);
  for (const k of await r.keys('rl:notify*')) await r.del(k);
  calls.length = 0;
  telegramSettings.token = TOKEN;
  telegramSettings.chatId = '-100123';
  telegramSettings.fetch = async (url, init) => {
    calls.push({ url, body: String(init.body) });
    return new Response('{"ok":true}');
  };
});
afterAll(async () => {
  Object.assign(telegramSettings, saved);
  await t.close();
  await closeRedis();
});

describe('notifier', () => {
  test('dedupe and rate limit', async () => {
    expect(notifySettings.perMinute).toBe(20);
    expect(notifySettings.dedupeSec).toBe(600);
    const key = `k-${crypto.randomUUID()}`;
    expect(await notifyOps(key, 'first')).toBe('sent');
    expect(await notifyOps(key, 'again')).toBe('deduped');
    expect(calls).toHaveLength(1);
    // 20 per minute: 19 more distinct keys pass, the 21st does not
    const results: string[] = [];
    for (let i = 0; i < 20; i++) results.push(await notifyOps(`${key}-${i}`, `m${i}`));
    expect(results.filter((r) => r === 'sent')).toHaveLength(19);
    expect(results[19]).toBe('rate_limited');
    expect(calls).toHaveLength(20);
    // a user notice is stored for the app, with read state
    const u = await signIn(t.db);
    await notifyUser(u.accountId as string, 'reload_refunded', { orderId: '7' });
    const list = data<Array<{ id: string; kind: string; read: boolean }>>(
      await call(app, 'notifications.list', undefined, { type: 'query', cookie: u.cookie }),
    );
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ kind: 'reload_refunded', read: false });
    await call(app, 'notifications.read', { id: list[0]?.id }, { cookie: u.cookie });
    const after = data<Array<{ read: boolean }>>(
      await call(app, 'notifications.list', undefined, { type: 'query', cookie: u.cookie }),
    );
    expect(after[0]?.read).toBe(true);
    // another account cannot mark it read
    const other = await signIn(t.db);
    await t.db.update(notifications).set({ readAt: null });
    await call(app, 'notifications.read', { id: list[0]?.id }, { cookie: other.cookie });
    expect((await t.db.select().from(notifications))[0]?.readAt).toBeNull();
  });

  test('only telegram host', async () => {
    expect(await sendTelegram('hello')).toBe(true);
    expect(new URL(calls[0]?.url as string).hostname).toBe(TELEGRAM_HOST);
    expect(calls[0]?.url).toBe(`https://api.telegram.org/bot${TOKEN}/sendMessage`);
    // a token that tries to move the request elsewhere is refused before any fetch
    for (const bad of [
      'evil.example/x#:AAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      '1234:AAAA@evil.example',
      `${TOKEN}/../x`,
      '',
      '1:2',
    ]) {
      expect([bad, telegramUrl(bad, 'sendMessage')]).toEqual([bad, null]);
      telegramSettings.token = bad;
      calls.length = 0;
      expect(await sendTelegram('x')).toBe(false);
      expect(calls).toHaveLength(0);
    }
    // no chat id: nothing is sent
    telegramSettings.token = TOKEN;
    telegramSettings.chatId = '';
    expect(await sendTelegram('x')).toBe(false);
    // a Telegram failure never throws
    telegramSettings.chatId = '-100123';
    telegramSettings.fetch = async () => {
      throw new Error('network');
    };
    expect(await sendTelegram('x')).toBe(false);
  });
});
