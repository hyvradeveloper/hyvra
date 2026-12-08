// Fork tests: Elysium and HyperEVM anvil forks (ELYSIUM_RPC_URL, HYPEREVM_RPC_URL) and a local Alto bundler that this
// file starts. Skips without the env. Fresh keys only (never the default anvil accounts); nothing is broadcast.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { isoBase64URL } from '@simplewebauthn/server/helpers';
import {
  type Address,
  bytesToHex,
  createPublicClient,
  encodeAbiParameters,
  type Hex,
  http,
  toHex,
} from 'viem';
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts';
import { setupTestDb, type TestDb } from '../../../test/db-setup';
import { closeRedis } from '../../lib/redis';
import { altoBundler } from './bundler';
import { accountInitData, KERNEL_FACTORY, kernelFactoryAbi, validatorAddress } from './kernel';
import {
  getAccount,
  opStatus,
  prepareUserOp,
  registerAccount,
  setAccountsDeps,
  submitUserOp,
} from './service';
import { softAuthenticator } from './testkit';
import { opFromJson, setUsePrecompile } from './userop';
import { P256_N, parseDerSignature, registrationOptions } from './webauthn';

const ely = process.env.ELYSIUM_RPC_URL;
const hevm = process.env.HYPEREVM_RPC_URL;
const ALTO_PORT = Number(process.env.ALTO_PORT ?? 8607);
const MULTICALL3 = '0xcA11bde05977b3631167028862bE2a173976CA11';

const rpc = async (url: string, method: string, params: unknown[]) => {
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const j = (await r.json()) as { result?: unknown; error?: { message: string } };
  if (j.error) throw new Error(j.error.message);
  return j.result;
};

function randomCred() {
  const { publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = publicKey.export({ format: 'jwk' }) as { x: string; y: string };
  return {
    credentialId: isoBase64URL.fromBuffer(new Uint8Array(randomBytes(16))),
    pubX: bytesToHex(isoBase64URL.toBuffer(jwk.x)),
    pubY: bytesToHex(isoBase64URL.toBuffer(jwk.y)),
    rpId: 'localhost',
  };
}

describe.skipIf(!ely || !hevm)('accounts on forks', () => {
  test('same address on 99901 and 999 for 1000 salts', async () => {
    const a = createPublicClient({ transport: http(ely) });
    const b = createPublicClient({ transport: http(hevm) });
    const validator = validatorAddress();
    const items = Array.from({ length: 1000 }, () => ({
      cred: randomCred(),
      salt: BigInt(bytesToHex(new Uint8Array(randomBytes(32)))),
    }));
    let compared = 0;
    for (let i = 0; i < items.length; i += 100) {
      const contracts = items.slice(i, i + 100).map((it) => ({
        address: KERNEL_FACTORY,
        abi: kernelFactoryAbi,
        functionName: 'getAddress' as const,
        args: [accountInitData(it.cred, validator), toHex(it.salt, { size: 32 })] as const,
      }));
      const [onEly, onHevm] = await Promise.all([
        a.multicall({ contracts, allowFailure: false, multicallAddress: MULTICALL3 }),
        b.multicall({ contracts, allowFailure: false, multicallAddress: MULTICALL3 }),
      ]);
      expect(onEly).toEqual(onHevm);
      for (const addr of onEly) expect(addr).toMatch(/^0x[0-9a-fA-F]{40}$/);
      compared += onEly.length;
    }
    expect(compared).toBe(1000);
    expect(new Set(items.map((x) => x.cred.pubX)).size).toBe(1000);
  }, 120_000);

  describe('UserOps through Alto', () => {
    let t: TestDb;
    let alto: ReturnType<typeof Bun.spawn> | undefined;
    const altoUrl = `http://127.0.0.1:${ALTO_PORT}`;
    let client: ReturnType<typeof createPublicClient>;

    beforeAll(async () => {
      t = await setupTestDb();
      client = createPublicClient({ transport: http(ely) });
      const executor = generatePrivateKey();
      const utility = generatePrivateKey();
      for (const k of [executor, utility])
        await rpc(ely as string, 'anvil_setBalance', [privateKeyToAddress(k), toHex(10n ** 20n)]);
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
        { stdout: 'ignore', stderr: 'pipe' },
      );
      for (let i = 0; i < 120; i++) {
        try {
          const eps = (await rpc(altoUrl, 'eth_supportedEntryPoints', [])) as string[];
          if (eps.length > 0) break;
        } catch {
          await new Promise((r) => setTimeout(r, 500));
        }
      }
      setAccountsDeps({ client, bundler: altoBundler(altoUrl), chainId: await client.getChainId() });
      setUsePrecompile(false);
    }, 90_000);

    afterAll(async () => {
      alto?.kill();
      setAccountsDeps(undefined);
      setUsePrecompile(undefined);
      await t?.close();
      await closeRedis();
    });

    const waitMined = async (hash: Hex) => {
      for (let i = 0; i < 120; i++) {
        const s = await opStatus(hash);
        if (s.status !== 'pending') return s;
        await new Promise((r) => setTimeout(r, 500));
      }
      throw new Error('op not mined');
    };

    test('deploys account and executes a sponsored-off UserOp through Alto', async () => {
      const auth = softAuthenticator();
      const opts = await registrationOptions({ userHandle: 'fork-user', rpId: 'localhost', rpName: 'Hyvra' });
      const { accountId, address } = await registerAccount(auth.register(opts.challenge));
      expect((await getAccount(accountId)).address).toBe(address.toLowerCase());
      expect(await client.getCode({ address })).toBeUndefined();
      await rpc(ely as string, 'anvil_setBalance', [address, toHex(10n ** 18n)]);
      const to = privateKeyToAddress(generatePrivateKey());

      // 1: first op deploys the account (factory + factoryData) and pays its own gas (Alto has no paymaster)
      const p1 = await prepareUserOp(accountId, [{ to, value: 12_345n, data: '0x' }], { purpose: 'deploy' });
      expect(p1.sponsored).toBe(false);
      expect(p1.userOp.factory).toBe(KERNEL_FACTORY);
      const r1 = await submitUserOp(accountId, p1.id, auth.assert(p1.challenge));
      expect(r1.userOpHash).toBe(p1.hash);
      expect((await waitMined(r1.userOpHash)).status).toBe('success');
      expect((await client.getCode({ address }))?.length).toBeGreaterThan(2);
      expect(await client.getBalance({ address: to })).toBe(12_345n);

      // 2: deployed now, so no initCode. A high-s signature of the same op is refused by the validator.
      const p2 = await prepareUserOp(accountId, [{ to, value: 1n, data: '0x' }], { purpose: 'reload' });
      expect(p2.userOp.factory).toBeUndefined();
      const high = auth.assert(p2.challenge, { highS: true });
      const { r, s } = parseDerSignature(isoBase64URL.toBuffer(high.response.signature));
      expect(s > P256_N / 2n).toBe(true);
      const clientData = isoBase64URL.toUTF8String(high.response.clientDataJSON);
      const highSig = encodeAbiParameters(
        [
          { type: 'bytes' },
          { type: 'string' },
          { type: 'uint256' },
          { type: 'uint256' },
          { type: 'uint256' },
          { type: 'bool' },
        ],
        [
          bytesToHex(isoBase64URL.toBuffer(high.response.authenticatorData)),
          clientData,
          BigInt(clientData.lastIndexOf('"type":"webauthn.get"')),
          r,
          s,
          false,
        ],
      );
      await expect(altoBundler(altoUrl).send({ ...p2.userOp, signature: highSig })).rejects.toThrow();
      // the same assertion through the service is normalised to low s and accepted
      const r2 = await submitUserOp(accountId, p2.id, high);
      expect((await waitMined(r2.userOpHash)).status).toBe('success');
      expect(await client.getBalance({ address: to })).toBe(12_346n);
      expect(opFromJson).toBeDefined();
    }, 180_000);
  });
});

export type { Address };
