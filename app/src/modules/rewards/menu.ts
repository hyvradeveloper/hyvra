import { rewardSettings } from './tiers';
import type { MixAsset } from './types';

export type MenuItem = {
  asset: MixAsset | string;
  route: string;
  offered: boolean;
  reason?: 'not_offered' | 'needs_link' | 'region';
};

/** Ondo stock tokens the Overview names (HyperEVM). Shown so users see them, never offered while STOCK_ROUTE=off. */
export const STOCK_ASSETS = ['SPYon', 'QQQon', 'NVDAon', 'TSLAon'] as const;

/** R13: the reward menu. USDC to Hyperliquid needs the HyperCore route configured and a verified link. */
export function menuFor(linked: boolean): MenuItem[] {
  const hl: MenuItem = rewardSettings.hypercoreRoute
    ? linked
      ? { asset: 'USDC_HL', route: 'hypercore:USDC', offered: true }
      : { asset: 'USDC_HL', route: 'hypercore:USDC', offered: false, reason: 'needs_link' }
    : { asset: 'USDC_HL', route: 'hypercore:USDC', offered: false, reason: 'not_offered' };
  return [
    { asset: 'HYPE', route: 'elysium:HYPE', offered: true },
    { asset: 'kHYPE', route: 'elysium:kHYPE', offered: true },
    { asset: 'USDC', route: 'elysium:USDC', offered: true },
    hl,
    ...STOCK_ASSETS.map((s) => ({
      asset: s,
      route: `hyperevm:${s}`,
      offered: false,
      reason: 'not_offered' as const,
    })),
  ];
}
