import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { type Address, encodeFunctionData, erc20Abi, type Hex } from 'viem';
import { setupTestDb, type TestDb } from '../../../test/db-setup';
import { depositData, relayOrder } from '../../../test/relay-order';
import { epochRoutes, kv } from '../../db/schema';
import type { RelayQuote } from '../relay/client';
import { floatDeps, refillIfNeeded } from './float';
import type { HlClient } from './hlClient';

let t: TestDb;
const saved = { ...floatDeps };
const REWARDS = '0x2222222222222222222222222222222222222222' as Address;
const BRIDGE = '0x3333333333333333333333333333333333333333' as Address;
const DEPOSITORY = '0x4cd00e387622c35bddb9b4c962c136462338bc31';
const USDC = '0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65';
const E = 7;
const TOTAL = 40_000_000n;

/** Shape of the live 99901 -> 1337 quote (chain-facts F31). */
function quote(
  amount: bigint,
  o: {
    recipient?: string;
    spender?: string;
    target?: string;
    approve?: bigint;
    out?: bigint;
    orderRecipient?: string;
    depositor?: string;
    orderMin?: bigint;
  } = {},
): RelayQuote {
  return {
    steps: [
      {
        id: 'approve',
        kind: 'transaction',
        items: [
          {
            data: {
              to: USDC,
              chainId: 99901,
              value: '0',
              data: encodeFunctionData({
                abi: erc20Abi,
                functionName: 'approve',
                args: [(o.spender ?? DEPOSITORY) as Address, o.approve ?? amount],
              }),
            },
          },
        ],
      },
      {
        id: 'deposit',
        kind: 'transaction',
        items: [
          {
            data: {
              to: o.target ?? DEPOSITORY,
              chainId: 99901,
              value: '0',
              data: depositData(o.depositor ?? BRIDGE, USDC, amount),
            },
          },
        ],
      },
    ],
    fees: {},
    details: {
      recipient: o.recipient ?? REWARDS,
      currencyIn: { amount: amount.toString() },
      currencyOut: { amount: (o.out ?? (amount * 9964n) / 100n).toString() },
    },
    protocol: relayOrder({
      user: BRIDGE,
      recipient: o.orderRecipient ?? REWARDS,
      amount,
      originChain: 'elysium',
      destinationChain: 'hyperliquid',
      originCurrency: USDC,
      destinationCurrency: '0x00000000000000000000000000000000',
      minimumOut: o.orderMin ?? (amount * 9764n) / 100n,
      depository: DEPOSITORY,
    }),
  } as RelayQuote;
}

let bal = 0n;
let draws: Array<{ epoch: number; amount: bigint }> = [];
let sends: RelayQuote[] = [];
let q: (amount: bigint) => RelayQuote = (a) => quote(a);

beforeAll(async () => {
  t = await setupTestDb();
});
beforeEach(async () => {
  await t.reset();
  bal = 0n;
  draws = [];
  sends = [];
  q = (a) => quote(a);
  await t.db
    .insert(epochRoutes)
    .values({ epoch: E, route: 'hypercore:USDC', usd: TOTAL.toString(), units: TOTAL.toString() });
  Object.assign(floatDeps, {
    rewardsAddress: () => REWARDS,
    bridgeAddress: () => BRIDGE,
    hl: () =>
      ({ info: async () => ({ withdrawable: (Number(bal) / 1e6).toFixed(6) }) }) as unknown as HlClient,
    bridgeHeadroom: async () => 500_000_000n,
    draw: async (epoch: number, amount: bigint) => {
      draws.push({ epoch, amount });
      return `0x${'d'.repeat(64)}` as Hex;
    },
    quote: async (p: { amountMicros: bigint }) => q(p.amountMicros),
    sendQuote: async (x: RelayQuote) => {
      sends.push(x);
      bal += TOTAL;
      return [`0x${'e'.repeat(64)}` as Hex];
    },
  });
});
afterAll(async () => {
  Object.assign(floatDeps, saved);
  await t.close();
});

describe('float', () => {
  test('refill bounded and calldata checked', async () => {
    // enough float: no bridge
    bal = 30_000_000n;
    expect(await refillIfNeeded(E, 25_000_000n)).toBe('skipped_sufficient');
    expect(draws.length).toBe(0);
    // short: draws exactly the route total, once
    bal = 1_000_000n;
    expect(await refillIfNeeded(E, 35_000_000n)).toBe('refilled');
    expect(draws).toEqual([{ epoch: E, amount: TOTAL }]);
    expect(sends.length).toBe(1);
    const [r] = await t.db.select().from(epochRoutes).where(eq(epochRoutes.epoch, E));
    expect(r?.tx).toBe(`0x${'d'.repeat(64)}`);
    bal = 0n;
    expect(await refillIfNeeded(E, 35_000_000n)).toBe('refilled'); // at most once per epoch
    expect(draws.length).toBe(1);
  });

  test('over the vault bridge cap: no draw', async () => {
    floatDeps.bridgeHeadroom = async () => TOTAL - 1n;
    expect(await refillIfNeeded(E, 5_000_000n)).toBe('refill_failed');
    expect(draws.length).toBe(0);
  });

  for (const [name, bad] of [
    ['recipient not the rewards account', { recipient: BRIDGE }],
    ['approve to an unknown spender', { spender: BRIDGE }],
    ['approve above the amount', { approve: TOTAL + 1n }],
    ['call to an unknown contract', { target: BRIDGE }],
    ['output too low', { out: TOTAL * 90n }],
    // BACKLOG 47: a lying Relay echoes the rewards account in details but binds the deposit to another order
    ['order pays another recipient', { orderRecipient: BRIDGE }],
    ['deposit from another depositor', { depositor: REWARDS }],
    ['order minimum output too low', { orderMin: TOTAL * 90n }],
  ] as const) {
    test(`bad quote refused: ${name}`, async () => {
      q = (a) => quote(a, bad);
      expect(await refillIfNeeded(E, 5_000_000n)).toBe('refill_failed');
      expect(sends.length).toBe(0);
      // the drawn amount stays on the bridge key; a later pass retries only the bridge, never a second draw
      q = (a) => quote(a);
      expect(await refillIfNeeded(E, 5_000_000n)).toBe('refilled');
      expect(draws.length).toBe(1);
      expect(sends.length).toBe(1);
    });
  }

  test('wrong input amount refused', async () => {
    q = (a) => quote(a + 1n);
    expect(await refillIfNeeded(E, 5_000_000n)).toBe('refill_failed');
    expect(sends.length).toBe(0);
    const [s] = await t.db
      .select()
      .from(kv)
      .where(eq(kv.key, `hyper:refill:${E}`));
    expect((s?.value as { status: string } | undefined)?.status).toBe('drawn');
  });
});
