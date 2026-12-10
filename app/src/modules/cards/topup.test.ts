import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { decodeFunctionData, erc20Abi, type Hex } from 'viem';
import { setupTestDb, type TestDb } from '../../../test/db-setup';
import { accounts, cardPayments, cardPayOps } from '../../db/schema';
import { alertSettings } from '../../lib/alerts';
import { AppError } from '../../lib/errors';
import { closeRedis } from '../../lib/redis';
import { type InvoiceNetwork, type RelayRequestState, relaySettings } from '../relay/client';
import { setEscrow } from '../reload/escrow';
import { payDeps, sendDeps } from '../reload/invoicePay';
import { planDeps } from '../reload/plan';
import { izipayAdapter, setAdapter } from './adapter';
import { microsToDecimal } from './domain';
import { supplierFeeOf } from './fees';
import { buildCardPay, cardPayDeps, payPass } from './pay';
import { issueDeps } from './service';
import { cardSettings } from './settings';
import {
  clearCardKeys,
  fakeEscrow,
  fakeRelayRefunds,
  invoiceRelayQuote,
  randomAddress,
  resetCardSettings,
  seedCard,
} from './testkit';
import { quoteTopup, requestTopup, type TopupAnswer } from './topup';

// Issue fee design 4 and 11: a manual top-up paid by the user's own account through Relay, plus the Hyvra fee to
// FeeSplitter in the same operation. izipay is the real live adapter over a fake fetch; Relay, the escrow's fee rate
// and the chain are fakes. Every id, address and key is FAKE.

const TRON_ADDR = 'TKzxdSv2FZKQrEqkKVgp5DcwEXBEKMg2Ax';
const SPLITTER = '0xfee5000000000000000000000000000000000fee' as const;
const A = 10_000_000n; // the design's worked example: 10 USD charged by izipay
const RELAY_FEE = 1_330_000n;

type Sent = { method: string; path: string; body: Record<string, unknown> | undefined };
let sent: Sent[] = [];
let t: TestDb;
let clock = Date.now();
let alerts: string[] = [];
let izTopup = 'pending_payment';
/** izipay's amount_on_card override (null: izipay's own rule for the amount). */
let onCard: string | null = null;
let fundedFrom: string | null = null;
let n = 0;
const saved = {
  alerts: { ...alertSettings },
  pay: { ...payDeps },
  send: { ...sendDeps },
  issue: { ...issueDeps },
  cardPay: { ...cardPayDeps },
  plan: { ...planDeps },
};
type QuoteIn = { user: string; recipient: string; network: InvoiceNetwork; outUnits: bigint };
type Call = { to: Hex; data: Hex; value: bigint };
const chain = {
  nonce: 0n,
  receipts: new Map<string, { success: boolean; txHash: Hex; actualGasCost: bigint }>(),
  prepared: [] as { calls: Call[]; purpose: string }[],
  quotes: [] as QuoteIn[],
  relay: 'pending' as RelayRequestState,
  q: 0,
};
let usdc = new Map<string, bigint>();
let settlementCalls: string[] = [];
let f: ReturnType<typeof fakeEscrow>;

/** izipay's fee lines for an amount (fee rule in fees.ts), with `onCard` bending amount_on_card. */
const izipayFees = (amount: string) => {
  const sf = supplierFeeOf(BigInt(Math.round(Number(amount) * 1e6)));
  return {
    fee_pct: '2.5',
    fee_usd: microsToDecimal(sf.feeMicros),
    network_fee: microsToDecimal(sf.networkFeeMicros),
    amount_on_card: onCard ?? microsToDecimal(sf.onCardMicros),
  };
};
const ok = (data: unknown, status = 201) => ({ status, body: { success: true, data } });
const relayQuote = (p: QuoteIn) => invoiceRelayQuote({ ...p, amountIn: p.outUnits + RELAY_FEE });

beforeAll(async () => {
  t = await setupTestDb();
});
beforeEach(async () => {
  await t.reset();
  await clearCardKeys();
  resetCardSettings();
  clock = Date.now();
  sent = [];
  alerts = [];
  izTopup = 'pending_payment';
  onCard = null;
  fundedFrom = null;
  n = 0;
  f = fakeEscrow();
  f.state.feeBps = 150;
  setEscrow(f.e);
  Object.assign(cardSettings, {
    mode: 'live',
    liveWrites: true,
    apiKey: 'izpk_live_not_real',
    apiSecret: 'test-secret-not-real',
    baseUrl: 'https://izipay.me/api/v1',
    topupNetwork: 'trc20',
    topupFeeBps: 250,
    directFeeEnabled: true,
    fetch: async (url: string, init: RequestInit) => {
      const s: Sent = {
        method: String(init.method ?? 'GET'),
        path: new URL(url).pathname,
        body: init.body ? JSON.parse(init.body as string) : undefined,
      };
      sent.push(s);
      if (s.path.endsWith('/topup')) {
        n++;
        const amount = String(s.body?.amount);
        return new Response(
          JSON.stringify(
            ok({
              topup_id: `topup_${n}`,
              status: 'pending_payment',
              ...(fundedFrom ? { funded_from: fundedFrom } : {}),
              fees: izipayFees(String(s.body?.amount)),
              payment: {
                payment_id: `pay_${n}`,
                pay_address: TRON_ADDR,
                pay_amount: amount,
                pay_currency: 'usdttrc20',
                expires_at: new Date(clock + 30 * 60_000).toISOString(),
              },
            }).body,
          ),
          { status: 201 },
        );
      }
      const id = s.path.split('/').pop();
      return new Response(JSON.stringify(ok({ topup_id: id, status: izTopup }, 200).body), { status: 200 });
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
  Object.assign(payDeps, saved.pay, {
    now: () => clock,
    send: spy('payDeps.send'),
    payerAddress: () => {
      settlementCalls.push('payDeps.payerAddress');
      return null;
    },
  });
  Object.assign(sendDeps, saved.send, {
    sign: spy('sendDeps.sign'),
    broadcast: spy('sendDeps.broadcast'),
    receipt: spy('sendDeps.receipt'),
  });
  Object.assign(issueDeps, saved.issue, {
    now: () => clock,
    usdcBalance: async (a: string) => usdc.get(a.toLowerCase()) ?? 1_000_000_000n,
  });
  Object.assign(chain, { nonce: 0n, receipts: new Map(), prepared: [], quotes: [], relay: 'pending', q: 0 });
  Object.assign(planDeps, {
    quote: async (p: QuoteIn) => {
      chain.quotes.push(p);
      return relayQuote(p);
    },
  });
  Object.assign(cardPayDeps, saved.cardPay, {
    now: () => clock,
    splitter: () => SPLITTER,
    quote: async (p: QuoteIn) => {
      chain.q++;
      const q = relayQuote(p);
      return {
        ...q,
        steps: q.steps.map((st) => ({ ...st, requestId: `0x${chain.q.toString(16).padStart(64, '0')}` })),
      };
    },
    prepare: async (accountId: string, calls: Call[], opts: { purpose: string }) => {
      chain.prepared.push({ calls, purpose: opts.purpose });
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
    opEventSeen: async () => false,
    depositSeen: async () => true,
    inboundUsdc: fakeRelayRefunds(t.db),
    relayTxHashes: async () => [],
  });
});
afterAll(async () => {
  Object.assign(alertSettings, saved.alerts);
  Object.assign(payDeps, saved.pay);
  Object.assign(sendDeps, saved.send);
  Object.assign(issueDeps, saved.issue);
  Object.assign(cardPayDeps, saved.cardPay);
  Object.assign(planDeps, saved.plan);
  setEscrow(undefined);
  setAdapter(undefined);
  resetCardSettings();
  await t.close();
  await closeRedis();
});

let address = '';
async function holder(): Promise<{ accountId: string; cardId: string }> {
  address = randomAddress().toLowerCase();
  const s = await seedCard(t.db, { address: address as `0x${string}`, providerCardId: 'card_1' });
  return { accountId: s.accountId, cardId: s.card.id };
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
const topups = () => sent.filter((s) => s.path.endsWith('/topup'));
const rows = () => t.db.select().from(cardPayments);

/** Quote, top-up, build; returns the payment and the built operation's hash. */
async function openAndBuild(accountId: string, amount = A) {
  const q = await quoteTopup(accountId, amount);
  const p = (await requestTopup(accountId, amount, BigInt(q.maxTotal))) as TopupAnswer;
  expect(p.status).toBe('pending_payment');
  const b = await buildCardPay(accountId, p.paymentId);
  return { q, p, b };
}
/** The operation lands on chain and Relay answers `relay`. */
async function land(hash: Hex, relay: RelayRequestState) {
  chain.receipts.set(hash, { success: true, txHash: `0x${'aa'.repeat(32)}`, actualGasCost: 1n });
  chain.nonce = 1n;
  chain.relay = relay;
  await payPass();
}
const statusOf = async (id: string) =>
  (await t.db.select().from(cardPayments).where(eq(cardPayments.id, id)))[0]?.status;

describe('issue fee: manual top-up paid from the account', () => {
  test('top-up quote shows card amount, izipay fees, Hyvra fee, Relay fee and total', async () => {
    const { accountId } = await holder();
    const q = await quoteTopup(accountId, A);
    expect(q).toMatchObject({
      amount: '10000000',
      onCard: '7750000',
      izipayFeeBps: 250,
      izipayFee: '250000',
      networkFee: '2000000',
      hyvraFeeBps: 150,
      hyvraFee: '150000',
      feeCredit: '0',
      relayFee: '1330000',
      total: '11480000',
    });
    // the most it may reach: A + the Relay fee shown plus the headroom (under the Relay cap), plus the Hyvra fee
    expect(BigInt(q.maxTotal)).toBe(A + RELAY_FEE + cardSettings.relayHeadroomMicros + 150_000n);
    // Relay was quoted with the paying account as user, for A on Tron, never with the settlement payer
    expect(chain.quotes).toHaveLength(1);
    expect(chain.quotes[0]?.user.toLowerCase()).toBe(address);
    expect(chain.quotes[0]).toMatchObject({ network: 'tron', outUnits: A });
    expect(settlementCalls).toEqual([]);
    // F29: the smallest amount named is the real one
    const e = await refused(quoteTopup(accountId, 4_990_000n));
    expect(e.message).toBe('The smallest top-up is 5 USD. The Relay and Hyvra fees are added on top.');
  });

  test('top-up refuses before izipay when the balance is under the shown total', async () => {
    const { accountId } = await holder();
    const q = await quoteTopup(accountId, A);
    usdc.set(address, BigInt(q.maxTotal) - 1n);
    const e = await refused(requestTopup(accountId, A, BigInt(q.maxTotal)));
    expect(e.code).toBe('INSUFFICIENT_BALANCE');
    expect(topups()).toHaveLength(0);
    expect(await rows()).toHaveLength(0);
    usdc.set(address, BigInt(q.maxTotal));
    expect((await requestTopup(accountId, A, BigInt(q.maxTotal))).status).toBe('pending_payment');
  });

  test('izipay lines below the quote are refused before any build', async () => {
    const { accountId } = await holder();
    const q = await quoteTopup(accountId, A);
    onCard = '7.74';
    const e = await refused(requestTopup(accountId, A, BigInt(q.maxTotal)));
    expect(e.status).toBe(503);
    expect(topups()).toHaveLength(1);
    expect(await rows()).toHaveLength(0);
    expect(alerts.filter((a) => a.includes('card_pay:topup_refused'))).toHaveLength(1);
  });

  test('one open top-up per card', async () => {
    const { accountId } = await holder();
    const q = await quoteTopup(accountId, A);
    await requestTopup(accountId, A, BigInt(q.maxTotal));
    const e = await refused(requestTopup(accountId, A, BigInt(q.maxTotal)));
    expect(e.message).toBe('Your previous card payment is still pending.');
    expect(topups()).toHaveLength(1);
  });

  test('two top-ups at once cannot pass the 250 USDC day', async () => {
    const { accountId } = await holder();
    const amount = 200_000_000n;
    const q = await quoteTopup(accountId, amount);
    const both = await Promise.allSettled([
      requestTopup(accountId, amount, BigInt(q.maxTotal)),
      requestTopup(accountId, amount, BigInt(q.maxTotal)),
    ]);
    expect(both.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(topups()).toHaveLength(1);
    // the first one done, the day cap counts it: 50 left
    await t.db.update(cardPayments).set({ status: 'done' });
    const e = await refused(requestTopup(accountId, 60_000_000n, 70_000_000n));
    expect(e.message).toBe('You can top up 50 USD more today.');
    expect(topups()).toHaveLength(1);
  });

  test('the fee call pays the fee splitter the escrow rate', async () => {
    const { accountId } = await holder();
    const { b } = await openAndBuild(accountId);
    const [prep] = chain.prepared;
    expect(prep?.purpose).toBe('card_pay');
    expect(prep?.calls).toHaveLength(3);
    const fee = prep?.calls[2] as Call;
    expect(fee.to.toLowerCase()).toBe(relaySettings.usdc);
    expect(fee.value).toBe(0n);
    const d = decodeFunctionData({ abi: erc20Abi, data: fee.data });
    expect(d.functionName).toBe('transfer');
    expect(String(d.args[0]).toLowerCase()).toBe(SPLITTER);
    expect(d.args[1]).toBe(150_000n); // 1.5% of 10 USD
    expect(b.lines).toEqual({
      topupAmount: '10000000',
      hyvraFee: '150000',
      relayFee: '1330000',
      total: '11480000',
    });
    const [op] = await t.db.select().from(cardPayOps);
    expect(op?.fee.toString()).toBe('150000');
  });

  test('a refunded top-up carries its fee as a credit', async () => {
    const { accountId } = await holder();
    const first = await openAndBuild(accountId);
    await land(first.b.hash, 'refund');
    expect(await statusOf(first.p.paymentId)).toBe('refunded');
    const [r1] = await rows();
    expect(r1?.feePaid.toString()).toBe('150000');
    // the next top-up pays no fee: the refunded one's fee is the credit
    chain.relay = 'pending';
    const q2 = await quoteTopup(accountId, A);
    expect(q2).toMatchObject({ hyvraFee: '0', feeCredit: '150000', total: '11330000' });
    const p2 = (await requestTopup(accountId, A, BigInt(q2.maxTotal))) as TopupAnswer;
    const b2 = await buildCardPay(accountId, p2.paymentId);
    expect(chain.prepared[1]?.calls).toHaveLength(2);
    expect(b2.lines.hyvraFee).toBe('0');
  });

  test('the fee credit is used up once: a third top-up after a credit-funded free one pays the full fee', async () => {
    const { accountId } = await holder();
    const first = await openAndBuild(accountId);
    await land(first.b.hash, 'refund');
    expect(await statusOf(first.p.paymentId)).toBe('refunded');
    // top-up 2 is paid by the credit and lands
    const second = await openAndBuild(accountId);
    expect(second.q.hyvraFee).toBe('0');
    expect(second.p.hyvraFee).toBe('0');
    expect(second.b.lines.hyvraFee).toBe('0');
    izTopup = 'pending_payment';
    await land(second.b.hash, 'success');
    izTopup = 'completed';
    await payPass();
    expect(await statusOf(second.p.paymentId)).toBe('done');
    // the credit is spent: top-up 3 is quoted, recorded and built with the full fee
    chain.relay = 'pending';
    const third = await openAndBuild(accountId);
    expect(third.q).toMatchObject({ hyvraFee: '150000', feeCredit: '0' });
    expect(third.b.lines.hyvraFee).toBe('150000');
    expect(chain.prepared.at(-1)?.calls).toHaveLength(3);
  });

  test('a partial fee credit is taken off once at build', async () => {
    const { accountId } = await holder();
    const first = await openAndBuild(accountId);
    await land(first.b.hash, 'refund');
    // a refunded fee of 0.10 (as if the rate was lower then): credit 100000 against a fee of 150000
    await t.db.update(cardPayments).set({ feePaid: '100000' }).where(eq(cardPayments.id, first.p.paymentId));
    chain.relay = 'pending';
    const second = await openAndBuild(accountId);
    expect(second.q).toMatchObject({ hyvraFee: '50000', feeCredit: '100000' });
    expect(second.b.lines.hyvraFee).toBe('50000');
  });

  test('a build that lands after the invoice expired records its fee on the review row', async () => {
    const { accountId } = await holder();
    const { p, b } = await openAndBuild(accountId);
    // the invoice expires with the signed build not yet sent (its nonce has not moved)
    await t.db.update(cardPayments).set({ status: 'expired' }).where(eq(cardPayments.id, p.paymentId));
    await land(b.hash, 'pending');
    expect(await statusOf(p.paymentId)).toBe('review');
    const [r] = await rows();
    expect(r?.feePaid.toString()).toBe('150000');
  });

  test('fee flag off adds no fee call', async () => {
    const { accountId } = await holder();
    // a top-up opened with the fee on, then the flag turned off before the build: no fee call
    const q1 = await quoteTopup(accountId, A);
    const p1 = (await requestTopup(accountId, A, BigInt(q1.maxTotal))) as TopupAnswer;
    cardSettings.directFeeEnabled = false;
    const b1 = await buildCardPay(accountId, p1.paymentId);
    expect(chain.prepared[0]?.calls).toHaveLength(2);
    expect(b1.lines).toMatchObject({ hyvraFee: '0', total: '11330000' });
    // with the flag off from the quote on, no fee is due at all
    await t.db.update(cardPayments).set({ status: 'expired' });
    const q2 = await quoteTopup(accountId, A);
    expect(q2.hyvraFee).toBe('0');
    const p2 = (await requestTopup(accountId, A, BigInt(q2.maxTotal))) as TopupAnswer;
    expect(p2.hyvraFee).toBe('0');
  });

  test('izipay credited completes the top-up', async () => {
    const { accountId } = await holder();
    const { p, b } = await openAndBuild(accountId);
    izTopup = 'pending_payment';
    await land(b.hash, 'success');
    expect(await statusOf(p.paymentId)).toBe('processing');
    izTopup = 'completed';
    await payPass();
    const [r] = await rows();
    expect(r?.status).toBe('done');
    expect(r?.doneAt).not.toBeNull();
  });

  test('izipay rejected after payment goes to review', async () => {
    const { accountId } = await holder();
    const { p, b } = await openAndBuild(accountId);
    izTopup = 'failed';
    await land(b.hash, 'success');
    expect(await statusOf(p.paymentId)).toBe('review');
    expect(alerts.filter((a) => a.includes('card_pay:review'))).toHaveLength(1);
  });

  test('a top-up answer funded from the izipay balance goes to review', async () => {
    const { accountId } = await holder();
    const q = await quoteTopup(accountId, A);
    fundedFrom = 'balance';
    const e = await refused(requestTopup(accountId, A, BigInt(q.maxTotal)));
    expect(e.message).toContain('We are checking the outcome of this payment.');
    expect((await rows()).map((r) => [r.kind, r.status])).toEqual([['topup', 'review']]);
    expect(alerts.filter((a) => a.includes('card_pay:funded_from_balance'))).toHaveLength(1);
  });

  test('the settlement key is never called on a manual top-up', async () => {
    const { accountId } = await holder();
    const { b } = await openAndBuild(accountId);
    izTopup = 'completed';
    await land(b.hash, 'success');
    expect((await rows())[0]?.status).toBe('done');
    expect(settlementCalls).toEqual([]);
  });
});
