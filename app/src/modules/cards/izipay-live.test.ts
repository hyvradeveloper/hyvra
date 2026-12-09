import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { setupTestDb, type TestDb } from '../../../test/db-setup';
import { cards } from '../../db/schema';
import { closeRedis } from '../../lib/redis';
import { floatReady } from '../reload/float';
import { izipayAdapter } from './adapter';
import { handledEventTypes, signRequest } from './domain';
import { ProviderError } from './provider';
import { promotePending } from './service';
import { cardSettings } from './settings';
import { clearCardKeys, resetCardSettings, seedCard } from './testkit';

// Request and response shapes from the izipay SANDBOX run of 2026-12-09 (docs/reports/izipay-sandbox-2026-12-09.md).
// No network: a fake fetch answers like the sandbox did, and records what our code sent.

type Sent = { method: string; path: string; body: unknown; headers: Record<string, string> };
let sent: Sent[] = [];
let answer: (s: Sent) => { status: number; body: unknown } = () => ({ status: 500, body: {} });

let t: TestDb;
beforeAll(async () => {
  t = await setupTestDb();
});
beforeEach(async () => {
  await t.reset();
  await clearCardKeys();
  resetCardSettings();
  sent = [];
  Object.assign(cardSettings, {
    mode: 'live',
    liveWrites: true,
    apiKey: 'test-key-not-real',
    apiSecret: 'test-secret-not-real',
    baseUrl: 'https://izipay.me/api/v1',
    cardholderEmail: 'cards@example.com',
    cardType: 'mastercard_online',
    topupNetwork: 'polygon',
    fetch: async (url: string, init: RequestInit) => {
      const s: Sent = {
        method: init.method as string,
        path: new URL(url).pathname + new URL(url).search,
        body: init.body ? JSON.parse(init.body as string) : undefined,
        headers: init.headers as Record<string, string>,
      };
      sent.push(s);
      const a = answer(s);
      return new Response(JSON.stringify(a.body), { status: a.status });
    },
  });
});
afterAll(async () => {
  resetCardSettings();
  await t.close();
  await closeRedis();
});

const ok = (data: unknown, status = 200) => ({ status, body: { success: true, data } });
const fail = (status: number, code: string) => ({
  status,
  body: { success: false, error: { code, message: 'x' } },
});
const cardBody = (last4 = '7450', issue = 'issued') =>
  ok({ card_id: 'card_test_1', issue_status: issue, card: { last4, balance: '17.4' } });

describe('izipay live adapter (sandbox shapes)', () => {
  test('issue sends the documented body: cardholder_email, card_type, pay_currency balance, idempotency key', async () => {
    answer = () => cardBody('7450');
    expect(await izipayAdapter.createCard('acct', 'key_1')).toEqual({
      providerCardId: 'card_test_1',
      last4: '7450',
      status: 'issued',
    });
    expect(sent[0]?.path).toBe('/api/v1/cards/issue');
    expect(sent[0]?.body).toEqual({
      cardholder_email: 'cards@example.com',
      card_type: 'mastercard_online',
      client_card_ref: 'key_1',
      pay_currency: 'balance',
    });
    expect(sent[0]?.headers['x-idempotency-key']).toBe('key_1');
  });

  test('issue is refused before any I/O without a cardholder email', async () => {
    cardSettings.cardholderEmail = '';
    const e = await izipayAdapter.createCard('acct', 'key_1').catch((x) => x);
    expect(e).toBeInstanceOf(ProviderError);
    expect((e as ProviderError).outcome).toBe('not_sent');
    expect(sent).toHaveLength(0);
  });

  test('an idempotent replay (no card object) reads last4 from GET /cards/{id}', async () => {
    answer = (s) =>
      s.path === '/api/v1/cards/issue'
        ? ok({ card_id: 'card_test_1', issue_status: 'issued', duplicate: true })
        : cardBody('8751');
    const c = await izipayAdapter.createCard('acct', 'key_1');
    expect(c.last4).toBe('8751');
    expect(sent.map((s) => s.path)).toEqual(['/api/v1/cards/issue', '/api/v1/cards/card_test_1']);
  });

  test('a paid_pending_issue card is pending with no fake last4, then promoted once issued', async () => {
    answer = () => ok({ card_id: 'card_test_1', issue_status: 'paid_pending_issue' }, 201);
    const c = await izipayAdapter.createCard('acct', 'key_1');
    expect(c).toEqual({ providerCardId: 'card_test_1', last4: null, status: 'pending' });
    const s = await seedCard(t.db, { providerCardId: 'card_test_1', status: 'pending' });
    answer = () => cardBody('7450', 'issued');
    expect(await promotePending()).toEqual({ issued: 1, failed: 0 });
    const [row] = await t.db.select().from(cards);
    expect(row?.id).toBe(s.card.id);
    expect(row?.status).toBe('issued');
    expect(row?.last4).toBe('7450');
  });

  test('top-up sends amount, pay_currency balance and the cheap network; credited maps to credited', async () => {
    answer = () =>
      ok(
        {
          topup_id: 'ctopup_1',
          status: 'credited',
          amount_usd: '20',
          amount_on_card: '19.3',
          network: 'polygon',
        },
        201,
      );
    expect(await izipayAdapter.reloadCard('card_test_1', 20_000_000n, 'order_1')).toEqual({
      providerRef: 'ctopup_1',
      state: 'credited',
    });
    expect(sent[0]?.path).toBe('/api/v1/cards/card_test_1/topup');
    expect(sent[0]?.body).toEqual({ amount: '20.000000', pay_currency: 'balance', network: 'polygon' });
    expect(sent[0]?.headers['x-idempotency-key']).toBe('order_1');
  });

  test('top-up under the $5 minimum is refused before any I/O', async () => {
    const e = await izipayAdapter.reloadCard('card_test_1', 4_990_000n, 'order_1').catch((x) => x);
    expect((e as ProviderError).outcome).toBe('not_sent');
    expect(sent).toHaveLength(0);
  });

  test('error codes: daily card cap is rejected, pending review and duplicate stay unknown', async () => {
    const outcome = async (status: number, code: string, call: () => Promise<unknown>) => {
      answer = () => fail(status, code);
      const e = (await call().catch((x) => x)) as ProviderError;
      return [e.outcome, e.code];
    };
    expect(await outcome(429, 'DAILY_LIMIT_REACHED', () => izipayAdapter.createCard('a', 'k1'))).toEqual([
      'rejected',
      'DAILY_LIMIT_REACHED',
    ]);
    expect(
      await outcome(409, 'TOPUP_PENDING_REVIEW', () =>
        izipayAdapter.reloadCard('card_test_1', 9_000_000n, 'o2'),
      ),
    ).toEqual(['unknown', 'TOPUP_PENDING_REVIEW']);
    expect(
      await outcome(409, 'DUPLICATE_REQUEST', () =>
        izipayAdapter.reloadCard('card_test_1', 9_000_000n, 'o3'),
      ),
    ).toEqual(['unknown', 'DUPLICATE_REQUEST']);
    expect(
      await outcome(409, 'CARD_NOT_READY', () => izipayAdapter.reloadCard('card_test_1', 9_000_000n, 'o4')),
    ).toEqual(['rejected', 'CARD_NOT_READY']);
  });

  test('freeze, unfreeze and return use the documented endpoints', async () => {
    answer = () => ok({ status: 'frozen', is_frozen: true });
    expect(await izipayAdapter.freezeCard('card_test_1')).toBe('frozen');
    answer = () => ok({ status: 'active', is_frozen: false });
    expect(await izipayAdapter.unfreezeCard('card_test_1')).toBe('active');
    answer = () => ok({ status: 'returned', amount_returned: '13.9', card_balance: '0' });
    expect(await izipayAdapter.refundUnused?.('card_test_1')).toBe('ok');
    expect(sent.map((s) => `${s.method} ${s.path}`)).toEqual([
      'POST /api/v1/cards/card_test_1/freeze',
      'POST /api/v1/cards/card_test_1/unfreeze',
      'POST /api/v1/cards/card_test_1/return',
    ]);
    expect(sent[2]?.body).toEqual({ amount: 'all' });
  });

  test('requests are signed over ts, method, path with query and raw body', async () => {
    answer = () => ok({ card_id: 'card_test_1', transactions: [] });
    await izipayAdapter.transactions('card_test_1', 0);
    const s = sent[0] as Sent;
    expect(s.path).toBe('/api/v1/cards/card_test_1/transactions?limit=100&offset=0');
    expect(s.headers['x-signature']).toBe(
      signRequest('test-secret-not-real', s.headers['x-timestamp'] as string, 'GET', s.path, ''),
    );
    expect(s.headers.authorization).toBe('Bearer test-key-not-real');
  });

  test('the float is the izipay account balance', async () => {
    answer = () => ok({ account_balance: { balance_usd: '25.5', sandbox: true } });
    expect(await floatReady(20_000_000n)).toEqual({ ok: true });
    expect(await floatReady(30_000_000n)).toEqual({ ok: false, reason: 'FLOAT_LOW' });
    answer = () => ({ status: 503, body: {} });
    expect(await floatReady(1_000_000n)).toEqual({ ok: false, reason: 'FLOAT_UNKNOWN' });
  });

  test('every documented webhook event is a handled type', () => {
    for (const e of [
      'card.paid',
      'card.issued',
      'card.failed',
      'card.returned',
      'topup.completed',
      'topup.paid',
      'topup.failed',
      'balance.credited',
      'card.otp',
      'card.transaction',
    ])
      expect(handledEventTypes).toContain(e);
  });
});
