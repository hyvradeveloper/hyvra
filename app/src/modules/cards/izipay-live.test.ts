import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { setupTestDb, type TestDb } from '../../../test/db-setup';
import { cards } from '../../db/schema';
import { closeRedis } from '../../lib/redis';
import { payDeps, payerReady } from '../reload/invoicePay';
import { izipayAdapter } from './adapter';
import { handledEventTypes, signRequest } from './domain';
import { supplierFeeOf } from './fees';
import { ProviderError } from './provider';
import { promotePending } from './service';
import { cardSettings } from './settings';
import { clearCardKeys, resetCardSettings, seedCard } from './testkit';

/** Fake team cardholder email (design 8: the slot's email is passed to createCard). */
const EMAIL = 'cards@example.com';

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
    topupNetwork: 'trc20',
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
  test('BACKLOG 111: a live issue asks for a per-card BSC USDT invoice, never the izipay balance', async () => {
    // an issued answer is only accepted as a replay (issue fee step 5); a first answer with no invoice is refused
    answer = () =>
      ok({ card_id: 'card_test_1', issue_status: 'issued', duplicate: true, card: { last4: '7450' } });
    expect(await izipayAdapter.createCard('acct', 'key_1', undefined, EMAIL)).toEqual({
      providerCardId: 'card_test_1',
      last4: '7450',
      status: 'issued',
    });
    expect(sent[0]?.path).toBe('/api/v1/cards/issue');
    expect(sent[0]?.body).toEqual({
      cardholder_email: 'cards@example.com',
      card_type: 'mastercard_online',
      client_card_ref: 'key_1',
      pay_currency: 'usdtbsc',
    });
    expect(sent[0]?.headers['x-idempotency-key']).toBe('key_1');
  });

  test('BACKLOG 111: the izipay sandbox key keeps the sandbox confirm path (balance), decided by the key alone', async () => {
    cardSettings.apiKey = 'izpk_test_not_real';
    answer = () => cardBody('7450');
    await izipayAdapter.createCard('acct', 'key_1', undefined, EMAIL);
    expect(sent[0]?.body).toMatchObject({ pay_currency: 'balance' });
    answer = () => ok({ topup_id: 'ctopup_1', status: 'credited' }, 201);
    await izipayAdapter.reloadCard('card_test_1', 20_000_000n, 'order_1');
    expect(sent[1]?.body).toMatchObject({ pay_currency: 'balance' });
  });

  test('BACKLOG 111: a live issue waiting on payment returns its BSC invoice; a wrong-network invoice is refused', async () => {
    const payment = {
      payment_id: 'pay_1',
      pay_address: '0x1234567890abcdef1234567890abcdef12345678',
      pay_amount: '10',
      pay_currency: 'usdtbsc',
      expires_at: '2030-01-01T00:00:00Z',
    };
    answer = () => ok({ card_id: 'card_test_1', issue_status: 'pending_payment', payment }, 201);
    const c = await izipayAdapter.createCard('acct', 'key_1', undefined, EMAIL);
    expect(c.status).toBe('pending');
    expect(c.invoice).toEqual({
      paymentId: 'pay_1',
      payAddress: payment.pay_address,
      payAmount: '10',
      payCurrency: 'usdtbsc',
      network: 'bsc',
      expiresAt: '2030-01-01T00:00:00.000Z',
    });
    answer = () =>
      ok({
        card_id: 'card_test_1',
        issue_status: 'pending_payment',
        payment: { ...payment, pay_currency: 'usdttrc20' },
      });
    expect(await izipayAdapter.createCard('acct', 'key_1', undefined, EMAIL).catch((e) => e)).toBeInstanceOf(
      ProviderError,
    );
    answer = () => ok({ card_id: 'card_test_1', issue_status: 'pending_payment' });
    expect(await izipayAdapter.createCard('acct', 'key_1', undefined, EMAIL).catch((e) => e)).toBeInstanceOf(
      ProviderError,
    );
  });

  test('BACKLOG 111: a pending live top-up returns its Tron invoice', async () => {
    answer = () =>
      ok(
        {
          topup_id: 'ctopup_1',
          status: 'pending_payment',
          payment: {
            payment_id: 'pay_2',
            deposit_address: 'TKzxdSv2FZKQrEqkKVgp5DcwEXBEKMg2Ax',
            pay_amount: '19.45',
            pay_currency: 'usdttrc20',
            network: 'trc20',
            expires_at: '2030-01-01T00:00:00Z',
          },
        },
        201,
      );
    const r = await izipayAdapter.reloadCard('card_test_1', 19_450_000n, 'order_1');
    expect(r.state).toBe('pending');
    expect(r.invoice).toMatchObject({ paymentId: 'pay_2', network: 'tron', payAmount: '19.45' });
    expect(sent[0]?.body).toEqual({ amount: '19.450000', pay_currency: 'usdttrc20', network: 'trc20' });
  });

  test('issue is refused before any I/O without a cardholder email', async () => {
    const e = await izipayAdapter.createCard('acct', 'key_1', undefined, '').catch((x) => x);
    expect(e).toBeInstanceOf(ProviderError);
    expect((e as ProviderError).outcome).toBe('not_sent');
    expect(sent).toHaveLength(0);
  });

  test('an idempotent replay (no card object) reads last4 from GET /cards/{id}', async () => {
    answer = (s) =>
      s.path === '/api/v1/cards/issue'
        ? ok({ card_id: 'card_test_1', issue_status: 'issued', duplicate: true })
        : cardBody('8751');
    const c = await izipayAdapter.createCard('acct', 'key_1', undefined, EMAIL);
    expect(c.last4).toBe('8751');
    expect(sent.map((s) => s.path)).toEqual(['/api/v1/cards/issue', '/api/v1/cards/card_test_1']);
  });

  test('a paid_pending_issue card is pending with no fake last4, then promoted once issued', async () => {
    // a replay (duplicate) after the invoice was paid; a first answer that is already paid is refused (issue fee step 5)
    answer = () => ok({ card_id: 'card_test_1', issue_status: 'paid_pending_issue', duplicate: true }, 201);
    const c = await izipayAdapter.createCard('acct', 'key_1', undefined, EMAIL);
    expect(c).toEqual({ providerCardId: 'card_test_1', last4: null, status: 'pending' });
    const s = await seedCard(t.db, { providerCardId: 'card_test_1', status: 'pending' });
    answer = () => cardBody('7450', 'issued');
    expect(await promotePending()).toEqual({ issued: 1, failed: 0 });
    const [row] = await t.db.select().from(cards);
    expect(row?.id).toBe(s.card.id);
    expect(row?.status).toBe('issued');
    expect(row?.last4).toBe('7450');
  });

  test('top-up sends amount, the Tron USDT invoice currency and its network; credited maps to credited', async () => {
    answer = () =>
      ok(
        {
          topup_id: 'ctopup_1',
          status: 'credited',
          duplicate: true, // a first answer already credited is refused (issue fee step 5)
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
    expect(sent[0]?.body).toEqual({ amount: '20.000000', pay_currency: 'usdttrc20', network: 'trc20' });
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
    expect(
      await outcome(429, 'DAILY_LIMIT_REACHED', () => izipayAdapter.createCard('a', 'k1', undefined, EMAIL)),
    ).toEqual(['rejected', 'DAILY_LIMIT_REACHED']);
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

  test('BACKLOG 111 + owner 2026-12-09: Apple Pay stays offered, is paid by the same Relay invoice, falls back when refused', async () => {
    // closed only for izipay maintenance: still selectable
    expect(cardSettings.cardTypes).toContain('mastercard_applepay');
    const payment = {
      payment_id: 'pay_ap',
      pay_address: '0x1234567890abcdef1234567890abcdef12345678',
      pay_amount: '10',
      pay_currency: 'usdtbsc',
      expires_at: '2030-01-01T00:00:00Z',
    };
    answer = () => ok({ card_id: 'card_ap', issue_status: 'pending_payment', payment }, 201);
    const c = await izipayAdapter.createCard('acct', 'key_ap', 'mastercard_applepay', EMAIL);
    expect(sent[0]?.body).toMatchObject({ card_type: 'mastercard_applepay', pay_currency: 'usdtbsc' });
    expect(c.invoice?.network).toBe('bsc');
    // izipay refuses the type during maintenance: the CARD_TYPE_UNAVAILABLE code the service falls back on
    answer = () => fail(403, 'CARD_TYPE_UNAVAILABLE');
    const e = await izipayAdapter.createCard('acct', 'key_ap2', 'mastercard_applepay', EMAIL).catch((x) => x);
    expect((e as ProviderError).code).toBe('CARD_TYPE_UNAVAILABLE');
    // an Apple Pay card's top-up is the same Tron invoice, with the same 2.5% fee line
    expect(supplierFeeOf(20_000_000n).feeBps).toBe(250);
  });

  test('BACKLOG 111: the payer is the settlement wallet USDC on Elysium, never the izipay balance', async () => {
    const saved = { ...payDeps };
    const payer = '0x5e771e0000000000000000000000000000005e77' as const;
    try {
      Object.assign(payDeps, {
        autoreloadEnabled: () => true,
        payerAddress: () => payer,
        settlement: async () => payer,
        usdcBalance: async () => 25_500_000n,
      });
      expect(await payerReady(20_000_000n)).toEqual({ ok: true });
      expect(await payerReady(30_000_000n)).toEqual({ ok: false, reason: 'PAYER_LOW' });
      payDeps.settlement = async () => '0x0000000000000000000000000000000000000bad';
      expect(await payerReady(1n)).toEqual({ ok: false, reason: 'PAYER_NOT_SETTLEMENT' });
      payDeps.settlement = async () => {
        throw new Error('rpc down');
      };
      expect(await payerReady(1n)).toEqual({ ok: false, reason: 'PAYER_UNKNOWN' });
      payDeps.payerAddress = () => null;
      expect(await payerReady(1n)).toEqual({ ok: false, reason: 'PAYER_NOT_CONFIGURED' });
      // no izipay call at all: GET /balance is never read
      expect(sent).toHaveLength(0);
    } finally {
      Object.assign(payDeps, saved);
    }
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

  test('issue fee: an issue or top-up answer funded from the izipay balance, or paid with no invoice on a first answer, is refused', async () => {
    const payment = {
      payment_id: 'pay_1',
      pay_address: '0x1234567890abcdef1234567890abcdef12345678',
      pay_amount: '10',
      pay_currency: 'usdtbsc',
      expires_at: '2030-01-01T00:00:00Z',
    };
    const balanceFunded = async (p: Promise<unknown>) => {
      const e = await p.catch((x) => x);
      expect(e).toBeInstanceOf(ProviderError);
      expect((e as ProviderError).code).toBe('FUNDED_FROM_BALANCE');
    };
    answer = () =>
      ok({ card_id: 'c1', issue_status: 'pending_payment', funded_from: 'balance', payment }, 201);
    await balanceFunded(izipayAdapter.createCard('acct', 'key_1', undefined, EMAIL));
    answer = () => ok({ card_id: 'c1', issue_status: 'issued', card: { last4: '1111' } }, 201);
    await balanceFunded(izipayAdapter.createCard('acct', 'key_1', undefined, EMAIL));
    answer = () => ok({ card_id: 'c1', issue_status: 'paid_pending_issue' }, 201);
    await balanceFunded(izipayAdapter.createCard('acct', 'key_1', undefined, EMAIL));
    answer = () =>
      ok(
        {
          topup_id: 't1',
          status: 'pending',
          funded_from: 'balance',
          payment: {
            ...payment,
            pay_currency: 'usdttrc20',
            pay_address: 'TKzxdSv2FZKQrEqkKVgp5DcwEXBEKMg2Ax',
          },
        },
        201,
      );
    await balanceFunded(izipayAdapter.reloadCard('card_test_1', 10_000_000n, 'order_1'));
    answer = () => ok({ topup_id: 't1', status: 'completed' }, 201);
    await balanceFunded(izipayAdapter.reloadCard('card_test_1', 10_000_000n, 'order_1'));
  });
});
