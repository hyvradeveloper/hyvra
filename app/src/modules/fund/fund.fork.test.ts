// Fork test (todo 17 R13, QUOTE-1): the swap-in route on an anvil fork of Elysium (ELYSIUM_RPC_URL) with the live
// Kyber API. The price guard reads the fork's pools; minOut comes from the TWAP; the router enforces minReturn at
// exactly the floor: the swap succeeds at minReturn = its real output and reverts one wei above. Impersonation only.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  type Address,
  createPublicClient,
  decodeFunctionData,
  decodeFunctionResult,
  encodeFunctionData,
  erc20Abi,
  type Hex,
  http,
  type PublicClient,
  toHex,
} from 'viem';
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts';
import { guardDeps } from '../runner/guard';
import { kyberRoute, kyberRouterAbi } from '../runner/kyber';
import { KYBER_NATIVE, poolAbi, USDC } from '../runner/pools';
import { swapInCalls } from './swapIn';

const url = process.env.ELYSIUM_RPC_URL;
const ARBSYS = '0x0000000000000000000000000000000000000064';
const rpc = async (method: string, params: unknown[]) => {
  const r = await fetch(url as string, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const j = (await r.json()) as { result?: unknown; error?: { message: string } };
  if (j.error) throw new Error(j.error.message);
  return j.result;
};

describe.skipIf(!url)('fund swap-in on an Elysium fork', () => {
  let client: PublicClient;
  let online = false;
  const savedGuard = { ...guardDeps };

  beforeAll(async () => {
    client = createPublicClient({ transport: http(url), pollingInterval: 100 }) as PublicClient;
    try {
      await kyberRoute(USDC, KYBER_NATIVE, 1_000_000n);
      online = true;
    } catch {
      online = false;
    }
    // re-fork at the live head so Kyber's route matches the fork's state and clock (chain-facts F28)
    const info = (await rpc('anvil_nodeInfo', [])) as { forkConfig?: { forkUrl?: string } };
    if (info.forkConfig?.forkUrl)
      await rpc('anvil_reset', [{ forking: { jsonRpcUrl: info.forkConfig.forkUrl } }]);
    await rpc('anvil_setCode', [ARBSYS, '0x435f5260205ff3']);
    const head = Number((await client.getBlock()).timestamp);
    await rpc('evm_setNextBlockTimestamp', [Math.max(Math.floor(Date.now() / 1000), head + 1)]);
    await rpc('evm_mine', []);
    Object.assign(guardDeps, {
      chainId: () => 99901,
      headTimestamp: async () => Number((await client.getBlock()).timestamp),
      observe: async (pool: Address, w: number): Promise<[bigint, bigint]> => {
        const [cum] = await client.readContract({
          address: pool,
          abi: poolAbi,
          functionName: 'observe',
          args: [[w, 0]],
        });
        return [cum[0] as bigint, cum[1] as bigint];
      },
    });
  }, 60_000);
  afterAll(() => {
    Object.assign(guardDeps, savedGuard);
  });

  test('fund.fork.test.ts: swap in at minOut', async () => {
    if (!online) {
      console.warn('kyber API unreachable: swap-in fork test not run');
      return;
    }
    const holder = privateKeyToAddress(generatePrivateKey());
    const amountIn = 10n ** 17n; // 0.1 HYPE
    await rpc('anvil_setBalance', [holder, toHex(10n ** 19n)]);
    const { calls, minOut } = await swapInCalls(holder, 'HYPE', amountIn);
    expect(calls).toHaveLength(1);
    const swap = calls[0] as { to: Address; value: bigint; data: Hex };
    expect(swap.value).toBe(amountIn);
    const callAt = async (data: Hex) => {
      const raw = (await rpc('eth_call', [
        { from: holder, to: swap.to, data, value: toHex(swap.value) },
        'latest',
      ])) as Hex;
      return decodeFunctionResult({ abi: kyberRouterAbi, functionName: 'swap', data: raw })[0] as bigint;
    };
    // the real output at this state, which the TWAP floor must not exceed
    const out = await callAt(swap.data);
    expect(out >= minOut).toBe(true);
    const withMin = (min: bigint): Hex => {
      const d = decodeFunctionData({ abi: kyberRouterAbi, data: swap.data });
      const [exec] = d.args as unknown as [{ desc: Record<string, unknown> } & Record<string, unknown>];
      return encodeFunctionData({
        abi: kyberRouterAbi,
        functionName: 'swap',
        args: [{ ...exec, desc: { ...exec.desc, minReturnAmount: min } } as never],
      });
    };
    // at exactly the output it succeeds; one wei past it reverts
    expect(await callAt(withMin(out))).toBe(out);
    await expect(callAt(withMin(out + 1n))).rejects.toThrow();
    // mined for real at minReturn = out: the holder's USDC rises by exactly out
    const before = await client.readContract({
      address: USDC,
      abi: erc20Abi,
      functionName: 'balanceOf',
      args: [holder],
    });
    await rpc('anvil_impersonateAccount', [holder]);
    const hash = (await rpc('eth_sendTransaction', [
      { from: holder, to: swap.to, data: withMin(out), value: toHex(swap.value), gas: toHex(3_000_000n) },
    ])) as Hex;
    await rpc('anvil_stopImpersonatingAccount', [holder]);
    const rc = await client.waitForTransactionReceipt({ hash });
    expect(rc.status).toBe('success');
    const after = await client.readContract({
      address: USDC,
      abi: erc20Abi,
      functionName: 'balanceOf',
      args: [holder],
    });
    expect(after - before).toBe(out);
  }, 120_000);
});
