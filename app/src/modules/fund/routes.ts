import { eq } from 'drizzle-orm';
import { getAddress } from 'viem';
import { config } from '../../config';
import { db } from '../../db/client';
import { accounts } from '../../db/schema';
import { AppError } from '../../lib/errors';
import { swapInDeps } from './swapIn';

export type FundRouteId = 'usdc_address' | 'hyperevm_usdc_relay' | 'swap_hype' | 'swap_khype';
/** R11: every route is listed; an unavailable one says why. Extra per-route fields are for the site. */
export type FundRoute = {
  id: FundRouteId;
  available: boolean;
  reason?: string;
  feeEstimate?: string;
  etaSec?: number;
  /** usdc_address: the account's own Elysium address. */
  address?: string;
  /** hyperevm_usdc_relay: the bridge page; the quote itself is fund.relayQuote. */
  url?: string;
  /** swap_*: the asset swapped into USDC by fund.swapBuild. */
  asset?: 'HYPE' | 'kHYPE';
};

const RELAY_HEALTH_TTL_MS = 60_000;
let relayHealth: { ok: boolean; at: number } | null = null;

export const fundDeps = {
  nowMs: () => Date.now(),
  /** Relay answers GET /chains and lists HyperEVM (999) with deposits enabled. Cached 60 s. */
  async relayUp(): Promise<boolean> {
    const now = fundDeps.nowMs();
    if (relayHealth && now - relayHealth.at < RELAY_HEALTH_TTL_MS) return relayHealth.ok;
    let ok = false;
    try {
      const r = await fetch(`${config.RELAY_API_URL}/chains`, { signal: AbortSignal.timeout(5_000) });
      const j = (await r.json()) as {
        chains?: Array<{ id: number; depositEnabled?: boolean; disabled?: boolean }>;
      };
      const c = j.chains?.find((x) => x.id === config.HYPEREVM_CHAIN_ID);
      const e = j.chains?.find((x) => x.id === config.ELYSIUM_CHAIN_ID);
      ok = r.ok && !!c && !!e && c.depositEnabled !== false && !c.disabled && !e.disabled;
    } catch {
      ok = false;
    }
    relayHealth = { ok, at: now };
    return ok;
  },
  guard: swapInDeps.guard,
};
export const resetRelayHealth = () => {
  relayHealth = null;
};

/**
 * fund.routes (R11). The safety table: a failing Kyber guard pauses only the swap route it covers; a frozen account
 * cannot swap (receiving USDC, by address or by bridge, still works); Relay down marks only the bridge route.
 */
export async function fundRoutes(accountId: string): Promise<FundRoute[]> {
  const [a] = await db
    .select({ address: accounts.address, frozen: accounts.frozen })
    .from(accounts)
    .where(eq(accounts.id, accountId));
  if (!a) throw new AppError('NOT_FOUND', 'Account not found.');
  const [relayOk, hype, khype] = await Promise.all([
    fundDeps.relayUp(),
    a.frozen ? null : fundDeps.guard('HYPE'),
    a.frozen ? null : fundDeps.guard('kHYPE'),
  ]);
  const swap = (id: 'swap_hype' | 'swap_khype', asset: 'HYPE' | 'kHYPE', g: typeof hype): FundRoute => {
    if (a.frozen) return { id, asset, available: false, reason: 'frozen' };
    if (!g?.ok) return { id, asset, available: false, reason: `price_guard_${g?.reason ?? 'stale'}` };
    return { id, asset, available: true, etaSec: 2 };
  };
  return [
    { id: 'usdc_address', available: true, address: getAddress(a.address), etaSec: 1 },
    relayOk
      ? { id: 'hyperevm_usdc_relay', available: true, url: config.FUND_RELAY_URL, etaSec: 5 }
      : { id: 'hyperevm_usdc_relay', available: false, reason: 'relay_down', url: config.FUND_RELAY_URL },
    swap('swap_hype', 'HYPE', hype),
    swap('swap_khype', 'kHYPE', khype),
  ];
}
