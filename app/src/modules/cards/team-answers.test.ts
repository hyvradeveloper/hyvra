import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import pino from 'pino';
import { setupTestDb, type TestDb } from '../../../test/db-setup';
import { call, data, signIn, testApp } from '../../api/testing';
import { cards } from '../../db/schema';
import { logger } from '../../lib/logger';
import { closeRedis } from '../../lib/redis';
import { payDeps } from '../reload/invoicePay';
import { izipayAdapter, mockCode, mockControl, normalizeCodes } from './adapter';
import { supplierFeeFromResponse, supplierFeeOf } from './fees';
import { FALLBACK_MESSAGE } from './service';
import { cardSettings } from './settings';
import { clearCardKeys, FAKE_SETTLEMENT, resetCardSettings } from './testkit';

// BACKLOG 108 (team answers on izipay, 2026-12-09). Every card number, CVV and code below is a FAKE test value.

let t: TestDb;
const app = testApp();
beforeAll(async () => {
  t = await setupTestDb();
});
beforeEach(async () => {
  await t.reset();
  await clearCardKeys();
  resetCardSettings();
});
afterAll(async () => {
  resetCardSettings();
  await t.close();
  await closeRedis();
});

type View = { id: string; cardType: string | null; notice: string | null };
const M = (usd: string) => BigInt(Math.round(Number(usd) * 1e6));

describe('izipay top-up fee lines (quote equals execution)', () => {
  // every row is a real sandbox answer of 2026-12-09: amount, network -> fee_usd, network_fee, amount_on_card
  const sandbox: [string, string, string, string, string][] = [
    ['20', 'trc20', '0.6', '2', '17.4'],
    ['5', 'polygon', '0.15', '0.1', '4.75'],
    ['5.10', 'polygon', '0.15', '0.1', '4.85'],
    ['5.50', 'polygon', '0.17', '0.1', '5.24'],
    ['5.55', 'polygon', '0.17', '0.1', '5.28'],
    ['5.555', 'polygon', '0.17', '0.1', '5.29'],
    ['8.50', 'polygon', '0.26', '0.1', '8.15'],
  ];
  for (const [amount, network, fee, net, onCard] of sandbox)
    test(`${amount} on ${network} matches izipay: fee ${fee}, network ${net}, on card ${onCard}`, () => {
      const q = supplierFeeOf(M(amount), { network, feeBps: 300 });
      expect([q.feeBps, q.feeMicros, q.networkFeeMicros, q.onCardMicros]).toEqual([
        300,
        M(fee),
        M(net),
        M(onCard),
      ]);
      const got = supplierFeeFromResponse({
        fee_pct: '3',
        fee_usd: fee,
        network_fee: net,
        amount_on_card: onCard,
      });
      expect(got).toEqual({
        feeBps: 300,
        feeMicros: M(fee),
        networkFeeMicros: M(net),
        onCardMicros: M(onCard),
      });
    });
  test('a response without the fee lines is null (no false mismatch)', () => {
    expect(supplierFeeFromResponse({ status: 'credited' })).toBeNull();
  });
});

describe('card details route', () => {
  test('owner only: an account without a card gets 404, and the route takes no card id', async () => {
    const owner = await signIn(t.db, { fresh: true });
    const other = await signIn(t.db, { fresh: true });
    await call(app, 'card.create', undefined, { cookie: owner.cookie });
    const r = await call(app, 'card.secrets', undefined, { cookie: other.cookie });
    expect(r.status).toBe(404);
    // an injected card id is ignored: still the caller's own (missing) card
    const [row] = await t.db.select().from(cards);
    const r2 = await call(app, 'card.secrets', { cardId: row?.id }, { cookie: other.cookie });
    expect(r2.status).not.toBe(200);
  });
  test('rate limited: the 11th call in a minute is 429', async () => {
    const owner = await signIn(t.db, { fresh: true });
    await call(app, 'card.create', undefined, { cookie: owner.cookie });
    const codes: number[] = [];
    for (let i = 0; i < 11; i++)
      codes.push((await call(app, 'card.secrets', undefined, { cookie: owner.cookie })).status);
    expect(codes.slice(0, 10).every((c) => c === 200)).toBe(true);
    expect(codes[10]).toBe(429);
  });
});

describe('logger redaction', () => {
  test('card number, CVV, expiry and codes never reach a log line', () => {
    const lines: string[] = [];
    const sym = pino.symbols.streamSym as unknown as keyof typeof logger;
    const stream = logger[sym] as unknown as { write: (s: string) => void };
    const restore = stream.write;
    const level = logger.level;
    logger.level = 'info';
    stream.write = (line: string) => {
      lines.push(line);
    };
    try {
      const details = { number: '2221000000004242', expMonth: '07', expYear: '2031', cvv: '913' };
      logger.info(details, 'top');
      logger.info({ details }, 'one deep');
      logger.info({ out: { details } }, 'two deep');
      logger.info({ codes: [{ code: '481516' }], otp: '271828' }, 'codes');
      logger.info({ res: { codes: [{ code: '481516' }] } }, 'codes deep');
    } finally {
      stream.write = restore;
      logger.level = level;
    }
    const text = lines.join('');
    expect(lines).toHaveLength(5);
    for (const secret of ['2221000000004242', '913', '2031', '"07"', '481516', '271828'])
      expect({ secret, found: text.includes(secret) }).toEqual({ secret, found: false });
    expect(text).toContain('[redacted]');
  });
});

describe('card types (IZIPAY_CARD_TYPES)', () => {
  test('defaults: mastercard_online and mastercard_applepay offered, mastercard_online default', async () => {
    const u = await signIn(t.db);
    const r = data<{ types: string[]; defaultType: string }>(
      await call(app, 'card.types', undefined, { type: 'query', cookie: u.cookie }),
    );
    expect(r).toEqual({
      types: ['mastercard_online', 'mastercard_applepay'],
      defaultType: 'mastercard_online',
    });
  });
  test('no pick issues the default type', async () => {
    const u = await signIn(t.db);
    const v = data<View>(await call(app, 'card.create', undefined, { cookie: u.cookie }));
    expect(v.cardType).toBe('mastercard_online');
    expect(v.notice).toBeNull();
  });
  test('Apple Pay pick is issued when izipay has it', async () => {
    const u = await signIn(t.db);
    const v = data<View>(
      await call(app, 'card.create', { cardType: 'mastercard_applepay' }, { cookie: u.cookie }),
    );
    expect(v.cardType).toBe('mastercard_applepay');
  });
  test('403 CARD_TYPE_UNAVAILABLE falls back to mastercard_online and tells the user', async () => {
    mockControl.unavailableTypes.add('mastercard_applepay');
    const u = await signIn(t.db);
    const v = data<View>(
      await call(app, 'card.create', { cardType: 'mastercard_applepay' }, { cookie: u.cookie }),
    );
    expect(v.cardType).toBe('mastercard_online');
    expect(v.notice).toBe(FALLBACK_MESSAGE);
    // later reads show the type, without the one-time notice
    const g = data<View>(await call(app, 'card.get', undefined, { type: 'query', cookie: u.cookie }));
    expect([g.cardType, g.notice]).toEqual(['mastercard_online', null]);
  });
  test('a type outside the list is refused before any supplier call', async () => {
    const u = await signIn(t.db);
    const r = await call(app, 'card.create', { cardType: 'visa_online' }, { cookie: u.cookie });
    expect(r.status).toBe(400);
    expect(await t.db.select().from(cards)).toHaveLength(0);
  });
});

describe('card codes (OTP and Apple Pay)', () => {
  test('OTP: own card, no-store, newest first; another account sees nothing of it', async () => {
    const u = await signIn(t.db);
    const other = await signIn(t.db);
    await call(app, 'card.create', undefined, { cookie: u.cookie });
    const [row] = await t.db.select().from(cards);
    const empty = await call(app, 'card.otp', undefined, { cookie: u.cookie });
    expect(data<{ codes: unknown[] }>(empty).codes).toEqual([]);
    await mockCode(row?.providerCardId as string, '111111');
    await mockCode(row?.providerCardId as string, '222222');
    const r = await call(app, 'card.otp', undefined, { cookie: u.cookie });
    expect(r.headers.get('cache-control')).toBe('no-store');
    expect(data<{ codes: { code: string }[] }>(r).codes[0]?.code).toBe('222222');
    expect((await call(app, 'card.otp', undefined, { cookie: other.cookie })).status).toBe(404);
  });
  test('Apple Pay code: refused for a Mastercard online card, served for an Apple Pay card', async () => {
    const a = await signIn(t.db);
    await call(app, 'card.create', undefined, { cookie: a.cookie });
    expect((await call(app, 'card.applePayCode', undefined, { cookie: a.cookie })).status).toBe(400);
    const b = await signIn(t.db);
    await call(app, 'card.create', { cardType: 'mastercard_applepay' }, { cookie: b.cookie });
    const [row] = (await t.db.select().from(cards)).filter((c) => c.accountId === b.accountId);
    await mockCode(row?.providerCardId as string, '314159', 'apple_pay');
    const r = await call(app, 'card.applePayCode', undefined, { cookie: b.cookie });
    expect(r.headers.get('cache-control')).toBe('no-store');
    expect(data<{ codes: { code: string; kind: string }[] }>(r).codes).toMatchObject([
      { code: '314159', kind: 'apple_pay' },
    ]);
  });
  test('rate limited: the 13th code read in a minute is 429', async () => {
    const u = await signIn(t.db);
    await call(app, 'card.create', undefined, { cookie: u.cookie });
    const codes: number[] = [];
    for (let i = 0; i < 13; i++)
      codes.push((await call(app, 'card.otp', undefined, { cookie: u.cookie })).status);
    expect(codes.slice(0, 12).every((c) => c === 200)).toBe(true);
    expect(codes[12]).toBe(429);
  });
  test('izipay codes shape (sandbox 2026-12-09) and junk is dropped', () => {
    expect(
      normalizeCodes({
        card_id: 'card_test_1',
        window_minutes: '30',
        count: '2',
        codes: [
          { code: '123456', kind: 'payment_3ds', last4: '0000', received_at: '2026-12-09T02:20:00+00:00' },
          { code: '654321', kind: 'payment_3ds', last4: '0000', received_at: '2026-12-09T02:23:05+00:00' },
          { code: '<script>', kind: 'x' },
        ],
      }),
    ).toEqual({
      windowMinutes: 30,
      codes: [
        { code: '654321', kind: 'payment_3ds', receivedAt: '2026-12-09T02:23:05+00:00' },
        { code: '123456', kind: 'payment_3ds', receivedAt: '2026-12-09T02:20:00+00:00' },
      ],
    });
    // the Apple Pay endpoint is live only (sandbox: 403 SANDBOX_NOT_AVAILABLE); a single {code} is accepted too
    expect(normalizeCodes({ code: '9876', expires_at: '2026-12-09T03:00:00Z' }).codes[0]?.code).toBe('9876');
  });
});

describe('izipay live adapter: details, codes and card type on the wire (fake fetch)', () => {
  let paths: string[] = [];
  let bodies: unknown[] = [];
  const live = (answer: (path: string) => { status: number; body: unknown }) =>
    Object.assign(cardSettings, {
      mode: 'live',
      liveWrites: true,
      apiKey: 'test-key-not-real',
      apiSecret: 'test-secret-not-real',
      baseUrl: 'https://izipay.me/api/v1',
      cardholderEmail: 'cards@example.com',
      cardholderEmails: [{ slot: 1, email: 'cards@example.com', active: true }],
      fetch: async (url: string, init: RequestInit) => {
        const p = new URL(url).pathname + new URL(url).search;
        paths.push(`${init.method} ${p}`);
        bodies.push(init.body ? JSON.parse(init.body as string) : undefined);
        const a = answer(p);
        return new Response(JSON.stringify(a.body), { status: a.status });
      },
    });
  beforeEach(() => {
    paths = [];
    bodies = [];
  });
  test('details read GET /cards/{id}?live=1 and parse the sandbox card shape', async () => {
    live(() => ({
      status: 200,
      body: {
        success: true,
        data: {
          card_id: 'card_test_1',
          issue_status: 'issued',
          card: {
            number: '2221000000004242',
            last4: '4242',
            exp: '12/29',
            cvv: '913',
            exp_month: '12',
            exp_year: '2029',
          },
        },
      },
    }));
    expect(await izipayAdapter.cardDetails('card_test_1')).toEqual({
      number: '2221000000004242',
      expMonth: '12',
      expYear: '2029',
      cvv: '913',
    });
    expect(paths).toEqual(['GET /api/v1/cards/card_test_1?live=1']);
  });
  test('details refuse a malformed answer instead of showing junk', async () => {
    live(() => ({ status: 200, body: { success: true, data: { card: { number: 'x', cvv: '1' } } } }));
    await expect(izipayAdapter.cardDetails('card_test_1')).rejects.toThrow();
  });
  test('otp and apple-pay-code hit the documented paths', async () => {
    live(() => ({ status: 200, body: { success: true, data: { codes: [] } } }));
    await izipayAdapter.cardOtp('card_test_1');
    await izipayAdapter.applePayCode('card_test_1');
    expect(paths).toEqual([
      'GET /api/v1/cards/card_test_1/otp',
      'GET /api/v1/cards/card_test_1/apple-pay-code',
    ]);
  });
  test('Apple Pay refused with 403 CARD_TYPE_UNAVAILABLE: second issue is mastercard_online under its own key', async () => {
    // F5 + F22: a live issue checks the settlement payer before izipay is called (fake, funded payer)
    const savedPay = { ...payDeps };
    Object.assign(payDeps, {
      payerAddress: () => FAKE_SETTLEMENT,
      settlement: async () => FAKE_SETTLEMENT,
      usdcBalance: async () => 1_000_000_000n,
    });
    try {
      live((p) =>
        p === '/api/v1/cards/issue' && paths.length === 1
          ? { status: 403, body: { success: false, error: { code: 'CARD_TYPE_UNAVAILABLE', message: 'x' } } }
          : {
              status: 201,
              body: {
                success: true,
                data: {
                  card_id: 'card_test_2',
                  issue_status: 'issued',
                  duplicate: true,
                  card: { last4: '7450' },
                },
              },
            },
      );
      // issue fee step 5: a live key's issued answer with no invoice goes to review; the izipay sandbox key has no
      // invoice by design, so the fallback is shown on the sandbox path
      cardSettings.apiKey = 'izpk_test_not_real';
      const u = await signIn(t.db);
      const v = data<View>(
        await call(app, 'card.create', { cardType: 'mastercard_applepay' }, { cookie: u.cookie }),
      );
      expect([v.cardType, v.notice]).toEqual(['mastercard_online', FALLBACK_MESSAGE]);
      const issues = bodies.filter((_, i) => paths[i] === 'POST /api/v1/cards/issue') as {
        card_type: string;
        client_card_ref: string;
      }[];
      expect(issues.map((b) => b.card_type)).toEqual(['mastercard_applepay', 'mastercard_online']);
      expect(issues[0]?.client_card_ref).not.toBe(issues[1]?.client_card_ref);
    } finally {
      Object.assign(payDeps, savedPay);
    }
  });
  test('top-up answer carries izipay fee lines back to the filler', async () => {
    // the sandbox run's settings (3%, polygon); live defaults are 2.5% and trc20 (BACKLOG 111)
    Object.assign(cardSettings, { topupFeeBps: 300, topupNetwork: 'polygon' });
    live(() => ({
      status: 201,
      body: {
        success: true,
        data: {
          topup_id: 'ctopup_1',
          status: 'credited',
          duplicate: true, // a first answer already credited is refused (issue fee step 5)
          fee_pct: '3',
          fee_usd: '0.17',
          network_fee: '0.1',
          amount_on_card: '5.24',
        },
      },
    }));
    const r = await izipayAdapter.reloadCard('card_test_1', 5_500_000n, 'order-1');
    expect(r.supplier).toEqual({
      feeBps: 300,
      feeMicros: 170_000n,
      networkFeeMicros: 100_000n,
      onCardMicros: 5_240_000n,
    });
    const { network: _n, ...quoted } = supplierFeeOf(5_500_000n);
    expect(r.supplier).toEqual(quoted);
  });
});
