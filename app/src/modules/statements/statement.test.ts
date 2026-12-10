import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { parseUnits } from 'viem';
import { setupTestDb, type TestDb } from '../../../test/db-setup';
import {
  accountTransfers,
  cardPayments,
  cardPayOps,
  cards,
  cardTxns,
  reloadOrders,
  rewardLeaves,
} from '../../db/schema';
import { closeRedis } from '../../lib/redis';
import { DEADLINE_SEC } from '../reload/quote';
import { rewardSettings } from '../rewards/tiers';
import { addr, makeAccount } from '../risk/testkit';
import { toCsv } from './csv';
import { siteRow } from './router';
import { type RawRow, STATEMENT_KINDS, statement, statementRows, totalsOf } from './statement';

let t: TestDb;
beforeAll(async () => {
  t = await setupTestDb();
});
beforeEach(() => t.reset());
afterAll(async () => {
  await t.close();
  await closeRedis();
});

/** Deterministic PRNG (mulberry32) so a failing seed can be replayed. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let x = Math.imul(a ^ (a >>> 15), 1 | a);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

describe('statements', () => {
  test('statement.test.ts: totals fuzz', () => {
    const assets: Array<[string, number]> = [
      ['USDC', 6],
      ['HYPE', 18],
      ['kHYPE', 18],
      ['EUR', 6],
    ];
    for (let seed = 1; seed <= 300; seed++) {
      const r = rng(seed);
      const n = Math.floor(r() * 60);
      const rows: RawRow[] = Array.from({ length: n }, (_, i) => {
        const [asset, decimals] = assets[Math.floor(r() * assets.length)] as [string, number];
        const mag = BigInt(Math.floor(r() * 2 ** 31)) * BigInt(Math.floor(r() * 2 ** 31)) + BigInt(i);
        return {
          at: new Date(1_700_000_000_000 + Math.floor(r() * 1e9)).toISOString(),
          kind: STATEMENT_KINDS[Math.floor(r() * STATEMENT_KINDS.length)] as RawRow['kind'],
          raw: r() < 0.5 ? -mag : mag,
          decimals,
          asset,
          ref: `r${i}`,
          status: 'x',
        };
      });
      const totals = totalsOf(rows);
      const expected = new Map<string, bigint>();
      for (const row of rows) expected.set(row.asset, (expected.get(row.asset) ?? 0n) + row.raw);
      expect(Object.keys(totals).sort()).toEqual([...expected.keys()].sort());
      for (const [asset, sum] of expected) {
        const dec = (assets.find((a) => a[0] === asset) as [string, number])[1];
        // totals parse back to the exact integer sum: decimal strings from integers, no floats
        expect(parseUnits(totals[asset] as string, dec)).toBe(sum);
      }
    }
  });

  test('rows from indexed tables, signed, sorted by time then ref, range [from, to)', async () => {
    const a = await makeAccount(t.db, 1);
    const b = await makeAccount(t.db, 2);
    const T = Date.parse('2026-12-12T10:00:00Z');
    await t.db.insert(reloadOrders).values([
      {
        id: 1n,
        accountId: a.id,
        amount: '50000000',
        fee: '500000',
        status: 'filled',
        deadline: new Date(T + DEADLINE_SEC * 1000),
      },
      {
        id: 2n,
        accountId: a.id,
        amount: '20000000',
        fee: '200000',
        status: 'refunded',
        deadline: new Date(T + 3600_000 + DEADLINE_SEC * 1000),
      },
      {
        id: 3n,
        accountId: b.id,
        amount: '1',
        fee: '0',
        status: 'open',
        deadline: new Date(T + DEADLINE_SEC * 1000),
      },
    ]);
    const [card] = await t.db
      .insert(cards)
      .values({ accountId: a.id, provider: 'mock', status: 'issued' })
      .returning();
    // BACKLOG 71.4: the feed's sign: a purchase is negative, the reload credit and a merchant refund positive
    await t.db.insert(cardTxns).values([
      {
        id: 'tx1',
        cardId: card?.id as string,
        at: new Date(T + 60_000),
        amount: '-9990000',
        currency: 'USD',
        mcc: '5812',
        status: 'settled',
      },
      {
        id: 'tx0',
        cardId: card?.id as string,
        at: new Date(T + 30_000),
        amount: '20000000',
        currency: 'USD',
        status: 'settled',
      },
      {
        id: 'tx2',
        cardId: card?.id as string,
        at: new Date(T + 90_000),
        amount: '1500000',
        currency: 'USD',
        mcc: '5812',
        status: 'settled',
      },
    ]);
    await t.db.insert(accountTransfers).values([
      {
        chainId: 99901,
        txHash: '0xaa',
        logIndex: 1,
        accountId: a.id,
        kind: 'pay_in',
        counterparty: addr(2),
        amount: '12340000',
        blockNumber: 1,
        at: new Date(T + 120_000),
      },
      {
        chainId: 99901,
        txHash: '0xaa',
        logIndex: 0,
        accountId: a.id,
        kind: 'pay_out',
        counterparty: addr(2),
        amount: '1000000',
        blockNumber: 1,
        at: new Date(T + 120_000),
      },
      {
        chainId: 99901,
        txHash: '0xbb',
        logIndex: 0,
        accountId: a.id,
        kind: 'fund_in',
        counterparty: addr(9),
        amount: '5',
        blockNumber: 2,
        at: new Date(T + 86_400_000 * 3),
      },
    ]);
    const saved = rewardSettings.launchEpochStart;
    rewardSettings.launchEpochStart = '2026-12-11T15:00:00.000Z';
    await t.db.insert(rewardLeaves).values([
      {
        epoch: 1,
        accountId: a.id,
        route: 'elysium:HYPE',
        usd: '1000000',
        units: '17000000000000000',
        status: 'claimed',
      },
      {
        epoch: 1,
        accountId: a.id,
        route: 'hypercore:USDC',
        usd: '500000',
        units: '500000',
        status: 'posted',
      },
    ]);
    try {
      const s = await statement(a.id, new Date(T - 86_400_000), new Date(T + 86_400_000));
      expect(s.rows.map((r) => [r.kind, r.amount, r.asset])).toEqual([
        ['reload', '-50', 'USDC'],
        ['reload_fee', '-0.5', 'USDC'],
        ['card_reload', '20', 'USD'],
        ['card_txn', '-9.99', 'USD'],
        ['card_refund', '1.5', 'USD'],
        ['pay_out', '-1', 'USDC'],
        ['pay_in', '12.34', 'USDC'],
        ['reload', '-20', 'USDC'],
        ['reload_fee', '-0.2', 'USDC'],
        ['refund', '20.2', 'USDC'],
        ['reward_claim', '0.017', 'HYPE'],
        ['reward_hl', '0.5', 'USDC'],
      ]);
      expect(s.rows.every((r) => !r.ref.includes(b.id))).toBe(true);
      expect(s.totals).toEqual({ USDC: '-38.66', USD: '11.51', HYPE: '0.017' });
      // BACKLOG 71.4: the CSV and the site rows carry the same signs: the reload credit is a positive "Reload" row
      const csv = toCsv(s.rows);
      expect(csv).toContain(',card_reload,20,USD,card:tx0,settled\r\n');
      expect(csv).toContain(',card_txn,-9.99,USD,card:tx1,settled\r\n');
      expect(csv).toContain(',card_refund,1.5,USD,card:tx2,settled\r\n');
      const site = (await statementRows(a.id, new Date(T - 86_400_000), new Date(T + 86_400_000))).map(
        siteRow,
      );
      const byRef = (ref: string) => site.find((r) => r.ref === ref);
      expect([byRef('card:tx0')?.title, byRef('card:tx0')?.amount.raw]).toEqual(['Reload', '20000000']);
      expect([byRef('card:tx1')?.title, byRef('card:tx1')?.amount.raw]).toEqual([
        'Card purchase',
        '-9990000',
      ]);
      expect([byRef('card:tx2')?.title, byRef('card:tx2')?.amount.raw]).toEqual(['Card refund', '1500000']);
      // the fund_in three days later is outside the range
      expect(s.rows.some((r) => r.kind === 'fund_in')).toBe(false);
    } finally {
      rewardSettings.launchEpochStart = saved;
    }
  });

  test('a direct payment is listed once with its fees', async () => {
    const a = await makeAccount(t.db, 7);
    const T = Date.parse('2026-12-12T10:00:00Z');
    const [card] = await t.db
      .insert(cards)
      .values({ accountId: a.id, provider: 'mock', status: 'issued' })
      .returning();
    const [pay] = await t.db
      .insert(cardPayments)
      .values({
        accountId: a.id,
        cardId: card?.id as string,
        kind: 'topup',
        status: 'done',
        amount: '10000000',
        onCardAmount: '7750000',
        feeDue: '150000',
        feePaid: '150000',
        network: 'tron',
        paymentId: 'pay_st1',
        payAddress: 'TKzxdSv2FZKQrEqkKVgp5DcwEXBEKMg2Ax',
        payAmount: '10',
        invoiceExpiresAt: new Date(T + 1800_000),
      })
      .returning();
    const TX = `0x${'ab'.repeat(32)}` as const;
    const OTHER = `0x${'cd'.repeat(32)}` as const;
    const build = (hash: string, result: string | null, txHash: `0x${string}` | null) => ({
      paymentId: pay?.id as string,
      userOpHash: hash as `0x${string}`,
      nonce: '0',
      relayRequestId: `req_${hash.slice(-4)}`,
      amountIn: '11330000',
      fee: '150000',
      result,
      txHash,
      createdAt: new Date(T),
    });
    // one build landed; a rebuild of the same nonce that never landed lists nothing
    await t.db
      .insert(cardPayOps)
      .values([build(`0x${'e1'.repeat(32)}`, 'landed', TX), build(`0x${'e2'.repeat(32)}`, 'dead', null)]);
    // the indexer saw the landed operation's USDC sends as plain sends (to the Relay depository); and one real send
    const send = (txHash: string, logIndex: number, amount: string) => ({
      chainId: 99901,
      txHash,
      logIndex,
      accountId: a.id,
      kind: 'pay_out',
      counterparty: addr(0x4cd),
      amount,
      blockNumber: 10,
      at: new Date(T + 5_000),
    });
    await t.db
      .insert(accountTransfers)
      .values([send(TX, 1, '11330000'), send(TX, 3, '150000'), send(OTHER, 0, '2000000')]);
    const rows = await statementRows(a.id, new Date(T - 60_000), new Date(T + 3600_000));
    expect(rows.map((r) => [r.kind, r.raw])).toEqual([
      ['card_topup', -10_000_000n],
      ['card_pay_fee', -150_000n],
      ['relay_fee', -1_330_000n],
      ['pay_out', -2_000_000n],
    ]);
    expect(rows.filter((r) => r.ref.includes(TX))).toHaveLength(3);
    expect(rows.find((r) => r.kind === 'card_topup')?.status).toBe('done');
  });
});
