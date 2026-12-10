import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { setupTestDb, type TestDb } from '../../../test/db-setup';
import { accounts, cardPayments, cards } from '../../db/schema';
import { alertSettings } from '../../lib/alerts';
import { AppError } from '../../lib/errors';
import { closeRedis } from '../../lib/redis';
import { payDeps } from '../reload/invoicePay';
import { geoSettings } from '../risk/geofence';
import { izipayAdapter, setAdapter } from './adapter';
import { createCard } from './service';
import { cardSettings } from './settings';
import { clearCardKeys, FAKE_SETTLEMENT, randomAddress, resetCardSettings } from './testkit';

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
  Object.assign(payDeps, savedPay, {
    now: () => clock,
    payerAddress: () => FAKE_SETTLEMENT,
    settlement: async () => FAKE_SETTLEMENT,
    usdcBalance: async () => 1_000_000_000n,
  });
  Object.assign(geoSettings, { cardFailClosed: false });
});
afterAll(async () => {
  Object.assign(alertSettings, savedAlerts);
  Object.assign(payDeps, savedPay);
  Object.assign(geoSettings, savedGeo);
  setAdapter(undefined);
  resetCardSettings();
  await t.close();
  await closeRedis();
});

async function account(): Promise<string> {
  const [a] = await t.db
    .insert(accounts)
    .values({ address: randomAddress().toLowerCase() as `0x${string}` })
    .returning({ id: accounts.id });
  return (a as { id: string }).id;
}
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
