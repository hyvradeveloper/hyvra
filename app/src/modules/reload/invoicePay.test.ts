import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { encodeFunctionData, erc20Abi, type Hex, parseAbi } from 'viem';
import { setupTestDb, type TestDb } from '../../../test/db-setup';
import { accounts, cardOperations, cards, kv, riskEvents } from '../../db/schema';
import { alertSettings } from '../../lib/alerts';
import { closeRedis, getRedis } from '../../lib/redis';
import { adapter, type CardAdapter, mockAdapter, setAdapter } from '../cards/adapter';
import type { StoredInvoice } from '../cards/domain';
import { supplierFeeOf } from '../cards/fees';
import { cardRefOf, cardSettings } from '../cards/settings';
import { clearCardKeys, FAKE_SETTLEMENT, fakeEscrow, resetCardSettings, seedCard } from '../cards/testkit';
import {
  INVOICE_DEST,
  type InvoiceNetwork,
  type RelayQuote,
  type RelayRequestState,
  relaySettings,
} from '../relay/client';
import { fillerDeps, fillOne, lateCreditPass } from './filler';
import {
  type PayError,
  payDeps,
  payerReady,
  payInvoice,
  payStateKey,
  payStateOf,
  relayPaymentsInFlight,
  SETTLEMENT_LOCK_KEY,
  sendDeps,
  settlementLockSettings,
  withSettlementLock,
} from './invoicePay';
import { planDeps, planForOrder, reloadPlan, rememberPlan } from './plan';

// BACKLOG 111: each live izipay invoice is paid through Relay from the settlement wallet's USDC on Elysium; never the
// izipay balance. Relay and izipay are mocked: no network, no keys, nothing broadcast.

const DEPOSITORY = '0x4cd00e387622c35bddb9b4c962c136462338bc31';
const ORDER_ID = `0x${'ab'.repeat(32)}` as Hex;
const REQUEST_ID = `0x${'cd'.repeat(32)}`;
const TRON_ADDR = 'TKzxdSv2FZKQrEqkKVgp5DcwEXBEKMg2Ax';
const BSC_ADDR = '0x1234567890abcdef1234567890abcdef12345678';

/** A Relay EXACT_OUTPUT quote in the live shape (chain-facts F37). */
function relayQuote(p: {
  network: InvoiceNetwork;
  recipient: string;
  outUnits: bigint;
  amountIn: bigint;
  user?: string;
  depository?: string;
  minimumOut?: bigint;
}): RelayQuote {
  const dest = INVOICE_DEST[p.network];
  const user = p.user ?? FAKE_SETTLEMENT;
  const dep = p.depository ?? DEPOSITORY;
  const usdc = relaySettings.usdc;
  const approve = encodeFunctionData({
    abi: erc20Abi,
    functionName: 'approve',
    args: [dep as Hex, p.amountIn],
  });
  const deposit = encodeFunctionData({
    abi: parseAbi(['function depositErc20(address depositor, address token, uint256 amount, bytes32 id)']),
    functionName: 'depositErc20',
    args: [user as Hex, usdc as Hex, p.amountIn, ORDER_ID],
  });
  const item = (to: string, data: string) => ({ data: { to, data, value: '0', chainId: 99901 } });
  return {
    steps: [
      { id: 'approve', kind: 'transaction', requestId: REQUEST_ID, items: [item(usdc, approve)] },
      { id: 'deposit', kind: 'transaction', requestId: REQUEST_ID, items: [item(dep, deposit)] },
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
                { chainId: 'elysium', recipient: user, currency: usdc },
                { chainId: dest.relayChain, recipient: p.recipient, currency: dest.currency },
              ],
            },
          ],
          output: {
            chainId: dest.relayChain,
            payments: [
              {
                recipient: p.recipient,
                currency: dest.currency,
                minimumAmount: (p.minimumOut ?? p.outUnits).toString(),
              },
            ],
            calls: [],
          },
        },
        paymentDetails: {
          chainId: 'elysium',
          depository: dep,
          currency: usdc,
          amount: p.amountIn.toString(),
        },
      },
    },
  } as RelayQuote;
}

const now = Date.parse('2027-01-01T00:00:00Z');
const tronInvoice = (over: Partial<StoredInvoice> = {}): StoredInvoice => ({
  paymentId: 'pay_t1',
  payAddress: TRON_ADDR,
  payAmount: '19.45',
  payCurrency: 'usdttrc20',
  network: 'tron',
  expiresAt: new Date(now + 20 * 60_000).toISOString(),
  ...over,
});

let t: TestDb;
const savedPay = { ...payDeps };
const savedPlan = { ...planDeps };
const savedFiller = { ...fillerDeps };
const savedSend = { ...sendDeps };
let quotes: Array<{ user: string; recipient: string; network: InvoiceNetwork; outUnits: bigint }> = [];
let sends: RelayQuote[] = [];
let nextIn = 19_700_000n;
let relayState: RelayRequestState = 'success';
let quoteOverride: ((q: RelayQuote) => RelayQuote) | null = null;

beforeAll(async () => {
  t = await setupTestDb();
});
beforeEach(async () => {
  await t.reset();
  await clearCardKeys();
  resetCardSettings();
  Object.assign(cardSettings, { mode: 'live', liveWrites: true, apiKey: 'izpk_live_not_real' });
  quotes = [];
  sends = [];
  nextIn = 19_700_000n;
  relayState = 'success';
  quoteOverride = null;
  const quote = async (p: { user: string; recipient: string; network: InvoiceNetwork; outUnits: bigint }) => {
    quotes.push(p);
    const q = relayQuote({ ...p, amountIn: nextIn });
    return quoteOverride ? quoteOverride(q) : q;
  };
  Object.assign(payDeps, savedPay, {
    autoreloadEnabled: () => true,
    payerAddress: () => FAKE_SETTLEMENT,
    settlement: async () => FAKE_SETTLEMENT,
    usdcBalance: async () => 1_000_000_000n,
    quote,
    send: async (q: RelayQuote) => {
      sends.push(q);
      return ['0x01', '0x02'] as Hex[];
    },
    status: async () => relayState,
    now: () => now,
    sleep: async () => {},
    pollMs: 1,
  });
  Object.assign(planDeps, savedPlan, { quote });
  Object.assign(fillerDeps, savedFiller, { pollMs: 0, sleep: async () => {} });
  Object.assign(sendDeps, savedSend);
});
afterAll(async () => {
  Object.assign(payDeps, savedPay);
  Object.assign(planDeps, savedPlan);
  Object.assign(fillerDeps, savedFiller);
  Object.assign(sendDeps, savedSend);
  setAdapter(undefined);
  resetCardSettings();
  await t.close();
  await closeRedis();
});

const pay = (inv = tronInvoice(), max = 20_000_000n) => payInvoice(inv, max, { untilMs: now + 60_000 });
const code = async (p: Promise<unknown>) => ((await p.catch((e) => e)) as PayError).code;

describe('BACKLOG 111 rule 2: the invoice is paid through Relay, exactly', () => {
  test('pays EXACT_OUTPUT to the invoice payAddress from the settlement wallet, Tron USDT 6 decimals', async () => {
    expect(await pay()).toEqual({ requestId: REQUEST_ID, amountIn: 19_700_000n });
    expect(quotes).toEqual([
      { user: FAKE_SETTLEMENT, recipient: TRON_ADDR, network: 'tron', outUnits: 19_450_000n },
    ]);
    expect(sends).toHaveLength(1);
  });

  test('a BSC invoice (card issue) is quoted in 18-decimal USDT', async () => {
    nextIn = 10_050_000n;
    await pay(
      tronInvoice({ network: 'bsc', payAddress: BSC_ADDR, payAmount: '10', paymentId: 'pay_b1' }),
      12_000_000n,
    );
    expect(quotes[0]?.outUnits).toBe(10n * 10n ** 18n);
  });

  test('refuses a short quote (input above the escrow-released amount): nothing is sent', async () => {
    nextIn = 20_000_001n;
    expect(await code(pay())).toBe('QUOTE_SHORT');
    expect(sends).toHaveLength(0);
  });

  test('refuses a quote whose output is below the invoice amount', async () => {
    quoteOverride = (q) => ({ ...q, details: { ...q.details, currencyOut: { amount: '19449999' } } });
    expect(await code(pay())).toBe('QUOTE_SHORT');
    quoteOverride = (q) =>
      relayQuote({
        network: 'tron',
        recipient: TRON_ADDR,
        outUnits: 19_450_000n,
        amountIn: BigInt(q.details.currencyIn.amount),
        minimumOut: 19_000_000n,
      });
    expect(await code(pay())).toBe('QUOTE_REFUSED');
    expect(sends).toHaveLength(0);
  });

  test('refuses another recipient, including a Tron address that differs only in case', async () => {
    quoteOverride = (q) =>
      relayQuote({
        network: 'tron',
        recipient: TRON_ADDR.toLowerCase(),
        outUnits: 19_450_000n,
        amountIn: BigInt(q.details.currencyIn.amount),
      });
    expect(await code(pay())).toBe('QUOTE_REFUSED');
    quoteOverride = (q) =>
      relayQuote({
        network: 'tron',
        recipient: TRON_ADDR,
        outUnits: 19_450_000n,
        amountIn: BigInt(q.details.currencyIn.amount),
        depository: '0x000000000000000000000000000000000000beef',
      });
    expect(await code(pay())).toBe('QUOTE_REFUSED');
    expect(sends).toHaveLength(0);
  });

  test('refuses an expired invoice, or one without an expiry, before any quote', async () => {
    expect(await code(pay(tronInvoice({ expiresAt: new Date(now + 60_000).toISOString() })))).toBe(
      'INVOICE_EXPIRED',
    );
    expect(await code(pay(tronInvoice({ expiresAt: null })))).toBe('INVOICE_EXPIRED');
    expect(quotes).toHaveLength(0);
  });

  test('a Relay refund refuses (the escrow order refunds) and the invoice is never paid again', async () => {
    relayState = 'refund';
    expect(await code(pay())).toBe('RELAY_REFUNDED');
    relayState = 'success';
    expect(await code(pay())).toBe('RELAY_REFUNDED');
    expect(sends).toHaveLength(1);
  });

  test('a paid invoice is never paid twice; a send with an unknown outcome is never retried', async () => {
    await pay();
    await pay();
    expect(sends).toHaveLength(1);
    payDeps.send = async () => {
      throw new Error('rpc dropped after the deposit');
    };
    expect(await code(pay(tronInvoice({ paymentId: 'pay_t2' })))).toBe('PAY_OUTCOME_UNKNOWN');
    expect(await code(pay(tronInvoice({ paymentId: 'pay_t2' })))).toBe('PAY_OUTCOME_UNKNOWN');
  });

  test('a payer that is not the escrow settlement address, or is short of USDC, refuses before any quote', async () => {
    payDeps.settlement = async () => '0x0000000000000000000000000000000000000bad';
    expect(await code(pay())).toBe('PAYER_NOT_SETTLEMENT');
    payDeps.settlement = async () => FAKE_SETTLEMENT;
    payDeps.usdcBalance = async () => 1n;
    expect(await code(pay())).toBe('PAYER_LOW');
    expect(quotes).toHaveLength(0);
  });

  test('rule 4: an in-flight Relay payment is listed for the status page until it settles', async () => {
    let clock = now;
    payDeps.now = () => (clock += 30_000);
    relayState = 'pending';
    expect(await code(pay())).toBe('RELAY_TIMEOUT');
    expect((await relayPaymentsInFlight()).map((s) => s.paymentId)).toEqual(['pay_t1']);
    relayState = 'success';
    await pay();
    expect(await relayPaymentsInFlight()).toEqual([]);
    expect(sends).toHaveLength(1);
    expect(payStateKey('x')).toBe('relay:pay:x');
  });
});

describe('BACKLOG 111 rule 3: quote = card amount + izipay fee + live Relay fee, and execution follows it', () => {
  test('the Relay fee line is the live quote rounded up to the cent plus headroom; the top-up is what is left', async () => {
    nextIn = 21_293_462n; // 20 out costs 1.293462 (F37 shape)
    const p = await reloadPlan(20_000_000n);
    expect(quotes[0]).toMatchObject({ network: 'tron', outUnits: 20_000_000n });
    expect(p.relayFeeMicros).toBe(1_300_000n + cardSettings.relayHeadroomMicros);
    expect(p.topupMicros).toBe(18_650_000n);
    expect(p.topupMicros + p.relayFeeMicros).toBeLessThanOrEqual(20_000_000n);
  });

  test('mock and the sandbox have no Relay leg', async () => {
    cardSettings.mode = 'mock';
    expect(await reloadPlan(20_000_000n)).toEqual({
      amountMicros: 20_000_000n,
      topupMicros: 20_000_000n,
      relayFeeMicros: 0n,
    });
    cardSettings.mode = 'live';
    cardSettings.apiKey = 'izpk_test_x';
    expect((await reloadPlan(20_000_000n)).relayFeeMicros).toBe(0n);
    expect(quotes).toHaveLength(0);
  });

  test('the order is filled with the plan its quote showed, pinned across retries', async () => {
    const account = '0x00000000000000000000000000000000000000a1';
    await rememberPlan(account, {
      amountMicros: 20_000_000n,
      topupMicros: 18_000_000n,
      relayFeeMicros: 2_000_000n,
    });
    expect((await planForOrder(7n, account, 20_000_000n)).topupMicros).toBe(18_000_000n);
    await rememberPlan(account, {
      amountMicros: 20_000_000n,
      topupMicros: 17_000_000n,
      relayFeeMicros: 3_000_000n,
    });
    expect((await planForOrder(7n, account, 20_000_000n)).topupMicros).toBe(18_000_000n);
    expect(quotes).toHaveLength(0);
  });
});

async function liveOrder(invoiceOver: Partial<StoredInvoice> = {}) {
  const f = fakeEscrow();
  f.state.now = BigInt(Math.floor(now / 1000));
  fillerDeps.escrow = () => f.e;
  const s = await seedCard(t.db);
  const { providerCardId } = await mockAdapter.createCard(s.accountId, `k-${s.card.id}`);
  await t.db
    .update(cards)
    .set({ providerCardId, cardRef: cardRefOf(providerCardId) })
    .where(eq(cards.id, s.card.id));
  const topups: bigint[] = [];
  let state: 'pending' | 'credited' = 'pending';
  const live: CardAdapter = {
    ...mockAdapter,
    kind: 'izipay',
    async reloadCard(_id, amount) {
      topups.push(amount);
      const { network: _n, ...supplier } = supplierFeeOf(amount); // izipay's fee lines, as quoted
      return {
        providerRef: 'ctopup_1',
        state: 'pending',
        invoice: tronInvoice({ payAmount: '18.65', ...invoiceOver }),
        supplier,
      };
    },
    reloadStatus: async () => state,
  };
  setAdapter(live);
  const id = f.open(s.address, cardRefOf(providerCardId), 20_000_000n);
  await rememberPlan(s.address, {
    amountMicros: 20_000_000n,
    topupMicros: 18_650_000n,
    relayFeeMicros: 1_350_000n,
  });
  return { f, id, s, topups, credit: () => (state = 'credited') };
}

describe('BACKLOG 111: the filler pays the top-up invoice before it fills', () => {
  test('pays through Relay within the order amount, then fills once izipay credits', async () => {
    const o = await liveOrder();
    payDeps.status = async () => {
      o.credit();
      return 'success';
    };
    expect(await fillOne(o.id)).toBe('filled');
    expect(o.topups).toEqual([18_650_000n]);
    expect(sends).toHaveLength(1);
    expect(o.f.state.fills).toEqual([o.id]);
    setAdapter(undefined);
  });

  test('auto-reload off: a stray escrow order is never paid from the settlement float, even with the key set', async () => {
    const o = await liveOrder();
    payDeps.autoreloadEnabled = () => false;
    expect(await payerReady(1n)).toEqual({ ok: false, reason: 'PAYER_AUTORELOAD_OFF' });
    expect(await fillOne(o.id)).toBe('skipped');
    expect(o.topups).toEqual([]);
    expect(sends).toHaveLength(0);
    expect(quotes).toHaveLength(0);
    expect(o.f.state.fills).toEqual([]);
    const [op] = await t.db.select().from(cardOperations);
    expect(op?.error).toBe('PAYER_AUTORELOAD_OFF');
    setAdapter(undefined);
  });

  test('a short Relay quote skips: never filled, the escrow order refunds the user', async () => {
    const o = await liveOrder();
    nextIn = 20_000_001n;
    expect(await fillOne(o.id)).toBe('skipped');
    expect(sends).toHaveLength(0);
    expect(o.f.state.fills).toEqual([]);
    const [op] = await t.db.select().from(cardOperations);
    expect(op?.error).toBe('QUOTE_SHORT');
    o.f.state.now += 1000n;
    expect((await o.f.e.refund(o.id)).status).toBe('success');
    setAdapter(undefined);
  });

  test('an expired invoice and a Relay refund both skip without filling', async () => {
    let o = await liveOrder({ expiresAt: new Date(now).toISOString() });
    expect(await fillOne(o.id)).toBe('skipped');
    expect(o.f.state.fills).toEqual([]);
    await t.reset();
    await clearCardKeys();
    o = await liveOrder({ paymentId: 'pay_r' });
    relayState = 'refund';
    expect(await fillOne(o.id)).toBe('skipped');
    expect(o.f.state.fills).toEqual([]);
    const [op] = await t.db.select().from(cardOperations);
    expect(op?.error).toBe('RELAY_REFUNDED');
    setAdapter(undefined);
  });
});

/** Captures alert bodies for one test; restore with the returned function. */
function captureAlerts(): { sent: string[]; restore: () => void } {
  const saved = { ...alertSettings };
  const sent: string[] = [];
  alertSettings.url = 'http://alerts.invalid/hook';
  alertSettings.fetch = async (_u, init) => {
    sent.push(String(init.body));
    return new Response('ok');
  };
  return { sent, restore: () => Object.assign(alertSettings, saved) };
}

async function expectFloatLoss(o: Awaited<ReturnType<typeof liveOrder>>, sent: string[]) {
  o.f.state.now += 1_000n;
  expect((await o.f.e.refund(o.id)).status).toBe('success');
  o.credit();
  expect((await lateCreditPass()).losses).toBe(1);
  expect((await t.db.select().from(riskEvents)).map((r) => r.kind)).toEqual(['float_loss']);
  expect(sent.join()).toContain('after it refunded');
  expect(o.f.state.fills).toEqual([]);
}

describe('F1 (move2 review): a paid top-up is never marked skipped', () => {
  test('F1: a resumed pass past the pay gate keeps the paid op pending, and a late credit is a float loss', async () => {
    const a = captureAlerts();
    try {
      const o = await liveOrder();
      // Relay pays at once; izipay has not credited when the poll stops at deadline - 120 s
      fillerDeps.sleep = async () => {
        o.f.state.now += 100n;
      };
      expect(await fillOne(o.id)).toBe('not_credited');
      expect(sends).toHaveLength(1);
      // the next pass is past every pay gate: the paid invoice is resumed, never skipped, never paid again
      await fillOne(o.id);
      const [op] = await t.db.select().from(cardOperations);
      expect(op?.status).toBe('pending');
      expect(sends).toHaveLength(1);
      await expectFloatLoss(o, a.sent);
    } finally {
      a.restore();
      setAdapter(undefined);
    }
  });

  test('F1: a Relay timeout after the send keeps the op pending (not skipped) and a late credit is a float loss', async () => {
    const a = captureAlerts();
    try {
      const o = await liveOrder();
      relayState = 'pending';
      let clock = now;
      payDeps.now = () => (clock += 30_000);
      fillerDeps.sleep = async () => {
        o.f.state.now += 100n;
      };
      expect(await fillOne(o.id)).toBe('not_credited');
      expect(sends).toHaveLength(1);
      const [op] = await t.db.select().from(cardOperations);
      expect(op?.status).toBe('pending');
      await expectFloatLoss(o, a.sent);
    } finally {
      a.restore();
      setAdapter(undefined);
    }
  });

  test('F1: lateCreditPass also scans a skipped op whose invoice was paid', async () => {
    const a = captureAlerts();
    try {
      const o = await liveOrder();
      const inv = tronInvoice({ payAmount: '18.65' });
      await t.db.insert(cardOperations).values({
        cardId: o.s.card.id,
        accountId: o.s.accountId,
        reloadOrderId: o.id,
        kind: 'reload',
        amount: '20000000',
        status: 'skipped',
        error: 'too_late_to_pay',
        providerTxnId: 'ctopup_1',
      });
      await getRedis().set('reload:invoice:ctopup_1', JSON.stringify(inv));
      await t.db.insert(kv).values({
        key: payStateKey(inv.paymentId),
        value: { status: 'sent', paymentId: inv.paymentId, requestId: REQUEST_ID, amountIn: '19700000' },
      });
      await expectFloatLoss(o, a.sent);
    } finally {
      a.restore();
      setAdapter(undefined);
    }
  });

  test('F1: a skipped op with no payment is never a float loss', async () => {
    const o = await liveOrder();
    await t.db.insert(cardOperations).values({
      cardId: o.s.card.id,
      accountId: o.s.accountId,
      reloadOrderId: o.id,
      kind: 'reload',
      amount: '20000000',
      status: 'skipped',
      error: 'QUOTE_SHORT',
      providerTxnId: 'ctopup_1',
    });
    await getRedis().set('reload:invoice:ctopup_1', JSON.stringify(tronInvoice()));
    o.f.state.now += 1_000n;
    await o.f.e.refund(o.id);
    o.credit();
    expect((await lateCreditPass()).losses).toBe(0);
    setAdapter(undefined);
  });
});

/** The real `payDeps.send` over fake sign/broadcast/receipt hooks: records each broadcast as approve or deposit. */
function chainSend(over: Partial<typeof sendDeps> = {}) {
  const sent: Array<'approve' | 'deposit'> = [];
  payDeps.send = savedPay.send;
  Object.assign(sendDeps, {
    sign: async (tx: { to: string }) => (tx.to.toLowerCase() === relaySettings.usdc ? '0xaa' : '0xdd') as Hex,
    broadcast: async (raw: Hex) => {
      sent.push(raw === '0xaa' ? 'approve' : 'deposit');
      return (raw === '0xaa' ? `0x${'a1'.repeat(32)}` : `0x${'d1'.repeat(32)}`) as Hex;
    },
    receipt: async () => 'success' as const,
    ...over,
  });
  return sent;
}

describe('F3 (move2 review): the Relay payment has its own minimum-time gate', () => {
  test('F3: a resumed payment with less than the pay window left is refused, nothing sent', async () => {
    const o = await liveOrder();
    fillerDeps.sleep = async () => {
      o.f.state.now += 100n; // izipay never credits: the poll ends at deadline - 120 s
    };
    // first attempt fails before any pay state (short quote); the op keeps its providerTxnId
    nextIn = 20_000_001n;
    expect(await fillOne(o.id)).toBe('skipped');
    // 200 s left: over the old 180 s floor, under the pay window
    nextIn = 19_700_000n;
    o.f.state.now += 700n;
    expect(await fillOne(o.id)).toBe('skipped');
    expect(sends).toHaveLength(0);
    const [op] = await t.db.select().from(cardOperations);
    expect(op?.error).toBe('too_late_to_pay');
    setAdapter(undefined);
  });

  test('F3: the chain time is read again right before the send (a slow quote refuses)', async () => {
    const o = await liveOrder();
    fillerDeps.sleep = async () => {
      o.f.state.now += 100n; // izipay never credits: the poll ends at deadline - 120 s
    };
    // the Relay quote takes so long that the pay window has passed when it returns
    quoteOverride = (q) => {
      o.f.state.now += 600n;
      return q;
    };
    expect(await fillOne(o.id)).toBe('skipped');
    expect(sends).toHaveLength(0);
    const [op] = await t.db.select().from(cardOperations);
    expect(op?.error).toBe('PAY_TOO_LATE');
    setAdapter(undefined);
  });

  test('F3: the pay window is checked again between approve and deposit', async () => {
    const o = await liveOrder();
    fillerDeps.sleep = async () => {
      o.f.state.now += 100n; // izipay never credits: the poll ends at deadline - 120 s
    };
    const sent = chainSend({
      receipt: async () => {
        o.f.state.now += 600n; // the approve receipt is slow
        return 'success' as const;
      },
    });
    expect(await fillOne(o.id)).toBe('skipped');
    expect(sent).toEqual(['approve']);
    expect((await payStateOf('pay_t1'))?.status).toBe('failure');
    const [op] = await t.db.select().from(cardOperations);
    expect(op?.error).toBe('PAY_TOO_LATE');
    setAdapter(undefined);
  });
});

const tick = () => new Promise<void>((r) => setTimeout(r, 10));

describe('F2 + F21 (move2 review): settlement key payments are serialised and failures classed exactly', () => {
  test('F21: pays two invoices at once: each approve + deposit runs as one critical section', async () => {
    const sent = chainSend({
      broadcast: async (raw: Hex) => {
        await tick();
        sent.push(raw === '0xaa' ? 'approve' : 'deposit');
        return (raw === '0xaa' ? `0x${'a1'.repeat(32)}` : `0x${'d1'.repeat(32)}`) as Hex;
      },
      receipt: async () => {
        await tick();
        return 'success' as const;
      },
    });
    const both = await Promise.all([pay(), pay(tronInvoice({ paymentId: 'pay_t2' }))]);
    expect(both.map((r) => r.requestId)).toEqual([REQUEST_ID, REQUEST_ID]);
    expect(sent).toEqual(['approve', 'deposit', 'approve', 'deposit']);
  });

  test('F2: a payment waits for the shared settlement lock (the card issue path pays through the same payInvoice)', async () => {
    let release = () => {};
    const held = withSettlementLock(() => new Promise<void>((r) => (release = r)), 1_000);
    await tick();
    const p = pay();
    await tick();
    await tick();
    expect(sends).toHaveLength(0);
    release();
    await held;
    await p;
    expect(sends).toHaveLength(1);
  });

  test('money re-review (1): a lapsed settlement lock (renewal finds it gone) sends no deposit', async () => {
    const savedLock = { ...settlementLockSettings };
    Object.assign(settlementLockSettings, { ttlMs: 200, marginMs: 20 });
    try {
      const sent = chainSend({
        receipt: async (h: Hex) => {
          if (h.startsWith('0xa1')) {
            // a slow approve: the lock lapses meanwhile and another process takes it
            await getRedis().set(SETTLEMENT_LOCK_KEY, 'someone-else', 'PX', 5_000);
            await new Promise((r) => setTimeout(r, 120));
          }
          return 'success' as const;
        },
      });
      expect(await code(pay())).toBe('RELAY_FAILED');
      expect(sent).toEqual(['approve']);
      expect(await getRedis().get(SETTLEMENT_LOCK_KEY)).toBe('someone-else'); // never released by the loser
    } finally {
      Object.assign(settlementLockSettings, savedLock);
      await getRedis().del(SETTLEMENT_LOCK_KEY);
    }
  });

  test('F2: a mined reverted deposit is a definite failure, not an unknown outcome', async () => {
    chainSend({ receipt: async (h: Hex) => (h.startsWith('0xd1') ? 'reverted' : 'success') });
    expect(await code(pay())).toBe('RELAY_FAILED');
    expect((await payStateOf('pay_t1'))?.status).toBe('failure');
  });

  test('F2: a deposit that fails before broadcast (gas estimate, signing) is a definite failure', async () => {
    chainSend({
      sign: async (tx: { to: string }) => {
        if (tx.to.toLowerCase() !== relaySettings.usdc) throw new Error('execution reverted: estimateGas');
        return '0xaa' as Hex;
      },
    });
    expect(await code(pay())).toBe('RELAY_FAILED');
    expect((await payStateOf('pay_t1'))?.status).toBe('failure');
  });

  test('F2: a node rejection of the deposit is definite; a lost broadcast answer stays unknown', async () => {
    const sent = chainSend();
    sendDeps.broadcast = async (raw: Hex) => {
      sent.push(raw === '0xaa' ? 'approve' : 'deposit');
      if (raw === '0xdd') throw new Error('insufficient funds for gas * price + value');
      return `0x${'a1'.repeat(32)}` as Hex;
    };
    expect(await code(pay())).toBe('RELAY_FAILED');
    sendDeps.broadcast = async (raw: Hex) => {
      if (raw === '0xdd') throw new Error('request timed out');
      return `0x${'a1'.repeat(32)}` as Hex;
    };
    expect(await code(pay(tronInvoice({ paymentId: 'pay_t2' })))).toBe('PAY_OUTCOME_UNKNOWN');
    expect((await payStateOf('pay_t2'))?.status).toBe('sending');
  });
});

describe('F8 (move2 review): kill switches are re-checked before a resumed payment', () => {
  async function unpaidResume() {
    const o = await liveOrder();
    fillerDeps.sleep = async () => {
      o.f.state.now += 100n; // izipay never credits: the poll ends at deadline - 120 s
    };
    // the first attempt stops before any pay state (short quote); the invoice is kept for a resume
    nextIn = 20_000_001n;
    expect(await fillOne(o.id)).toBe('skipped');
    nextIn = 19_700_000n;
    return o;
  }
  const lastError = async () => (await t.db.select().from(cardOperations))[0]?.error;

  test('F8: a frozen account is not paid on resume', async () => {
    const o = await unpaidResume();
    await t.db.update(accounts).set({ frozen: true }).where(eq(accounts.id, o.s.accountId));
    expect(await fillOne(o.id)).toBe('skipped');
    expect(sends).toHaveLength(0);
    expect(await lastError()).toBe('frozen');
    setAdapter(undefined);
  });

  test('F8: live writes turned off, or a risk refusal, stop a resumed payment', async () => {
    const o = await unpaidResume();
    cardSettings.liveWrites = false;
    expect(await fillOne(o.id)).toBe('skipped');
    expect(await lastError()).toBe('live_writes_off');
    cardSettings.liveWrites = true;
    fillerDeps.allowReload = async () => false;
    expect(await fillOne(o.id)).toBe('skipped');
    expect(await lastError()).toBe('risk');
    expect(sends).toHaveLength(0);
    setAdapter(undefined);
  });
});

describe('F9 (move2 review): an izipay on-card amount below the quote is never paid', () => {
  async function withSupplier(onCardDelta: bigint) {
    const o = await liveOrder();
    fillerDeps.sleep = async () => {
      o.f.state.now += 100n;
    };
    const live = adapter();
    const quoted = supplierFeeOf(18_650_000n);
    setAdapter({
      ...live,
      async reloadCard(id, amount, key) {
        const r = await live.reloadCard(id, amount, key);
        return { ...r, supplier: { ...quoted, onCardMicros: quoted.onCardMicros + onCardDelta } };
      },
    });
    return o;
  }

  test('F9: on-card below the quote skips before paying, and a later pass never pays the stored invoice', async () => {
    const o = await withSupplier(-10_000n);
    expect(await fillOne(o.id)).toBe('skipped');
    expect(await fillOne(o.id)).toBe('skipped');
    expect(sends).toHaveLength(0);
    expect(o.f.state.fills).toEqual([]);
    const [op] = await t.db.select().from(cardOperations);
    expect(op?.error).toBe('supplier_below_quote');
    expect(await getRedis().get('reload:invoice:ctopup_1')).toBeNull();
    setAdapter(undefined);
  });

  test('money re-review (5): a live izipay answer without fee lines is never paid', async () => {
    const o = await liveOrder();
    const live = adapter();
    setAdapter({
      ...live,
      async reloadCard(id, amount, key) {
        const { supplier: _s, ...r } = await live.reloadCard(id, amount, key);
        return r;
      },
    });
    expect(await fillOne(o.id)).toBe('skipped');
    expect(await fillOne(o.id)).toBe('skipped');
    expect(sends).toHaveLength(0);
    const [op] = await t.db.select().from(cardOperations);
    expect(op?.error).toBe('supplier_fee_unknown');
    expect(await getRedis().get('reload:invoice:ctopup_1')).toBeNull();
    setAdapter(undefined);
  });

  test('F9: on-card equal to the quote pays and fills', async () => {
    const o = await withSupplier(0n);
    payDeps.status = async () => {
      o.credit();
      return 'success';
    };
    expect(await fillOne(o.id)).toBe('filled');
    expect(sends).toHaveLength(1);
    setAdapter(undefined);
  });
});

describe('F10 (move2 review): the in-flight count filters on status in the query', () => {
  test('F10: a sent payment is listed after more than 500 settled ones', async () => {
    const settled = Array.from({ length: 600 }, (_, i) => ({
      key: payStateKey(`old_${i}`),
      value: { status: 'success', paymentId: `old_${i}` },
    }));
    await t.db.insert(kv).values(settled);
    await t.db
      .insert(kv)
      .values({ key: payStateKey('live_1'), value: { status: 'sent', paymentId: 'live_1' } });
    await t.db
      .insert(kv)
      .values({ key: 'relay:payx', value: { status: 'sent', paymentId: 'not_a_payment' } });
    expect((await relayPaymentsInFlight()).map((s) => s.paymentId)).toEqual(['live_1']);
  });
});

describe('F4 + F26: a sandbox izipay key in production is never ready to pay', () => {
  test('payerReady refuses a sandbox key in production and keeps the sandbox confirm path elsewhere', async () => {
    Object.assign(cardSettings, { apiKey: 'izpk_test_x', nodeEnv: 'production' });
    expect(await payerReady(1n)).toEqual({ ok: false, reason: 'PAYER_SANDBOX_IN_PRODUCTION' });
    cardSettings.nodeEnv = 'development';
    expect(await payerReady(1n)).toEqual({ ok: true });
  });
});
