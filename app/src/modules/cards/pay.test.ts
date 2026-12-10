import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { setupTestDb, type TestDb } from '../../../test/db-setup';
import { accounts, cardPayments, cards } from '../../db/schema';
import { alertSettings } from '../../lib/alerts';
import { AppError } from '../../lib/errors';
import { closeRedis } from '../../lib/redis';
import { payDeps, sendDeps } from '../reload/invoicePay';
import { geoSettings } from '../risk/geofence';
import { izipayAdapter, setAdapter } from './adapter';
import { issueDeps, type PendingIssue, requestCard } from './service';
import { cardSettings } from './settings';
import { clearCardKeys, randomAddress, resetCardSettings } from './testkit';

// Issue fee (design sections 3, 7, 11): direct card pay, the user's own account pays izipay through Relay. izipay
// is the real live adapter over a fake fetch; Relay and the chain are fakes. Every id, address and key is FAKE.

const BSC_ADDR = '0x1234567890abcdef1234567890abcdef12345678';
const EMAIL = 'cards@team.test';

type Sent = { path: string; body: Record<string, unknown> | undefined };
let sent: Sent[] = [];
let izAnswer: (s: Sent) => { status: number; body: unknown } = () => ({ status: 500, body: {} });
const ok = (data: unknown, status = 201) => ({ status, body: { success: true, data } });
const invoice = (over: Record<string, unknown> = {}) => ({
  payment_id: 'pay_1',
  pay_address: BSC_ADDR,
  pay_amount: '10',
  pay_currency: 'usdtbsc',
  expires_at: new Date(clock + 20 * 60_000).toISOString(),
  ...over,
});

let t: TestDb;
let clock = Date.parse('2027-01-01T12:00:00Z');
let alerts: string[] = [];
const savedAlerts = { ...alertSettings };
const savedPay = { ...payDeps };
const savedSend = { ...sendDeps };
const savedIssue = { ...issueDeps };
/** USDC (micros) each account holds; default enough for any issue. */
let usdc = new Map<string, bigint>();
/** Every call into the settlement key's pay path (must stay 0 on direct card pay). */
let settlementCalls: string[] = [];
const savedGeo = { ...geoSettings };

beforeAll(async () => {
  t = await setupTestDb();
});
beforeEach(async () => {
  await t.reset();
  await clearCardKeys();
  resetCardSettings();
  clock = Date.parse('2027-01-01T12:00:00Z');
  sent = [];
  alerts = [];
  Object.assign(cardSettings, {
    mode: 'live',
    liveWrites: true,
    apiKey: 'izpk_live_not_real',
    apiSecret: 'test-secret-not-real',
    baseUrl: 'https://izipay.me/api/v1',
    cardholderEmails: [{ slot: 1, email: EMAIL, active: true }],
    cardType: 'mastercard_online',
    fetch: async (url: string, init: RequestInit) => {
      const s: Sent = {
        path: new URL(url).pathname,
        body: init.body ? JSON.parse(init.body as string) : undefined,
      };
      sent.push(s);
      const a = izAnswer(s);
      return new Response(JSON.stringify(a.body), { status: a.status });
    },
  });
  setAdapter(izipayAdapter);
  Object.assign(alertSettings, {
    url: 'https://alerts.test/hook',
    repeatSec: 1,
    fetch: async (_u: string, init: RequestInit) => {
      alerts.push(String(JSON.parse(String(init.body)).text));
      return new Response('ok');
    },
  });
  usdc = new Map();
  settlementCalls = [];
  const spy =
    (name: string) =>
    async (..._a: unknown[]): Promise<never> => {
      settlementCalls.push(name);
      throw new Error(`settlement path called: ${name}`);
    };
  Object.assign(payDeps, savedPay, { now: () => clock, send: spy('payDeps.send') });
  Object.assign(sendDeps, savedSend, {
    sign: spy('sendDeps.sign'),
    broadcast: spy('sendDeps.broadcast'),
    receipt: spy('sendDeps.receipt'),
  });
  Object.assign(issueDeps, savedIssue, {
    now: () => clock,
    usdcBalance: async (a: string) => usdc.get(a.toLowerCase()) ?? 1_000_000_000n,
  });
  Object.assign(geoSettings, { cardFailClosed: false });
});
afterAll(async () => {
  Object.assign(alertSettings, savedAlerts);
  Object.assign(payDeps, savedPay);
  Object.assign(sendDeps, savedSend);
  Object.assign(issueDeps, savedIssue);
  Object.assign(geoSettings, savedGeo);
  setAdapter(undefined);
  resetCardSettings();
  await t.close();
  await closeRedis();
});

let lastAddress = '';
async function account(): Promise<string> {
  lastAddress = randomAddress().toLowerCase();
  const [a] = await t.db
    .insert(accounts)
    .values({ address: lastAddress as `0x${string}` })
    .returning({ id: accounts.id });
  return (a as { id: string }).id;
}
const createCard = requestCard;
const pending = async (p: Promise<unknown>) => {
  const v = (await p) as PendingIssue;
  expect(v.status).toBe('pending_payment');
  return v;
};
/** izipay live answers: each new idempotency key opens a pending card with its own BSC invoice. */
const keys: string[] = [];
const liveIssue = (inv: (n: number) => Record<string, unknown> = () => ({})) => {
  keys.length = 0;
  izAnswer = (s) => {
    if (!s.path.endsWith('/cards/issue')) return ok({}, 200);
    const ref = String(s.body?.client_card_ref ?? '');
    if (!keys.includes(ref)) keys.push(ref);
    const n = keys.indexOf(ref) + 1;
    return ok({
      card_id: `card_${n}`,
      issue_status: 'pending_payment',
      payment: invoice({ payment_id: `pay_${n}`, ...inv(n) }),
    });
  };
};
const refused = (p: Promise<unknown>) =>
  p.then(
    () => {
      throw new Error('expected a refusal');
    },
    (e) => {
      expect(e).toBeInstanceOf(AppError);
      return e as AppError;
    },
  );
const issues = () => sent.filter((s) => s.path.endsWith('/cards/issue'));

describe('issue fee: balance-funded izipay answers', () => {
  test('an answer funded from the izipay balance goes to review', async () => {
    const acct = await account();
    izAnswer = () =>
      ok({ card_id: 'card_1', issue_status: 'pending_payment', funded_from: 'balance', payment: invoice() });
    const e = await refused(createCard(acct));
    expect(e.message).toContain('We are checking the outcome of this payment.');
    expect(issues()).toHaveLength(1);
    const rows = await t.db.select().from(cardPayments);
    expect(rows.map((r) => [r.kind, r.status, r.izipayCardId])).toEqual([['issue', 'review', 'card_1']]);
    expect(await t.db.select().from(cards)).toHaveLength(0);
    expect(alerts.filter((a) => a.includes('card_pay:funded_from_balance'))).toHaveLength(1);
    expect(alerts.every((a) => a.startsWith('[hyvra critical]'))).toBe(true);
    // the review row holds the account: no second izipay call
    await refused(createCard(acct));
    expect(issues()).toHaveLength(1);
  });

  test('a paid answer with no stored invoice goes to review', async () => {
    const acct = await account();
    // a replay-shaped answer (duplicate) that says issued, though we never stored an invoice for this attempt
    izAnswer = (s) =>
      s.path.endsWith('/cards/issue')
        ? ok({ card_id: 'card_2', issue_status: 'issued', duplicate: true })
        : ok({ card_id: 'card_2', issue_status: 'issued', card: { last4: '4821' } }, 200);
    await refused(createCard(acct));
    const rows = await t.db.select().from(cardPayments);
    expect(rows.map((r) => [r.kind, r.status, r.izipayCardId])).toEqual([['issue', 'review', 'card_2']]);
    expect(await t.db.select().from(cards)).toHaveLength(0);
    expect(alerts.filter((a) => a.includes('card_pay:funded_from_balance'))).toHaveLength(1);
  });
});

describe('issue fee step 6: card.create opens an invoice the account pays itself', () => {
  test('issue creates the invoice and the settlement key never sends', async () => {
    const acct = await account();
    liveIssue();
    const v = await pending(createCard(acct));
    expect(v.issueFee).toBe('10000000');
    expect(v.invoiceExpiresAt).toBe(new Date(clock + 20 * 60_000).toISOString());
    expect(issues()).toHaveLength(1);
    const rows = await t.db.select().from(cardPayments);
    expect(rows.map((r) => [r.id, r.kind, r.status, r.paymentId, r.izipayCardId, r.emailSlot])).toEqual([
      [v.paymentId, 'issue', 'invoiced', 'pay_1', 'card_1', 1],
    ]);
    expect(rows[0]?.payAddress).toBe(BSC_ADDR);
    expect(await t.db.select().from(cards)).toHaveLength(0);
    // a second create while the invoice is open answers the same payment, no new izipay card
    const again = await pending(createCard(acct));
    expect(again.paymentId).toBe(v.paymentId);
    expect(issues().length).toBeLessThanOrEqual(2);
    expect(new Set(keys).size).toBe(1);
    expect(settlementCalls).toEqual([]);
  });

  test('issue refuses before izipay when the account holds less than the fee plus the Relay cap', async () => {
    const acct = await account();
    liveIssue();
    usdc.set(lastAddress, 11_999_999n); // issue fee 10 + Relay issue cap 2
    const e = await refused(createCard(acct));
    expect(e.message).toBe('You need 12 USDC in your account to pay for the card.');
    expect(issues()).toHaveLength(0);
    expect(await t.db.select().from(cardPayments)).toHaveLength(0);
    usdc.set(lastAddress, 12_000_000n);
    await pending(createCard(acct));
    expect(issues()).toHaveLength(1);
  });

  test('one open issue payment per account', async () => {
    const acct = await account();
    liveIssue();
    const v = await pending(createCard(acct));
    for (const status of ['deposited', 'processing'] as const) {
      await t.db.update(cardPayments).set({ status }).where(eq(cardPayments.id, v.paymentId));
      const again = await pending(createCard(acct));
      expect(again.paymentId).toBe(v.paymentId);
    }
    await t.db.update(cardPayments).set({ status: 'review' }).where(eq(cardPayments.id, v.paymentId));
    const e = await refused(createCard(acct));
    expect(e.message).toContain('We are checking the outcome of this payment.');
    expect(new Set(keys).size).toBe(1);
    expect(await t.db.select().from(cardPayments)).toHaveLength(1);
    // the database itself refuses a second open issue row for the account
    const [row] = await t.db.select().from(cardPayments);
    const second = await t.db
      .insert(cardPayments)
      .values({ ...(row as typeof cardPayments.$inferInsert), id: undefined, paymentId: 'pay_other' })
      .then(
        () => 'inserted',
        () => 'refused',
      );
    expect(second).toBe('refused');
  });

  test('unpaid issue invoices above the cap pause new cards with one alert', async () => {
    liveIssue();
    Object.assign(cardSettings, { maxUnpaidInvoices: 2 });
    await pending(createCard(await account()));
    await pending(createCard(await account()));
    const before = issues().length;
    for (let i = 0; i < 2; i++) {
      const e = await refused(createCard(await account()));
      expect(e.message).toBe('New cards are paused. Please try again later.');
    }
    expect(issues()).toHaveLength(before);
    expect(alerts.filter((a) => a.includes('card_pay:unpaid_cap'))).toHaveLength(1);
    // the daily count: rows opened today, paid or not
    await t.db.update(cardPayments).set({ status: 'done' });
    Object.assign(cardSettings, { maxUnpaidInvoices: 10, issueDailyMax: 2 });
    expect((await refused(createCard(await account()))).message).toBe(
      'New cards are paused. Please try again later.',
    );
    expect(issues()).toHaveLength(before);
    clock += 24 * 3600_000;
    await pending(createCard(await account()));
  });

  test('an invoice above the shown fee is refused before any build', async () => {
    const acct = await account();
    liveIssue(() => ({ pay_amount: '10.000001' }));
    const e = await refused(createCard(acct));
    expect(e.status).toBe(503);
    expect(await t.db.select().from(cardPayments)).toHaveLength(0);
    expect(await t.db.select().from(cards)).toHaveLength(0);
    expect(alerts.filter((a) => a.includes('card_pay:invoice_refused'))).toHaveLength(1);
  });

  test('an invoice with no expiry is never built', async () => {
    const acct = await account();
    liveIssue(() => ({ expires_at: undefined }));
    expect((await refused(createCard(acct))).status).toBe(503);
    expect(await t.db.select().from(cardPayments)).toHaveLength(0);
    expect(await t.db.select().from(cards)).toHaveLength(0);
  });

  test('a refunded or expired payment row frees the attempt; a review row never does', async () => {
    const acct = await account();
    liveIssue();
    for (const [i, status] of (['expired', 'refunded'] as const).entries()) {
      const v = await pending(createCard(acct));
      expect(new Set(keys).size).toBe(i + 1);
      await t.db.update(cardPayments).set({ status }).where(eq(cardPayments.id, v.paymentId));
    }
    const v = await pending(createCard(acct));
    expect(new Set(keys).size).toBe(3);
    await t.db.update(cardPayments).set({ status: 'review' }).where(eq(cardPayments.id, v.paymentId));
    await refused(createCard(acct));
    expect(new Set(keys).size).toBe(3);
    expect(settlementCalls).toEqual([]);
  });

  test('the Apple Pay fallback keeps one key and one email slot', async () => {
    Object.assign(cardSettings, {
      cardTypes: ['mastercard_online', 'mastercard_applepay'],
      cardholderEmails: [
        { slot: 1, email: EMAIL, active: true },
        { slot: 2, email: 'cards2@team.test', active: true },
      ],
    });
    const acct = await account();
    const refs: string[] = [];
    izAnswer = (s) => {
      if (!s.path.endsWith('/cards/issue')) return ok({}, 200);
      refs.push(String(s.body?.client_card_ref));
      if (s.body?.card_type === 'mastercard_applepay')
        return {
          status: 403,
          body: { success: false, error: { code: 'CARD_TYPE_UNAVAILABLE', message: 'no' } },
        };
      return ok({ card_id: 'card_ap', issue_status: 'pending_payment', payment: invoice() });
    };
    const v = await pending(createCard(acct, { ipCountry: null }, 'mastercard_applepay'));
    await pending(createCard(acct, { ipCountry: null }, 'mastercard_applepay'));
    // one izipay call per type; the replay returns the open payment without calling izipay
    expect(refs).toHaveLength(2);
    expect(refs[0]).not.toBe(refs[1]);
    const emails = sent.filter((s) => s.path.endsWith('/cards/issue')).map((s) => s.body?.cardholder_email);
    expect(new Set(emails).size).toBe(1);
    const rows = await t.db.select().from(cardPayments);
    expect(rows.map((r) => [r.id, r.emailSlot])).toEqual([[v.paymentId, 1]]);
    expect(settlementCalls).toEqual([]);
  });
});
