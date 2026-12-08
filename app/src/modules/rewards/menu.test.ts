import { afterEach, expect, test } from 'bun:test';
import { menuFor } from './menu';
import { resetRewardSettings, rewardSettings } from './tiers';

afterEach(resetRewardSettings);

test('stock shown not offered', () => {
  const m = menuFor(false);
  expect(m.slice(0, 3).map((i) => [i.asset, i.offered])).toEqual([
    ['HYPE', true],
    ['kHYPE', true],
    ['USDC', true],
  ]);
  const hl = m.find((i) => i.asset === 'USDC_HL');
  expect(hl).toEqual({ asset: 'USDC_HL', route: 'hypercore:USDC', offered: false, reason: 'not_offered' });
  const stocks = m.filter((i) => i.route.startsWith('hyperevm:'));
  expect(stocks.length).toBeGreaterThan(0);
  for (const s of stocks) expect(s).toMatchObject({ offered: false, reason: 'not_offered' });
  rewardSettings.hypercoreRoute = true;
  expect(menuFor(false).find((i) => i.asset === 'USDC_HL')).toMatchObject({
    offered: false,
    reason: 'needs_link',
  });
  expect(menuFor(true).find((i) => i.asset === 'USDC_HL')).toMatchObject({ offered: true });
  expect(
    menuFor(true)
      .filter((i) => i.route.startsWith('hyperevm:'))
      .every((i) => !i.offered),
  ).toBe(true);
});
