import type { Address } from 'viem';

/** Payout routes. 'hyperevm:<token>' (stock tokens) is refused while STOCK_ROUTE=off (Rule zero). */
export const ROUTES = ['elysium:HYPE', 'elysium:kHYPE', 'elysium:USDC', 'hypercore:USDC'] as const;
export type Route = (typeof ROUTES)[number];

/** Mix keys a user may pick. USDC_HL = USDC delivered to the linked Hyperliquid address (todo 15). */
export const MIX_ASSETS = ['HYPE', 'kHYPE', 'USDC', 'USDC_HL'] as const;
export type MixAsset = (typeof MIX_ASSETS)[number];
/** Integer percents summing to 100. */
export type Mix = Partial<Record<MixAsset, number>>;

export const ROUTE_OF: Record<MixAsset, Route> = {
  HYPE: 'elysium:HYPE',
  kHYPE: 'elysium:kHYPE',
  USDC: 'elysium:USDC',
  USDC_HL: 'hypercore:USDC',
};

/** epoch = floor((end - LAUNCH_EPOCH_START) / 24 h) for a full window (the first is 1); the final run is shorter. */
export type EpochWindow = { epoch: number; start: Date; end: Date; final?: boolean };

export type Tier = 0 | 1 | 2 | 3;
export type SpendMethod = 'feed' | 'spent_reload';

export type AccountValue = {
  accountId: string;
  address: Address;
  spendMicros: bigint;
  tier: Tier;
  owedMicros: bigint;
  /** How spend was measured (the leaves file shows it). Default 'feed'. */
  method?: SpendMethod;
  /** A verified Hyperliquid link with no change pending (spec 3.7). Default false: USDC_HL goes to elysium:USDC. */
  linked?: boolean;
  /** Unpaid fallback credits from todo 15: already owed USDC, paid in full on the elysium:USDC leaf, never scaled. */
  creditMicros?: bigint;
};

export type RouteMap = Record<Route, bigint>;
export const zeroRoutes = (): RouteMap => ({
  'elysium:HYPE': 0n,
  'elysium:kHYPE': 0n,
  'elysium:USDC': 0n,
  'hypercore:USDC': 0n,
});

export type PerAccount = AccountValue & { paidMicros: bigint; byRoute: RouteMap };

export type EngineResult = {
  window: EpochWindow;
  poolMicros: bigint;
  demandMicros: bigint;
  payableMicros: bigint;
  scaleE18: bigint;
  perAccount: PerAccount[];
  /** What the runner draws from the vault per route: sum(byRoute) plus the credits on elysium:USDC. */
  routeTotals: RouteMap;
  /** payable - sum(paid): rounding only, stays in the vault. */
  dustMicros: bigint;
  /** Sum of the fallback credits carried into this run's elysium:USDC leaves. */
  creditsMicros: bigint;
};
