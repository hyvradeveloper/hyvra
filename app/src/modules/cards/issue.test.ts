import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { encodeFunctionData, erc20Abi, type Hex, parseAbi } from 'viem';
import { setupTestDb, type TestDb } from '../../../test/db-setup';
import { signIn } from '../../api/testing';
import { cards, kv } from '../../db/schema';
import { alertSettings } from '../../lib/alerts';
import { AppError } from '../../lib/errors';
import { closeRedis, getRedis } from '../../lib/redis';
import {
  INVOICE_DEST,
  type InvoiceNetwork,
  type RelayQuote,
  type RelayRequestState,
  relaySettings,
} from '../relay/client';
import { payDeps, payStateKey, withSettlementLock } from '../reload/invoicePay';
import { geoSettings } from '../risk/geofence';
import { type CardAdapter, mockAdapter, setAdapter } from './adapter';
import type { StoredInvoice } from './domain';
import { ProviderError } from './provider';
import { createCard, createLockSettings, FALLBACK_MESSAGE } from './service';
import { cardSettings, sandboxInProduction } from './settings';
import { clearCardKeys, FAKE_SETTLEMENT, resetCardSettings } from './testkit';

// move2 review 2026-12-10 (cards lane): live card issue guards. izipay, Relay and the chain are fakes: no network, no
// keys, nothing broadcast. Every id, address and key below is a FAKE test value.

const BSC_ADDR = '0x1234567890abcdef1234567890abcdef12345678';
const DEPOSITORY = '0x4cd00e387622c35bddb9b4c962c136462338bc31';
const ORDER_ID = `0x${'ab'.repeat(32)}` as Hex;
const REQUEST_ID = `0x${'cd'.repeat(32)}`;

/** A Relay EXACT_OUTPUT quote in the live shape (same as reload/invoicePay.test.ts). */
function relayQuote(p: {
  network: InvoiceNetwork;
  recipient: string;
  outUnits: bigint;
  amountIn: bigint;
}): RelayQuote {
  const dest = INVOICE_DEST[p.network];
  const usdc = relaySettings.usdc;
  const approve = encodeFunctionData({
    abi: erc20Abi,
    functionName: 'approve',
    args: [DEPOSITORY as Hex, p.amountIn],
  });
  const deposit = encodeFunctionData({
    abi: parseAbi(['function depositErc20(address depositor, address token, uint256 amount, bytes32 id)']),
    functionName: 'depositErc20',
    args: [FAKE_SETTLEMENT, usdc as Hex, p.amountIn, ORDER_ID],
  });
  const item = (to: string, data: string) => ({ data: { to, data, value: '0', chainId: 99901 } });
  return {
    steps: [
      { id: 'approve', kind: 'transaction', requestId: REQUEST_ID, items: [item(usdc, approve)] },
      { id: 'deposit', kind: 'transaction', requestId: REQUEST_ID, items: [item(DEPOSITORY, deposit)] },
    ],
    fees: {},
    details: {
      recipient: p.recipient,
      currencyIn: { amount: p.amountIn.toString() },
      currencyOut: { amount: p.outUnits.toString() },
    },
    protocol: {
      v2: {
        orderId: ORDER_ID,
        hubType: 'onchain',
        orderData: {
          inputs: [
            {
              payment: { chainId: 'elysium', currency: usdc, amount: p.amountIn.toString() },
              refunds: [
                { chainId: 'elysium', recipient: FAKE_SETTLEMENT, currency: usdc },
                { chainId: dest.relayChain, recipient: p.recipient, currency: dest.currency },
              ],
            },
          ],
          output: {
            chainId: dest.relayChain,
            payments: [
              { recipient: p.recipient, currency: dest.currency, minimumAmount: p.outUnits.toString() },
            ],
            calls: [],
          },
        },
        paymentDetails: {
          chainId: 'elysium',
          depository: DEPOSITORY,
          currency: usdc,
          amount: p.amountIn.toString(),
        },
      },
    },
  } as RelayQuote;
}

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
let relayState: RelayRequestState = 'success';
let sends = 0;
const savedPay = { ...payDeps };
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
  relayState = 'success';
  sends = 0;
  alerts = [];
  setAdapter(fakeIzipay);
  Object.assign(payDeps, savedPay, {
    payerAddress: () => FAKE_SETTLEMENT,
    settlement: async () => FAKE_SETTLEMENT,
    usdcBalance: async () => balance,
    quote: async (p: { recipient: string; network: InvoiceNetwork; outUnits: bigint }) =>
      relayQuote({ ...p, amountIn: 10_500_000n }),
    send: async () => {
      sends++;
      return ['0x01', '0x02'] as Hex[];
    },
    status: async () => relayState,
    now: () => clock,
    // the fake clock moves with each poll, so the 45 s pay deadline is reached in test time
    sleep: async (ms: number) => {
      clock += ms;
    },
    pollMs: 1_000,
  });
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
  Object.assign(alertSettings, savedAlerts);
  setAdapter(undefined);
  resetCardSettings();
  await t.close();
  await closeRedis();
});

const account = async () => (await signIn(t.db)).accountId as string;
const refused = async (p: Promise<unknown>) => {
  const e = await p.catch((x) => x);
  expect(e).toBeInstanceOf(AppError);
  return e as AppError;
};
const cardRows = () => t.db.select().from(cards);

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

describe('F5 + F22: the payer is checked first, and a dead issue invoice is retryable', () => {
  test('PAYER_LOW refuses before any supplier call; once funded, the retry issues and pays', async () => {
    const acct = await account();
    balance = 11_999_999n; // under issue fee 10 + Relay issue max fee 2
    expect((await refused(createCard(acct))).status).toBe(503);
    expect(iz.issues).toHaveLength(0);
    balance = 1_000_000_000n;
    const v = await createCard(acct);
    expect(v.status).toBe('pending');
    expect(iz.issues).toHaveLength(1);
    expect(sends).toBe(1);
  });

  test('money re-review (2): a Relay failure after the deposit is not paid again until Relay reports the refund', async () => {
    const acct = await account();
    relayState = 'failure';
    expect((await refused(createCard(acct))).status).toBe(503);
    // still failure (the deposit's USDC may sit at Relay): no fresh card, no second settlement payment
    expect((await refused(createCard(acct))).status).toBe(503);
    expect(new Set(iz.issues.map((i) => i.key)).size).toBe(1);
    expect(sends).toBe(1);
    relayState = 'refund';
    // Relay refunded: the attempt is dead, the retry asks for a fresh card and pays once more
    await createCard(acct).catch(() => {});
    expect(new Set(iz.issues.map((i) => i.key)).size).toBe(2);
    expect(sends).toBe(2);
  });

  for (const terminal of ['refund', 'failure'] as const) {
    test(`a Relay ${terminal} on the issue invoice: the retry asks izipay for a fresh card and invoice`, async () => {
      const acct = await account();
      relayState = terminal;
      expect((await refused(createCard(acct))).status).toBe(503);
      relayState = terminal === 'failure' ? 'refund' : 'success';
      if (terminal === 'failure') {
        // Relay refunds the failed request; the retry's own payment then succeeds
        payDeps.status = async () => {
          const s = relayState;
          relayState = 'success';
          return s;
        };
      }
      const v = await createCard(acct);
      expect(v.status).toBe('pending');
      expect(iz.issues).toHaveLength(2);
      expect(iz.issues[0]?.key).not.toBe(iz.issues[1]?.key);
      expect(sends).toBe(2);
      const [row] = await cardRows();
      expect(row?.providerCardId).toBe('card_fake_2');
    });
  }

  test('a send that failed before any deposit (state failure): the retry gets a fresh invoice', async () => {
    const acct = await account();
    const { PaySendError } = await import('../reload/invoicePay');
    payDeps.send = async () => {
      sends++;
      throw new PaySendError(false);
    };
    expect((await refused(createCard(acct))).status).toBe(503);
    payDeps.send = async () => {
      sends++;
      return ['0x01'] as Hex[];
    };
    await createCard(acct);
    expect(new Set(iz.issues.map((i) => i.key)).size).toBe(2);
    expect((await cardRows())[0]?.providerCardId).toBe('card_fake_2');
  });

  test('an issue invoice that expired unpaid: the retry gets a fresh invoice instead of INVOICE_EXPIRED forever', async () => {
    const acct = await account();
    payDeps.quote = async () => {
      throw new Error('relay down');
    };
    expect((await refused(createCard(acct))).status).toBe(503);
    clock += 30 * 60_000; // past the 20 minute invoice
    payDeps.quote = async (p: { recipient: string; network: InvoiceNetwork; outUnits: bigint }) =>
      relayQuote({ ...p, amountIn: 10_500_000n });
    const v = await createCard(acct);
    expect(v.status).toBe('pending');
    expect(new Set(iz.issues.map((i) => i.key)).size).toBe(2);
    expect(sends).toBe(1);
  });

  test('a still-open invoice is replayed under the same key, never a second card', async () => {
    const acct = await account();
    balance = 1_000_000_000n;
    payDeps.quote = async () => {
      throw new Error('relay down');
    };
    expect((await refused(createCard(acct))).status).toBe(503);
    payDeps.quote = async (p: { recipient: string; network: InvoiceNetwork; outUnits: bigint }) =>
      relayQuote({ ...p, amountIn: 10_500_000n });
    await createCard(acct);
    expect(new Set(iz.issues.map((i) => i.key)).size).toBe(1);
    expect(iz.byKey.size).toBe(1);
  });
});

describe('F6: the issue attempt is recorded before paying and reused whatever type is picked next', () => {
  for (const retryType of [undefined, 'mastercard_applepay'] as const) {
    test(`Apple Pay fell back, payment timed out; a retry picking ${retryType ?? 'the default'} replays that card`, async () => {
      const acct = await account();
      iz.unavailable.add('mastercard_applepay');
      relayState = 'pending'; // Relay has not filled within the 45 s wait
      expect((await refused(createCard(acct, { ipCountry: null }, 'mastercard_applepay'))).status).toBe(503);
      // the attempt is in the database before the user retries: card, key and payment id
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
      // Apple Pay reopens and Relay delivers; the retry must not open (and pay) a second card
      iz.unavailable.clear();
      relayState = 'success';
      const v = await createCard(acct, { ipCountry: null }, retryType);
      expect(iz.byKey.size).toBe(1);
      expect(sends).toBe(1);
      expect([v.cardType, v.notice]).toEqual(['mastercard_online', FALLBACK_MESSAGE]);
      expect((await cardRows())[0]?.providerCardId).toBe('card_fake_1');
    });
  }

  test('the record is written before the supplier call: a lost izipay answer is replayed under the same key and type', async () => {
    const acct = await account();
    const real = fakeIzipay.createCard;
    fakeIzipay.createCard = async (a, k, ty) => {
      await real(a, k, ty);
      throw new ProviderError('unknown', 'unavailable'); // izipay issued, the answer was lost
    };
    try {
      expect(
        await createCard(acct, { ipCountry: null }, 'mastercard_applepay').catch((e) => e),
      ).toBeInstanceOf(ProviderError);
    } finally {
      fakeIzipay.createCard = real;
    }
    const v = await createCard(acct); // default type picked this time
    expect(iz.byKey.size).toBe(1);
    expect(iz.issues.map((i) => i.type)).toEqual(['mastercard_applepay', 'mastercard_applepay']);
    expect(v.cardType).toBe('mastercard_applepay');
  });
});

describe('F7: a daily count and budget for card issues paid by the settlement wallet', () => {
  test('the count cap refuses before any supplier call, with one ops alert; the next day opens again', async () => {
    Object.assign(cardSettings, { issueDailyMax: 2 });
    for (let i = 0; i < 2; i++) await createCard(await account());
    const third = await account();
    expect((await refused(createCard(third))).status).toBe(503);
    expect((await refused(createCard(await account()))).status).toBe(503);
    expect(iz.issues).toHaveLength(2);
    expect(sends).toBe(2);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain('card issue daily');
    clock += 24 * 3600_000;
    expect((await createCard(third)).status).toBe('pending');
  });

  test('the USDC budget counts issue fee plus Relay max fee per new attempt', async () => {
    Object.assign(cardSettings, { issueDailyBudgetMicros: 24_000_000n }); // two issues at 10 + 2 USDC
    await createCard(await account());
    await createCard(await account());
    expect((await refused(createCard(await account()))).status).toBe(503);
    expect(iz.issues).toHaveLength(2);
  });

  test('a retried attempt is not counted twice', async () => {
    Object.assign(cardSettings, { issueDailyMax: 1 });
    const acct = await account();
    relayState = 'pending';
    expect((await refused(createCard(acct))).status).toBe(503);
    relayState = 'success';
    expect((await createCard(acct)).status).toBe('pending');
    expect(alerts).toHaveLength(0);
  });
});

describe('F30: the card.create lock covers the payment, and a young sending row is "being created"', () => {
  test('the lock lasts the whole payment (renewed) and is released only by its holder', async () => {
    const acct = await account();
    const lock = `cards:create:${acct}`;
    const savedLock = { ...createLockSettings };
    createLockSettings.ttlMs = 200;
    let pttl = -1;
    let heldAfter: string | null = null;
    payDeps.send = async () => {
      sends++;
      pttl = await getRedis().pttl(lock);
      await new Promise((r) => setTimeout(r, 500)); // a payment longer than the TTL: renewal keeps the lock
      heldAfter = await getRedis().get(lock);
      // the lock is lost and another request takes it while this one is still paying
      await getRedis().set(lock, 'someone-else', 'EX', 600);
      return ['0x01'] as Hex[];
    };
    try {
      await createCard(acct);
    } finally {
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

  test('a sending row younger than the receipt window answers 409 being created, with no critical alert', async () => {
    const acct = await account();
    payDeps.quote = async () => {
      throw new Error('relay down');
    };
    expect((await refused(createCard(acct))).status).toBe(503);
    const sending = (ageMs: number) => ({
      status: 'sending',
      paymentId: 'pay_fake_1',
      network: 'bsc',
      payAddress: BSC_ADDR,
      payAmount: '10',
      requestId: REQUEST_ID,
      amountIn: '10500000',
      at: new Date(clock - ageMs).toISOString(),
    });
    await t.db.insert(kv).values({ key: payStateKey('pay_fake_1'), value: sending(30_000) });
    const e = await refused(createCard(acct));
    expect([e.code, e.status]).toEqual(['CONFLICT', 409]);
    expect(e.message).toContain('being created');
    expect(alerts).toHaveLength(0);
    // an old sending row stays outcome unknown for ops (never paid again, never rotated)
    await t.db
      .update(kv)
      .set({ value: sending(10 * 60_000) })
      .where(eq(kv.key, payStateKey('pay_fake_1')));
    expect((await refused(createCard(acct))).status).toBe(503);
    expect(alerts.join('\n')).toContain('invoice payment outcome unknown');
    expect(new Set(iz.issues.map((i) => i.key)).size).toBe(1);
    expect(sends).toBe(0);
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

describe('F2 + F21: card issue pays through the shared settlement lock', () => {
  test('an issue waits while the filler holds the settlement lock, then pays once it is released', async () => {
    const acct = await account();
    let release = () => {};
    const held = withSettlementLock(() => new Promise<void>((r) => (release = r)), 1_000);
    await new Promise((r) => setTimeout(r, 20));
    const issuing = createCard(acct);
    await new Promise((r) => setTimeout(r, 300));
    // izipay was asked (before the payment) but nothing was sent while the lock was held
    expect(iz.issues).toHaveLength(1);
    expect(sends).toBe(0);
    release();
    await held;
    expect((await issuing).status).toBe('pending');
    expect(sends).toBe(1);
  });
});
