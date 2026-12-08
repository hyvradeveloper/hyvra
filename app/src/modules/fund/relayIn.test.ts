import { afterEach, describe, expect, test } from 'bun:test';
import { encodeFunctionData, erc20Abi } from 'viem';
import { depositData, relayOrder } from '../../../test/relay-order';
import { AppError } from '../../lib/errors';
import {
  assertRelayInQuoteIsSafe,
  RELAY_QUOTE_TTL_SEC,
  type RelayInQuote,
  relayInDeps,
  relayInQuote,
} from './relayIn';

const ACCOUNT = '0x1111111111111111111111111111111111111234';
const DEPOSITORY = '0x4cd00e387622c35bddb9b4c962c136462338bc31';
const HEVM_USDC = '0xb88339cb7199b77e23db6e890353e22632ba630f';
const ELY_USDC = '0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65';
const AMOUNT = 10_000_000n;
const approve = (spender: string, amount: bigint) =>
  encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [spender as `0x${string}`, amount] });

/** The live shape of chain-facts F33 (Relay quote 999 USDC -> 99901 USDC, 2026-12-08). */
function goodQuote(): RelayInQuote {
  return {
    steps: [
      {
        id: 'approve',
        kind: 'transaction',
        items: [{ data: { to: HEVM_USDC, data: approve(DEPOSITORY, AMOUNT), value: '0', chainId: 999 } }],
      },
      {
        id: 'deposit',
        kind: 'transaction',
        items: [
          {
            data: { to: DEPOSITORY, data: depositData(ACCOUNT, HEVM_USDC, AMOUNT), value: '0', chainId: 999 },
          },
        ],
      },
    ],
    fees: { relayer: { amountUsd: '0.032563' } },
    details: {
      recipient: ACCOUNT,
      currencyIn: { currency: { chainId: 999, address: HEVM_USDC }, amount: '10000000' },
      currencyOut: { currency: { chainId: 99901, address: ELY_USDC }, amount: '9967433' },
      timeEstimate: 1,
    },
    protocol: relayOrder({
      user: ACCOUNT,
      recipient: ACCOUNT,
      amount: AMOUNT,
      originChain: 'hyperevm',
      destinationChain: 'elysium',
      originCurrency: HEVM_USDC,
      destinationCurrency: ELY_USDC,
      minimumOut: 9_768_092n,
      depository: DEPOSITORY,
    }),
  } as RelayInQuote;
}
const NOW = 1_800_000_000_000;
const check = (q: RelayInQuote, quotedAtMs = NOW) =>
  assertRelayInQuoteIsSafe(q, { amountMicros: AMOUNT, account: ACCOUNT, quotedAtMs, nowMs: NOW });

const saved = { ...relayInDeps };
afterEach(() => Object.assign(relayInDeps, saved));

describe('relay in', () => {
  test('a quote of the live shape passes', () => {
    expect(() => check(goodQuote())).not.toThrow();
  });

  type Tx = { to: string; data: string; value: string; chainId: number };
  const tx = (q: RelayInQuote, step: number): Tx =>
    (q.steps[step] as { items: Array<{ data: Tx }> }).items[0]?.data as Tx;
  const OTHER = '0x3333333333333333333333333333333333333333';
  // biome-ignore lint/suspicious/noExplicitAny: test reaches into the passthrough protocol block
  const ord = (q: RelayInQuote): any => (q.protocol as { v2: unknown }).v2;
  const pay = (q: RelayInQuote) => ord(q).orderData.output.payments[0];
  const cases: Array<[string, (q: RelayInQuote) => number | undefined]> = [
    [
      'origin chain',
      (q) => {
        q.details.currencyIn.currency.chainId = 42161;
        return undefined;
      },
    ],
    [
      'destination chain',
      (q) => {
        q.details.currencyOut.currency.chainId = 99801;
        return undefined;
      },
    ],
    [
      'origin currency',
      (q) => {
        q.details.currencyIn.currency.address = OTHER;
        return undefined;
      },
    ],
    [
      'destination currency',
      (q) => {
        q.details.currencyOut.currency.address = OTHER;
        return undefined;
      },
    ],
    [
      'recipient',
      (q) => {
        q.details.recipient = OTHER;
        return undefined;
      },
    ],
    [
      'input amount',
      (q) => {
        q.details.currencyIn.amount = '10000001';
        return undefined;
      },
    ],
    [
      'output too low',
      (q) => {
        q.details.currencyOut.amount = '9000000';
        return undefined;
      },
    ],
    [
      'unknown target',
      (q) => {
        tx(q, 1).to = OTHER;
        return undefined;
      },
    ],
    [
      'approve spender',
      (q) => {
        tx(q, 0).data = approve(OTHER, AMOUNT);
        return undefined;
      },
    ],
    [
      'approve above amount',
      (q) => {
        tx(q, 0).data = approve(DEPOSITORY, AMOUNT + 1n);
        return undefined;
      },
    ],
    [
      'native value',
      (q) => {
        tx(q, 1).value = '1';
        return undefined;
      },
    ],
    [
      'tx on another chain',
      (q) => {
        tx(q, 1).chainId = 99901;
        return undefined;
      },
    ],
    ['expired', () => NOW - RELAY_QUOTE_TTL_SEC * 1000 - 1],
    // BACKLOG 47: Relay lies in the quote; details.recipient still names the account
    ['order missing', (q) => void delete (q as { protocol?: unknown }).protocol],
    [
      'order recipient',
      (q) => {
        ord(q).orderData.output.payments[0].recipient = OTHER;
        return undefined;
      },
    ],
    [
      'order output chain',
      (q) => {
        ord(q).orderData.output.chainId = 'base';
        return undefined;
      },
    ],
    [
      'order output currency',
      (q) => {
        ord(q).orderData.output.payments[0].currency = OTHER;
        return undefined;
      },
    ],
    [
      'order minimum too low',
      (q) => {
        ord(q).orderData.output.payments[0].minimumAmount = '9000000';
        return undefined;
      },
    ],
    ['order output calls', (q) => void ord(q).orderData.output.calls.push({ to: OTHER })],
    [
      'order second payment',
      (q) => void ord(q).orderData.output.payments.push({ ...pay(q), recipient: OTHER }),
    ],
    [
      'order refund to a third party',
      (q) => {
        ord(q).orderData.inputs[0].refunds[0].recipient = OTHER;
        return undefined;
      },
    ],
    [
      'order input amount',
      (q) => {
        ord(q).orderData.inputs[0].payment.amount = '1';
        return undefined;
      },
    ],
    [
      'order depository',
      (q) => {
        ord(q).paymentDetails.depository = OTHER;
        return undefined;
      },
    ],
    [
      'deposit id',
      (q) => {
        tx(q, 1).data = depositData(ACCOUNT, HEVM_USDC, AMOUNT, `0x${'ab'.repeat(32)}`);
        return undefined;
      },
    ],
    [
      'deposit depositor',
      (q) => {
        tx(q, 1).data = depositData(OTHER, HEVM_USDC, AMOUNT);
        return undefined;
      },
    ],
    [
      'deposit amount',
      (q) => {
        tx(q, 1).data = depositData(ACCOUNT, HEVM_USDC, AMOUNT - 1n);
        return undefined;
      },
    ],
    [
      'deposit token',
      (q) => {
        tx(q, 1).data = depositData(ACCOUNT, ELY_USDC, AMOUNT);
        return undefined;
      },
    ],
    [
      'deposit undecodable',
      (q) => {
        tx(q, 1).data = '0xe8017952';
        return undefined;
      },
    ],
    [
      'second deposit',
      (q) => void (q.steps[1] as { items: unknown[] }).items.push({ data: { ...tx(q, 1) } }),
    ],
  ];
  for (const [name, mutate] of cases)
    test(`relayIn.test.ts: unsafe quote refused ${name}`, () => {
      const q = goodQuote();
      const at = mutate(q);
      expect(() => check(q, at ?? NOW)).toThrow(AppError);
    });

  test('at exactly the TTL it still passes; relayInQuote sends our request and returns the checked txs', async () => {
    expect(() => check(goodQuote(), NOW - RELAY_QUOTE_TTL_SEC * 1000)).not.toThrow();
    let sent: Record<string, unknown> = {};
    relayInDeps.nowMs = () => NOW;
    relayInDeps.fetch = async (_u: string, init?: RequestInit) => {
      sent = JSON.parse(String(init?.body));
      return new Response(JSON.stringify(goodQuote()), { status: 200 });
    };
    const v = await relayInQuote(ACCOUNT, AMOUNT);
    expect(sent).toMatchObject({
      user: ACCOUNT,
      recipient: ACCOUNT,
      originChainId: 999,
      destinationChainId: 99901,
      originCurrency: HEVM_USDC,
      destinationCurrency: ELY_USDC,
      amount: '10000000',
      tradeType: 'EXACT_INPUT',
    });
    expect(v.txs.map((x) => x.label)).toEqual(['approve', 'deposit']);
    expect(v.expiresAt).toBe(new Date(NOW + RELAY_QUOTE_TTL_SEC * 1000).toISOString());
    expect(v.amountOut).toBe('9967433');
    relayInDeps.fetch = async () => {
      const q = goodQuote();
      q.details.recipient = '0x2222222222222222222222222222222222222222';
      return new Response(JSON.stringify(q), { status: 200 });
    };
    await expect(relayInQuote(ACCOUNT, AMOUNT)).rejects.toThrow('recipient');
    // a lying Relay: details.recipient is the account, the order it binds pays someone else
    relayInDeps.fetch = async () => {
      const q = goodQuote();
      ord(q).orderData.output.payments[0].recipient = OTHER;
      return new Response(JSON.stringify(q), { status: 200 });
    };
    await expect(relayInQuote(ACCOUNT, AMOUNT)).rejects.toThrow('order recipient differs');
  });
});
