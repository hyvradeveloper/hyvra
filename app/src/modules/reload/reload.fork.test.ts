// Fork tests for reloads: an Elysium anvil fork (ELYSIUM_RPC_URL) with ReloadEscrow deployed by this file from the
// forge artifact (todo 02), the real USDC, and a local Alto bundler for the passkey UserOp. Fresh keys only (never
// the default anvil accounts), funded with anvil_setBalance; nothing is broadcast to a live chain. Skips without env.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { eq } from 'drizzle-orm';
import {
  type Address,
  createPublicClient,
  createWalletClient,
  encodeAbiParameters,
  erc20Abi,
  type Hex,
  http,
  keccak256,
  toHex,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount, privateKeyToAddress } from 'viem/accounts';
import { setupTestDb, type TestDb } from '../../../test/db-setup';
import { accounts, cards } from '../../db/schema';
import { closeRedis } from '../../lib/redis';
import { reloadEscrowAbi } from '../../shared/abi';
import { altoBundler } from '../accounts/bundler';
import { opStatus, registerAccount, setAccountsDeps, submitUserOp } from '../accounts/service';
import { softAuthenticator } from '../accounts/testkit';
import { setUsePrecompile } from '../accounts/userop';
import { registrationOptions } from '../accounts/webauthn';
import { mockAdapter, mockControl } from '../cards/adapter';
import { createCard } from '../cards/service';
import { clearCardKeys, resetCardSettings, seedCard } from '../cards/testkit';
import { buildReload } from './build';
import { type Escrow, OPEN, type Sender, setEscrow, viemEscrow } from './escrow';
import { fillerDeps, fillOne, fillPass } from './filler';
import { feeOf, quoteDeps } from './quote';
import { refunderDeps, refundPass } from './refunder';

const ely = process.env.ELYSIUM_RPC_URL;
const ALTO_PORT = Number(process.env.ALTO_PORT ?? 8667);
const USDC: Address = '0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65'; // chain-facts "USDC on Elysium"
const FEE_BPS = 50;
const TIMEOUT = 900n;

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
const warp = async (sec: bigint) => {
  await rpc('evm_increaseTime', [Number(sec)]);
  await rpc('evm_mine', []);
};

describe.skipIf(!ely)('reloads on an Elysium fork', () => {
  let t: TestDb;
  let client: ReturnType<typeof createPublicClient>;
  let escrowAddress: Address;
  let e: Escrow;
  let balanceSlot: bigint | undefined;
  const settlement = privateKeyToAddress(generatePrivateKey());
  const feeSplitter = privateKeyToAddress(generatePrivateKey());
  const fillerKey = generatePrivateKey();
  const saved = { filler: { ...fillerDeps }, refunder: { ...refunderDeps }, sponsored: quoteDeps.sponsored };
  let alto: ReturnType<typeof Bun.spawn> | undefined;

  const usdcOf = (a: Address) =>
    client.readContract({ address: USDC, abi: erc20Abi, functionName: 'balanceOf', args: [a] });

  /** Gives `a` exactly `amount` USDC by writing the token's balance slot (found once by probing). */
  async function setUsdc(a: Address, amount: bigint) {
    const write = (slot: bigint, v: bigint) =>
      rpc('anvil_setStorageAt', [
        USDC,
        keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [a, slot])),
        toHex(v, { size: 32 }),
      ]);
    if (balanceSlot === undefined) {
      for (let s = 0n; s < 160n; s++) {
        await write(s, amount);
        if ((await usdcOf(a)) === amount) {
          balanceSlot = s;
          return;
        }
        await write(s, 0n);
      }
      throw new Error('USDC balance slot not found');
    }
    await write(balanceSlot, amount);
  }

  async function send(key: Hex, to: Address, data: Hex) {
    const account = privateKeyToAccount(key);
    const wallet = createWalletClient({ account, transport: http(ely) });
    const hash = await wallet.sendTransaction({ to, data, chain: null });
    return client.waitForTransactionReceipt({ hash });
  }

  beforeAll(async () => {
    t = await setupTestDb();
    await t.reset();
    await clearCardKeys();
    resetCardSettings();
    client = createPublicClient({ transport: http(ely) });
    const contractsDir = new URL('../../../../contracts/', import.meta.url).pathname;
    const artifact = `${contractsDir}out/ReloadEscrow.sol/ReloadEscrow.json`;
    if (!existsSync(artifact)) spawnSync('forge', ['build'], { cwd: contractsDir, stdio: 'ignore' });
    const bytecode = JSON.parse(readFileSync(artifact, 'utf8')).bytecode.object as Hex;
    const deployerKey = generatePrivateKey();
    const deployer = privateKeyToAccount(deployerKey);
    await fund(deployer.address);
    await fund(privateKeyToAddress(fillerKey));
    const wallet = createWalletClient({ account: deployer, transport: http(ely) });
    const hash = await wallet.deployContract({
      abi: reloadEscrowAbi,
      bytecode,
      chain: null,
      args: [
        USDC,
        privateKeyToAddress(fillerKey),
        privateKeyToAddress(generatePrivateKey()),
        settlement,
        feeSplitter,
        FEE_BPS,
        TIMEOUT,
        {
          minReload: 1n,
          maxPerReload: 250_000_000n,
          maxPerAccountDay: 250_000_000n,
          maxGlobalDay: 5_000_000_000n,
        },
      ],
    });
    const receipt = await client.waitForTransactionReceipt({ hash });
    escrowAddress = receipt.contractAddress as Address;
    // one nonce manager, as the keeper lock gives in production: filler sends run one at a time
    let queue: Promise<unknown> = Promise.resolve();
    const sendFiller: Sender = async (input) => {
      const run = queue.then(() => send(fillerKey, input.to, input.data as Hex));
      queue = run.catch(() => {});
      const r = await run;
      return {
        hash: r.transactionHash,
        status: r.status,
        gasUsed: r.gasUsed,
        effectiveGasPrice: r.effectiveGasPrice,
      };
    };
    e = viemEscrow({ client, address: escrowAddress, send: sendFiller, fromBlock: receipt.blockNumber });
    setEscrow(e);
    Object.assign(fillerDeps, { escrow: () => e, sleep: async () => {}, pollMs: 0 });
    refunderDeps.escrow = () => e;
    quoteDeps.sponsored = async () => false;
  }, 120_000);

  afterAll(async () => {
    alto?.kill();
    setEscrow(undefined);
    setAccountsDeps(undefined);
    setUsePrecompile(undefined);
    Object.assign(fillerDeps, saved.filler);
    Object.assign(refunderDeps, saved.refunder);
    quoteDeps.sponsored = saved.sponsored;
    await t?.close();
    await closeRedis();
  });

  test('fee equals contract for fuzzed amounts', async () => {
    const amounts: bigint[] = [1n, 2n, 199n, 200n, 201n, 1_000_000n, 250_000_000n];
    while (amounts.length < 10_000) amounts.push(BigInt(1 + Math.floor(Math.random() * 250_000_000)));
    expect(await e.feeBps()).toBe(FEE_BPS);
    let checked = 0;
    for (let i = 0; i < amounts.length; i += 500) {
      const chunk = amounts.slice(i, i + 500);
      const res = await client.multicall({
        contracts: chunk.map((a) => ({
          address: escrowAddress,
          abi: reloadEscrowAbi,
          functionName: 'quote',
          args: [a],
        })),
        allowFailure: false,
        multicallAddress: '0xcA11bde05977b3631167028862bE2a173976CA11',
      });
      res.forEach((r, j) => {
        const a = chunk[j] as bigint;
        const [fee, total] = r as unknown as readonly [bigint, bigint];
        expect(fee).toBe(feeOf(a, FEE_BPS));
        expect(total).toBe(a + fee);
        checked++;
      });
    }
    expect(checked).toBe(10_000);
  }, 120_000);

  describe('passkey UserOps through Alto', () => {
    let accountId: string;
    let address: Address;
    let auth: ReturnType<typeof softAuthenticator>;
    let cardId: string;

    beforeAll(async () => {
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
      const altoUrl = `http://127.0.0.1:${ALTO_PORT}`;
      for (let i = 0; i < 120; i++) {
        try {
          if (((await rpc('eth_supportedEntryPoints', [], altoUrl)) as string[]).length > 0) break;
        } catch {
          await new Promise((r) => setTimeout(r, 500));
        }
      }
      setAccountsDeps({ client, bundler: altoBundler(altoUrl), chainId: await client.getChainId() });
      setUsePrecompile(false);
      auth = softAuthenticator();
      const opts = await registrationOptions({
        userHandle: 'reload-fork',
        rpId: 'localhost',
        rpName: 'Hyvra',
      });
      ({ accountId, address } = await registerAccount(auth.register(opts.challenge)));
      await t.db
        .insert(accounts)
        .values({ id: accountId, address: address.toLowerCase() as Hex })
        .onConflictDoNothing();
      await fund(address, 10n ** 18n);
      await setUsdc(address, 100_000_000n);
      // card.create issues the (mock) card and binds its cardRef to the account with the filler key
      cardId = (await createCard(accountId)).id;
      const [row] = await t.db.select().from(cards).where(eq(cards.id, cardId));
      expect((await e.cardOwner(row?.cardRef as Hex)).toLowerCase()).toBe(address.toLowerCase());
    }, 120_000);

    async function openViaPasskey(amount: bigint): Promise<bigint> {
      const before = await e.nextId();
      const b = await buildReload(accountId, cardId, amount, false);
      const { userOpHash } = await submitUserOp(accountId, b.prepId, auth.assert(b.challenge));
      for (let i = 0; i < 120; i++) {
        const s = await opStatus(userOpHash);
        if (s.status === 'success') break;
        if (s.status === 'failed') throw new Error('reload UserOp failed');
        await new Promise((r) => setTimeout(r, 500));
      }
      expect(await e.nextId()).toBe(before + 1n);
      expect(await e.orderRef(before)).toBe(b.orderRef);
      return before;
    }

    test('open then fill moves exact amounts', async () => {
      const amount = 20_000_000n;
      const fee = feeOf(amount, FEE_BPS);
      const b0 = {
        user: await usdcOf(address),
        settle: await usdcOf(settlement),
        split: await usdcOf(feeSplitter),
      };
      const id = await openViaPasskey(amount);
      expect(await usdcOf(address)).toBe(b0.user - amount - fee);
      expect(await usdcOf(escrowAddress)).toBe(amount + fee);
      expect(
        await client.readContract({
          address: USDC,
          abi: erc20Abi,
          functionName: 'allowance',
          args: [address, escrowAddress],
        }),
      ).toBe(0n);
      expect(await fillOne(id)).toBe('filled');
      expect((await e.order(id)).status).toBe(2);
      expect(await usdcOf(escrowAddress)).toBe(0n);
      expect(await usdcOf(settlement)).toBe(b0.settle + amount);
      expect(await usdcOf(feeSplitter)).toBe(b0.split + fee);
      expect(await usdcOf(address)).toBe(b0.user - amount - fee);
    }, 180_000);

    test('rejected reload refunds in full', async () => {
      const amount = 15_000_000n;
      const before = await usdcOf(address);
      const id = await openViaPasskey(amount);
      mockControl.nextReloadState = 'rejected';
      expect(await fillOne(id)).toBe('not_credited');
      expect((await e.order(id)).status).toBe(OPEN);
      expect((await refundPass(new Date())).refunded).toBe(0);
      await warp(TIMEOUT + 1n);
      expect((await refundPass(new Date())).refunded).toBe(1);
      expect((await e.order(id)).status).toBe(3);
      expect(await usdcOf(address)).toBe(before);
    }, 180_000);
  });

  test('escrow balance equals open orders under random actions', async () => {
    const users = await Promise.all(
      [0, 1, 2].map(async () => {
        const key = generatePrivateKey();
        const addr = privateKeyToAddress(key);
        await fund(addr);
        await setUsdc(addr, 1_000_000_000n);
        const { providerCardId } = await mockAdapter.createCard('inv', `inv-${addr}`);
        const s = await seedCard(t.db, { address: addr, providerCardId });
        await e.bindCard(s.card.cardRef as Hex, addr);
        await send(key, USDC, encodeApprove(escrowAddress, 10n ** 12n));
        return { key, addr, cardRef: s.card.cardRef as Hex };
      }),
    );
    const firstId = await e.nextId();
    let nonce = 0;
    const check = async () => {
      const next = await e.nextId();
      const ids: bigint[] = [];
      for (let id = firstId; id < next; id++) ids.push(id);
      const orders = await e.orders(ids);
      const open = orders.filter((o) => o.status === OPEN).reduce((s, o) => s + o.amount + o.fee, 0n);
      // the escrow held nothing before this test (the earlier tests settled every order)
      expect(await usdcOf(escrowAddress)).toBe(open);
      return { orders, ids };
    };
    const counts: Record<string, number> = {};
    for (let i = 0; i < 200; i++) {
      const action = ['open', 'open', 'credit', 'reject', 'warp', 'fill', 'refund'][
        Math.floor(Math.random() * 7)
      ] as string;
      counts[action] = (counts[action] ?? 0) + 1;
      const u = users[Math.floor(Math.random() * users.length)] as (typeof users)[number];
      if (action === 'open') {
        const amount = BigInt(1_000_000 + Math.floor(Math.random() * 29_000_000));
        const ref = keccak256(toHex(`inv-${nonce++}-${Math.random()}`));
        await send(u.key, escrowAddress, encodeOpen(u.cardRef, amount, ref)).catch(() => {}); // a day cap may refuse it: that is the contract's rule
      } else if (action === 'credit' || action === 'reject') {
        const { orders, ids } = await check();
        const open = ids.filter((_, j) => orders[j]?.status === OPEN);
        const pick = open[Math.floor(Math.random() * open.length)];
        if (pick !== undefined) {
          if (action === 'reject') mockControl.nextReloadState = 'rejected';
          await fillOne(pick);
          mockControl.nextReloadState = 'credited';
        }
      } else if (action === 'warp') await warp(BigInt(Math.floor(Math.random() * 600)));
      else if (action === 'fill') await fillPass();
      else await refundPass(new Date());
      await check();
    }
    await warp(TIMEOUT + 1n);
    await refundPass(new Date());
    const { orders } = await check();
    expect(orders.length).toBeGreaterThan(10);
    for (const o of orders) expect([2, 3]).toContain(o.status);
    expect(await usdcOf(escrowAddress)).toBe(0n);
    expect(counts.open).toBeGreaterThan(0);
  }, 600_000);
});

import { encodeFunctionData } from 'viem';

const encodeApprove = (spender: Address, amount: bigint) =>
  encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [spender, amount] });
const encodeOpen = (cardRef: Hex, amount: bigint, orderRef: Hex) =>
  encodeFunctionData({ abi: reloadEscrowAbi, functionName: 'open', args: [cardRef, amount, orderRef] });
