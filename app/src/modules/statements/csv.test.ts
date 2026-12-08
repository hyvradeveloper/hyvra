import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { setupTestDb, type TestDb } from '../../../test/db-setup';
import { AppError } from '../../lib/errors';
import { closeRedis } from '../../lib/redis';
import { makeAccount } from '../risk/testkit';
import { csvCell, toCsv } from './csv';
import { MAX_ROWS, statement } from './statement';

let t: TestDb;
beforeAll(async () => {
  t = await setupTestDb();
  await t.reset();
});
afterAll(async () => {
  await t.close();
  await closeRedis();
});

/** Minimal RFC 4180 reader for the round trip. */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i] as string;
    if (q) {
      if (c === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (c === '"') q = false;
      else cell += c;
    } else if (c === '"') q = true;
    else if (c === ',') {
      row.push(cell);
      cell = '';
    } else if (c === '\r' && text[i + 1] === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
      i++;
    } else cell += c;
  }
  return rows;
}

describe('csv', () => {
  test('csv.test.ts: quoting and injection (PARSE-2)', () => {
    expect(csvCell('plain')).toBe('plain');
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell('line\nbreak')).toBe('"line\nbreak"');
    for (const bad of ['=1+1', '+1+1', '-1+1', '@SUM(A1)', '=HYPERLINK("http://x")', '\t=1', '\r=1'])
      expect(csvCell(bad).replace(/^"/, '').startsWith("'")).toBe(true);
    // a plain signed decimal is data, not a formula
    expect(csvCell('-12.5')).toBe('-12.5');
    expect(csvCell('12')).toBe('12');
    const rows = [
      {
        at: '2026-12-12T10:00:00.000Z',
        kind: 'card_txn' as const,
        amount: '-9.99',
        asset: 'USD',
        ref: 'card:=cmd|"/c calc"!A0',
        status: 'settled',
      },
      {
        at: '2026-12-12T10:01:00.000Z',
        kind: 'pay_in' as const,
        amount: '1',
        asset: 'USDC',
        ref: '0xaa:1',
        status: 'a,b\r\nc',
      },
    ];
    const text = toCsv(rows);
    expect(text.endsWith('\r\n')).toBe(true);
    const parsed = parseCsv(text);
    expect(parsed[0]).toEqual(['at', 'kind', 'amount', 'asset', 'ref', 'status']);
    expect(parsed[1]).toEqual([
      '2026-12-12T10:00:00.000Z',
      'card_txn',
      '-9.99',
      'USD',
      'card:=cmd|"/c calc"!A0',
      'settled',
    ]);
    expect(parsed[2]?.[5]).toBe('a,b\r\nc');
    expect(parsed.every((r) => r.length === 6)).toBe(true);
  });

  test('csv.test.ts: limits', async () => {
    const a = await makeAccount(t.db, 1);
    const from = new Date('2026-01-01T00:00:00Z');
    // 366 days is allowed, 367 is refused (400)
    await statement(a.id, from, new Date(from.getTime() + 366 * 86_400_000));
    const long = await statement(a.id, from, new Date(from.getTime() + 367 * 86_400_000)).catch((e) => e);
    expect(long).toBeInstanceOf(AppError);
    expect((long as AppError).status).toBe(400);
    const back = await statement(a.id, from, from).catch((e) => e);
    expect((back as AppError).status).toBe(400);
    // more than 50,000 rows: 413
    await t.sql.unsafe(
      `insert into account_transfers (chain_id, tx_hash, log_index, account_id, kind, counterparty, amount, block_number, at)
       select 99901, '0x' || lpad(to_hex(g), 64, '0'), 0, '${a.id}', 'fund_in', '\\x0000000000000000000000000000000000000009'::bytea, 1, g, '2026-02-01T00:00:00Z'::timestamptz + (g || ' seconds')::interval
       from generate_series(1, ${MAX_ROWS + 1}) g`,
    );
    const big = await statement(a.id, from, new Date('2026-03-01T00:00:00Z')).catch((e) => e);
    expect(big).toBeInstanceOf(AppError);
    expect((big as AppError).status).toBe(413);
    const ok = await statement(a.id, from, new Date('2026-02-01T00:00:10Z'));
    expect(ok.rows.length).toBe(9);
  }, 60_000);
});
