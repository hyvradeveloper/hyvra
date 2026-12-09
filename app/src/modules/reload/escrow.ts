import { Redis } from 'ioredis';
import {
  type Account,
  type Address,
  createWalletClient,
  custom,
  encodeFunctionData,
  getAddress,
  type Hex,
  type PublicClient,
} from 'viem';
import { type PrivateKeyAccount, privateKeyToAccount } from 'viem/accounts';
import { config, secrets } from '../../config';
import { contractAddresses } from '../../lib/contracts';
import { AppError } from '../../lib/errors';
import { createKeeper, type KeeperTxInput, type KeeperTxResult } from '../../lib/keeper';
import { logger } from '../../lib/logger';
import { rpc } from '../../lib/rpcPool';
import { appChain, publicClient } from '../../lib/viem';
import { reloadEscrowAbi } from '../../shared/abi';

// ReloadEscrow reads and the filler's writes. Signatures, events and getters come from todo 02's generated ABI.

/** Multicall3, present on 99901 and 99801 (chain-facts F10). */
const MULTICALL3: Address = '0xcA11bde05977b3631167028862bE2a173976CA11';

export const ORDER_STATUS = ['none', 'open', 'filled', 'refunded'] as const;
export const OPEN = 1;
export const FILLED = 2;
export const REFUNDED = 3;

export type EscrowOrder = {
  account: Address;
  cardRef: Hex;
  amount: bigint;
  fee: bigint;
  deadline: bigint;
  day: number;
  status: number;
};
export type EscrowLimits = {
  minReload: bigint;
  maxPerReload: bigint;
  maxPerAccountDay: bigint;
  maxGlobalDay: bigint;
};

export interface Escrow {
  address: Address;
  quote(amount: bigint): Promise<{ fee: bigint; total: bigint }>;
  feeBps(): Promise<number>;
  limits(): Promise<EscrowLimits>;
  usedAccountDay(account: Address, day: number): Promise<bigint>;
  usedGlobalDay(day: number): Promise<bigint>;
  usdc(): Promise<Address>;
  /** The fixed address fill sends the amount to; it pays live izipay invoices through Relay (BACKLOG 111). */
  settlement(): Promise<Address>;
  nextId(): Promise<bigint>;
  order(id: bigint): Promise<EscrowOrder>;
  orders(ids: bigint[]): Promise<EscrowOrder[]>;
  /** The `orderRef` of an order, from its Opened log (the supplier idempotency key). null: not readable now. */
  orderRef(id: bigint): Promise<Hex | null>;
  cardOwner(cardRef: Hex): Promise<Address>;
  /** Latest block timestamp in seconds (the contract's clock). */
  chainNow(): Promise<bigint>;
  /** Filler-key writes, one nonce manager. */
  fill(id: bigint, providerRefHash: Hex): Promise<KeeperTxResult>;
  refund(id: bigint): Promise<KeeperTxResult>;
  bindCard(cardRef: Hex, account: Address): Promise<KeeperTxResult>;
}

export type Sender = (input: KeeperTxInput) => Promise<KeeperTxResult>;
type Reader = Pick<PublicClient, 'readContract' | 'multicall' | 'getContractEvents' | 'getBlock'>;

export function viemEscrow(opts: {
  client: Reader;
  address: Address;
  send: Sender;
  fromBlock?: bigint;
}): Escrow {
  const { client, address, send } = opts;
  const read = <T>(functionName: string, args: unknown[] = []) =>
    client.readContract({ address, abi: reloadEscrowAbi, functionName, args } as never) as Promise<T>;
  const asOrder = (o: Omit<EscrowOrder, 'deadline'> & { deadline: bigint | number }): EscrowOrder => ({
    ...o,
    deadline: BigInt(o.deadline),
  });
  const refs = new Map<bigint, Hex>();
  return {
    address,
    async quote(amount) {
      const [fee, total] = await read<readonly [bigint, bigint]>('quote', [amount]);
      return { fee, total };
    },
    feeBps: async () => Number(await read<number>('feeBps')),
    limits: () => read<EscrowLimits>('limits'),
    usedAccountDay: (account, day) => read<bigint>('usedAccountDay', [account, day]),
    usedGlobalDay: (day) => read<bigint>('usedGlobalDay', [day]),
    usdc: async () => getAddress(await read<Address>('usdc')),
    settlement: async () => getAddress(await read<Address>('settlement')),
    nextId: () => read<bigint>('nextId'),
    order: async (id) => asOrder(await read('orders', [id])),
    async orders(ids) {
      if (ids.length === 0) return [];
      const out = await client.multicall({
        contracts: ids.map((id) => ({ address, abi: reloadEscrowAbi, functionName: 'orders', args: [id] })),
        allowFailure: false,
        multicallAddress: MULTICALL3,
      } as never);
      return (out as unknown as EscrowOrder[]).map(asOrder);
    },
    async orderRef(id) {
      const cached = refs.get(id);
      if (cached) return cached;
      try {
        const logs = await client.getContractEvents({
          address,
          abi: reloadEscrowAbi,
          eventName: 'Opened',
          args: { id },
          fromBlock: opts.fromBlock ?? BigInt(config.DEPLOY_BLOCK),
          toBlock: 'latest',
        } as never);
        const ref = (logs[0] as { args?: { orderRef?: Hex } } | undefined)?.args?.orderRef ?? null;
        if (ref) refs.set(id, ref);
        return ref;
      } catch (err) {
        logger.warn({ id: id.toString(), err: (err as Error).name }, 'reload: Opened log not readable');
        return null;
      }
    },
    cardOwner: (cardRef) => read<Address>('cardOwner', [cardRef]),
    chainNow: async () => (await client.getBlock({ blockTag: 'latest' })).timestamp,
    fill: (id, providerRefHash) =>
      send({
        to: address,
        data: encodeFunctionData({ abi: reloadEscrowAbi, functionName: 'fill', args: [id, providerRefHash] }),
        label: 'reload:fill',
      }),
    refund: (id) =>
      send({
        to: address,
        data: encodeFunctionData({ abi: reloadEscrowAbi, functionName: 'refund', args: [id] }),
        label: 'reload:refund',
      }),
    bindCard: (cardRef, account) =>
      send({
        to: address,
        data: encodeFunctionData({
          abi: reloadEscrowAbi,
          functionName: 'bindCard',
          args: [cardRef, account],
        }),
        label: 'cards:bind',
      }),
  };
}

// ---------------------------------------------------------------- the filler key (FILLER_PRIVATE_KEY)

let fillerAcct: PrivateKeyAccount | undefined;
/** Throws on first use when FILLER_PRIVATE_KEY is missing (the api role boots without it). */
export function fillerAccount(): PrivateKeyAccount {
  if (fillerAcct) return fillerAcct;
  const key = secrets.FILLER_PRIVATE_KEY;
  if (!key) throw new AppError('INTERNAL', 'FILLER_PRIVATE_KEY is not configured', 500);
  fillerAcct = privateKeyToAccount(key.startsWith('0x') ? (key as Hex) : `0x${key}`);
  return fillerAcct;
}

let fillerRedis: Redis | undefined;
/** Own key prefix: the filler's lock and last-nonce floor never mix with the runner keeper's account. */
const fillerRedisConn = (): Redis => {
  fillerRedis ??= new Redis(config.REDIS_URL, { maxRetriesPerRequest: null, keyPrefix: 'filler:' });
  return fillerRedis;
};
export async function closeFillerRedis(): Promise<void> {
  const r = fillerRedis;
  fillerRedis = undefined;
  if (r) await r.quit();
}

const fillerKeeper = createKeeper({
  redis: fillerRedisConn,
  account: fillerAccount,
  client: publicClient,
  wallet: (acct: Account) =>
    createWalletClient({
      account: acct,
      chain: appChain,
      transport: custom({
        request: ({ method, params }) => rpc(method, (params as unknown[] | undefined) ?? []),
      }),
    }) as never,
  receiptTimeoutMs: 120_000,
});

let current: Escrow | null | undefined;
/** The configured escrow (RELOAD_ESCROW_ADDRESS), or null when unset. */
export function escrow(): Escrow | null {
  if (current !== undefined) return current;
  const address = contractAddresses().escrow;
  current = address ? viemEscrow({ client: publicClient, address, send: fillerKeeper.sendKeeperTx }) : null;
  return current;
}
export function requireEscrow(): Escrow {
  const e = escrow();
  if (!e) throw new AppError('UPSTREAM_UNAVAILABLE', 'Reloads are not available yet.', 503);
  return e;
}
/** Test hook (undefined: back to the configured one). */
export function setEscrow(next: Escrow | null | undefined): void {
  current = next;
}

export const utcDayOf = (nowSec: bigint): number => Number(nowSec / 86_400n);
