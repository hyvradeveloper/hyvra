import { afterAll, describe, expect, test } from 'bun:test';
import pino from 'pino';
import { getRedis } from '../../lib/redis';
import {
  CONSTANT_PRICE_AT,
  hypePrice,
  PRICE_MAX_AGE_S,
  priceFresh,
  pullLiveHypePrice,
  setLiveHypePrice,
} from '../accounts/sponsor';
import { guardDeps, priceGuard } from './guard';
import { HYPE_POOLS } from './pools';
import { decodePrice, HYPE_PRICE_KEY, priceDeps, priceJob, refreshHypePrice } from './price';

const savedGuard = priceDeps.guard;
afterAll(async () => {
  priceDeps.guard = savedGuard;
  setLiveHypePrice(null);
  await getRedis().del(HYPE_PRICE_KEY);
});

describe('sponsor live HYPE price (audit fix L-6)', () => {
  test('sponsorship still allowed after 15 minutes with a fresh live price, refused when it is too old', async () => {
    const boot = CONSTANT_PRICE_AT.getTime();
    const later = new Date(boot + 15 * 60_000);
    // without a live price the boot-time constant is stale after 10 min
    setLiveHypePrice(null);
    expect(priceFresh(hypePrice(later).at, later)).toBe(false);
    // the worker's guarded TWAP lands in Redis; the API pulls it
    priceDeps.guard = async () => ({ ok: true, twapUsdPerUnitE18: 58_123_456n, poolsAgreeBps: 4 });
    const p = await refreshHypePrice(new Date(later.getTime() - 30_000));
    expect(p?.usdMicros).toBe(58_123_456n);
    expect(decodePrice(await getRedis().get(HYPE_PRICE_KEY))?.usdMicros).toBe(58_123_456n);
    await pullLiveHypePrice(later.getTime() + 60_000);
    const got = hypePrice(later);
    expect(got.usdMicros).toBe(58_123_456n);
    expect(priceFresh(got.at, later)).toBe(true);
    const tooOld = new Date(got.at.getTime() + PRICE_MAX_AGE_S * 1000 + 1);
    expect(priceFresh(hypePrice(tooOld).at, tooOld)).toBe(false);
  });
  test('a failing guard publishes nothing', async () => {
    await getRedis().del(HYPE_PRICE_KEY);
    priceDeps.guard = async () => ({ ok: false, reason: 'pools_disagree' });
    expect(await refreshHypePrice()).toBeNull();
    expect(await getRedis().get(HYPE_PRICE_KEY)).toBeNull();
  });
});

describe('runner:price job body (BACKLOG 51.1)', () => {
  test('BACKLOG 71.5: the job body and its log line run once with no BigInt serialisation error', async () => {
    // the worker returns the handler's value to BullMQ (JSON) and logs through pino: run both once, as the worker does
    const lines: string[] = [];
    const log = pino({ base: { role: 'worker' } }, { write: (l: string) => void lines.push(l) });
    for (const guard of [
      async () => ({ ok: true as const, twapUsdPerUnitE18: 58_123_456n, poolsAgreeBps: 4 }),
      async () => ({ ok: false as const, reason: 'stale' as const }),
    ]) {
      priceDeps.guard = guard;
      const r = await priceJob(new Date(1_800_000_000_000));
      const stored = JSON.stringify({ returnvalue: r });
      log.info({ jobName: 'runner:price', result: r }, 'queue job done');
      expect(
        JSON.parse(stored).returnvalue === null ||
          typeof JSON.parse(stored).returnvalue.usdMicros === 'string',
      ).toBe(true);
    }
    expect(lines).toHaveLength(2);
    for (const l of lines) expect(JSON.parse(l).msg).toBe('queue job done');
  });

  test('the job result is JSON-serialisable and the stored price decodes back', async () => {
    priceDeps.guard = async () => ({ ok: true, twapUsdPerUnitE18: 58_123_456n, poolsAgreeBps: 4 });
    const now = new Date(1_800_000_000_000);
    const r = await priceJob(now);
    expect(JSON.parse(JSON.stringify(r))).toEqual({ usdMicros: '58123456', at: now.getTime() });
    expect(decodePrice(await getRedis().get(HYPE_PRICE_KEY))).toEqual({ usdMicros: 58_123_456n, at: now });
    priceDeps.guard = async () => ({ ok: false, reason: 'stale' }) as never;
    expect(await priceJob(now)).toBeNull();
  });

  test('BACKLOG 62: on the Elysium fork (31337) the worker price job publishes from the forked pools', async () => {
    const savedDeps = { ...guardDeps };
    const NOW = 1_800_000_000;
    const TICK = 235_712;
    Object.assign(guardDeps, {
      chainId: () => 31337,
      production: () => false,
      nowSec: () => NOW,
      headTimestamp: async () => NOW - 1,
      observe: async (pool: string, w: number): Promise<[bigint, bigint]> => {
        const tick = pool === HYPE_POOLS[0]?.address ? TICK : TICK + 10;
        return [0n, BigInt(tick) * BigInt(w)];
      },
    });
    priceDeps.guard = () => priceGuard('HYPE');
    try {
      const r = await priceJob(new Date(NOW * 1000));
      expect(r).not.toBeNull();
      expect(decodePrice(await getRedis().get(HYPE_PRICE_KEY))?.usdMicros.toString()).toBe(r?.usdMicros);
      // the HyperEVM fork id has no pools: nothing is published (and the reason is logged)
      await getRedis().del(HYPE_PRICE_KEY);
      guardDeps.chainId = () => 31338;
      expect(await priceJob(new Date(NOW * 1000))).toBeNull();
      expect(await getRedis().get(HYPE_PRICE_KEY)).toBeNull();
    } finally {
      Object.assign(guardDeps, savedDeps);
      priceDeps.guard = savedGuard;
    }
  });
});
