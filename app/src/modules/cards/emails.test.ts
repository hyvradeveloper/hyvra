import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { setupTestDb, type TestDb } from '../../../test/db-setup';
import { call, data, signIn, testApp } from '../../api/testing';
import { cardEmails, cards, kv } from '../../db/schema';
import { alertSettings } from '../../lib/alerts';
import { closeRedis } from '../../lib/redis';
import { type CardAdapter, mockAdapter, mockCode, setAdapter } from './adapter';
import { cardPoolBootCheck, emailHash } from './emails';
import { ProviderError } from './provider';
import { issueAttemptKey } from './service';
import { cardSettings } from './settings';
import { clearCardKeys, resetCardSettings } from './testkit';

// Issue fee step 3 (design section 8): the team cardholder email pool. Every email below is a FAKE test value.

let t: TestDb;
const app = testApp();
const savedAlerts = { ...alertSettings };
let alerts: string[] = [];
/** Email each izipay issue call was sent with, in call order. */
let sentEmails: (string | undefined)[] = [];
let delayMs = 0;

const recording: CardAdapter = {
  ...mockAdapter,
  async createCard(accountId, key, cardType, email) {
    sentEmails.push(email);
    if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
    return mockAdapter.createCard(accountId, key, cardType, email);
  },
};

const pool = (...emails: string[]) =>
  emails.map((e, i) => ({ slot: i + 1, email: e.replace(/^-/, ''), active: !e.startsWith('-') }));

beforeAll(async () => {
  t = await setupTestDb();
});
beforeEach(async () => {
  await t.reset();
  await clearCardKeys();
  resetCardSettings();
  Object.assign(cardSettings, { cardholderEmails: pool('one@team.test', 'two@team.test'), cardsPerEmail: 0 });
  sentEmails = [];
  delayMs = 0;
  alerts = [];
  Object.assign(alertSettings, {
    url: 'https://alerts.test/hook',
    repeatSec: 1,
    fetch: async (_u: string, init: RequestInit) => {
      alerts.push(JSON.parse(String(init.body)).text ?? String(init.body));
      return new Response('ok');
    },
  });
  setAdapter(recording);
});
afterAll(async () => {
  Object.assign(alertSettings, savedAlerts);
  setAdapter(undefined);
  await t.close();
  await closeRedis();
});

const create = (cookie: string) => call(app, 'card.create', undefined, { cookie });
const slots = async () => (await t.db.select().from(cardEmails)).map((r) => r.slot).sort();

describe('card email pool', () => {
  test('assigns the least used email under concurrency', async () => {
    delayMs = 30;
    const users = await Promise.all([0, 1, 2, 3].map(() => signIn(t.db)));
    const res = await Promise.all(users.map((u) => create(u.cookie)));
    expect(res.map((r) => r.status)).toEqual([200, 200, 200, 200]);
    expect(await slots()).toEqual([1, 1, 2, 2]);
    expect(sentEmails.filter((e) => e === 'one@team.test')).toHaveLength(2);
    expect(sentEmails.filter((e) => e === 'two@team.test')).toHaveLength(2);
    // the stored hash is of the lower-case email, never the email itself
    const [row] = await t.db.select().from(cardEmails).where(eq(cardEmails.slot, 1));
    expect(row?.emailHash).toBe(emailHash('ONE@team.test'));
  });

  test('a replay keeps the recorded email', async () => {
    const u = await signIn(t.db);
    // the first izipay answer is lost: the attempt (with its email slot) is already recorded
    let lost = true;
    setAdapter({
      ...recording,
      async createCard(a, k, ty, e) {
        sentEmails.push(e);
        if (lost) {
          lost = false;
          throw new ProviderError('unknown', 'unavailable');
        }
        return mockAdapter.createCard(a, k, ty, e);
      },
    });
    expect((await create(u.cookie)).status).not.toBe(200);
    // another card takes slot 2 meanwhile; the replay still sends slot 1's email
    const other = await signIn(t.db);
    expect((await create(other.cookie)).status).toBe(200);
    expect((await create(u.cookie)).status).toBe(200);
    expect(sentEmails).toEqual(['one@team.test', 'two@team.test', 'one@team.test']);
    expect(await slots()).toEqual([1, 2]);
  });

  test('a retired email gets no new cards', async () => {
    cardSettings.cardholderEmails = pool('-one@team.test', 'two@team.test');
    for (let i = 0; i < 3; i++) expect((await create((await signIn(t.db)).cookie)).status).toBe(200);
    expect(sentEmails).toEqual(['two@team.test', 'two@team.test', 'two@team.test']);
    expect(await slots()).toEqual([2, 2, 2]);
  });

  test('every email full pauses new cards with an alert', async () => {
    cardSettings.cardsPerEmail = 1;
    expect((await create((await signIn(t.db)).cookie)).status).toBe(200);
    expect((await create((await signIn(t.db)).cookie)).status).toBe(200);
    const third = await create((await signIn(t.db)).cookie);
    expect(third.status).toBe(503);
    expect(JSON.stringify(third.body)).toContain('New cards are paused.');
    expect(sentEmails).toHaveLength(2);
    expect(alerts.some((a) => a.includes('card_email:full'))).toBe(true);
  });

  test('an attempt that holds an izipay card but no row yet keeps its email slot', async () => {
    cardSettings.cardholderEmails = pool('one@team.test');
    cardSettings.cardsPerEmail = 1;
    // A's create got a card from izipay and recorded it, then stopped before its card or payment row was written
    const a = await signIn(t.db);
    const attempt = (accountId: string, providerCardId: string) => ({
      key: issueAttemptKey(accountId),
      value: {
        attempt: 0,
        key: `k-${accountId}`,
        cardType: 'virtual',
        fellBack: false,
        providerCardId,
        paymentId: null,
        expiresAt: null,
        emailSlot: 1,
      },
    });
    await t.db.insert(kv).values(attempt(a.accountId as string, 'izi-A'));
    const b = await create((await signIn(t.db)).cookie);
    expect(b.status).toBe(503);
    expect(JSON.stringify(b.body)).toContain('New cards are paused.');
    expect(sentEmails).toHaveLength(0);
    // once A's card and its email row exist the attempt is not counted twice
    cardSettings.cardsPerEmail = 2;
    const [card] = await t.db
      .insert(cards)
      .values({
        accountId: a.accountId as string,
        provider: 'mock',
        providerCardId: 'izi-A',
        status: 'issued',
      })
      .returning();
    await t.db
      .insert(cardEmails)
      .values({ cardId: card?.id as string, slot: 1, emailHash: emailHash('one@team.test') });
    expect((await create((await signIn(t.db)).cookie)).status).toBe(200);
    expect((await create((await signIn(t.db)).cookie)).status).toBe(503);
  });

  test('a moved or edited email pauses new cards', async () => {
    expect((await create((await signIn(t.db)).cookie)).status).toBe(200);
    // slot 1 edited in place: the stored hash no longer matches the list
    cardSettings.cardholderEmails = pool('changed@team.test', 'two@team.test');
    const r = await create((await signIn(t.db)).cookie);
    expect(r.status).toBe(503);
    expect(alerts.some((a) => a.includes('card_email:mismatch'))).toBe(true);
    // moved: slot 1's email now sits at slot 2
    cardSettings.cardholderEmails = pool('two@team.test', 'one@team.test');
    expect((await create((await signIn(t.db)).cookie)).status).toBe(503);
    // restored: new cards flow again
    cardSettings.cardholderEmails = pool('one@team.test', 'two@team.test');
    expect((await create((await signIn(t.db)).cookie)).status).toBe(200);
    expect(sentEmails).toHaveLength(2);
  });

  test('codes carry the label and never an email address', async () => {
    const u = await signIn(t.db);
    expect((await create(u.cookie)).status).toBe(200);
    const [row] = await t.db.select().from(cards);
    await mockCode(row?.providerCardId as string, '481516');
    const o = await call(app, 'card.otp', undefined, { cookie: u.cookie });
    expect(o.status).toBe(200);
    const body = data<{ label: { emailNumber: number | null; last4: string | null } }>(o);
    expect(body.label).toEqual({ emailNumber: 1, last4: row?.last4 ?? null });
    expect(JSON.stringify(body)).not.toContain('@');
    const view = await call(app, 'card.get', undefined, { type: 'query', cookie: u.cookie });
    expect(JSON.stringify(view.body)).not.toContain('@');
  });

  test("another account cannot read a card's codes", async () => {
    const owner = await signIn(t.db);
    const other = await signIn(t.db);
    expect((await create(owner.cookie)).status).toBe(200);
    const [row] = await t.db.select().from(cards);
    await mockCode(row?.providerCardId as string, '481516');
    // no card id input exists: the other account only ever reaches its own (absent) card
    const o = await call(app, 'card.otp', { cardId: row?.id }, { cookie: other.cookie });
    expect(o.status).toBe(404);
    expect(JSON.stringify(o.body)).not.toContain('481516');
  });
});

describe('issue fee wiring: the email pool check at API and worker start', () => {
  test('live mode with no active cardholder email refuses to start; mock mode and a live pool start', async () => {
    const saved = { mode: cardSettings.mode, emails: cardSettings.cardholderEmails };
    try {
      cardSettings.mode = 'live';
      cardSettings.cardholderEmails = [];
      await expect(cardPoolBootCheck()).rejects.toThrow('no active cardholder email');
      cardSettings.cardholderEmails = pool('-one@team.test');
      await expect(cardPoolBootCheck()).rejects.toThrow('no active cardholder email');
      cardSettings.cardholderEmails = pool('one@team.test');
      expect(await cardPoolBootCheck()).toBe(true);
      cardSettings.mode = 'mock';
      cardSettings.cardholderEmails = [];
      expect(await cardPoolBootCheck()).toBe(true);
    } finally {
      cardSettings.mode = saved.mode;
      cardSettings.cardholderEmails = saved.emails;
    }
  });
});
