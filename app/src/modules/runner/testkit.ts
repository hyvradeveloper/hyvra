import {
  type Address,
  decodeFunctionData,
  encodeFunctionData,
  erc20Abi,
  type Hex,
  hexToString,
  isAddressEqual,
  keccak256,
  stringToHex,
} from 'viem';
import { rewardDistributorAbi, rewardVaultAbi } from '../../shared/abi';
import { NATIVE } from '../rewards/leaves';
import { kyberRouterAbi, type RouteSummary } from './kyber';
import { KYBER_NATIVE } from './pools';
import type { runnerDeps, TxIn, Who } from './steps';

/** Test-only in-memory chain for the runner: vault, distributor, USDC, kHYPE, Kyber router. Not used by app code. */
export const A = {
  vault: '0x00000000000000000000000000000000000000a1' as Address,
  distributor: '0x00000000000000000000000000000000000000a2' as Address,
  usdc: '0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65' as Address,
  khype: '0x248888d396a546a69a188f3deb476964e581e9d0' as Address,
  router: '0x6131B5fae19EA4f9D964eAc0408E4408b66337b5' as Address,
  runner: '0x00000000000000000000000000000000000000b1' as Address,
  swap: '0x00000000000000000000000000000000000000b2' as Address,
  publisher: '0x00000000000000000000000000000000000000b1' as Address,
};
const lc = (a: string) => a.toLowerCase();

export function fakeChain(opts: { hypeMicros?: bigint; khypeMicros?: bigint; vaultUsdc?: bigint } = {}) {
  const price = { HYPE: opts.hypeMicros ?? 58_000_000n, kHYPE: opts.khypeMicros ?? 60_000_000n };
  const bal = new Map<string, bigint>();
  const k = (asset: string, holder: string) => `${lc(asset)}|${lc(holder)}`;
  const get = (asset: string, holder: string) => bal.get(k(asset, holder)) ?? 0n;
  const add = (asset: string, holder: string, v: bigint) => {
    const n = get(asset, holder) + v;
    if (n < 0n) throw new Error('balance below zero');
    bal.set(k(asset, holder), n);
  };
  add(A.usdc, A.vault, opts.vaultUsdc ?? 10_000_000_000n);
  const history: Map<string, bigint>[] = [new Map(bal)];
  const txs = new Map<Hex, { block: bigint; status: 'success' | 'reverted' }>();
  const counts = { draw: 0, swap: 0, post: 0, approve: 0, transfer: 0, sign: 0 };
  /** SR-L1 test hook: a claim of `amount` of `asset` out of the distributor lands in the next swap's block. */
  const claims = {
    next: null as { asset: string; amount: bigint } | null,
    byBlock: new Map<string, bigint>(),
  };
  const dist = {
    lastEpoch: 0,
    reserved: new Map<string, bigint>(),
    vetoed: new Set<number>(),
    assets: [NATIVE, lc(A.khype), lc(A.usdc)] as Address[],
  };
  let nonce = 0;
  const who2addr = (w: Who) => (w === 'swap' ? A.swap : A.runner);

  function apply(tx: { who: Who; to: Address; data: Hex; value: string }): void {
    const from = who2addr(tx.who);
    if (isAddressEqual(tx.to, A.vault)) {
      const d = decodeFunctionData({ abi: rewardVaultAbi, data: tx.data });
      const [route, , amount] = d.args as unknown as [number, bigint, bigint];
      add(A.usdc, A.vault, -amount);
      add(A.usdc, route === 0 ? A.distributor : A.swap, amount);
      counts.draw++;
    } else if (isAddressEqual(tx.to, A.usdc)) {
      const d = decodeFunctionData({ abi: erc20Abi, data: tx.data });
      if (d.functionName === 'approve') counts.approve++;
      else {
        const [to, amt] = d.args as [Address, bigint];
        add(A.usdc, from, -amt);
        add(A.usdc, to, amt);
        counts.transfer++;
      }
    } else if (isAddressEqual(tx.to, A.router)) {
      const d = decodeFunctionData({ abi: kyberRouterAbi, data: tx.data });
      const desc = (
        d.args[0] as {
          desc: { dstToken: Address; dstReceiver: Address; amount: bigint; minReturnAmount: bigint };
        }
      ).desc;
      const native = isAddressEqual(desc.dstToken, KYBER_NATIVE);
      const out = (desc.amount * 10n ** 18n) / (native ? price.HYPE : price.kHYPE);
      if (out < desc.minReturnAmount) throw new Error('Return amount is not enough');
      add(A.usdc, from, -desc.amount);
      add(native ? NATIVE : A.khype, desc.dstReceiver, out);
      counts.swap++;
      if (claims.next && lc(claims.next.asset) === lc(native ? NATIVE : A.khype)) {
        add(claims.next.asset, A.distributor, -claims.next.amount);
        claims.byBlock.set(`${history.length}:${lc(claims.next.asset)}`, claims.next.amount);
        claims.next = null;
      }
    } else if (isAddressEqual(tx.to, A.distributor)) {
      const d = decodeFunctionData({ abi: rewardDistributorAbi, data: tx.data });
      const [epoch, , totals] = d.args as [bigint, Hex, bigint[]];
      if (Number(epoch) !== dist.lastEpoch + 1) throw new Error('EpochNotIncreasing');
      totals.forEach((t, i) => {
        const a = dist.assets[i] as string;
        const owed = (dist.reserved.get(a) ?? 0n) + t;
        if (get(a, A.distributor) < owed) throw new Error('Insolvent');
        dist.reserved.set(a, owed);
      });
      dist.lastEpoch = Number(epoch);
      counts.post++;
    } else throw new Error(`unknown target ${tx.to}`);
  }

  const deps: Partial<typeof runnerDeps> = {
    addrs: () => ({
      vault: A.vault,
      distributor: A.distributor,
      usdc: A.usdc,
      khype: A.khype,
      router: A.router,
    }),
    address: (w: Who) => who2addr(w),
    async sign(who: Who, tx: TxIn) {
      counts.sign++;
      const raw = stringToHex(
        JSON.stringify({ who, to: tx.to, data: tx.data, value: `${tx.value ?? 0n}`, nonce: nonce++ }),
      );
      return { raw, hash: keccak256(raw) };
    },
    async broadcast(raw: Hex) {
      const hash = keccak256(raw);
      if (txs.has(hash)) throw new Error('already known');
      const tx = JSON.parse(hexToString(raw));
      const block = BigInt(history.length);
      let status: 'success' | 'reverted' = 'success';
      try {
        apply(tx);
      } catch {
        status = 'reverted';
      }
      history.push(new Map(bal));
      txs.set(hash, { block, status });
    },
    async receipt(hash: Hex) {
      const t = txs.get(hash);
      return t ? { status: t.status, blockNumber: t.block } : null;
    },
    async waitReceipt(hash: Hex) {
      const t = txs.get(hash);
      return t ? { status: t.status, blockNumber: t.block } : null;
    },
    async balanceAt(asset: Address, holder: Address, block: bigint) {
      return (history[Number(block)] ?? bal).get(k(asset, holder)) ?? 0n;
    },
    async claimedInBlock(asset: Address, _distributor: Address, block: bigint) {
      return claims.byBlock.get(`${block}:${lc(asset)}`) ?? 0n;
    },
    async balance(asset: Address, holder: Address) {
      return get(asset, holder);
    },
    async distributor() {
      return {
        assets: dist.assets,
        lastEpoch: dist.lastEpoch,
        reserved: async (a: Address) => dist.reserved.get(lc(a)) ?? 0n,
        cap: async () => 5_000n * 10n ** 18n,
      };
    },
    async vetoed(e: number) {
      return dist.vetoed.has(e);
    },
    guard: async (asset: 'HYPE' | 'kHYPE') => ({
      ok: true as const,
      twapUsdPerUnitE18: price[asset],
      poolsAgreeBps: 3,
    }),
    async kyberRoute(tokenIn: Address, tokenOut: Address, amountIn: bigint): Promise<RouteSummary> {
      const native = isAddressEqual(tokenOut, KYBER_NATIVE);
      return {
        tokenIn,
        tokenOut,
        amountIn: `${amountIn}`,
        amountOut: `${(amountIn * 10n ** 18n) / (native ? price.HYPE : price.kHYPE)}`,
      };
    },
    async kyberBuild(s: RouteSummary, sender: Address, recipient: Address, minOut: bigint) {
      return {
        to: A.router,
        data: swapCalldata({
          tokenIn: s.tokenIn as Address,
          tokenOut: s.tokenOut as Address,
          amount: BigInt(s.amountIn),
          recipient,
          minOut,
          sender,
        }),
        value: 0n,
      };
    },
    readPool: async () => 10_000_000_000n,
    indexerSynced: async () => ({ ok: true, last: 0, safe: 0, safeAt: null }),
    enqueue: async () => {},
    alert: async () => true,
  };
  return { deps, counts, dist, bal: get, add, price, claims };
}

export function swapCalldata(o: {
  tokenIn: Address;
  tokenOut: Address;
  amount: bigint;
  recipient: Address;
  minOut: bigint;
  sender?: Address;
  feeReceivers?: Address[];
  feeAmounts?: bigint[];
}): Hex {
  return encodeFunctionData({
    abi: kyberRouterAbi,
    functionName: 'swap',
    args: [
      {
        callTarget: '0x8F10B468b06c6FD214B65F87778827F7D113f996',
        approveTarget: '0x0000000000000000000000000000000000000000',
        targetData: '0x',
        desc: {
          srcToken: o.tokenIn,
          dstToken: o.tokenOut,
          srcReceivers: [],
          srcAmounts: [],
          feeReceivers: o.feeReceivers ?? [],
          feeAmounts: o.feeAmounts ?? [],
          dstReceiver: o.recipient,
          amount: o.amount,
          minReturnAmount: o.minOut,
          flags: 0n,
          permit: '0x',
        },
        clientData: '0x',
      },
    ],
  });
}
