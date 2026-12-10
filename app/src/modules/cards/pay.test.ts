import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import type { Hex } from 'viem';
import { resolveReview } from '../../../scripts/card-pay-resolve';
import { setupTestDb, type TestDb } from '../../../test/db-setup';
import {
  accounts,
  cardEmails,
  cardPayments,
  cardPayOps,
  cards,
  cardTypes,
  programState,
} from '../../db/schema';
import { alertSettings } from '../../lib/alerts';
import { AppError } from '../../lib/errors';
import { closeRedis } from '../../lib/redis';
import { type InvoiceNetwork, type RelayRequestState, relaySettings } from '../relay/client';
import { payDeps, sendDeps } from '../reload/invoicePay';
import { geoSettings } from '../risk/geofence';
import { getProgramState } from '../risk/state';
import { izipayAdapter, setAdapter } from './adapter';
import { buildCardPay, cardPayDeps, INVOICE_EXPIRED, ISSUE_PAY_REVIEW, payPass } from './pay';
import { ISSUE_ACCOUNT_DAY_MESSAGE, issueDeps, type PendingIssue, requestCard } from './service';
import { cardSettings } from './settings';
import {
  clearCardKeys,
  FAKE_DEPOSITORY,
  fakeRelayRefunds,
  invoiceRelayQuote,
  randomAddress,
  resetCardSettings,
} from './testkit';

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
const savedCardPay = { ...cardPayDeps };
type QuoteIn = { user: string; recipient: string; network: InvoiceNetwork; outUnits: bigint };
type Prepared = { accountId: string; calls: { to: Hex; data: Hex; value: bigint }[]; purpose: string };
/** Fake chain and Relay for pay builds. */
const chain = {
  nonce: 0n,
  receipts: new Map<string, { success: boolean; txHash: Hex; actualGasCost: bigint }>(),
  eventSeen: false,
  depositSeen: true,
  /** Relay's refund log (from the depository, the full deposit) came back into the account on Elysium (row 14) */
  refundBack: true,
  /** other USDC transfers into the account after the deposit (an exchange withdrawal, another account) */
  extra: [] as { from: Hex; value: bigint; txHash?: Hex }[],
  /** outgoing tx hashes Relay's status answer names for the request */
  relayTxs: [] as string[],
  prepared: [] as Prepared[],
  quote: (p: QuoteIn) => invoiceRelayQuote({ ...p, amountIn: 10_050_000n }),
  n: 0,
  relay: 'pending' as RelayRequestState,
};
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
  Object.assign(chain, {
    nonce: 0n,
    receipts: new Map(),
    eventSeen: false,
    depositSeen: true,
    refundBack: true,
    extra: [],
    relayTxs: [],
    prepared: [],
    quote: (p: QuoteIn) => invoiceRelayQuote({ ...p, amountIn: 10_050_000n }),
    n: 0,
    relay: 'pending',
  });
  izCard = 'pending';
  Object.assign(cardPayDeps, savedCardPay, {
    now: () => clock,
    quote: async (p: QuoteIn) => {
      chain.n++;
      return {
        ...chain.quote(p),
        steps: chain
          .quote(p)
          .steps.map((st) => ({ ...st, requestId: `0x${chain.n.toString(16).padStart(64, '0')}` })),
      };
    },
    prepare: async (accountId: string, calls: Prepared['calls'], opts: { purpose: string }) => {
      chain.prepared.push({ accountId, calls, purpose: opts.purpose });
      const [a] = await t.db.select().from(accounts).where(eq(accounts.id, accountId));
      return {
        id: `prep-${chain.prepared.length}`,
        userOp: { sender: a?.address, nonce: chain.nonce, callData: '0x' },
        hash: `0x${chain.prepared.length.toString(16).padStart(64, 'e')}` as Hex,
        challenge: 'challenge',
        sponsored: true,
      };
    },
    receipt: async (h: Hex) => chain.receipts.get(h) ?? null,
    relayStatus: async () => chain.relay,
    nonceAt: async () => ({ nonce: chain.nonce, block: 100n }),
    opEventSeen: async () => chain.eventSeen,
    depositSeen: async () => chain.depositSeen,
    inboundUsdc: async (tx: Hex, to: Hex) => {
      const r = await fakeRelayRefunds(t.db, () => chain.extra)(tx, to);
      // the fake gives Relay's own refund logs index 0 and the extra transfers index 1
      return { ...r, transfers: r.transfers.filter((x) => chain.refundBack || x.logIndex !== 0) };
    },
    relayTxHashes: async () => chain.relayTxs,
  });
});
afterAll(async () => {
  Object.assign(alertSettings, savedAlerts);
  Object.assign(payDeps, savedPay);
  Object.assign(sendDeps, savedSend);
  Object.assign(issueDeps, savedIssue);
  Object.assign(cardPayDeps, savedCardPay);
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
let izCard: 'pending' | 'issued' | 'failed' = 'pending';
/** izipay live answers: each new idempotency key opens a pending card with its own BSC invoice. */
const keys: string[] = [];
const liveIssue = (inv: (n: number) => Record<string, unknown> = () => ({})) => {
  keys.length = 0;
  izAnswer = (s) => {
    if (!s.path.endsWith('/cards/issue')) {
      const id = s.path.split('/').pop();
      if (izCard === 'issued')
        return ok({ card_id: id, issue_status: 'issued', card: { last4: '4821' } }, 200);
      return ok({ card_id: id, issue_status: izCard === 'failed' ? 'failed' : 'paid_pending_issue' }, 200);
    }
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

  test('one open issue payment per account; a paid one answers processing, not pending_payment', async () => {
    const acct = await account();
    liveIssue();
    const v = await pending(createCard(acct));
    for (const status of ['deposited', 'processing'] as const) {
      await t.db.update(cardPayments).set({ status }).where(eq(cardPayments.id, v.paymentId));
      // a paid row answers processing (after a reload the site follows it; it never asks to pay again)
      const again = (await createCard(acct)) as PendingIssue;
      expect(again.status).toBe('processing');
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

  test('one account opens at most CARD_ISSUE_ACCOUNT_DAILY_MAX issue attempts a day, expired ones included', async () => {
    liveIssue();
    Object.assign(cardSettings, { issueAccountDailyMax: 2 });
    const acct = await account();
    for (let i = 0; i < 2; i++) {
      await pending(createCard(acct));
      // the invoice expires unpaid: the attempt is dead and the next create opens a fresh one
      await t.db.update(cardPayments).set({ status: 'expired' });
    }
    const before = issues().length;
    const e = await refused(createCard(acct));
    expect(e.code).toBe('RATE_LIMITED');
    expect(e.message).toBe(ISSUE_ACCOUNT_DAY_MESSAGE);
    expect(issues()).toHaveLength(before);
    // other accounts are not held by this one
    await pending(createCard(await account()));
    clock += 24 * 3600_000;
    await pending(createCard(acct));
  });

  test('creates from many accounts at once never pass the unpaid or daily caps', async () => {
    liveIssue();
    Object.assign(cardSettings, { maxUnpaidInvoices: 2, issueDailyMax: 3 });
    const accts = await Promise.all([1, 2, 3, 4, 5].map(() => account()));
    const all = await Promise.allSettled(accts.map((a) => createCard(a)));
    const ok = all.filter((r) => r.status === 'fulfilled');
    // never above the cap (a create racing another's row write may count it twice and refuse: safe side)
    expect(ok.length).toBeGreaterThanOrEqual(1);
    expect(ok.length).toBeLessThanOrEqual(2);
    expect(issues()).toHaveLength(ok.length);
    for (const r of all)
      if (r.status === 'rejected')
        expect((r.reason as AppError).message).toBe('New cards are paused. Please try again later.');
    // a refused create releases its slot: once the invoices are paid, new cards open again up to the daily cap
    await t.db.update(cardPayments).set({ status: 'deposited' });
    Object.assign(cardSettings, { issueDailyMax: ok.length + 1 });
    const last = await pending(createCard(await account()));
    await t.db.update(cardPayments).set({ status: 'deposited' }).where(eq(cardPayments.id, last.paymentId));
    expect((await refused(createCard(await account()))).message).toBe(
      'New cards are paused. Please try again later.',
    );
  });

  test('sybil fill: N accounts each opening one unpaid invoice never pause cards for a real user', async () => {
    liveIssue();
    // the launch defaults: unpaid invoices have their own, larger ceiling; only paid issues fill the daily cap
    expect(cardSettings.maxUnpaidInvoices).toBe(25);
    expect(cardSettings.issueDailyMax).toBe(10);
    const sybils = await Promise.all(Array.from({ length: cardSettings.issueDailyMax }, () => account()));
    for (const a of sybils) await pending(createCard(a));
    // a real user still gets a card invoice, and no ops alert fired
    await pending(createCard(await account()));
    expect(alerts.filter((a) => a.includes('card_pay:unpaid_cap'))).toHaveLength(0);
    // 5 accounts calling twice each (expire and recreate) do not pause it either
    await t.db.update(cardPayments).set({ status: 'expired' });
    const five = await Promise.all([1, 2, 3, 4, 5].map(() => account()));
    for (let i = 0; i < 2; i++) {
      for (const a of five) await pending(createCard(a));
      await t.db.update(cardPayments).set({ status: 'expired' });
    }
    await pending(createCard(await account()));
    expect(alerts.filter((a) => a.includes('card_pay:unpaid_cap'))).toHaveLength(0);
  });

  test('an unpaid invoice leaves the unpaid ceiling when it expires, before any job marks it', async () => {
    liveIssue();
    Object.assign(cardSettings, { maxUnpaidInvoices: 2 });
    await pending(createCard(await account()));
    await pending(createCard(await account()));
    const late = await account();
    expect((await refused(createCard(late))).message).toBe('New cards are paused. Please try again later.');
    clock += 20 * 60_000 + 1_000; // both invoices (20 min) expired, still 'invoiced' on the row
    await pending(createCard(late));
  });

  test('only paid issues count toward the daily cap, at create and at build', async () => {
    liveIssue();
    Object.assign(cardSettings, { issueDailyMax: 2 });
    const accts = await Promise.all([1, 2, 3].map(() => account()));
    const opened: PendingIssue[] = [];
    for (const a of accts) opened.push(await pending(createCard(a)));
    for (const v of opened.slice(0, 2))
      await t.db.update(cardPayments).set({ status: 'deposited' }).where(eq(cardPayments.id, v.paymentId));
    // two paid today: a new create and the third account's build are both refused
    expect((await refused(createCard(await account()))).message).toBe(
      'New cards are paused. Please try again later.',
    );
    const third = opened[2] as PendingIssue;
    expect((await refused(buildCardPay(accts[2] as string, third.paymentId))).message).toBe(
      'New cards are paused. Please try again later.',
    );
    expect(chain.prepared).toHaveLength(0);
    Object.assign(cardSettings, { issueDailyMax: 3 });
    await buildCardPay(accts[2] as string, third.paymentId);
    expect(chain.prepared).toHaveLength(1);
  });

  test('the account must still hold the fee plus the Relay cap at build, not only at create', async () => {
    liveIssue();
    const acct = await account();
    const addr = lastAddress;
    usdc.set(addr, 12_000_000n);
    const v = await pending(createCard(acct));
    // the USDC was passed on to another account after create
    usdc.set(addr, 11_999_999n);
    const e = await refused(buildCardPay(acct, v.paymentId));
    expect(e.message).toBe('You need 12 USDC in your account to pay for the card.');
    expect(chain.prepared).toHaveLength(0);
    usdc.set(addr, 12_000_000n);
    await buildCardPay(acct, v.paymentId);
    expect(chain.prepared).toHaveLength(1);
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
    // three attempts in one day: above the per-account default of 2
    Object.assign(cardSettings, { issueAccountDailyMax: 3 });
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

describe('issue fee step 7: card.payBuild builds the one operation the account signs', () => {
  beforeEach(() => liveIssue());
  const opened = async () => {
    const acct = await account();
    const v = await pending(createCard(acct));
    return { acct, address: lastAddress, paymentId: v.paymentId };
  };
  const buildRefused = (p: Promise<unknown>) => refused(p);
  const ops = () => t.db.select().from(cardPayOps);

  test('build refuses another account or a payment not waiting on the user', async () => {
    const { paymentId } = await opened();
    const other = await account();
    expect((await buildRefused(buildCardPay(other, paymentId))).status).toBe(404);
    const { acct: own, paymentId: mine } = await opened();
    await t.db.update(cardPayments).set({ status: 'deposited' }).where(eq(cardPayments.id, mine));
    expect((await buildRefused(buildCardPay(own, mine))).status).toBe(409);
    expect(chain.prepared).toHaveLength(0);
  });

  test('build refuses with under 10 minutes left on the invoice', async () => {
    const { acct, paymentId } = await opened();
    clock += 10 * 60_000 + 1_000; // the invoice has 20 min
    const e = await buildRefused(buildCardPay(acct, paymentId));
    expect(e.message).toBe(INVOICE_EXPIRED);
    expect(chain.prepared).toHaveLength(0);
    clock -= 2_000;
    await buildCardPay(acct, paymentId);
    expect(chain.prepared).toHaveLength(1);
  });

  test('build refuses a quote to another recipient, above the cap, or with a second deposit', async () => {
    const { acct, paymentId } = await opened();
    const bad: Array<(p: QuoteIn) => ReturnType<typeof invoiceRelayQuote>> = [
      (p) =>
        invoiceRelayQuote({
          ...p,
          recipient: '0x9999999999999999999999999999999999999999',
          amountIn: 10_050_000n,
        }),
      (p) => invoiceRelayQuote({ ...p, amountIn: 12_000_001n }), // invoice 10 + Relay issue cap 2
      (p) => invoiceRelayQuote({ ...p, amountIn: 10_050_000n, secondDeposit: true }),
      (p) => invoiceRelayQuote({ ...p, amountIn: 10_050_000n, depositor: randomAddress() }),
    ];
    for (const q of bad) {
      chain.quote = q;
      expect((await buildRefused(buildCardPay(acct, paymentId))).status).toBe(503);
    }
    expect(chain.prepared).toHaveLength(0);
    expect(await ops()).toHaveLength(0);
  });

  test('build puts approve and deposit in one card_pay operation from the account', async () => {
    const { acct, address, paymentId } = await opened();
    const b = await buildCardPay(acct, paymentId);
    expect(chain.prepared).toHaveLength(1);
    const [p] = chain.prepared;
    expect(p?.purpose).toBe('card_pay');
    expect(p?.accountId).toBe(acct);
    expect(p?.calls.map((c) => c.to.toLowerCase())).toEqual([relaySettings.usdc, FAKE_DEPOSITORY]);
    expect(p?.calls[1]?.data.toLowerCase()).toContain(address.slice(2));
    expect(p?.calls.every((c) => c.value === 0n)).toBe(true);
    // the lines are the built operation's own numbers
    expect(b.lines).toEqual({ issueFee: '10000000', relayFee: '50000', total: '10050000' });
    expect(b.sponsored).toBe(true);
    expect(settlementCalls).toEqual([]);
  });

  test('the built operation is recorded before the answer is returned', async () => {
    const { acct, paymentId } = await opened();
    const b = await buildCardPay(acct, paymentId);
    const [op] = await ops();
    expect([op?.paymentId, op?.userOpHash.toLowerCase(), op?.nonce, op?.amountIn, op?.result]).toEqual([
      paymentId,
      b.hash.toLowerCase(),
      '0',
      '10050000',
      null,
    ]);
    // a build whose record cannot be written never answers (same hash as the recorded one)
    const realPrepare = cardPayDeps.prepare;
    cardPayDeps.prepare = (async (...a: Parameters<typeof realPrepare>) => ({
      ...(await realPrepare(...a)),
      hash: b.hash,
    })) as typeof realPrepare;
    await expect(buildCardPay(acct, paymentId)).rejects.toThrow();
    expect(await ops()).toHaveLength(1);
  });

  test('kill switch is re-checked at build', async () => {
    const { acct, paymentId } = await opened();
    cardSettings.liveWrites = false;
    await buildRefused(buildCardPay(acct, paymentId));
    cardSettings.liveWrites = true;
    await t.db.update(accounts).set({ frozen: true }).where(eq(accounts.id, acct));
    expect((await buildRefused(buildCardPay(acct, paymentId))).status).toBe(403);
    await t.db.update(accounts).set({ frozen: false }).where(eq(accounts.id, acct));
    await getProgramState();
    await t.db.update(programState).set({ ordersPaused: true });
    expect((await buildRefused(buildCardPay(acct, paymentId))).message).toBe(
      'New cards are paused. Please try again later.',
    );
    expect(chain.prepared).toHaveLength(0);
  });

  test('a rebuild shares the nonce so at most one lands', async () => {
    const { acct, paymentId } = await opened();
    const a = await buildCardPay(acct, paymentId);
    const b = await buildCardPay(acct, paymentId); // passkey cancelled, built again: nonce has not moved
    expect(a.hash).not.toBe(b.hash);
    const rows = await ops();
    expect(rows.map((r) => r.nonce)).toEqual(['0', '0']);
    // the second one lands: the first can never land (same nonce), and no third build is made
    chain.nonce = 1n;
    chain.receipts.set(b.hash, { success: true, txHash: `0x${'77'.repeat(32)}`, actualGasCost: 0n });
    const e = await buildRefused(buildCardPay(acct, paymentId));
    expect(e.message).toBe('Payment sent. Bridging through Relay.');
    const after = await ops();
    expect(after.map((r) => r.result).sort()).toEqual(['dead', 'landed']);
    const [row] = await t.db.select().from(cardPayments).where(eq(cardPayments.id, paymentId));
    expect(row?.status).toBe('deposited');
    expect(chain.prepared).toHaveLength(2);
  });

  test('no rebuild while an earlier build is unresolved after the nonce moved', async () => {
    const { acct, paymentId } = await opened();
    await buildCardPay(acct, paymentId);
    chain.nonce = 1n; // the account moved past the build's nonce, no receipt yet, but the chain logged the operation
    chain.eventSeen = true;
    expect((await buildRefused(buildCardPay(acct, paymentId))).message).toBe(ISSUE_PAY_REVIEW);
    expect(chain.prepared).toHaveLength(1);
    // no event for the hash up to the nonce read: the build is dead, a new one may be made (at the new nonce)
    chain.eventSeen = false;
    await buildCardPay(acct, paymentId);
    expect((await ops()).map((r) => [r.nonce, r.result])).toEqual([
      ['0', 'dead'],
      ['1', null],
    ]);
  });
});

describe('issue fee step 8: job cards:pay settles builds, Relay and izipay', () => {
  beforeEach(() => liveIssue());
  const TX = `0x${'77'.repeat(32)}` as Hex;
  /** An account with an open invoice and one recorded build. */
  const built = async () => {
    const acct = await account();
    const v = await pending(createCard(acct));
    const b = await buildCardPay(acct, v.paymentId);
    return { acct, paymentId: v.paymentId, hash: b.hash };
  };
  const status = async (id: string) =>
    (await t.db.select().from(cardPayments).where(eq(cardPayments.id, id)))[0]?.status;
  const land = (hash: Hex, success = true) => {
    chain.nonce = 1n;
    chain.receipts.set(hash, { success, txHash: TX, actualGasCost: 0n });
  };

  test('a landed operation is accepted only when the account sent the quoted USDC to the depository', async () => {
    const { paymentId, hash } = await built();
    land(hash);
    chain.depositSeen = false;
    await payPass();
    expect(await status(paymentId)).toBe('invoiced');
    expect((await t.db.select().from(cardPayOps))[0]?.result).toBeNull();
    expect(alerts.some((a) => a.includes('card_pay:review'))).toBe(true);
    chain.depositSeen = true;
    await payPass();
    expect(await status(paymentId)).toBe('deposited');
    expect((await t.db.select().from(cardPayOps))[0]?.result).toBe('landed');
  });

  test('a reverted operation leaves the payment invoiced', async () => {
    const { acct, paymentId, hash } = await built();
    land(hash, false);
    await payPass();
    expect(await status(paymentId)).toBe('invoiced');
    expect((await t.db.select().from(cardPayOps))[0]?.result).toBe('reverted');
    await buildCardPay(acct, paymentId); // nothing moved: the user can build again
    expect(chain.prepared).toHaveLength(2);
  });

  test('relay success is processing until izipay confirms', async () => {
    const { paymentId, hash } = await built();
    land(hash);
    chain.relay = 'success';
    await payPass();
    expect(await status(paymentId)).toBe('processing');
    expect(await t.db.select().from(cards)).toHaveLength(0);
    await payPass();
    expect(await status(paymentId)).toBe('processing');
  });

  test('relay refund marks refunded and the next create opens a fresh attempt', async () => {
    const { acct, paymentId, hash } = await built();
    land(hash);
    chain.relay = 'refund';
    await payPass();
    expect(await status(paymentId)).toBe('refunded');
    const v = await pending(createCard(acct));
    expect(v.paymentId).not.toBe(paymentId);
    expect(new Set(keys).size).toBe(2);
  });

  test('relay refund that never comes back to the account goes to review with relay_refund (failure mode 14)', async () => {
    const { paymentId, hash } = await built();
    land(hash);
    chain.relay = 'refund';
    // the refund went to izipay's pay address on the destination chain: no USDC came back on Elysium
    chain.refundBack = false;
    await payPass();
    expect(await status(paymentId)).toBe('deposited');
    clock += 1801_000;
    await payPass();
    await payPass();
    expect(await status(paymentId)).toBe('review');
    const hits = alerts.filter((a) => a.includes('card_pay:relay_refund'));
    expect(hits).toHaveLength(1);
    expect(hits[0]?.startsWith('[hyvra critical]')).toBe(true);
  });

  test('refundSeen: an unrelated inbound transfer (an exchange withdrawal) never marks a Relay refund', async () => {
    const { paymentId, hash } = await built();
    land(hash);
    chain.relay = 'refund';
    // Relay refunded to izipay's pay address; meanwhile the user funds the account with 50 USDC from elsewhere
    chain.refundBack = false;
    chain.extra = [{ from: randomAddress(), value: 50_000_000n }];
    await payPass();
    expect(await status(paymentId)).toBe('deposited');
    clock += 1801_000;
    await payPass();
    expect(await status(paymentId)).toBe('review');
    expect(alerts.filter((a) => a.includes('card_pay:relay_refund'))).toHaveLength(1);
  });

  test('refundSeen: only the deposited amount (less at most the quoted Relay fee) from Relay counts', async () => {
    const { paymentId, hash } = await built(); // deposited 10.05, invoice 10
    land(hash);
    chain.relay = 'refund';
    chain.refundBack = false;
    const solver = randomAddress();
    const solverTx = `0x${'5a'.repeat(32)}` as Hex;
    chain.extra = [
      { from: FAKE_DEPOSITORY as Hex, value: 9_999_999n }, // below the invoice: more than Relay's fee kept
      { from: FAKE_DEPOSITORY as Hex, value: 10_050_001n }, // more than this row deposited
      { from: solver, value: 10_050_000n }, // a solver-looking sender in a tx Relay never named
    ];
    await payPass();
    expect(await status(paymentId)).toBe('deposited');
    // the same solver transfer, in a tx Relay's status answer names for this request, with Relay's fee kept
    chain.extra = [{ from: solver, value: 10_000_000n, txHash: solverTx }];
    chain.relayTxs = [solverTx];
    await payPass();
    expect(await status(paymentId)).toBe('refunded');
    const [row] = await t.db.select().from(cardPayments).where(eq(cardPayments.id, paymentId));
    expect([row?.refundTxHash, row?.refundLogIndex]).toEqual([solverTx, 1]);
  });

  test('refundSeen: one refund log never settles two rows', async () => {
    const { acct, paymentId, hash } = await built();
    land(hash);
    chain.relay = 'refund';
    chain.refundBack = false;
    const refundTx = `0x${'6b'.repeat(32)}` as Hex;
    chain.extra = [{ from: FAKE_DEPOSITORY as Hex, value: 10_050_000n, txHash: refundTx }];
    await payPass();
    expect(await status(paymentId)).toBe('refunded');
    // a fresh attempt, refunded too, sees only the same log: it is already taken
    const v = await pending(createCard(acct));
    const b = await buildCardPay(acct, v.paymentId);
    chain.nonce = 2n;
    chain.receipts.set(b.hash, { success: true, txHash: `0x${'78'.repeat(32)}`, actualGasCost: 0n });
    await payPass();
    await payPass();
    expect(await status(v.paymentId)).toBe('deposited');
    // and the database itself refuses a second row holding the same log
    const taken = await t.db
      .update(cardPayments)
      .set({ refundTxHash: refundTx, refundLogIndex: 1 })
      .where(eq(cardPayments.id, v.paymentId))
      .then(
        () => 'written',
        () => 'refused',
      );
    expect(taken).toBe('refused');
  });

  test('relay failure goes to review with a critical alert', async () => {
    const { paymentId, hash } = await built();
    land(hash);
    chain.relay = 'failure';
    await payPass();
    await payPass();
    expect(await status(paymentId)).toBe('review');
    const hits = alerts.filter((a) => a.includes('card_pay:relay_failure'));
    expect(hits).toHaveLength(1);
    expect(hits[0]?.startsWith('[hyvra critical]')).toBe(true);
  });

  test('izipay issued writes the card, type and email rows once and binds', async () => {
    const { acct, paymentId, hash } = await built();
    land(hash);
    chain.relay = 'success';
    izCard = 'issued';
    await payPass();
    await payPass();
    expect(await status(paymentId)).toBe('done');
    const rows = await t.db.select().from(cards);
    expect(rows.map((c) => [c.accountId, c.providerCardId, c.last4])).toEqual([[acct, 'card_1', '4821']]);
    expect(await t.db.select().from(cardTypes)).toHaveLength(1);
    expect((await t.db.select().from(cardEmails)).map((e) => e.slot)).toEqual([1]);
    const [row] = await t.db.select().from(cardPayments).where(eq(cardPayments.id, paymentId));
    expect(row?.cardId).toBe(rows[0]?.id);
    expect(settlementCalls).toEqual([]);
  });

  test('a paid issue whose izipay card is not the account card goes to review once, not processing forever', async () => {
    const { acct, paymentId, hash } = await built();
    land(hash);
    chain.relay = 'success';
    await payPass();
    expect(await status(paymentId)).toBe('processing');
    // an earlier attempt finished first with its own card (owner moved it back, izipay delivered late)
    await t.db
      .insert(cards)
      .values({ accountId: acct, provider: 'izipay', providerCardId: 'card_other', status: 'issued' });
    izCard = 'issued';
    await payPass();
    await payPass();
    await payPass();
    expect(await status(paymentId)).toBe('review');
    const [row] = await t.db.select().from(cardPayments).where(eq(cardPayments.id, paymentId));
    expect(row?.error).toBe('issued card does not match the account card');
    const hits = alerts.filter((a) => a.includes('card_pay:review'));
    expect(hits).toHaveLength(1);
    expect(hits[0]).toContain('issued card does not match the account card');
  });

  test('paid past the grace time goes to review with one alert', async () => {
    const { paymentId, hash } = await built();
    land(hash);
    chain.relay = 'pending';
    await payPass();
    expect(await status(paymentId)).toBe('deposited');
    clock += 1801_000;
    await payPass();
    await payPass();
    expect(await status(paymentId)).toBe('review');
    expect(alerts.filter((a) => a.includes('card_pay:review'))).toHaveLength(1);
  });

  test('an expired unpaid invoice frees the account', async () => {
    const acct = await account();
    const v = await pending(createCard(acct));
    clock += 21 * 60_000;
    await payPass();
    expect(await status(v.paymentId)).toBe('expired');
    const w = await pending(createCard(acct));
    expect(w.paymentId).not.toBe(v.paymentId);
  });

  test('a review row is closed only by the owner script', async () => {
    const { paymentId, hash } = await built();
    land(hash);
    chain.relay = 'failure';
    await payPass();
    expect(await status(paymentId)).toBe('review');
    clock += 3 * 3600_000;
    await payPass(); // the job never moves a review row
    expect(await status(paymentId)).toBe('review');
    await expect(resolveReview(paymentId, 'done', 'x')).rejects.toThrow();
    await expect(resolveReview(paymentId, 'refunded', '')).rejects.toThrow();
    expect(await resolveReview(paymentId, 'refunded', 'paid back by the team')).toEqual({
      id: paymentId,
      status: 'refunded',
    });
    expect(await status(paymentId)).toBe('refunded');
    // only a review row moves
    await expect(resolveReview(paymentId, 'processing', 'again')).rejects.toThrow('no payment row in review');
  });

  test('one bad row never stops the pass', async () => {
    const a = await built();
    const b = await built();
    land(a.hash);
    chain.receipts.set(b.hash, { success: true, txHash: TX, actualGasCost: 0n });
    let first = true;
    cardPayDeps.depositSeen = async () => {
      if (first) {
        first = false;
        throw new Error('rpc down');
      }
      return true;
    };
    const r = await payPass();
    expect(r.failed).toBe(1);
    expect([await status(a.paymentId), await status(b.paymentId)].sort()).toEqual(['deposited', 'invoiced']);
  });
});
