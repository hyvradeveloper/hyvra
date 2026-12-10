import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { setupTestDb, type TestDb } from '../../../test/db-setup';
import { signIn } from '../../api/testing';
import { cardPayments, cards, kv } from '../../db/schema';
import { alertSettings } from '../../lib/alerts';
import { AppError } from '../../lib/errors';
import { closeRedis, getRedis } from '../../lib/redis';
import { payDeps, sendDeps } from '../reload/invoicePay';
import { geoSettings } from '../risk/geofence';
import { type CardAdapter, mockAdapter, setAdapter } from './adapter';
import type { StoredInvoice } from './domain';
import { ProviderError } from './provider';
import { createLockSettings, issueDeps, type PendingIssue, requestCard } from './service';
import { cardSettings, sandboxInProduction } from './settings';
import { clearCardKeys, resetCardSettings } from './testkit';

// move2 review 2026-12-10 (cards lane): live card issue guards, on the direct card pay path (issue fee step 6: the
// account pays its own invoice; the settlement key never pays an issue). izipay and the chain are fakes: no network, no
// keys, nothing broadcast. Every id, address and key below is a FAKE test value.

const BSC_ADDR = '0x1234567890abcdef1234567890abcdef12345678';
/** izipay live issue, idempotent per key: a new key opens a new pending card with its own BSC invoice. */
type FakeCard = { id: string; type: string; paymentId: string; expiresAt: string; paid: boolean };
const iz = {
  issues: [] as { key: string; type: string }[],
  byKey: new Map<string, FakeCard>(),
  unavailable: new Set<string>(),
  n: 0,
};
const fakeIzipay: CardAdapter = {
  ...mockAdapter,
  kind: 'izipay',
  async createCard(_accountId, key, type = cardSettings.cardType) {
    iz.issues.push({ key, type });
    if (iz.unavailable.has(type)) throw new ProviderError('rejected', 'unavailable', 'CARD_TYPE_UNAVAILABLE');
    let c = iz.byKey.get(key);
    if (!c) {
      iz.n++;
      c = {
        id: `card_fake_${iz.n}`,
        type,
        paymentId: `pay_fake_${iz.n}`,
        expiresAt: new Date(clock + 20 * 60_000).toISOString(),
        paid: false,
      };
      iz.byKey.set(key, c);
    }
    if (c.paid) return { providerCardId: c.id, last4: '7450', status: 'issued' };
    const invoice: StoredInvoice = {
      paymentId: c.paymentId,
      payAddress: BSC_ADDR,
      payAmount: '10',
      payCurrency: 'usdtbsc',
      network: 'bsc',
      expiresAt: c.expiresAt,
    };
    return { providerCardId: c.id, last4: null, status: 'pending', invoice };
  },
};

let t: TestDb;
let clock = Date.parse('2027-01-01T12:00:00Z');
let balance = 1_000_000_000n;
let settlementCalls = 0;
const savedPay = { ...payDeps };
const savedSend = { ...sendDeps };
const savedIssue = { ...issueDeps };
const savedAlerts = { ...alertSettings };
let alerts: string[] = [];

beforeAll(async () => {
  t = await setupTestDb();
});
beforeEach(async () => {
  await t.reset();
  await clearCardKeys();
  resetCardSettings();
  Object.assign(cardSettings, {
    mode: 'live',
    liveWrites: true,
    apiKey: 'izpk_live_not_real',
    cardholderEmail: 'cards@example.com',
    cardholderEmails: [{ slot: 1, email: 'cards@example.com', active: true }],
    cardType: 'mastercard_online',
  });
  iz.issues = [];
  iz.byKey = new Map();
  iz.unavailable = new Set();
  iz.n = 0;
  clock = Date.parse('2027-01-01T12:00:00Z');
  balance = 1_000_000_000n;
  settlementCalls = 0;
  alerts = [];
  setAdapter(fakeIzipay);
  const spy = async (): Promise<never> => {
    settlementCalls++;
    throw new Error('settlement path called');
  };
  Object.assign(payDeps, savedPay, { send: spy, now: () => clock });
  Object.assign(sendDeps, savedSend, { sign: spy, broadcast: spy, receipt: spy });
  Object.assign(issueDeps, savedIssue, { now: () => clock, usdcBalance: async () => balance });
  Object.assign(alertSettings, {
    url: 'https://alerts.example/hook',
    fetch: async (_u: string, init: RequestInit) => {
      alerts.push(String(JSON.parse(init.body as string).text));
      return new Response('ok');
    },
  });
});
afterAll(async () => {
  Object.assign(payDeps, savedPay);
  Object.assign(sendDeps, savedSend);
  Object.assign(issueDeps, savedIssue);
  Object.assign(alertSettings, savedAlerts);
  setAdapter(undefined);
  resetCardSettings();
  await t.close();
  await closeRedis();
});

const createCard = requestCard;
const account = async () => (await signIn(t.db)).accountId as string;
const refused = async (p: Promise<unknown>) => {
  const e = await p.catch((x) => x);
  expect(e).toBeInstanceOf(AppError);
  return e as AppError;
};
const cardRows = () => t.db.select().from(cards);
const pending = async (p: Promise<unknown>) => {
  const v = (await p) as PendingIssue;
  expect(v.status).toBe('pending_payment');
  return v;
};

describe('F4 + F26: an izipay sandbox key in production', () => {
  test('is reported by sandboxInProduction and refuses card issue before any supplier call', async () => {
    const acct = await account();
    Object.assign(cardSettings, { apiKey: 'izpk_test_not_real', nodeEnv: 'production' });
    expect(sandboxInProduction()).toBe(true);
    const e = await refused(createCard(acct));
    expect(e.status).toBe(503);
    expect(iz.issues).toHaveLength(0);
    expect(await cardRows()).toHaveLength(0);
    // outside production the sandbox keeps its confirm path; a live key in production is not sandbox
    cardSettings.nodeEnv = 'test';
    expect(sandboxInProduction()).toBe(false);
    Object.assign(cardSettings, { apiKey: 'izpk_live_not_real', nodeEnv: 'production' });
    expect(sandboxInProduction()).toBe(false);
  });
});

describe('F5 + F22: the balance is checked first, and a dead issue invoice is retryable', () => {
  test('a low balance refuses before any supplier call; once funded, the retry opens the invoice', async () => {
    const acct = await account();
    balance = 11_999_999n; // under issue fee 10 + Relay issue max fee 2
    expect((await refused(createCard(acct))).status).toBe(400);
    expect(iz.issues).toHaveLength(0);
    balance = 1_000_000_000n;
    await pending(createCard(acct));
    expect(iz.issues).toHaveLength(1);
    expect(settlementCalls).toBe(0);
  });

  test('an answer lost before its payment row, with the invoice since expired: the retry gets a fresh invoice', async () => {
    const acct = await account();
    const real = fakeIzipay.createCard;
    fakeIzipay.createCard = async (a, k, ty, em) => {
      await real(a, k, ty, em);
      throw new ProviderError('unknown', 'unavailable');
    };
    try {
      expect(await createCard(acct).catch((e) => e)).toBeInstanceOf(ProviderError);
    } finally {
      fakeIzipay.createCard = real;
    }
    // the replay records the invoice; then it expires unpaid and the row is marked so by the worker
    const v = await pending(createCard(acct));
    expect(iz.issues).toHaveLength(2);
    await t.db.update(cardPayments).set({ status: 'expired' });
    clock += 30 * 60_000;
    const w = await pending(createCard(acct));
    expect(w.paymentId).not.toBe(v.paymentId);
    expect(new Set(iz.issues.map((i) => i.key)).size).toBe(2);
  });

  test('a still-open invoice is answered again, never a second card', async () => {
    const acct = await account();
    const v = await pending(createCard(acct));
    const w = await pending(createCard(acct));
    expect(w.paymentId).toBe(v.paymentId);
    expect(iz.issues).toHaveLength(1);
    expect(iz.byKey.size).toBe(1);
  });
});

describe('F6: the issue attempt is recorded before the invoice and reused whatever type is picked next', () => {
  for (const retryType of [undefined, 'mastercard_applepay'] as const) {
    test(`Apple Pay fell back; a retry picking ${retryType ?? 'the default'} answers that card's payment`, async () => {
      const acct = await account();
      iz.unavailable.add('mastercard_applepay');
      const v = await pending(createCard(acct, { ipCountry: null }, 'mastercard_applepay'));
      const [rec] = await t.db
        .select()
        .from(kv)
        .where(eq(kv.key, `cards:issue:izipay:live:${cardSettings.accountRef}:${acct}`));
      expect(rec?.value).toMatchObject({
        attempt: 0,
        providerCardId: 'card_fake_1',
        paymentId: 'pay_fake_1',
        cardType: 'mastercard_online',
        fellBack: true,
      });
      iz.unavailable.clear();
      const w = await pending(createCard(acct, { ipCountry: null }, retryType));
      expect(w.paymentId).toBe(v.paymentId);
      expect(iz.byKey.size).toBe(1);
      expect(settlementCalls).toBe(0);
    });
  }

  test('the record is written before the supplier call: a lost izipay answer is replayed under the same key and type', async () => {
    const acct = await account();
    const real = fakeIzipay.createCard;
    fakeIzipay.createCard = async (a, k, ty, em) => {
      await real(a, k, ty, em);
      throw new ProviderError('unknown', 'unavailable'); // izipay issued, the answer was lost
    };
    try {
      expect(
        await createCard(acct, { ipCountry: null }, 'mastercard_applepay').catch((e) => e),
      ).toBeInstanceOf(ProviderError);
    } finally {
      fakeIzipay.createCard = real;
    }
    await pending(createCard(acct)); // default type picked this time
    expect(iz.byKey.size).toBe(1);
    expect(iz.issues.map((i) => i.type)).toEqual(['mastercard_applepay', 'mastercard_applepay']);
  });
});

describe('F7 (kept as a count): card issue payments opened per UTC day', () => {
  test('the count cap (paid issues only) refuses before any supplier call, with one ops alert; the next day opens again', async () => {
    Object.assign(cardSettings, { issueDailyMax: 2 });
    for (let i = 0; i < 2; i++) await pending(createCard(await account()));
    // unpaid invoices never fill the daily cap (sybil fill); paid ones do
    await t.db.update(cardPayments).set({ status: 'deposited' });
    const third = await account();
    expect((await refused(createCard(third))).status).toBe(503);
    expect((await refused(createCard(await account()))).status).toBe(503);
    expect(iz.issues).toHaveLength(2);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain('card_pay:unpaid_cap');
    clock += 24 * 3600_000;
    await pending(createCard(third));
  });

  test('a replayed attempt is not counted twice', async () => {
    Object.assign(cardSettings, { issueDailyMax: 1 });
    const acct = await account();
    await pending(createCard(acct));
    await pending(createCard(acct));
    expect(alerts).toHaveLength(0);
  });
});

describe('F30: the card.create lock lasts the request (renewed) and is released only by its holder', () => {
  test('a slow request keeps its lock past the TTL and never drops a newer holder', async () => {
    const acct = await account();
    const lock = `cards:create:${acct}`;
    const savedLock = { ...createLockSettings };
    createLockSettings.ttlMs = 200;
    let pttl = -1;
    let heldAfter: string | null = null;
    const real = fakeIzipay.createCard;
    fakeIzipay.createCard = async (a, k, ty, em) => {
      pttl = await getRedis().pttl(lock);
      await new Promise((r) => setTimeout(r, 500)); // a supplier call longer than the TTL: renewal keeps the lock
      heldAfter = await getRedis().get(lock);
      // the lock is lost and another request takes it while this one is still running
      await getRedis().set(lock, 'someone-else', 'EX', 600);
      return real(a, k, ty, em);
    };
    try {
      await pending(createCard(acct));
    } finally {
      fakeIzipay.createCard = real;
      Object.assign(createLockSettings, savedLock);
    }
    expect(pttl).toBeGreaterThan(0);
    expect(pttl).toBeLessThanOrEqual(200);
    expect(heldAfter).not.toBeNull();
    expect(heldAfter).not.toBe('someone-else');
    expect(await getRedis().get(lock)).toBe('someone-else');
  });

  test('money re-review (3): a crashed request frees the lock within a minute, not ten', () => {
    expect(createLockSettings.ttlMs).toBeLessThanOrEqual(60_000);
  });
});

describe('F12: an unknown country under fail closed', () => {
  test('refuses with its own message, not the blocked-region one, before any supplier call', async () => {
    const acct = await account();
    const real = geoSettings.cardFailClosed;
    geoSettings.cardFailClosed = true;
    try {
      const unknown = await refused(createCard(acct, { ipCountry: null }));
      expect(unknown.status).toBe(403);
      expect(unknown.message).toBe(
        'We could not confirm which country you are in, so a card cannot be issued right now.',
      );
      const blocked = await refused(createCard(acct, { ipCountry: 'IR' }));
      expect(blocked.message).toBe('Cards are not available in your region.');
      expect(iz.issues).toHaveLength(0);
    } finally {
      geoSettings.cardFailClosed = real;
    }
  });
});
