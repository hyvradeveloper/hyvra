// Todo 14 on an Elysium fork: real guard pools (observe), real Kyber routes from the live API replayed on the fork,
// RewardVault + RewardDistributor deployed from the forge artifacts with fresh keys (anvil_setBalance only).
// Never broadcasts to 99901: every chain dep of the runner is pointed at ELYSIUM_RPC_URL (a local anvil started with
// `--hardfork cancun`). Skips without ELYSIUM_RPC_URL, and the Kyber-dependent tests skip when the API is unreachable.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { eq } from 'drizzle-orm';
import {
  type Abi,
  type Address,
  createPublicClient,
  createWalletClient,
  decodeFunctionData,
  encodeFunctionData,
  erc20Abi,
  getContractAddress,
  type Hex,
  http,
  keccak256,
  type PublicClient,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { setupTestDb, type TestDb } from '../../../test/db-setup';
import { accounts, epochs } from '../../db/schema';
import { getRedis } from '../../lib/redis';
import { rewardDistributorAbi } from '../../shared/abi';
import { altoBundler } from '../accounts/bundler';
import { opStatus, registerAccount, setAccountsDeps, submitUserOp } from '../accounts/service';
import { type SoftAuthenticator, softAuthenticator } from '../accounts/testkit';
import { setUsePrecompile } from '../accounts/userop';
import { registrationOptions } from '../accounts/webauthn';
import { computeCore } from '../rewards/engine';
import { NATIVE } from '../rewards/leaves';
import { acct, addrOf, idOf, randomMix, rng } from '../rewards/testkit';
import { rewardSettings } from '../rewards/tiers';
import type { EpochWindow, Mix } from '../rewards/types';
import { claimBuild, claimDeps, claimItems } from './claims';
import { guardDeps, minOutFor, priceGuard } from './guard';
import { KYBER_ROUTER, kyberBuild, kyberRoute, kyberRouterAbi } from './kyber';
import { HYPE_POOLS, KHYPE, KYBER_NATIVE, poolAbi, USDC } from './pools';
import { LOCK_KEY, loadState, runToEnd, startRun } from './run';
import { runnerDeps, type Who } from './steps';

const url = process.env.ELYSIUM_RPC_URL;
const contractsDir = new URL('../../../../contracts/', import.meta.url).pathname;
const artifact = (file: string, name: string) => {
  const p = `${contractsDir}out/${file}/${name}.json`;
  if (!existsSync(p)) spawnSync('forge', ['build'], { cwd: contractsDir, stdio: 'ignore' });
  const j = JSON.parse(readFileSync(p, 'utf8'));
  return { bytecode: j.bytecode.object as Hex, abi: j.abi as Abi };
};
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
async function kyberUp(): Promise<boolean> {
  try {
    await kyberRoute(USDC, KYBER_NATIVE, 1_000_000n);
    return true;
  } catch {
    return false;
  }
}

const ARBSYS = '0x0000000000000000000000000000000000000064';
const NOW = new Date('2026-12-12T15:30:00.000Z');
// Kyber routes can carry an RFQ leg signed with a ~5 min expiry: the fork's clock must track the wall clock, or the
// executor reverts QuoteExpired() (0x8727a7f9) and the router reports "Call failed" (root cause, handoffs/14.md).
const forkAssets = ['HYPE', 'kHYPE', 'USDC'] as const;
const savedRunner = { ...runnerDeps };
const savedGuard = { ...guardDeps };
const savedClaims = { ...claimDeps };
const ALTO_PORT = 8607 + 40;
const rpc2 = async (u: string, method: string, params: unknown[]) => {
  const r = await fetch(u, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const j = (await r.json()) as { result?: unknown; error?: { message: string } };
  if (j.error) throw new Error(j.error.message);
  return j.result;
};

describe.skipIf(!url)('runner on an Elysium fork', () => {
  let client: PublicClient;
  let t: TestDb;
  let online = false;
  const keys: Record<Who | 'deployer' | 'guardian' | 'relayer', ReturnType<typeof privateKeyToAccount>> = {
    runner: privateKeyToAccount(generatePrivateKey()),
    publisher: privateKeyToAccount(generatePrivateKey()),
    swap: privateKeyToAccount(generatePrivateKey()),
    deployer: privateKeyToAccount(generatePrivateKey()),
    guardian: privateKeyToAccount(generatePrivateKey()),
    relayer: privateKeyToAccount(generatePrivateKey()),
  };
  keys.publisher = keys.runner; // one RUNNER role (SECURITY.md Deployment)
  let vault: Address;
  let dist: Address;
  let usdcCap = 5_000_000_000n;
  const accountsN = 20;

  const wallet = (k: ReturnType<typeof privateKeyToAccount>) =>
    createWalletClient({ account: k, transport: http(url) });
  async function sendAs(k: ReturnType<typeof privateKeyToAccount>, to: Address, data: Hex, value = 0n) {
    const hash = await wallet(k).sendTransaction({ to, data, value, chain: null });
    return client.waitForTransactionReceipt({ hash });
  }

  async function deploy(): Promise<void> {
    const v = artifact('RewardVault.sol', 'RewardVault');
    const d = artifact('RewardDistributor.sol', 'RewardDistributor');
    const nonce = await client.getTransactionCount({ address: keys.deployer.address });
    vault = getContractAddress({ from: keys.deployer.address, nonce: BigInt(nonce) });
    dist = getContractAddress({ from: keys.deployer.address, nonce: BigInt(nonce + 1) });
    const w = wallet(keys.deployer);
    const h1 = await w.deployContract({
      abi: v.abi,
      bytecode: v.bytecode,
      chain: null,
      args: [
        USDC,
        keys.runner.address,
        keys.guardian.address,
        dist,
        keys.swap.address,
        keys.guardian.address,
        10_000_000_000n,
        1_000_000_000n,
      ],
    });
    await client.waitForTransactionReceipt({ hash: h1 });
    const h2 = await w.deployContract({
      abi: d.abi,
      bytecode: d.bytecode,
      chain: null,
      args: [
        keys.runner.address,
        keys.guardian.address,
        vault,
        3600n,
        86_400n,
        [NATIVE, KHYPE, USDC],
        [10n ** 24n, 10n ** 24n, usdcCap],
      ],
    });
    await client.waitForTransactionReceipt({ hash: h2 });
    // fund the vault with real USDC from a pool (impersonated on the fork only)
    const whale = HYPE_POOLS[0]?.address as Address;
    await rpc('anvil_impersonateAccount', [whale]);
    await rpc('anvil_setBalance', [whale, '0x56BC75E2D63100000']);
    const h3 = (await rpc('eth_sendTransaction', [
      {
        from: whale,
        to: USDC,
        data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [vault, 3_000_000_000n] }),
      },
    ])) as Hex;
    await client.waitForTransactionReceipt({ hash: h3 });
    await rpc('anvil_stopImpersonatingAccount', [whale]);
  }

  /**
   * Re-fork at the live head before every test. Kyber builds its route from live state and may add an RFQ leg signed
   * with a ~5 min expiry, so the fork must match the route's build block and clock: a stale fork makes the quote
   * fall below our TWAP floor, and a warped clock (the claims test's 1 h veto wait) reverts the RFQ leg with
   * QuoteExpired() (0x8727a7f9, reported by the router as "Call failed"). Root cause: docs/handoffs/14.md.
   */
  async function freshFork(): Promise<void> {
    const info = (await rpc('anvil_nodeInfo', [])) as { forkConfig?: { forkUrl?: string } };
    const forkUrl = info.forkConfig?.forkUrl;
    if (!forkUrl) throw new Error('ELYSIUM_RPC_URL must be an anvil fork of Elysium');
    await rpc('anvil_reset', [{ forking: { jsonRpcUrl: forkUrl } }]);
    // Elysium is an Arbitrum Orbit chain: some kHYPE pools (0x180aa783... via plugin 0xc0ed888a...) call
    // ArbSys.arbBlockNumber() at precompile 0x64, which anvil does not serve (InvalidFEOpcode; live returns the L2
    // block). Shim it with code that returns NUMBER (the fork's block number is the L2 block number). Fork only.
    await rpc('anvil_setCode', [ARBSYS, '0x435f5260205ff3']);
    for (const k of Object.values(keys)) await rpc('anvil_setBalance', [k.address, '0x56BC75E2D63100000']);
  }

  beforeAll(async () => {
    client = createPublicClient({ transport: http(url), pollingInterval: 100 }) as PublicClient;
    t = await setupTestDb();
    rewardSettings.launchEpochStart = '2026-12-11T15:00:00.000Z';
    online = await kyberUp();
  });
  beforeEach(async () => {
    await t.reset();
    await freshFork();
    await getRedis().del(LOCK_KEY);
    // the fork's clock: one fresh block so the guard's head is now
    const head = Number((await client.getBlock()).timestamp);
    await rpc('evm_setNextBlockTimestamp', [Math.max(Math.floor(Date.now() / 1000), head + 1)]);
    await rpc('evm_mine', []);
    await deploy();
    for (let i = 0; i < accountsN; i++)
      await t.db.insert(accounts).values({ id: idOf(i), address: addrOf(1000 + i) });
    Object.assign(guardDeps, savedGuard, {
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
    const key = (who: Who) => keys[who];
    Object.assign(runnerDeps, savedRunner, {
      now: () => NOW,
      // the fork run seeds the engine directly; no indexer runs here (the gate has its own tests)
      indexerSynced: async () => ({ ok: true, last: 0, safe: 0, safeAt: null }),
      addrs: () => ({ vault, distributor: dist, usdc: USDC, khype: KHYPE, router: KYBER_ROUTER }),
      address: (who: Who) => key(who).address,
      async sign(who: Who, tx: { to: Address; data: Hex; value?: bigint }) {
        const k = key(who);
        const [nonce, gasPrice, est] = await Promise.all([
          client.getTransactionCount({ address: k.address, blockTag: 'pending' }),
          client.getGasPrice(),
          client
            .estimateGas({ account: k.address, to: tx.to, data: tx.data, value: tx.value })
            .catch(() => 3_000_000n),
        ]);
        const raw = await k.signTransaction({
          chainId: await client.getChainId(),
          type: 'legacy',
          to: tx.to,
          data: tx.data,
          value: tx.value ?? 0n,
          nonce,
          gas: (est * 13n) / 10n,
          gasPrice: gasPrice * 2n,
        });
        return { raw, hash: keccak256(raw) };
      },
      broadcast: async (raw: Hex) => void (await client.sendRawTransaction({ serializedTransaction: raw })),
      receipt: async (hash: Hex) => {
        try {
          const r = await client.getTransactionReceipt({ hash });
          return { status: r.status, blockNumber: r.blockNumber };
        } catch {
          return null;
        }
      },
      waitReceipt: async (hash: Hex) => {
        const r = await client.waitForTransactionReceipt({ hash, timeout: 30_000 });
        return { status: r.status, blockNumber: r.blockNumber };
      },
      balanceAt: async (asset: Address, holder: Address, block: bigint) =>
        asset.toLowerCase() === NATIVE
          ? client.getBalance({ address: holder, blockNumber: block })
          : client.readContract({
              address: asset,
              abi: erc20Abi,
              functionName: 'balanceOf',
              args: [holder],
              blockNumber: block,
            }),
      claimedInBlock: async (asset: Address, distributor: Address, block: bigint) => {
        const logs = await client.getContractEvents({
          address: distributor,
          abi: rewardDistributorAbi,
          eventName: 'Claimed',
          args: { asset },
          fromBlock: block,
          toBlock: block,
        } as never);
        return (logs as unknown as { args: { amount?: bigint } }[]).reduce(
          (x, l) => x + (l.args.amount ?? 0n),
          0n,
        );
      },
      balance: async (asset: Address, holder: Address) =>
        asset.toLowerCase() === NATIVE
          ? client.getBalance({ address: holder })
          : client.readContract({ address: asset, abi: erc20Abi, functionName: 'balanceOf', args: [holder] }),
      async distributor() {
        const read = <T>(functionName: string, args: unknown[] = []) =>
          client.readContract({
            address: dist,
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
      vetoed: async (e: number) =>
        (
          (await client.readContract({
            address: dist,
            abi: rewardDistributorAbi,
            functionName: 'epochs',
            args: [BigInt(e)],
          } as never)) as readonly [Hex, bigint, boolean]
        )[2],
      readPool: async () => 3_000_000_000n,
      compute: async (w: EpochWindow, p: bigint) => {
        const r = rng(7);
        const accts = Array.from({ length: accountsN }, (_, i) => ({
          ...acct(i, BigInt(r.int(5_000_000, 60_000_000))),
          address: addrOf(1000 + i),
        }));
        const mixes = new Map<string, Mix>(accts.map((a) => [a.accountId, randomMix(r, 3, forkAssets)]));
        return { window: w, ...computeCore(accts, mixes, p, 2_000_000_000n) };
      },
      enqueue: async () => {},
      alert: async () => true,
    });
  });
  afterAll(async () => {
    // leave the anvil at the live head with a true clock (no 1 h warp left behind for the next run)
    await freshFork().catch(() => undefined);
    Object.assign(runnerDeps, savedRunner);
    Object.assign(guardDeps, savedGuard);
    setAccountsDeps(undefined);
    setUsePrecompile(undefined);
    await t.close();
  });

  test('guard passes on the real pools', async () => {
    const g = await priceGuard('HYPE', 180);
    expect(g.ok).toBe(true);
  });

  test('swap at exactly minOut', async () => {
    if (!online) return;
    const amount = 100_000_000n;
    const whale = HYPE_POOLS[0]?.address as Address;
    await rpc('anvil_impersonateAccount', [whale]);
    await rpc('eth_sendTransaction', [
      {
        from: whale,
        to: USDC,
        data: encodeFunctionData({
          abi: erc20Abi,
          functionName: 'transfer',
          args: [keys.swap.address, amount],
        }),
      },
    ]);
    await rpc('anvil_stopImpersonatingAccount', [whale]);
    await sendAs(
      keys.swap,
      USDC,
      encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [KYBER_ROUTER, amount] }),
    );
    const s = await kyberRoute(USDC, KYBER_NATIVE, amount);
    const b = await kyberBuild(s, keys.swap.address, dist, (BigInt(s.amountOut) * 9000n) / 10_000n);
    const dec = decodeFunctionData({ abi: kyberRouterAbi, data: b.data });
    const exec = dec.args[0] as { desc: { minReturnAmount: bigint } } & Record<string, unknown>;
    const sim = await client.call({ account: keys.swap.address, to: b.to, data: b.data });
    const [out] = (await import('viem')).decodeFunctionResult({
      abi: kyberRouterAbi,
      functionName: 'swap',
      data: sim.data as Hex,
    });
    const withMin = (m: bigint) =>
      encodeFunctionData({
        abi: kyberRouterAbi,
        functionName: 'swap',
        args: [{ ...exec, desc: { ...exec.desc, minReturnAmount: m } } as never],
      });
    await expect(
      client.call({ account: keys.swap.address, to: b.to, data: withMin(out + 1n) }),
    ).rejects.toThrow();
    const before = await client.getBalance({ address: dist });
    const r = await sendAs(keys.swap, b.to, withMin(out));
    expect(r.status).toBe('success');
    expect((await client.getBalance({ address: dist })) - before).toBe(out);
  }, 60_000);

  test('daily run then claims', async () => {
    if (!online) return;
    // 20 passkey accounts (soft authenticator), each claims through rewards.claimBuild -> account.submit -> Alto
    const altoUrl = `http://127.0.0.1:${ALTO_PORT}`;
    setAccountsDeps({ client, bundler: altoBundler(altoUrl), chainId: await client.getChainId() });
    setUsePrecompile(false);
    const users: Array<{ id: string; address: Address; auth: SoftAuthenticator }> = [];
    for (let i = 0; i < accountsN; i++) {
      const auth = softAuthenticator();
      const opts = await registrationOptions({
        userHandle: `runner-${i}`,
        rpId: 'localhost',
        rpName: 'Hyvra',
      });
      const { accountId, address } = await registerAccount(auth.register(opts.challenge));
      users.push({ id: accountId, address: address.toLowerCase() as Address, auth });
      // the spec accounts row shares the passkey row's id (auth ensureAccountRow at first sign-in)
      await t.db.insert(accounts).values({ id: accountId, address: address.toLowerCase() as Address });
      await rpc('anvil_setBalance', [address, '0xDE0B6B3A7640000']); // 1 HYPE: no paymaster on the fork
    }
    runnerDeps.compute = async (w: EpochWindow, p: bigint) => {
      const r = rng(7);
      const accts = users.map((u, i) => ({
        ...acct(i, BigInt(r.int(5_000_000, 60_000_000))),
        accountId: u.id,
        address: u.address,
      }));
      const mixes = new Map<string, Mix>(accts.map((a) => [a.accountId, randomMix(r, 3, forkAssets)]));
      return { window: w, ...computeCore(accts, mixes, p, 2_000_000_000n) };
    };
    const { epoch } = await startRun({ now: NOW });
    expect(await runToEnd(epoch)).toBe('hypercore_handed_off');
    const s = await loadState(epoch);
    // units from balance delta, at or above the TWAP minOut of every part; both assets really swapped
    for (const a of ['HYPE', 'kHYPE'] as const) {
      expect((s?.swaps[a]?.parts ?? []).length).toBeGreaterThan(0);
      for (const p of s?.swaps[a]?.parts ?? [])
        expect(BigInt(p.units as string) >= BigInt(p.minOut)).toBe(true);
    }
    const [e] = await t.db.select().from(epochs).where(eq(epochs.epoch, epoch));
    expect(e?.status).toBe('published');
    // warp past the 1 h veto window, then every account claims every asset with one passkey-signed UserOp
    await rpc('evm_increaseTime', [3601]);
    await rpc('evm_mine', []);
    const executor = generatePrivateKey();
    const utility = generatePrivateKey();
    for (const k of [executor, utility])
      await rpc('anvil_setBalance', [privateKeyToAccount(k).address, '0x56BC75E2D63100000']);
    const bin = new URL('../../../node_modules/.bin/alto', import.meta.url).pathname;
    const alto = Bun.spawn(
      [
        bin,
        '--rpc-url',
        url as string,
        '--entrypoints',
        '0x0000000071727De22E5E9d8BAf0edAc6f37da032',
        '--executor-private-keys',
        executor,
        '--utility-private-key',
        utility,
        '--safe-mode',
        'false',
        '--port',
        String(ALTO_PORT),
        '--log-level',
        'warn',
      ],
      { stdout: 'ignore', stderr: 'ignore' },
    );
    try {
      for (let i = 0; i < 120; i++) {
        try {
          if (((await rpc2(altoUrl, 'eth_supportedEntryPoints', [])) as string[]).length > 0) break;
        } catch {
          await new Promise((r) => setTimeout(r, 500));
        }
      }
      claimDeps.isClaimed = (d: Address, ce: number, account: Address, asset: Address) =>
        client.readContract({
          address: d,
          abi: rewardDistributorAbi,
          functionName: 'isClaimed',
          args: [BigInt(ce), account, asset],
        } as never) as Promise<boolean>;
      let claimed = 0;
      for (const u of users) {
        const { items } = await claimItems(epoch, u.address);
        if (items.length === 0) continue;
        const b = await claimBuild(u.id, epoch);
        const sub = await submitUserOp(u.id, b.prepId, u.auth.assert(b.challenge));
        let st = await opStatus(sub.userOpHash);
        for (let i = 0; i < 120 && st.status === 'pending'; i++) {
          await new Promise((r) => setTimeout(r, 250));
          st = await opStatus(sub.userOpHash);
        }
        expect(st.status).toBe('success');
        claimed += items.length;
        for (const it of items) {
          if (it.asset === NATIVE) continue; // the account paid its own gas in HYPE: checked by isClaimed below
          const bal = await client.readContract({
            address: it.asset,
            abi: erc20Abi,
            functionName: 'balanceOf',
            args: [it.account],
          });
          expect(bal).toBe(it.amount);
        }
        expect((await claimItems(epoch, u.address)).items).toHaveLength(0);
      }
      expect(claimed).toBeGreaterThan(accountsN);
    } finally {
      alto.kill();
      claimDeps.isClaimed = savedClaims.isClaimed;
      setAccountsDeps(undefined);
      setUsePrecompile(undefined);
    }
  }, 300_000);

  test('underfunded epoch not posted', async () => {
    if (!online) return;
    const { epoch } = await startRun({ now: NOW });
    runnerDeps.balance = async () => 0n;
    await expect(runToEnd(epoch)).rejects.toThrow('epoch_underfunded');
    expect(
      await client.readContract({
        address: dist,
        abi: rewardDistributorAbi,
        functionName: 'lastEpoch',
      } as never),
    ).toBe(0n);
  }, 120_000);

  test('run cap', async () => {
    if (!online) return;
    usdcCap = 1_000_000n; // the distributor's own per-epoch USDC cap (04) is far below this run's USDC leaves
    await t.reset();
    await deploy();
    for (let i = 0; i < accountsN; i++)
      await t.db.insert(accounts).values({ id: idOf(i), address: addrOf(1000 + i) });
    const { epoch } = await startRun({ now: NOW });
    await expect(runToEnd(epoch)).rejects.toThrow('per-epoch cap');
    expect(
      await client.readContract({
        address: dist,
        abi: rewardDistributorAbi,
        functionName: 'lastEpoch',
      } as never),
    ).toBe(0n);
    usdcCap = 5_000_000_000n;
    // and the engine total above REWARD_MAX_PER_RUN_MICROS never starts drawing
    await t.reset();
    for (let i = 0; i < accountsN; i++)
      await t.db.insert(accounts).values({ id: idOf(i), address: addrOf(1000 + i) });
    runnerDeps.compute = async (w: EpochWindow) => ({
      window: w,
      ...computeCore(
        [acct(0, 1n, { creditMicros: 2_500_000_000n, address: addrOf(1000) })],
        new Map(),
        10n ** 12n,
        2_000_000_000n,
      ),
    });
    const r2 = await startRun({ now: NOW });
    await expect(runToEnd(r2.epoch)).rejects.toThrow('run total above');
    expect(minOutFor(1n, 1n)).toBe(10n ** 18n - 5n * 10n ** 15n);
  }, 180_000);
});
