// Issue fee step 13: direct card pay on an Elysium anvil fork (ELYSIUM_RPC_URL). A passkey account pays a recorded
// Relay quote (chain-facts F37 numbers) into the real Relay depository in one user operation sent through a local
// Alto bundler; the USDC allowance is 0 afterwards, and the job's landed check reads that operation's transaction.
// Fresh keys only (never the default anvil accounts), funded with anvil_setBalance and USDC storage writes; nothing
// reaches a live chain. Skips without ELYSIUM_RPC_URL; RPC_URLS must point at the same fork (the landed check reads
// through the app's RPC pool), else the suite fails instead of reading a live chain.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import {
  type Address,
  createPublicClient,
  encodeAbiParameters,
  erc20Abi,
  getAddress,
  type Hex,
  http,
  keccak256,
  toHex,
} from 'viem';
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts';
import { setupTestDb, type TestDb } from '../../../test/db-setup';
import { config } from '../../config';
import { accounts, cardPayments, cardPayOps } from '../../db/schema';
import { closeRedis } from '../../lib/redis';
import { altoBundler } from '../accounts/bundler';
import { opStatus, registerAccount, setAccountsDeps, submitUserOp } from '../accounts/service';
import { softAuthenticator } from '../accounts/testkit';
import { setUsePrecompile } from '../accounts/userop';
import { registrationOptions } from '../accounts/webauthn';
import type { InvoiceNetwork } from '../relay/client';
import { buildCardPay, cardPayDeps, settleBuilds } from './pay';
import { cardSettings } from './settings';
import { clearCardKeys, FAKE_DEPOSITORY, invoiceRelayQuote, resetCardSettings, seedCard } from './testkit';

const ely = process.env.ELYSIUM_RPC_URL;
const ALTO_PORT = Number(process.env.ALTO_PORT ?? 8667);
const USDC: Address = '0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65'; // chain-facts "USDC on Elysium"
const DEPOSITORY = getAddress(FAKE_DEPOSITORY); // the real Relay depository on 99901 (chain-facts F31, F38)
// chain-facts F37 (live 2026-12-09): 10 BSC USDT out costs 10.043026 USDC in; 10 Tron USDT out costs 11.333462
const F37 = { bsc: 10_043_026n, tron: 11_333_462n } as const;
const RECIPIENT: Record<InvoiceNetwork, string> = {
  bsc: '0x000000000000000000000000000000000000dEaD',
  tron: 'TKzxdSv2FZKQrEqkKVgp5DcwEXBEKMg2Ax',
};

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

describe.skipIf(!ely)('direct card pay on an Elysium fork', () => {
  let t: TestDb;
  let client: ReturnType<typeof createPublicClient>;
  let balanceSlot: bigint | undefined;
  let alto: ReturnType<typeof Bun.spawn> | undefined;
  let accountId: string;
  let address: Address;
  let auth: ReturnType<typeof softAuthenticator>;
  const splitter = privateKeyToAddress(generatePrivateKey());
  const saved = { ...cardPayDeps };
  /** Relay gives every quote its own request id (card_pay_ops keeps them unique). */
  let quotes = 0;
  const savedSettings = { ...cardSettings };

  const usdcOf = (a: Address) =>
    client.readContract({ address: USDC, abi: erc20Abi, functionName: 'balanceOf', args: [a] });
  const allowance = (a: Address) =>
    client.readContract({ address: USDC, abi: erc20Abi, functionName: 'allowance', args: [a, DEPOSITORY] });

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

  async function waitOp(userOpHash: Hex) {
    for (let i = 0; i < 120; i++) {
      const s = await opStatus(userOpHash);
      if (s.status === 'success') return;
      if (s.status === 'failed') throw new Error('card pay UserOp failed');
      await new Promise((r) => setTimeout(r, 500));
    }
    throw new Error('card pay UserOp not mined');
  }

  /** One invoiced card_payments row as card.create / card.topup leave it (izipay is not called here). */
  async function invoiced(kind: 'issue' | 'topup', over: Partial<typeof cardPayments.$inferInsert> = {}) {
    const network: InvoiceNetwork = kind === 'issue' ? 'bsc' : 'tron';
    const [row] = await t.db
      .insert(cardPayments)
      .values({
        accountId,
        kind,
        status: 'invoiced',
        amount: '10000000',
        network,
        paymentId: `pay_fork_${kind}_${Date.now()}`,
        payAddress: RECIPIENT[network],
        payAmount: '10',
        invoiceExpiresAt: new Date(Date.now() + 30 * 60_000),
        ...over,
      })
      .returning();
    return row as typeof cardPayments.$inferSelect;
  }

  beforeAll(async () => {
    if (config.RPC_URLS[0] !== ely)
      throw new Error('pay.fork.test.ts: set RPC_URLS to ELYSIUM_RPC_URL (the landed check reads the fork)');
    t = await setupTestDb();
    await t.reset();
    await clearCardKeys();
    resetCardSettings();
    client = createPublicClient({ transport: http(ely) });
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
      userHandle: 'card-pay-fork',
      rpId: 'localhost',
      rpName: 'Hyvra',
    });
    ({ accountId, address } = await registerAccount(auth.register(opts.challenge)));
    await t.db
      .insert(accounts)
      .values({ id: accountId, address: address.toLowerCase() as Hex })
      .onConflictDoNothing();
    await fund(address, 10n ** 18n);
    // the recorded F37 quote for whatever the build asks (only the account and recipient are filled in)
    Object.assign(cardPayDeps, {
      quote: async (p: { user: string; recipient: string; network: InvoiceNetwork; outUnits: bigint }) =>
        invoiceRelayQuote({
          ...p,
          amountIn: F37[p.network],
          requestId: `0x${(++quotes).toString(16).padStart(64, 'c')}`,
        }),
      splitter: () => splitter,
    });
    Object.assign(cardSettings, { directFeeEnabled: true });
  }, 180_000);

  afterAll(async () => {
    alto?.kill();
    Object.assign(cardPayDeps, saved);
    Object.assign(cardSettings, savedSettings);
    setAccountsDeps(undefined);
    setUsePrecompile(undefined);
    await t?.close();
    await closeRedis();
  });

  test('a passkey account pays a recorded F37 issue quote through the Relay depository in one operation', async () => {
    await setUsdc(address, 12_000_000n);
    const row = await invoiced('issue');
    const b0 = { user: await usdcOf(address), depo: await usdcOf(DEPOSITORY) };
    const built = await buildCardPay(accountId, row.id);
    expect(built.lines).toEqual({ issueFee: '10000000', relayFee: '43026', total: '10043026' });
    // recorded before the answer left: the job can always settle it
    const ops = await t.db.select().from(cardPayOps).where(eq(cardPayOps.paymentId, row.id));
    expect(ops.map((o) => [o.userOpHash, o.amountIn])).toEqual([[built.hash, '10043026']]);
    const { userOpHash } = await submitUserOp(accountId, built.id, auth.assert(built.challenge));
    expect(userOpHash).toBe(built.hash);
    await waitOp(userOpHash);
    expect(await usdcOf(address)).toBe(b0.user - F37.bsc);
    expect(await usdcOf(DEPOSITORY)).toBe(b0.depo + F37.bsc);
    expect(await allowance(address)).toBe(0n);
    // the job's landed rule reads the same transaction: a USDC Transfer from the account to the depository
    const settled = await settleBuilds(row, address);
    expect(settled.landed).toBe(true);
  }, 180_000);

  test('a direct top-up pays Relay and the Hyvra fee to FeeSplitter in the same operation', async () => {
    await setUsdc(address, 20_000_000n);
    const seeded = await seedCard(t.db, { accountId, address });
    const fee = 150_000n;
    const row = await invoiced('topup', {
      cardId: seeded.card.id,
      onCardAmount: '7750000',
      feeDue: fee.toString(),
      maxTotal: '13000000',
    });
    const b0 = { user: await usdcOf(address), depo: await usdcOf(DEPOSITORY), split: await usdcOf(splitter) };
    const built = await buildCardPay(accountId, row.id);
    expect(built.lines).toEqual({
      topupAmount: '10000000',
      hyvraFee: '150000',
      relayFee: '1333462',
      total: (F37.tron + fee).toString(),
    });
    const { userOpHash } = await submitUserOp(accountId, built.id, auth.assert(built.challenge));
    await waitOp(userOpHash);
    expect(await usdcOf(address)).toBe(b0.user - F37.tron - fee);
    expect(await usdcOf(DEPOSITORY)).toBe(b0.depo + F37.tron);
    expect(await usdcOf(splitter)).toBe(b0.split + fee);
    expect(await allowance(address)).toBe(0n);
    expect((await settleBuilds(row, address)).landed).toBe(true);
  }, 180_000);
});
