import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { type Address, zeroAddress } from 'viem';
import { setupTestDb, type TestDb } from '../../../test/db-setup';
import { accounts } from '../../db/schema';
import { AppError } from '../../lib/errors';
import { closeRedis, getRedis } from '../../lib/redis';
import { addr, makeAccount } from '../risk/testkit';
import {
  buildClaimNumber,
  drawNumber,
  NUMBER_MAX,
  NUMBER_MIN,
  numberDeps,
  parseNumber,
  pickFreeNumber,
} from './numbers';

let t: TestDb;
const saved = { ...numberDeps };
const onChain = new Map<string, Address>();
const chainNumbers = new Map<string, number>();
const REG = addr(0xbeef);

beforeAll(async () => {
  t = await setupTestDb();
});
beforeEach(async () => {
  await t.reset();
  const held = await getRedis().keys('pay:num:*');
  if (held.length > 0) await getRedis().del(...held);
  onChain.clear();
  chainNumbers.clear();
  Object.assign(numberDeps, {
    registry: () => REG,
    accountOf: async (n: string) => onChain.get(n) ?? zeroAddress,
    numberOf: async (a: Address) => chainNumbers.get(a.toLowerCase()) ?? 0,
    prepare: async () => ({
      id: crypto.randomUUID(),
      userOp: {} as never,
      hash: `0x${'11'.repeat(32)}` as const,
      challenge: 'c',
      sponsored: true,
    }),
  });
});
afterEach(() => Object.assign(numberDeps, saved));
afterAll(async () => {
  await t.close();
  await closeRedis();
});

describe('numbers', () => {
  test('numbers.test.ts: format and uniformity', () => {
    const N = 100_000;
    const BUCKETS = 90; // one per million: expected N/90 each
    const counts = new Array<number>(BUCKETS).fill(0);
    for (let i = 0; i < N; i++) {
      const n = drawNumber();
      expect(n >= NUMBER_MIN && n <= NUMBER_MAX).toBe(true);
      const b = Math.floor((n - NUMBER_MIN) / 1_000_000);
      counts[b] = (counts[b] as number) + 1;
    }
    for (let i = 0; i < 50; i++) expect(String(drawNumber())).toMatch(/^[1-9]\d{7}$/);
    const e = N / BUCKETS;
    const chi = counts.reduce((acc, c) => acc + (c - e) ** 2 / e, 0);
    // df = 89: mean 89, p(chi > 160) is about 1e-5; a modulo-biased or broken draw lands far above
    expect(chi).toBeLessThan(160);
    // rejection sampling: a draw at or above the largest multiple of the span is thrown away, never folded
    const seq = [0xffffffff, 0];
    const fake = () => {
      const b = Buffer.alloc(4);
      b.writeUInt32BE(seq.shift() as number);
      return b;
    };
    expect(drawNumber(fake)).toBe(NUMBER_MIN);
    expect(parseNumber('HYVRA-12345678')).toBe('12345678');
    expect(parseNumber(' 1234 5678 ')).toBe('12345678');
    expect(parseNumber('01234567')).toBeNull();
    expect(parseNumber('123456789')).toBeNull();
  });

  test('pick skips numbers taken in the index, on chain, or held by another pick', async () => {
    const a = await makeAccount(t.db, 1);
    await t.db.update(accounts).set({ number: '11111111' }).where(eq(accounts.id, a.id));
    onChain.set('22222222', addr(9));
    const draws = [11111111, 22222222, 33333333, 33333333, 44444444];
    numberDeps.draw = () => draws.shift() as number;
    expect(await pickFreeNumber()).toBe('33333333');
    expect(await pickFreeNumber()).toBe('44444444'); // 33333333 is held, never handed out twice
  });

  test('numbers.test.ts: one per account', async () => {
    const a = await makeAccount(t.db, 1);
    numberDeps.draw = () => 55555555;
    const r = await buildClaimNumber(a.id);
    expect(r.number).toBe('55555555');
    // the index already has one
    await t.db.update(accounts).set({ number: '55555555' }).where(eq(accounts.id, a.id));
    await expect(buildClaimNumber(a.id)).rejects.toThrow('already has a number');
    // the chain already has one (index behind)
    const b = await makeAccount(t.db, 2);
    chainNumbers.set(addr(2).toLowerCase(), 66666666);
    await expect(buildClaimNumber(b.id)).rejects.toThrow('already has a number');
  });

  test('taken between pick and build: NUMBER_TAKEN_RETRY, then the next build picks another', async () => {
    const a = await makeAccount(t.db, 1);
    const draws = [77777777, 88888888];
    numberDeps.draw = () => draws.shift() as number;
    numberDeps.prepare = async () => {
      onChain.set('77777777', addr(5)); // someone else mined register(77777777) meanwhile
      throw new Error('execution reverted');
    };
    const err = await buildClaimNumber(a.id).catch((e) => e);
    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).message).toStartWith('NUMBER_TAKEN_RETRY');
    numberDeps.prepare = (async () => ({
      id: crypto.randomUUID(),
      userOp: {} as never,
      hash: `0x${'22'.repeat(32)}` as const,
      challenge: 'c',
      sponsored: false,
    })) as never;
    expect((await buildClaimNumber(a.id)).number).toBe('88888888');
  });
});
