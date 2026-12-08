import { and, eq } from 'drizzle-orm';
import {
  type Account,
  type Address,
  createWalletClient,
  custom,
  encodeFunctionData,
  getAddress,
  type Hex,
  keccak256,
  stringToHex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { config, secrets } from '../../config';
import { db } from '../../db/client';
import { epochRoutes, kv } from '../../db/schema';
import { AppError } from '../../lib/errors';
import { logger } from '../../lib/logger';
import { rpc } from '../../lib/rpcPool';
import { appChain, publicClient } from '../../lib/viem';
import { rewardVaultAbi } from '../../shared/abi';
import { assertRefillQuoteIsSafe, quoteToHyperCore, quoteTxs, type RelayQuote } from '../relay/client';
import { runnerDeps } from '../runner/steps';
import { createHlClient, type HlClient, hlSettings, withdrawableMicros } from './hlClient';

/** RewardVault.Route.HypercoreUsdc (IRewardVault). */
export const ROUTE_HYPERCORE_USDC = 3;
export const refillRef = (epoch: number): Hex => keccak256(stringToHex(`hyvra:hl-refill:${epoch}`));
const stateKey = (epoch: number) => `hyper:refill:${epoch}`;

type RefillState = {
  status: 'drawing' | 'drawn' | 'bridged' | 'failed';
  amount: string;
  drawTx?: Hex;
  bridgeTxs?: Hex[];
  error?: string;
};

function bridgeAccount(): Account {
  const k = secrets.RESERVE_BRIDGE_PRIVATE_KEY;
  if (!k) throw new AppError('INTERNAL', 'RESERVE_BRIDGE_PRIVATE_KEY is not set');
  return privateKeyToAccount((k.startsWith('0x') ? k : `0x${k}`) as Hex);
}

/** Chain and service hooks (swapped in tests). Nothing here runs at import. */
export const floatDeps = {
  rewardsAddress: (): Address => {
    if (!hlSettings.rewardsAddress) throw new AppError('INTERNAL', 'HL_REWARDS_ADDRESS is not set');
    return getAddress(hlSettings.rewardsAddress);
  },
  hl: (): HlClient => createHlClient({ user: floatDeps.rewardsAddress() }),
  vault: (): Address => {
    if (!config.REWARD_VAULT_ADDRESS) throw new AppError('INTERNAL', 'REWARD_VAULT_ADDRESS is not set');
    return getAddress(config.REWARD_VAULT_ADDRESS);
  },
  /** Bridge headroom left today: vault maxBridgePerDay minus drawnOnDay(today).bridge (03's per-day cap). */
  async bridgeHeadroom(): Promise<bigint> {
    const vault = floatDeps.vault();
    const day = BigInt(Math.floor(Date.now() / 86_400_000));
    const [max, drawn] = await Promise.all([
      publicClient.readContract({
        address: vault,
        abi: rewardVaultAbi,
        functionName: 'maxBridgePerDay',
      } as never),
      publicClient.readContract({
        address: vault,
        abi: rewardVaultAbi,
        functionName: 'drawnOnDay',
        args: [Number(day)],
      } as never),
    ]);
    const bridged = (drawn as readonly [bigint, bigint])[1];
    const left = (max as bigint) - bridged;
    return left > 0n ? left : 0n;
  },
  /** Runner key: RewardVault.draw(HypercoreUsdc) -> the vault's fixed reserveBridge. Returns the mined tx hash. */
  async draw(epoch: number, amount: bigint): Promise<Hex> {
    const data = encodeFunctionData({
      abi: rewardVaultAbi,
      functionName: 'draw',
      args: [ROUTE_HYPERCORE_USDC, BigInt(epoch), amount, refillRef(epoch)],
    } as never);
    const { raw, hash } = await runnerDeps.sign('runner', { to: floatDeps.vault(), data });
    await runnerDeps.broadcast(raw);
    const r = await runnerDeps.waitReceipt(hash);
    if (r?.status !== 'success')
      throw new AppError('CHAIN_STATE', 'vault draw for the HyperCore float failed');
    return hash;
  },
  bridgeAddress: (): Address => bridgeAccount().address,
  quote: quoteToHyperCore,
  /** Reserve bridge key sends the checked quote's transactions in order, each mined before the next. */
  async sendQuote(q: RelayQuote): Promise<Hex[]> {
    const acct = bridgeAccount();
    const wallet = createWalletClient({
      account: acct,
      chain: appChain,
      transport: custom({ request: ({ method, params }) => rpc(method, (params as unknown[]) ?? []) }),
    });
    const out: Hex[] = [];
    for (const tx of quoteTxs(q)) {
      const hash = await wallet.sendTransaction({ account: acct, chain: appChain, ...tx } as never);
      const r = await publicClient.waitForTransactionReceipt({ hash, timeout: 120_000 });
      if (r.status !== 'success') throw new AppError('CHAIN_STATE', 'Relay deposit reverted');
      out.push(hash);
    }
    return out;
  },
};

/** Rewards account withdrawable USDC on HyperCore, micros. A read failure throws (no sends this pass). */
export async function floatBalance(hl: HlClient = floatDeps.hl()): Promise<bigint> {
  return withdrawableMicros(hl, floatDeps.rewardsAddress());
}

async function readState(epoch: number): Promise<RefillState | null> {
  const [row] = await db
    .select()
    .from(kv)
    .where(eq(kv.key, stateKey(epoch)));
  return (row?.value as RefillState | undefined) ?? null;
}
async function writeState(epoch: number, s: RefillState): Promise<void> {
  await db
    .insert(kv)
    .values({ key: stateKey(epoch), value: s })
    .onConflictDoUpdate({ target: kv.key, set: { value: s, updatedAt: new Date() } });
}

/** The epoch's hypercore:USDC route total (micros), the most a refill may draw. */
export async function routeTotal(epoch: number): Promise<bigint> {
  const [r] = await db
    .select({ usd: epochRoutes.usd })
    .from(epochRoutes)
    .where(and(eq(epochRoutes.epoch, epoch), eq(epochRoutes.route, 'hypercore:USDC')));
  return r ? BigInt(r.usd) : 0n;
}

/**
 * Spec 6.3 / R14: skip the bridge when the float covers `needMicros`; otherwise draw the epoch's route total, once per
 * epoch (state in kv, written before each external step), through the vault's per-day bridge cap, then bridge it to
 * the rewards account with a checked Relay quote.
 */
export async function refillIfNeeded(
  epoch: number,
  needMicros: bigint,
): Promise<'skipped_sufficient' | 'refilled' | 'refill_failed'> {
  if ((await floatBalance()) >= needMicros) return 'skipped_sufficient';
  let st = await readState(epoch);
  if (st?.status === 'bridged') return 'refilled';
  if (st?.status === 'failed') return 'refill_failed';
  const total = await routeTotal(epoch);
  try {
    if (!st) {
      if (total <= 0n) throw new AppError('CHAIN_STATE', 'no hypercore:USDC route total for this epoch');
      if ((await floatDeps.bridgeHeadroom()) < total)
        throw new AppError('CHAIN_STATE', 'route total above the vault bridge cap left today');
      st = { status: 'drawing', amount: total.toString() };
      await writeState(epoch, st);
      const drawTx = await floatDeps.draw(epoch, total);
      st = { ...st, status: 'drawn', drawTx };
      await writeState(epoch, st);
      await db
        .update(epochRoutes)
        .set({ tx: drawTx })
        .where(and(eq(epochRoutes.epoch, epoch), eq(epochRoutes.route, 'hypercore:USDC')));
    } else if (st.status === 'drawing') {
      // crashed between the write and the receipt: never draw twice; an operator reconciles from the Draw event
      throw new AppError('CHAIN_STATE', 'refill draw outcome unknown (see Draw events)');
    }
    const amount = BigInt(st.amount);
    const recipient = floatDeps.rewardsAddress();
    const bridge = floatDeps.bridgeAddress();
    const q = await floatDeps.quote({ user: bridge, recipient, amountMicros: amount });
    assertRefillQuoteIsSafe(q, amount, recipient, bridge);
    const bridgeTxs = await floatDeps.sendQuote(q);
    await writeState(epoch, { ...st, status: 'bridged', bridgeTxs });
    return 'refilled';
  } catch (err) {
    const msg = (err as Error).message;
    logger.error({ epoch, err: msg }, 'hyper: float refill failed');
    // a drawn but unbridged amount stays on the reserve bridge key; the next pass retries the bridge only
    if (st?.status !== 'drawn')
      await writeState(epoch, { ...(st ?? { amount: '0' }), status: 'failed', error: msg });
    return 'refill_failed';
  }
}
