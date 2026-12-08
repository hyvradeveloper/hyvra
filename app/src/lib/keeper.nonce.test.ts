import { describe, expect, test } from 'bun:test';
import type { Redis } from 'ioredis';
import { type Hex, keccak256, parseTransaction, TransactionNotFoundError } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { createKeeper, KEEPER_LAST_NONCE_KEY, type KeeperDeps } from './keeper';

// BACKLOG 57 (20b finding 4): a remembered nonce ahead of the chain whose tx the node no longer knows (reorg,
// evm_revert, another process on the key) must not wedge the keeper. Fake client, wallet and redis: no I/O.

function fakeRedis(): Redis {
  const kv = new Map<string, string>();
  return {
    get: async (k: string) => kv.get(k) ?? null,
    set: async (k: string, v: string, ...rest: unknown[]) => {
      if (rest.includes('NX') && kv.has(k)) return null;
      kv.set(k, v);
      return 'OK';
    },
    del: async (...keys: string[]) => keys.filter((k) => kv.delete(k)).length,
    // lock release / renew: compare-and-delete is all the keeper needs here
    eval: async (_lua: string, _n: number, key: string, token: string) =>
      kv.get(key) === token && _lua.includes("'del'") ? Number(kv.delete(key)) : 1,
  } as unknown as Redis;
}

const SINK = '0x00000000000000000000000000000000000000d1' as const;

function setup(opts: { pending: number; latest: number; known: Set<string>; readFails?: boolean }) {
  const redis = fakeRedis();
  const account = privateKeyToAccount(generatePrivateKey()); // fresh throwaway key built at runtime
  const sent: number[] = [];
  const keeper = createKeeper({
    redis: () => redis,
    account: () => account,
    client: {
      getTransactionCount: async (a: { blockTag?: string }) =>
        a.blockTag === 'pending' ? opts.pending : opts.latest,
      estimateGas: async () => 21_000n,
      getGasPrice: async () => 1_000_000_000n,
      getTransaction: async ({ hash }: { hash: Hex }) => {
        if (opts.readFails) throw new Error('fetch failed');
        if (!opts.known.has(hash)) throw new TransactionNotFoundError({ hash });
        return { hash } as never;
      },
      waitForTransactionReceipt: async () => {
        throw new Error('timeout');
      },
    } as unknown as KeeperDeps['client'],
    wallet: () =>
      ({
        signTransaction: (args: never) =>
          account.signTransaction({ ...(args as object), chainId: 31337 } as never),
        sendRawTransaction: async ({ serializedTransaction }: { serializedTransaction: Hex }) => {
          sent.push(parseTransaction(serializedTransaction).nonce ?? -1);
          return keccak256(serializedTransaction);
        },
      }) as unknown as ReturnType<KeeperDeps['wallet']>,
    receiptTimeoutMs: 1,
  });
  return { redis, keeper, sent };
}

const HASH = `0x${'ab'.repeat(32)}` as Hex;

describe('keeper nonce resync (BACKLOG 57)', () => {
  test('after a rollback the remembered tx is unknown: resync to the pending nonce', async () => {
    const chain = { pending: 7, latest: 7, known: new Set<string>() };
    const { redis, keeper, sent } = setup(chain);
    const first = await keeper.sendKeeperTx({ to: SINK, value: 1n, label: 'before' });
    expect(sent).toEqual([7]);
    expect(await redis.get(KEEPER_LAST_NONCE_KEY)).toBe(`7:${first.hash}`);
    // the node rolled back (reorg, evm_revert): nonce 7 is free again and tx 7 is gone
    chain.pending = 5;
    chain.latest = 5;
    await keeper.sendKeeperTx({ to: SINK, value: 1n, label: 'after' });
    expect(sent).toEqual([7, 5]); // not 8, which would sit queued behind the gap
    expect(await redis.get(KEEPER_LAST_NONCE_KEY)).toMatch(/^5:0x[0-9a-f]{64}$/);
  });

  test('remembered tx still known to the node: keep last + 1 (stale pending backend)', async () => {
    const { redis, keeper, sent } = setup({ pending: 7, latest: 7, known: new Set([HASH]) });
    await redis.set(KEEPER_LAST_NONCE_KEY, `9:${HASH}`);
    await keeper.sendKeeperTx({ to: SINK, value: 1n, label: 'keep' });
    expect(sent).toEqual([10]);
  });

  test('a failed lookup never resyncs', async () => {
    const { redis, keeper, sent } = setup({ pending: 7, latest: 7, known: new Set(), readFails: true });
    await redis.set(KEEPER_LAST_NONCE_KEY, `9:${HASH}`);
    await keeper.sendKeeperTx({ to: SINK, value: 1n, label: 'flaky' });
    expect(sent).toEqual([10]);
  });

  test('an older bare nonce value is still honoured', async () => {
    const { redis, keeper, sent } = setup({ pending: 7, latest: 7, known: new Set() });
    await redis.set(KEEPER_LAST_NONCE_KEY, '9');
    await keeper.sendKeeperTx({ to: SINK, value: 1n, label: 'legacy' });
    expect(sent).toEqual([10]);
  });

  test('chain caught up past the remembered nonce: pending is used, no lookup needed', async () => {
    const { redis, keeper, sent } = setup({ pending: 11, latest: 11, known: new Set() });
    await redis.set(KEEPER_LAST_NONCE_KEY, `9:${HASH}`);
    await keeper.sendKeeperTx({ to: SINK, value: 1n, label: 'caught-up' });
    expect(sent).toEqual([11]);
  });
});
