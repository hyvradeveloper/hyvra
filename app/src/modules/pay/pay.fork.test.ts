// Fork test (todo 17 R2, R4, R7): an anvil fork of Elysium (ELYSIUM_RPC_URL, started with --hardfork cancun) and a
// local Alto bundler this file starts. NumberRegistry is deployed on the fork from contracts/out. Fresh keys and
// impersonation only; nothing leaves the fork. Skips without the env.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import {
  type Address,
  createPublicClient,
  encodeFunctionData,
  erc20Abi,
  getAddress,
  type Hex,
  http,
  type PublicClient,
  toHex,
} from 'viem';
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts';
import { setupTestDb, type TestDb } from '../../../test/db-setup';
import { closeRedis } from '../../lib/redis';
import { numberRegistryAbi } from '../../shared/abi';
import { altoBundler } from '../accounts/bundler';
import { getAccount, opStatus, registerAccount, setAccountsDeps, submitUserOp } from '../accounts/service';
import { type SoftAuthenticator, softAuthenticator } from '../accounts/testkit';
import { setUsePrecompile } from '../accounts/userop';
import { registrationOptions } from '../accounts/webauthn';
import { ensureAccountRow } from '../auth/service';
import { HYPE_POOLS, USDC } from '../runner/pools';
import { statement } from '../statements/statement';
import { indexTransfers, transferDeps } from '../statements/transfers';
import { buildClaimNumber, numberDeps } from './numbers';
import { buildPay, maskAddress, payDeps } from './pay';

const url = process.env.ELYSIUM_RPC_URL;
const ALTO_PORT = Number(process.env.ALTO_PORT ?? 8667);
const altoUrl = `http://127.0.0.1:${ALTO_PORT}`;
const contractsDir = new URL('../../../../contracts/', import.meta.url).pathname;

const rpcAt = async (u: string, method: string, params: unknown[]) => {
  const r = await fetch(u, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const j = (await r.json()) as { result?: unknown; error?: { message: string } };
  if (j.error) throw new Error(j.error.message);
  return j.result;
};
const rpc = (method: string, params: unknown[]) => rpcAt(url as string, method, params);

describe.skipIf(!url)('pay on an Elysium fork', () => {
  let t: TestDb;
  let client: PublicClient;
  let alto: ReturnType<typeof Bun.spawn> | undefined;
  let registry: Address;
  const saved = { num: { ...numberDeps }, pay: { ...payDeps }, tr: { ...transferDeps } };
  type User = { id: string; address: Address; auth: SoftAuthenticator; number?: string };
  let A: User;
  let B: User;

  /** eth_sendTransaction from an impersonated, funded address (fork only). */
  async function sendAs(from: Address, tx: { to?: Address; data: Hex; value?: bigint }) {
    await rpc('anvil_impersonateAccount', [from]);
    await rpc('anvil_setBalance', [from, toHex(10n ** 20n)]);
    const hash = (await rpc('eth_sendTransaction', [
      { from, ...(tx.to ? { to: tx.to } : {}), data: tx.data, value: toHex(tx.value ?? 0n) },
    ])) as Hex;
    await rpc('anvil_stopImpersonatingAccount', [from]);
    return client.waitForTransactionReceipt({ hash });
  }
  const usdcOf = (a: Address) =>
    client.readContract({ address: USDC, abi: erc20Abi, functionName: 'balanceOf', args: [a] });
  async function waitMined(hash: Hex) {
    for (let i = 0; i < 240; i++) {
      const s = await opStatus(hash);
      if (s.status !== 'pending') return s;
      await new Promise((r) => setTimeout(r, 250));
    }
    throw new Error('op not mined');
  }
  async function newUser(): Promise<User> {
    const auth = softAuthenticator();
    const opts = await registrationOptions({
      userHandle: crypto.randomUUID(),
      rpId: 'localhost',
      rpName: 'Hyvra',
    });
    const r = await registerAccount(auth.register(opts.challenge));
    await ensureAccountRow(await getAccount(r.accountId));
    await rpc('anvil_setBalance', [r.address, toHex(10n ** 18n)]); // no paymaster on Alto: the account pays gas
    return { id: r.accountId, address: getAddress(r.address), auth };
  }
  async function claim(u: User): Promise<string> {
    const b = await buildClaimNumber(u.id);
    const s = await submitUserOp(u.id, b.prepId, u.auth.assert(b.challenge));
    expect((await waitMined(s.userOpHash)).status).toBe('success');
    return b.number;
  }

  beforeAll(async () => {
    t = await setupTestDb();
    await t.reset();
    client = createPublicClient({ transport: http(url), pollingInterval: 100 }) as PublicClient;
    const p = `${contractsDir}out/NumberRegistry.sol/NumberRegistry.json`;
    if (!existsSync(p)) spawnSync('forge', ['build'], { cwd: contractsDir, stdio: 'ignore' });
    const bytecode = JSON.parse(readFileSync(p, 'utf8')).bytecode.object as Hex;
    const rc = await sendAs(privateKeyToAddress(generatePrivateKey()), { data: bytecode });
    registry = getAddress(rc.contractAddress as Address);
    Object.assign(numberDeps, {
      registry: () => registry,
      accountOf: (n: string) =>
        client.readContract({
          address: registry,
          abi: numberRegistryAbi,
          functionName: 'accountOf',
          args: [Number(n)],
        }),
      numberOf: async (a: Address) =>
        Number(
          await client.readContract({
            address: registry,
            abi: numberRegistryAbi,
            functionName: 'numberOf',
            args: [a],
          }),
        ),
    });
    Object.assign(payDeps, { usdc: () => USDC, usdcBalance: usdcOf });
    const executor = generatePrivateKey();
    const utility = generatePrivateKey();
    for (const k of [executor, utility])
      await rpc('anvil_setBalance', [privateKeyToAddress(k), toHex(10n ** 20n)]);
    const bin = new URL('../../../node_modules/.bin/alto', import.meta.url).pathname;
    alto = Bun.spawn(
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
    for (let i = 0; i < 120; i++) {
      try {
        if (((await rpcAt(altoUrl, 'eth_supportedEntryPoints', [])) as string[]).length > 0) break;
      } catch {
        await new Promise((r) => setTimeout(r, 500));
      }
    }
    setAccountsDeps({ client, bundler: altoBundler(altoUrl), chainId: await client.getChainId() });
    setUsePrecompile(false);
    A = await newUser();
    B = await newUser();
  }, 120_000);

  afterAll(async () => {
    alto?.kill();
    Object.assign(numberDeps, saved.num);
    Object.assign(payDeps, saved.pay);
    Object.assign(transferDeps, saved.tr);
    setAccountsDeps(undefined);
    setUsePrecompile(undefined);
    await t?.close();
    await closeRedis();
  });

  test('pay.fork.test.ts: pay by number end to end', async () => {
    A.number = await claim(A);
    B.number = await claim(B);
    expect(A.number).not.toBe(B.number);
    expect(await numberDeps.numberOf(A.address)).toBe(Number(A.number));
    expect(await numberDeps.accountOf(B.number)).toBe(B.address);
    // A gets 50 USDC from a pool (impersonated on the fork only)
    const start = Number(await client.getBlockNumber());
    await sendAs(HYPE_POOLS[0]?.address as Address, {
      to: USDC,
      data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [A.address, 50_000_000n] }),
    });
    const [a0, b0] = [await usdcOf(A.address), await usdcOf(B.address)];
    const built = await buildPay(A.id, `HYVRA-${B.number}`, 12_340_000n);
    expect(built.recipient).toEqual({ number: B.number, display: maskAddress(B.address) });
    const s = await submitUserOp(A.id, built.prepId, A.auth.assert(built.challenge));
    expect((await waitMined(s.userOpHash)).status).toBe('success');
    expect(await usdcOf(A.address)).toBe(a0 - 12_340_000n);
    expect(await usdcOf(B.address)).toBe(b0 + 12_340_000n);
    // index the USDC transfers, then B's statement shows the pay_in and A's the fund_in and pay_out
    Object.assign(transferDeps, {
      client,
      usdc: () => USDC,
      chainId: () => 99901,
      confirmations: () => 0,
      startBlock: () => start,
      programAddresses: () => [registry.toLowerCase()],
    });
    while (await indexTransfers()) {}
    const now = new Date(Number((await client.getBlock()).timestamp) * 1000 + 1000);
    const from = new Date(now.getTime() - 86_400_000);
    const sb = await statement(B.id, from, now);
    expect(sb.rows.map((r) => [r.kind, r.amount, r.asset])).toEqual([['pay_in', '12.34', 'USDC']]);
    const sa = await statement(A.id, from, now);
    expect(sa.rows.map((r) => [r.kind, r.amount])).toEqual([
      ['fund_in', '50'],
      ['pay_out', '-12.34'],
    ]);
    expect(sa.totals.USDC).toBe('37.66');
  }, 180_000);

  test('pay.fork.test.ts: pays the registered owner', async () => {
    // the recipient is whatever NumberRegistry says at build time, and the transfer moves exactly to it
    const owner = await numberDeps.accountOf(B.number as string);
    expect(owner).toBe(B.address);
    const [a0, b0] = [await usdcOf(A.address), await usdcOf(owner)];
    const built = await buildPay(A.id, B.number as string, 1n);
    const s = await submitUserOp(A.id, built.prepId, A.auth.assert(built.challenge));
    expect((await waitMined(s.userOpHash)).status).toBe('success');
    expect(await usdcOf(owner)).toBe(b0 + 1n);
    expect(await usdcOf(A.address)).toBe(a0 - 1n);
    // and an unregistered number is refused before anything is built
    await expect(buildPay(A.id, '10000001', 1n)).rejects.toThrow('No Hyvra account');
  }, 120_000);

  test('pay.fork.test.ts: race on number retries', async () => {
    const C = await newUser();
    const taken = 98765432;
    const draws = [taken, 98765433];
    numberDeps.draw = () => draws.shift() as number;
    const realPrepare = numberDeps.prepare;
    numberDeps.prepare = async (...args: Parameters<typeof realPrepare>) => {
      numberDeps.prepare = realPrepare;
      // someone else's register(taken) is mined between our pick and our build
      await sendAs(privateKeyToAddress(generatePrivateKey()), {
        to: registry,
        data: encodeFunctionData({ abi: numberRegistryAbi, functionName: 'register', args: [taken] }),
      });
      return realPrepare(...args);
    };
    await expect(buildClaimNumber(C.id)).rejects.toThrow('NUMBER_TAKEN_RETRY');
    expect(await numberDeps.numberOf(C.address)).toBe(0);
    expect(await claim(C)).toBe('98765433');
    expect(await numberDeps.numberOf(C.address)).toBe(98765433);
    numberDeps.draw = saved.num.draw;
  }, 120_000);
});
