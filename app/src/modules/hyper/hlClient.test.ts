import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import { createCipheriv, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scrypt } from '@noble/hashes/scrypt.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { type Hex, recoverTypedDataAddress } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { logger } from '../../lib/logger';
import { selectJobs } from '../../lib/modules';
import type { WorkerCtx } from '../../lib/queue';
import { rng } from '../rewards/testkit';
import {
  createHlClient,
  decryptKeystore,
  formatUsd,
  HlUnclearError,
  hlSettings,
  loadRewardsSigner,
  parseUsd,
  setRewardsPassword,
  USD_SEND_TYPES,
} from './hlClient';

const savedHl = { ...hlSettings };
const dir = mkdtempSync(join(tmpdir(), 'hyvra-hl-'));
afterAll(() => {
  Object.assign(hlSettings, savedHl);
  setRewardsPassword(null);
  rmSync(dir, { recursive: true, force: true });
});

/** v3 keystore like `cast wallet new` writes (scrypt, aes-128-ctr), small N for speed. */
function keystore(key: Hex, password: string): string {
  const salt = randomBytes(32);
  const iv = randomBytes(16);
  const dk = scrypt(new TextEncoder().encode(password), salt, { N: 1024, r: 8, p: 1, dkLen: 32 });
  const c = createCipheriv('aes-128-ctr', dk.slice(0, 16), iv);
  const ct = Buffer.concat([c.update(Buffer.from(key.slice(2), 'hex')), c.final()]);
  const mac = Buffer.from(keccak_256(new Uint8Array([...dk.slice(16, 32), ...ct]))).toString('hex');
  return JSON.stringify({
    version: 3,
    crypto: {
      cipher: 'aes-128-ctr',
      ciphertext: ct.toString('hex'),
      cipherparams: { iv: iv.toString('hex') },
      kdf: 'scrypt',
      kdfparams: { dklen: 32, n: 1024, r: 8, p: 1, salt: salt.toString('hex') },
      mac,
    },
  });
}

describe('hlClient', () => {
  test('amount string fuzz', () => {
    const r = rng(15);
    for (let i = 0; i < 5000; i++) {
      const micros = BigInt(r.int(0, 2_000_000)) * BigInt(r.int(1, 1_000_000)) + BigInt(r.int(0, 999_999));
      const d = r.int(2, 6);
      const { amount, remainder } = formatUsd(micros, d);
      expect(amount).toMatch(new RegExp(`^\\d+(\\.\\d{1,${d}})?$`));
      expect(amount).not.toMatch(/\.\d*0$/); // no trailing zeros
      expect(remainder >= 0n && remainder < 10n ** BigInt(6 - d)).toBe(true);
      expect(parseUsd(amount) + remainder).toBe(micros); // never rounded up, nothing lost
    }
    expect(formatUsd(12_340_000n)).toEqual({ amount: '12.34', remainder: 0n });
    expect(formatUsd(1_000_000n)).toEqual({ amount: '1', remainder: 0n });
    expect(formatUsd(1_239_999n, 2)).toEqual({ amount: '1.23', remainder: 9_999n });
    expect(() => formatUsd(-1n)).toThrow();
    expect(() => parseUsd('1.0000001')).toThrow();
  });

  test('HL_API_URL override is used for every call, an explicit network or baseUrl wins (BACKLOG 51.3)', async () => {
    const seen: string[] = [];
    const f = async (u: string | URL | Request) => {
      seen.push(String(u));
      return new Response('{}');
    };
    const user = '0x1111111111111111111111111111111111111111';
    const saved = hlSettings.apiUrl;
    try {
      hlSettings.apiUrl = 'http://127.0.0.1:8852';
      await createHlClient({ user, fetch: f }).info({ type: 'meta' });
      await createHlClient({ user, fetch: f, baseUrl: 'http://127.0.0.1:9' }).info({ type: 'meta' });
      await createHlClient({ user, fetch: f, network: 'testnet' }).info({ type: 'meta' });
      hlSettings.apiUrl = '';
      await createHlClient({ user, fetch: f }).info({ type: 'meta' });
    } finally {
      hlSettings.apiUrl = saved;
    }
    expect(seen).toEqual([
      'http://127.0.0.1:8852/info',
      'http://127.0.0.1:9/info',
      'https://api.hyperliquid-testnet.xyz/info',
      'https://api.hyperliquid.xyz/info',
    ]);
  });

  test('usdSend signs the user-signed action with the rewards key', async () => {
    const signer = privateKeyToAccount(generatePrivateKey());
    type Sent = { action: Record<string, unknown>; nonce: number; signature: { r: Hex; s: Hex; v: number } };
    const box: { sent?: Sent } = {};
    const hl = createHlClient({
      network: 'testnet',
      user: signer.address,
      signer,
      fetch: async (_u, init) => {
        box.sent = JSON.parse(String(init?.body)) as Sent;
        return new Response(JSON.stringify({ status: 'ok', response: { type: 'default' } }));
      },
    });
    const dest = '0x1111111111111111111111111111111111111111';
    expect(
      (await hl.usdSend({ destination: dest, amountUsd: '1.5', nonceMs: 1_700_000_000_123 })).status,
    ).toBe('ok');
    const s = box.sent as Sent;
    expect(s.action).toEqual({
      type: 'usdSend',
      signatureChainId: '0x66eee',
      hyperliquidChain: 'Testnet',
      destination: dest,
      amount: '1.5',
      time: 1_700_000_000_123,
    });
    expect(s.nonce).toBe(1_700_000_000_123);
    const sig = `${s.signature.r}${s.signature.s.slice(2)}${s.signature.v.toString(16)}` as Hex;
    const who = await recoverTypedDataAddress({
      domain: {
        name: 'HyperliquidSignTransaction',
        version: '1',
        chainId: 0x66eee,
        verifyingContract: '0x0000000000000000000000000000000000000000',
      },
      types: USD_SEND_TYPES,
      primaryType: 'HyperliquidTransaction:UsdSend',
      message: { hyperliquidChain: 'Testnet', destination: dest, amount: '1.5', time: 1_700_000_000_123n },
      signature: sig,
    });
    expect(who).toBe(signer.address);
  });

  test('timeout and 5xx are unclear; a refused send is err', async () => {
    const signer = privateKeyToAccount(generatePrivateKey());
    const mk = (f: () => Promise<Response>) =>
      createHlClient({ network: 'testnet', user: signer.address, signer, fetch: f, timeoutMs: 50 });
    const p = { destination: signer.address, amountUsd: '1', nonceMs: 1 };
    await expect(
      mk(() => Promise.reject(new DOMException('t', 'TimeoutError'))).usdSend(p),
    ).rejects.toBeInstanceOf(HlUnclearError);
    await expect(
      mk(async () => new Response('bad gateway', { status: 502 })).usdSend(p),
    ).rejects.toBeInstanceOf(HlUnclearError);
    const r = await mk(
      async () => new Response(JSON.stringify({ status: 'err', response: 'Must deposit' })),
    ).usdSend(p);
    expect(r).toEqual({ status: 'err', response: 'Must deposit' });
  });

  test('findSend reads the rewards ledger (internalTransfer and send)', async () => {
    const me = '0x2222222222222222222222222222222222222222';
    const dest = '0x1111111111111111111111111111111111111111';
    const hl = createHlClient({
      network: 'testnet',
      user: me,
      fetch: async () =>
        new Response(
          JSON.stringify([
            {
              time: 1000,
              hash: '0xaa',
              delta: {
                type: 'internalTransfer',
                usdc: '1.0',
                user: '0x9999999999999999999999999999999999999999',
                destination: dest,
                fee: '0.0',
              },
            },
            {
              time: 2001,
              hash: '0xbb',
              delta: { type: 'internalTransfer', usdc: '1.0', user: me, destination: dest, fee: '1.0' },
            },
            {
              time: 5000,
              hash: '0xcc',
              delta: { type: 'send', user: me, destination: dest, token: 'USDC', amount: '2', nonce: 4990 },
            },
          ]),
        ),
    });
    expect(await hl.findSend(2000, dest, '1')).toEqual({ hash: '0xbb' });
    expect(await hl.findSend(4990, '0x3333333333333333333333333333333333333333', '2')).toBeNull();
    // SR-L5: amount, delivery nonce, token and time must match; a hash credited to another row is skipped
    expect(await hl.findSend(2000, dest, '1.5')).toBeNull(); // another row's 1.0 transfer is not this send
    expect(await hl.findSend(2000, dest, '1.000000', ['0xBB'])).toBeNull();
    expect(await hl.findSend(4990, dest, '2.00')).toEqual({ hash: '0xcc' });
    expect(await hl.findSend(4991, dest, '2')).toBeNull(); // a send carries its nonce: another nonce is not it
    expect(await hl.findSend(4990, dest, '3')).toBeNull();
    expect(await hl.findSend(2000 + 11 * 60_000, dest, '1')).toBeNull(); // before the window
  });

  test('key never logged, missing key refuses', async () => {
    const key = generatePrivateKey();
    const password = 'correct horse battery staple';
    const file = join(dir, 'hl-rewards.json');
    writeFileSync(file, keystore(key, password));
    const owner = privateKeyToAccount(key);
    expect(decryptKeystore(keystore(key, password), password)).toBe(key);
    expect(process.env.HL_REWARDS_KEYSTORE_PASSWORD).toBeUndefined();

    const seen: string[] = [];
    const spies = (['info', 'warn', 'error', 'fatal', 'debug'] as const).map((l) =>
      spyOn(logger, l).mockImplementation(((...a: unknown[]) => {
        seen.push(JSON.stringify(a));
      }) as never),
    );
    try {
      // missing keystore or password: refuse
      Object.assign(hlSettings, { keystore: '', rewardsAddress: '' });
      setRewardsPassword(password);
      expect(() => loadRewardsSigner()).toThrow('HL_REWARDS_KEYSTORE is not set');
      Object.assign(hlSettings, { keystore: file });
      setRewardsPassword(null);
      expect(() => loadRewardsSigner()).toThrow('password is not set');
      setRewardsPassword('wrong');
      let msg = '';
      try {
        loadRewardsSigner();
      } catch (e) {
        msg = (e as Error).message;
      }
      expect(msg).toBe('HL rewards keystore password is wrong');
      // wrong address pin refuses
      setRewardsPassword(password);
      hlSettings.rewardsAddress = '0x1111111111111111111111111111111111111111';
      expect(() => loadRewardsSigner()).toThrow('does not match');
      hlSettings.rewardsAddress = owner.address;
      const s = loadRewardsSigner();
      expect(s.address).toBe(owner.address);
      expect(JSON.stringify(s)).not.toContain(key.slice(2));

      // the worker refuses to start the delivery job with the route on and no key
      hlSettings.enabled = true;
      hlSettings.keystore = '';
      const ctx = {
        logger,
        process: () => {},
        schedule: async () => {},
      } as unknown as WorkerCtx;
      const job = selectJobs(['hyper'])[0];
      await expect(Promise.resolve().then(() => job?.register(ctx))).rejects.toThrow('HL_REWARDS_KEYSTORE');
      // route off: the job starts (rows fall back to USDC)
      hlSettings.enabled = false;
      await job?.register(ctx);
      expect(seen.some((s) => s.includes('hyper:deliver'))).toBe(true);
    } finally {
      for (const s of spies) s.mockRestore();
    }
    const all = seen.join('\n');
    expect(all).not.toContain(key.slice(2));
    expect(all).not.toContain(password);
  });
});
