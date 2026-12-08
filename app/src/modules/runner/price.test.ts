import { afterAll, describe, expect, test } from 'bun:test';
import { getRedis } from '../../lib/redis';
import {
  CONSTANT_PRICE_AT,
  hypePrice,
  PRICE_MAX_AGE_S,
  priceFresh,
  pullLiveHypePrice,
  setLiveHypePrice,
} from '../accounts/sponsor';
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
  test('the job result is JSON-serialisable and the stored price decodes back', async () => {
    priceDeps.guard = async () => ({ ok: true, twapUsdPerUnitE18: 58_123_456n, poolsAgreeBps: 4 });
    const now = new Date(1_800_000_000_000);
    const r = await priceJob(now);
    expect(JSON.parse(JSON.stringify(r))).toEqual({ usdMicros: '58123456', at: now.getTime() });
    expect(decodePrice(await getRedis().get(HYPE_PRICE_KEY))).toEqual({ usdMicros: 58_123_456n, at: now });
    priceDeps.guard = async () => ({ ok: false, reason: 'stale' }) as never;
    expect(await priceJob(now)).toBeNull();
  });
});
