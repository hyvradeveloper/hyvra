// Fork tests for auto-reload (R3, R4): an Elysium anvil fork (ELYSIUM_RPC_URL, `--hardfork cancun`, chain-facts F23)
// with ReloadEscrow and AutoReloadPolicy deployed by this file from the forge artifacts, the deployed EntryPoint v0.7,
// Kernel v3.3 factory, WebAuthn validator v0.0.3 and ZeroDev ECDSA signer (chain-facts F11, F12, F19), real USDC, and
// a local Alto bundler. The passkey installs the permission (buildInstall + account.submit); the keeper's session key
// then sends UserOps. Fresh keys only; nothing is broadcast to a live chain. Skips without ELYSIUM_RPC_URL.
// The fork has no sponsor service, so this file deploys a minimal paymaster (contracts/test/mocks/AcceptAllPaymaster)
// with an EntryPoint deposit, configures it as the policy's paymaster (ind1-M2) and answers pm_sponsorUserOperation
// with it. requireSponsor stays on (production never sends unsponsored, R10), and one test proves an unsponsored
// session op is refused both by the app and by the policy on chain.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { eq } from 'drizzle-orm';
import {
  type Address,
  createPublicClient,
  createWalletClient,
  encodeAbiParameters,
  encodeFunctionData,
  erc20Abi,
  getAddress,
  type Hex,
  http,
  keccak256,
  padHex,
  toHex,
} from 'viem';
import { entryPoint07Abi } from 'viem/account-abstraction';
import { generatePrivateKey, privateKeyToAccount, privateKeyToAddress } from 'viem/accounts';
import { setupTestDb, type TestDb } from '../../../test/db-setup';
import { accounts, autoreloadRules, cards } from '../../db/schema';
import { closeRedis } from '../../lib/redis';
import { autoReloadPolicyAbi, reloadEscrowAbi } from '../../shared/abi';
import { altoBundler } from '../accounts/bundler';
import { opStatus, registerAccount, setAccountsDeps, submitUserOp } from '../accounts/service';
import { softAuthenticator } from '../accounts/testkit';
import { encodeExecute, setUsePrecompile } from '../accounts/userop';
import { registrationOptions } from '../accounts/webauthn';
import { createCard } from '../cards/service';
import { clearCardKeys, resetCardSettings } from '../cards/testkit';
import { orderRefOf } from '../reload/build';
import { type Escrow, type Sender, setEscrow, viemEscrow } from '../reload/escrow';
import { quoteDeps } from '../reload/quote';
import { buildInstall, installDeps, PERMISSION_ID_32 } from './install';
import { loadSessionKey } from './sessionKeys';
import { openCallData, type SendResult, sendSessionOp, sessionOpDeps } from './sessionOp';
import './testkit';

const ely = process.env.ELYSIUM_RPC_URL;
const ALTO_PORT = Number(process.env.ALTO_PORT ?? 4397);
const USDC: Address = '0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65'; // chain-facts "USDC on Elysium"
const SIGNER: Address = '0x6A6F069E2a08c2468e7724Ab3250CdBFBA14D4FF'; // chain-facts F12 ECDSA signer

const rpc = async (method: string, params: unknown[], url = ely as string) => {
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const j = (await r.json()) as { result?: unknown; error?: { message: string } };
  if (j.error) throw new Error(j.error.message);
  return j.result;
};
const fund = (a: Address, wei = 10n ** 20n) => rpc('anvil_setBalance', [a, toHex(wei)]);
const ENTRYPOINT: Address = '0x0000000071727De22E5E9d8BAf0edAc6f37da032'; // chain-facts F11 EntryPoint v0.7
const PM_VERIFICATION_GAS = 100_000n;
const PM_POST_OP_GAS = 50_000n;

describe.skipIf(!ely)('auto-reload on an Elysium fork', () => {
  let t: TestDb;
  let client: ReturnType<typeof createPublicClient>;
  let e: Escrow;
  let policy: Address;
  let paymaster: Address;
  /** Whether the stand-in sponsor answers pm_sponsorUserOperation (false: it declines, as an out-of-budget sponsor). */
  let sponsorOn = true;
  let accountId: string;
  let address: Address;
  let cardId: string;
  let cardRef: Hex;
  let alto: ReturnType<typeof Bun.spawn> | undefined;
  const fillerKey = generatePrivateKey();
  const saved = {
    install: { ...installDeps },
    session: { ...sessionOpDeps },
    sponsored: quoteDeps.sponsored,
  };
  const altoUrl = `http://127.0.0.1:${ALTO_PORT}`;

  async function setUsdc(a: Address, amount: bigint) {
    for (let s = 0n; s < 160n; s++) {
      const slot = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [a, s]));
      await rpc('anvil_setStorageAt', [USDC, slot, toHex(amount, { size: 32 })]);
      const b = await client.readContract({
        address: USDC,
        abi: erc20Abi,
        functionName: 'balanceOf',
        args: [a],
      });
      if (b === amount) return;
      await rpc('anvil_setStorageAt', [USDC, slot, toHex(0n, { size: 32 })]);
    }
    throw new Error('USDC balance slot not found');
  }

  async function deploy(key: Hex, name: string, abi: readonly unknown[], args: unknown[]): Promise<Address> {
    const contractsDir = new URL('../../../../contracts/', import.meta.url).pathname;
    const artifact = `${contractsDir}out/${name}.sol/${name}.json`;
    if (!existsSync(artifact)) spawnSync('forge', ['build'], { cwd: contractsDir, stdio: 'ignore' });
    const json = JSON.parse(readFileSync(artifact, 'utf8'));
    const bytecode = json.bytecode.object as Hex;
    abi = abi.length > 0 ? abi : json.abi;
    const wallet = createWalletClient({ account: privateKeyToAccount(key), transport: http(ely) });
    const hash = await wallet.deployContract({ abi, bytecode, chain: null, args } as never);
    return (await client.waitForTransactionReceipt({ hash })).contractAddress as Address;
  }

  const day = async () => Number((await e.chainNow()) / 86_400n);
  const key = async () => {
    const [rule] = await t.db.select().from(autoreloadRules).where(eq(autoreloadRules.accountId, accountId));
    if (!rule) throw new Error('no rule');
    return loadSessionKey(rule);
  };

  /** Sends a session-key op and waits for it: 'mined' (success), 'reverted' (mined, call failed) or 'refused'. */
  async function session(callData: Hex, d?: number): Promise<'mined' | 'reverted' | 'refused'> {
    const r: SendResult = await sendSessionOp({
      accountId,
      sender: address,
      key: await key(),
      callData,
      day: d ?? (await day()),
      now: new Date(),
    });
    if (r.status !== 'sent') return 'refused';
    const b = altoBundler(altoUrl);
    for (let i = 0; i < 120; i++) {
      const rc = await b.receipt(r.opHash);
      if (rc) return rc.success ? 'mined' : 'reverted';
      await new Promise((res) => setTimeout(res, 500));
    }
    throw new Error('session op not mined');
  }
  const deposit = (a: Address) =>
    client.readContract({ address: ENTRYPOINT, abi: entryPoint07Abi, functionName: 'balanceOf', args: [a] });

  /**
   * The bundler RPC the keeper uses, plus a stand-in for the sponsor's pm_sponsorUserOperation: it names the fork's
   * paymaster and re-estimates gas with it attached (the policy refuses the op without it).
   */
  async function bundlerRpc(method: string, params: unknown[]): Promise<unknown> {
    if (method !== 'pm_sponsorUserOperation') return rpc(method, params, altoUrl);
    if (!sponsorOn) return null;
    const pm = {
      paymaster,
      paymasterData: '0x',
      paymasterVerificationGasLimit: toHex(PM_VERIFICATION_GAS),
      paymasterPostOpGasLimit: toHex(PM_POST_OP_GAS),
    };
    const op = { ...(params[0] as Record<string, unknown>), ...pm };
    const g = (await rpc('eth_estimateUserOperationGas', [op, ENTRYPOINT], altoUrl)) as Record<
      string,
      string
    >;
    return {
      ...pm,
      callGasLimit: g.callGasLimit,
      verificationGasLimit: g.verificationGasLimit,
      preVerificationGas: g.preVerificationGas,
    };
  }

  const open = (amount: bigint, ref: Hex = cardRef) =>
    session(openCallData(e.address, ref, amount, orderRefOf(accountId, cardId)));

  beforeAll(async () => {
    t = await setupTestDb();
    await t.reset();
    await clearCardKeys();
    resetCardSettings();
    client = createPublicClient({ transport: http(ely) });
    const deployerKey = generatePrivateKey();
    await fund(privateKeyToAddress(deployerKey));
    await fund(privateKeyToAddress(fillerKey));
    const escrowAddress = await deploy(deployerKey, 'ReloadEscrow', reloadEscrowAbi, [
      USDC,
      privateKeyToAddress(fillerKey),
      privateKeyToAddress(generatePrivateKey()),
      privateKeyToAddress(generatePrivateKey()),
      privateKeyToAddress(generatePrivateKey()),
      50,
      900n,
      {
        minReload: 1_000_000n,
        maxPerReload: 250_000_000n,
        maxPerAccountDay: 250_000_000n,
        maxGlobalDay: 5_000_000_000n,
      },
    ]);
    policy = await deploy(deployerKey, 'AutoReloadPolicy', autoReloadPolicyAbi, [escrowAddress]);
    // the policy's configured paymaster: a minimal accept-all paymaster with an EntryPoint deposit
    paymaster = getAddress(await deploy(deployerKey, 'AcceptAllPaymaster', [], [ENTRYPOINT]));
    const depositHash = await createWalletClient({
      account: privateKeyToAccount(deployerKey),
      transport: http(ely),
    }).writeContract({
      address: ENTRYPOINT,
      abi: entryPoint07Abi,
      functionName: 'depositTo',
      args: [paymaster],
      value: 10n ** 19n,
      chain: null,
    });
    await client.waitForTransactionReceipt({ hash: depositHash });
    expect(await deposit(paymaster)).toBe(10n ** 19n);
    const sendFiller: Sender = async (input) => {
      const wallet = createWalletClient({ account: privateKeyToAccount(fillerKey), transport: http(ely) });
      const hash = await wallet.sendTransaction({ to: input.to, data: input.data as Hex, chain: null });
      const r = await client.waitForTransactionReceipt({ hash });
      return { hash, status: r.status, gasUsed: r.gasUsed, effectiveGasPrice: r.effectiveGasPrice };
    };
    e = viemEscrow({ client, address: escrowAddress, send: sendFiller, fromBlock: 0n });
    setEscrow(e);
    quoteDeps.sponsored = async () => false;

    const executor = generatePrivateKey();
    const utility = generatePrivateKey();
    for (const k of [executor, utility]) await fund(privateKeyToAddress(k));
    const bin = new URL('../../../node_modules/.bin/alto', import.meta.url).pathname;
    alto = Bun.spawn(
      [
        bin,
        '--rpc-url',
        ely as string,
        '--entrypoints',
        ENTRYPOINT,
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
        if (((await rpc('eth_supportedEntryPoints', [], altoUrl)) as string[]).length > 0) break;
      } catch {
        await new Promise((r) => setTimeout(r, 500));
      }
    }
    const chainId = await client.getChainId();
    setAccountsDeps({ client, bundler: altoBundler(altoUrl), chainId });
    setUsePrecompile(false);
    Object.assign(installDeps, {
      policy: () => policy,
      signer: () => SIGNER,
      paymaster: () => paymaster,
      client: () => client,
    });
    Object.assign(sessionOpDeps, {
      rpc: bundlerRpc,
      client: () => client,
      bundler: () => altoBundler(altoUrl),
      requireSponsor: true,
      paymaster: () => paymaster,
    });

    const auth = softAuthenticator();
    const opts = await registrationOptions({
      userHandle: 'autoreload-fork',
      rpId: 'localhost',
      rpName: 'Hyvra',
    });
    ({ accountId, address } = await registerAccount(auth.register(opts.challenge)));
    await t.db
      .insert(accounts)
      .values({ id: accountId, address: address.toLowerCase() as Hex })
      .onConflictDoNothing();
    await fund(address, 10n ** 18n);
    await setUsdc(address, 1_000_000_000n);
    cardId = (await createCard(accountId)).id;
    const [row] = await t.db.select().from(cards).where(eq(cards.id, cardId));
    cardRef = row?.cardRef as Hex;

    // the passkey turns auto-reload on: daily cap 60, at most 40 per reload, target 100
    const b = await buildInstall(accountId, {
      cardId,
      floor: 20_000_000n,
      target: 100_000_000n,
      dailyCap: 60_000_000n,
      maxPerReload: 40_000_000n,
    });
    const { userOpHash } = await submitUserOp(accountId, b.prepId, auth.assert(b.challenge));
    for (let i = 0; i < 120; i++) {
      const s = await opStatus(userOpHash);
      if (s.status === 'success') break;
      if (s.status === 'failed') throw new Error('install UserOp failed');
      await new Promise((r) => setTimeout(r, 500));
    }
    const cfg = await client.readContract({
      address: policy,
      abi: autoReloadPolicyAbi,
      functionName: 'configOf',
      args: [PERMISSION_ID_32, address],
    });
    expect(cfg.dailyCap).toBe(60_000_000n);
    expect(cfg.cardRef).toBe(cardRef);
    expect(cfg.paymaster).toBe(paymaster);
  }, 240_000);

  afterAll(async () => {
    alto?.kill();
    setEscrow(undefined);
    setAccountsDeps(undefined);
    setUsePrecompile(undefined);
    Object.assign(installDeps, saved.install);
    Object.assign(sessionOpDeps, saved.session);
    quoteDeps.sponsored = saved.sponsored;
    await t?.close();
    await closeRedis();
  });

  test('session key opens within limits', async () => {
    const before = await e.nextId();
    const [gasBefore, depositBefore] = [await client.getBalance({ address }), await deposit(paymaster)];
    expect(await open(40_000_000n)).toBe('mined');
    expect(await e.nextId()).toBe(before + 1n);
    // the paymaster paid the gas, the account's own native balance did not move (ind1-M2)
    expect(await client.getBalance({ address })).toBe(gasBefore);
    expect(await deposit(paymaster)).toBeLessThan(depositBefore);
    const o = await e.order(before);
    expect(o.account.toLowerCase()).toBe(address.toLowerCase());
    expect(o.amount).toBe(40_000_000n);
    expect(
      await client.readContract({
        address: policy,
        abi: autoReloadPolicyAbi,
        functionName: 'spentOnDay',
        args: [PERMISSION_ID_32, address, await day()],
      }),
    ).toBe(40_000_000n);
  }, 120_000);

  test('unsponsored session op refused by the app and by the policy', async () => {
    const before = await e.nextId();
    const gasBefore = await client.getBalance({ address });
    const input = async () => ({
      accountId,
      sender: address,
      key: await key(),
      callData: openCallData(e.address, cardRef, 1_000_000n, orderRefOf(accountId, cardId)),
      day: await day(),
      now: new Date(),
    });
    sponsorOn = false;
    try {
      // the app: no sponsor means no op (R10)
      expect(await sendSessionOp(await input())).toEqual({ status: 'no_budget', reason: 'sponsor' });
      // the chain: even if the app sent it, the policy fails validation without the configured paymaster
      sessionOpDeps.requireSponsor = false;
      const r = await sendSessionOp(await input());
      expect(r.status).toBe('refused');
      // Kernel PolicyFailed(0): the AutoReloadPolicy (permission policy 0) refused the op for its missing paymaster
      expect((r as { reason: string }).reason).toContain('0x3e4983f6');
    } finally {
      sponsorOn = true;
      sessionOpDeps.requireSponsor = true;
    }
    expect(await e.nextId()).toBe(before);
    expect(await client.getBalance({ address })).toBe(gasBefore);
  }, 120_000);

  test('session key refused another cardRef', async () => {
    const other = padHex('0x0bad', { size: 32 });
    await e.bindCard(other, address); // bound to the same account: only the policy stands in the way
    expect(await open(10_000_000n, other)).toBe('refused');
  }, 120_000);

  test('session key refused over maxPerReload', async () => {
    expect(await open(40_000_001n)).toBe('refused');
  }, 120_000);

  test('session key refused over dailyCap across two calls', async () => {
    // 40 already spent today (first test): 30 more would be 70 > 60, 20 more is exactly 60
    expect(await open(30_000_000n)).toBe('refused');
    expect(await open(20_000_000n)).toBe('mined');
    expect(await open(1_000_000n)).toBe('refused');
  }, 180_000);

  test('session key refused USDC.transfer', async () => {
    const thief = privateKeyToAddress(generatePrivateKey());
    const data = encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [thief, 1_000_000n] });
    expect(await session(encodeExecute([{ to: USDC, value: 0n, data }]))).toBe('refused');
  }, 120_000);

  test('session key refused approve', async () => {
    const spender = privateKeyToAddress(generatePrivateKey());
    for (const to of [spender, e.address]) {
      const data = encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [to, 10n ** 12n] });
      expect(await session(encodeExecute([{ to: USDC, value: 0n, data }]))).toBe('refused');
    }
  }, 120_000);

  test('session key refused anything else', async () => {
    const inner = encodeFunctionData({
      abi: reloadEscrowAbi,
      functionName: 'open',
      args: [cardRef, 1_000_000n, orderRefOf(accountId, cardId)],
    });
    // a batch of valid opens (batch mode), and an escrow call other than open
    const batch = encodeExecute([
      { to: e.address, value: 0n, data: inner },
      { to: e.address, value: 0n, data: inner },
    ]);
    expect(await session(batch)).toBe('refused');
    const refund = encodeFunctionData({ abi: reloadEscrowAbi, functionName: 'refund', args: [0n] });
    expect(await session(encodeExecute([{ to: e.address, value: 0n, data: refund }]))).toBe('refused');
  }, 120_000);

  test('session key refused after expiry', async () => {
    await rpc('evm_increaseTime', [90 * 86_400 + 1]);
    await rpc('evm_mine', []);
    expect(await open(1_000_000n)).toBe('refused');
  }, 120_000);
});
