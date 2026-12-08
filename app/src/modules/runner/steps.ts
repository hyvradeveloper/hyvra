import { createHash } from 'node:crypto';
import { type Account, type Address, createWalletClient, custom, erc20Abi, type Hex, keccak256 } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { config, secrets } from '../../config';
import { sendAlert } from '../../lib/alerts';
import { AppError } from '../../lib/errors';
import { enqueue } from '../../lib/queue';
import { rpc } from '../../lib/rpcPool';
import { appChain, publicClient } from '../../lib/viem';
import { rewardDistributorAbi } from '../../shared/abi';
import { computeEpoch, readPool } from '../rewards/engine';
import { NATIVE } from '../rewards/leaves';
import { priceGuard } from './guard';
import { indexerGate } from './indexer-gate';
import { KYBER_ROUTER, kyberBuild, kyberRoute } from './kyber';

export type Who = 'runner' | 'swap' | 'publisher';
export type TxIn = { to: Address; data: Hex; value?: bigint };
export type Receipt = { status: 'success' | 'reverted'; blockNumber: bigint };

// ------------------------------------------------------------------ pure helpers

/** R8: leaf units = floor(usd_i * executedUnits / routeUsd). */
export function leafUnits(usdI: bigint, executedUnits: bigint, routeUsd: bigint): bigint {
  if (routeUsd <= 0n) throw new Error('route usd must be positive');
  return (usdI * executedUnits) / routeUsd;
}

/** Split `total` into the fewest equal parts of at most `max` (the last part takes the remainder). */
export function splitParts(total: bigint, max: bigint): bigint[] {
  if (total <= 0n) return [];
  if (max <= 0n) throw new Error('max per swap must be positive');
  const n = (total + max - 1n) / max;
  const base = total / n;
  const parts = Array.from({ length: Number(n) }, () => base);
  parts[parts.length - 1] = base + (total - base * n);
  return parts;
}

/** USD micros per whole (1e18-unit) asset, as executed. */
export const execPriceMicros = (usd: bigint, units: bigint): bigint =>
  units > 0n ? (usd * 10n ** 18n) / units : 0n;

// ------------------------------------------------------------------ chain and service deps (swapped in tests)

function keyAccount(who: Who): Account {
  const key =
    who === 'swap'
      ? secrets.SWAP_EXECUTOR_PRIVATE_KEY
      : who === 'publisher'
        ? secrets.PUBLISHER_PRIVATE_KEY || secrets.RUNNER_PRIVATE_KEY
        : secrets.RUNNER_PRIVATE_KEY;
  if (!key) throw new AppError('INTERNAL', `${who} key is not configured`, 500);
  return privateKeyToAccount((key.startsWith('0x') ? key : `0x${key}`) as Hex);
}

const wallet = (acct: Account) =>
  createWalletClient({
    account: acct,
    chain: appChain,
    transport: custom({ request: ({ method, params }) => rpc(method, (params as unknown[]) ?? []) }),
  });

/**
 * BACKLOG 58 (20c finding 1): BullMQ 6 refuses a custom job id that contains ":" ("Custom Id cannot contain :"), so
 * the old `${jobName}:${JSON.stringify(data)}` id made the run's hypercore:deliver hand-off (run.ts) and
 * runner.finalRun's runner:tick throw on every attempt. The id stays deterministic (job name with "-" for ":", then a
 * sha256 of the data), so a retried step adds the same id and BullMQ keeps one job: the hand-off stays idempotent.
 */
export function runnerJobId(jobName: string, data: unknown): string {
  const digest = createHash('sha256').update(JSON.stringify(data)).digest('hex').slice(0, 32);
  return `${jobName.replace(/:/g, '-')}-${digest}`;
}

export const runnerDeps = {
  now: () => new Date(),
  addrs: () => ({
    vault: config.REWARD_VAULT_ADDRESS as Address,
    distributor: config.REWARD_DISTRIBUTOR_ADDRESS as Address,
    usdc: config.USDC_ADDRESS as Address,
    khype: config.KHYPE_ADDRESS as Address,
    router: KYBER_ROUTER,
  }),
  /** Largest USD per swap part (KHYPE_MAX_PER_SWAP_MICROS); a dep so tests can split a route. */
  maxPerSwapMicros: (): bigint => config.KHYPE_MAX_PER_SWAP_MICROS,
  address: (who: Who): Address => keyAccount(who).address,
  /** Signs a legacy tx at the account's pending nonce. Nothing is broadcast here: the caller persists it first. */
  async sign(who: Who, tx: TxIn): Promise<{ raw: Hex; hash: Hex }> {
    const acct = keyAccount(who);
    const [nonce, gasPrice, est] = await Promise.all([
      publicClient.getTransactionCount({ address: acct.address, blockTag: 'pending' }),
      publicClient.getGasPrice(),
      publicClient.estimateGas({ account: acct.address, to: tx.to, data: tx.data, value: tx.value }),
    ]);
    const raw = await wallet(acct).signTransaction({
      account: acct,
      chain: appChain,
      type: 'legacy',
      to: tx.to,
      data: tx.data,
      value: tx.value ?? 0n,
      nonce,
      gas: (est * 13n) / 10n,
      gasPrice: (gasPrice * 11n) / 10n,
    } as never);
    return { raw, hash: keccak256(raw) };
  },
  async broadcast(raw: Hex): Promise<void> {
    await publicClient.sendRawTransaction({ serializedTransaction: raw });
  },
  async receipt(hash: Hex): Promise<Receipt | null> {
    try {
      const r = await publicClient.getTransactionReceipt({ hash });
      return { status: r.status, blockNumber: r.blockNumber };
    } catch {
      return null;
    }
  },
  async waitReceipt(hash: Hex): Promise<Receipt | null> {
    try {
      const r = await publicClient.waitForTransactionReceipt({ hash, timeout: 120_000 });
      return { status: r.status, blockNumber: r.blockNumber };
    } catch {
      return null;
    }
  },
  async balanceAt(asset: Address, holder: Address, block: bigint): Promise<bigint> {
    if (asset.toLowerCase() === NATIVE)
      return publicClient.getBalance({ address: holder, blockNumber: block });
    return publicClient.readContract({
      address: asset,
      abi: erc20Abi,
      functionName: 'balanceOf',
      args: [holder],
      blockNumber: block,
    });
  },
  /**
   * SR-L1: what the distributor paid out of `asset` to claimers in `block` (its Claimed logs). A user's claim in the
   * swap's block lowers the balance delta; adding it back gives the swap's own output.
   */
  async claimedInBlock(asset: Address, distributor: Address, block: bigint): Promise<bigint> {
    const logs = await publicClient.getContractEvents({
      address: distributor,
      abi: rewardDistributorAbi,
      eventName: 'Claimed',
      args: { asset },
      fromBlock: block,
      toBlock: block,
    } as never);
    return (logs as unknown as { args: { asset?: Address; amount?: bigint } }[]).reduce(
      (x, l) => (l.args.asset?.toLowerCase() === asset.toLowerCase() ? x + (l.args.amount ?? 0n) : x),
      0n,
    );
  },
  async balance(asset: Address, holder: Address): Promise<bigint> {
    if (asset.toLowerCase() === NATIVE) return publicClient.getBalance({ address: holder });
    return publicClient.readContract({
      address: asset,
      abi: erc20Abi,
      functionName: 'balanceOf',
      args: [holder],
    });
  },
  async distributor() {
    const d = runnerDeps.addrs().distributor;
    const read = <T>(functionName: string, args: unknown[] = []) =>
      publicClient.readContract({
        address: d,
        abi: rewardDistributorAbi,
        functionName,
        args,
      } as never) as Promise<T>;
    const n = Number(await read<bigint>('assetCount'));
    const assets: Address[] = [];
    for (let i = 0; i < n; i++)
      assets.push((await read<Address>('assetAt', [BigInt(i)])).toLowerCase() as Address);
    return {
      assets,
      lastEpoch: Number(await read<bigint>('lastEpoch')),
      reserved: (a: Address) => read<bigint>('reserved', [a]),
      cap: (a: Address) => read<bigint>('capPerEpoch', [a]),
    };
  },
  async vetoed(chainEpoch: number): Promise<boolean> {
    const e = (await publicClient.readContract({
      address: runnerDeps.addrs().distributor,
      abi: rewardDistributorAbi,
      functionName: 'epochs',
      args: [BigInt(chainEpoch)],
    } as never)) as readonly [Hex, bigint, boolean];
    return e[2];
  },
  guard: priceGuard,
  kyberRoute,
  kyberBuild,
  readPool,
  compute: computeEpoch,
  /** BACKLOG 37: block time of block n (one RPC read, for the indexer gate). */
  async blockTime(n: number): Promise<Date> {
    const b = await publicClient.getBlock({ blockNumber: BigInt(n) });
    return new Date(Number(b.timestamp) * 1000);
  },
  /** BACKLOG 37: has the indexer finalised every block of a window ending at `end`? */
  indexerSynced: (end: Date) => indexerGate(end, (n) => runnerDeps.blockTime(n)),
  enqueue: async (jobName: string, data: unknown) => {
    await enqueue('money', jobName, data, { jobId: runnerJobId(jobName, data) });
  },
  alert: (key: string, message: string, details: Record<string, unknown> = {}) =>
    sendAlert(key, 'critical', message, details),
  /** Crash-test hook: runs right before a step's completion is committed. */
  beforeCommit: (_step: string): void => {},
};
