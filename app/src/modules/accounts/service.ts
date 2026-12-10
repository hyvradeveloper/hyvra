import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { type Address, getAddress, type Hex, type PublicClient } from 'viem';
import { entryPoint07Abi } from 'viem/account-abstraction';
import { config, secrets } from '../../config';
import { db } from '../../db/client';
import { passkeys } from '../../db/schema';
import { AppError } from '../../lib/errors';
import { logger } from '../../lib/logger';
import { getRedis } from '../../lib/redis';
import { publicClient } from '../../lib/viem';
import { altoBundler, type Bundler, NotSponsoredError, pimlicoBundler } from './bundler';
import { callShapeRefusal, opGasRefusal } from './callPolicy';
import { ENTRYPOINT, initCode, predictAddress } from './kernel';
import { opensReload, type ReloadGateRefusal, reloadOffRefusal, reloadOpenRefusal } from './reloadGate';
import {
  attachUserOpHash,
  hypePrice,
  paymasterValidUntil,
  priceFresh,
  releaseSponsor,
  reserveSponsor,
  type SponsorRefusal,
} from './sponsor';
import {
  type Call,
  encodeExecute,
  hashChallenge,
  opFromJson,
  opToJson,
  type UnsignedUserOp,
  userOpHash,
  webauthnSignature,
} from './userop';
import {
  type AuthenticationResponseJSON,
  challengeOf,
  consumeChallenge,
  type PasskeyCredential,
  type RegistrationResponseJSON,
  uncompressedKey,
  verifyAssertion,
  verifyRegistration,
} from './webauthn';

export type SponsorPurpose =
  | 'deploy'
  | 'reload'
  | 'autoreload_install'
  | 'claim'
  | 'link'
  | 'pay'
  | 'number'
  | 'fund'
  | 'refund'
  | 'withdraw'
  // issue fee design 3-4: built by the server only (card.payBuild); never in SPONSOR_PURPOSES, so no client can name it
  | 'card_pay';
/** The purposes a client may name in account.prepare. */
export const SPONSOR_PURPOSES: readonly Exclude<SponsorPurpose, 'card_pay'>[] = [
  'deploy',
  'reload',
  'autoreload_install',
  'claim',
  'link',
  'pay',
  'number',
  'fund',
  'refund',
  'withdraw',
];

export const PREP_TTL_S = 120;
/** Gas allowed for the paymaster's validation and postOp when reserving budget before the paymaster answers. */
export const PAYMASTER_GAS_ALLOWANCE = 200_000n;
export const SPONSOR_QUOTA_MESSAGE = 'You can still send this; you pay the gas in HYPE.';

type Deps = {
  client: Pick<PublicClient, 'readContract' | 'getCode' | 'estimateFeesPerGas'>;
  bundler: Bundler;
  chainId: number;
};

/** The Pimlico RPC URL: PIMLICO_BASE_URL (default the real host; the fork's sponsor proxy) + chain + key. */
export const pimlicoUrl = (base: string, chainId: number, apiKey: string) =>
  `${base.replace(/\/+$/, '')}/v2/${chainId}/rpc?apikey=${apiKey}`;

function defaultBundler(): Bundler {
  if (config.BUNDLER_MODE === 'pimlico') {
    return pimlicoBundler(pimlicoUrl(config.PIMLICO_BASE_URL, config.CHAIN_ID, secrets.PIMLICO_API_KEY));
  }
  return altoBundler(config.ALTO_URL);
}

let deps: Deps | undefined;
const getDeps = (): Deps => {
  deps ??= { client: publicClient, bundler: defaultBundler(), chainId: config.CHAIN_ID };
  return deps;
};
/** Test hook: inject the chain client, bundler and chain id. */
export function setAccountsDeps(next: Partial<Deps> | undefined): void {
  deps = next ? { ...getDeps(), ...next } : undefined;
  deployedCache.clear();
}

// ---------- accounts ----------

type AccountRow = typeof passkeys.$inferSelect;

export function credentialOf(row: AccountRow): PasskeyCredential {
  return {
    credentialId: row.credentialId,
    pubX: row.pubX as Hex,
    pubY: row.pubY as Hex,
    rpId: row.rpId,
    counter: row.counter,
  };
}

export async function getAccount(accountId: string): Promise<AccountRow> {
  if (!/^[0-9a-f-]{36}$/i.test(accountId)) throw new AppError('NOT_FOUND', 'Account not found.');
  const [row] = await db.select().from(passkeys).where(eq(passkeys.id, accountId));
  if (!row) throw new AppError('NOT_FOUND', 'Account not found.');
  return row;
}

export async function accountByAddress(address: string): Promise<AccountRow | undefined> {
  const [row] = await db.select().from(passkeys).where(eq(passkeys.address, address.toLowerCase()));
  return row;
}

/** Registration: single-use challenge, attestation verified, address read from the factory (salt 0). */
export async function registerAccount(
  resp: RegistrationResponseJSON,
): Promise<{ accountId: string; address: Address }> {
  const challenge = challengeOf(resp);
  if (!(await consumeChallenge('reg', challenge))) {
    throw new AppError('VALIDATION', 'This sign-up request expired or was already used. Start again.');
  }
  const cred = await verifyRegistration(resp, {
    challenge,
    origin: config.WEBAUTHN_ORIGINS,
    rpId: config.WEBAUTHN_RP_ID,
  });
  const address = await predictAddress(getDeps().client, cred, 0n);
  const rows = await db
    .insert(passkeys)
    .values({
      credentialId: cred.credentialId,
      rpId: cred.rpId,
      pubX: cred.pubX,
      pubY: cred.pubY,
      devicePubkey: uncompressedKey(cred),
      counter: cred.counter ?? 0,
      address: address.toLowerCase(),
      salt: '0',
    })
    .onConflictDoNothing()
    .returning({ id: passkeys.id });
  const row = rows[0];
  if (!row) throw new AppError('CONFLICT', 'This passkey is already registered.');
  return { accountId: row.id, address };
}

const deployedCache = new Set<string>();
/** eth_getCode at the account; cached only once non-empty (an account never becomes undeployed). */
export async function isDeployed(address: Address): Promise<boolean> {
  const key = address.toLowerCase();
  if (deployedCache.has(key)) return true;
  const code = await getDeps().client.getCode({ address });
  if (code && code !== '0x') {
    deployedCache.add(key);
    return true;
  }
  return false;
}

// ---------- prepare / submit ----------

type Prepared = {
  accountId: string;
  op: Record<string, string>;
  hash: Hex;
  challenge: string;
  sponsored: boolean;
};
const prepKey = (id: string) => `userop:prep:${id}`;

export type SponsorNotice = {
  code: 'SPONSOR_QUOTA' | 'SPONSOR_PAUSED' | 'SPONSOR_NOT_COVERED' | ReloadGateRefusal['code'];
  message: string;
};

export const SPONSOR_NOT_COVERED_MESSAGE =
  'Gas is not sponsored for this action. You can still send it; you pay the gas in HYPE.';

function noticeFor(reason: SponsorRefusal | 'declined'): SponsorNotice {
  if (reason === 'per_account' || reason === 'per_account_usd')
    return { code: 'SPONSOR_QUOTA', message: SPONSOR_QUOTA_MESSAGE };
  if (reason === 'op_cost' || reason === 'call_shape')
    return { code: 'SPONSOR_NOT_COVERED', message: SPONSOR_NOT_COVERED_MESSAGE };
  return { code: 'SPONSOR_PAUSED', message: 'Gas sponsoring is paused right now. You pay the gas in HYPE.' };
}

class OverGasCap extends Error {}

const maxCostWei = (op: UnsignedUserOp, paymasterGas: bigint): bigint =>
  (op.callGasLimit + op.verificationGasLimit + op.preVerificationGas + paymasterGas) * op.maxFeePerGas;

export async function prepareUserOp(
  accountId: string,
  calls: Call[],
  opts: { purpose: SponsorPurpose; now?: Date },
): Promise<{
  id: string;
  userOp: UnsignedUserOp;
  hash: Hex;
  challenge: string;
  sponsored: boolean;
  notice?: SponsorNotice;
}> {
  const now = opts.now ?? new Date();
  const { client, bundler, chainId } = getDeps();
  const account = await getAccount(accountId);
  const sender = getAddress(account.address);
  const deployed = await isDeployed(sender);
  const [nonce, fees] = await Promise.all([
    client.readContract({
      address: ENTRYPOINT,
      abi: entryPoint07Abi,
      functionName: 'getNonce',
      args: [sender, 0n],
    }),
    client.estimateFeesPerGas(),
  ]);
  let op: UnsignedUserOp = {
    sender,
    nonce,
    ...(deployed ? {} : initCode(credentialOf(account), BigInt(account.salt))),
    callData: encodeExecute(calls),
    callGasLimit: 0n,
    verificationGasLimit: 0n,
    preVerificationGas: 0n,
    maxFeePerGas: fees.maxFeePerGas,
    maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
  };
  // BACKLOG 54: a plain eth_estimateUserOperationGas runs without the paymaster, so an account that holds no HYPE
  // (every new counterfactual passkey account) fails "AA21 didn't pay prefund" there. When the plain estimate refuses,
  // the sponsor estimates instead, with its paymaster attached (pm_sponsorUserOperation returns the limits, as
  // sessionOp.ts does). An op that really reverts is refused by the sponsor's simulation too, and the original
  // "would fail on chain" error is thrown.
  let estimateRefusal: AppError | null = null;
  try {
    op = { ...op, ...(await bundler.estimate(op)) };
  } catch (err) {
    if (!(err instanceof AppError && err.code === 'CHAIN_STATE')) throw err;
    estimateRefusal = err;
  }

  const id = randomUUID();
  let sponsored = false;
  let notice: SponsorNotice | undefined;
  const price = hypePrice(now);
  // SR-M1: only the purpose's allowlisted call shapes on the deployment-record contracts are sponsored
  const shape = callShapeRefusal(opts.purpose, calls, op);
  if (shape) logger.info({ accountId, purpose: opts.purpose, shape }, 'sponsor: call shape not covered');
  // BACKLOG 56: one sponsored open order per account, and none for a while after a refund
  const gate: SponsorNotice | null = shape
    ? noticeFor('call_shape')
    : opensReload(calls)
      ? (reloadOffRefusal() ?? (await reloadOpenRefusal(accountId, now)))
      : null;
  if (estimateRefusal) {
    if (!priceFresh(price.at, now)) throw estimateRefusal;
    let pm: Awaited<ReturnType<Bundler['sponsor']>>;
    try {
      pm = await bundler.sponsor(op);
    } catch (err) {
      if (!(err instanceof NotSponsoredError))
        logger.warn({ err: (err as Error).message }, 'sponsor estimate failed');
      throw estimateRefusal;
    }
    if (!pm.callGasLimit || !pm.verificationGasLimit || !pm.preVerificationGas) {
      logger.warn('sponsor returned no gas limits for an op the plain estimate refused');
      throw estimateRefusal;
    }
    const limits = {
      callGasLimit: pm.callGasLimit,
      verificationGasLimit: pm.verificationGasLimit,
      preVerificationGas: pm.preVerificationGas,
    };
    const withPm: UnsignedUserOp = { ...op, ...pm };
    op = { ...op, ...limits };
    // a refused gate (or an op over SPONSOR_MAX_OP_GAS) keeps only the limits; the signed paymaster data is dropped
    const block = gate ?? (opGasRefusal(withPm, PAYMASTER_GAS_ALLOWANCE) ? noticeFor('op_cost') : null);
    const reserved = block
      ? null
      : await reserveSponsor({
          prepId: id,
          accountId,
          purpose: opts.purpose,
          estimatedCostWei: maxCostWei(withPm, PAYMASTER_GAS_ALLOWANCE),
          hypeUsdMicros: price.usdMicros,
          now,
        });
    if (!reserved) {
      notice = block ?? undefined;
    } else if (!reserved.ok) {
      // the signed paymaster data is dropped; the user sees the same notice as on the plain path
      notice = noticeFor(reserved.reason);
    } else {
      try {
        await attachUserOpHash(id, userOpHash(withPm, chainId), paymasterValidUntil(withPm.paymasterData));
        op = withPm;
        sponsored = true;
      } catch (err) {
        await releaseSponsor(id);
        logger.warn({ err: (err as Error).message }, 'sponsor bind failed');
        notice = noticeFor('declined');
      }
    }
  } else if (gate) {
    notice = gate;
  } else if (opGasRefusal(op, PAYMASTER_GAS_ALLOWANCE)) {
    notice = noticeFor('op_cost');
  } else if (!priceFresh(price.at, now)) {
    notice = noticeFor('price_stale');
  } else {
    const reserved = await reserveSponsor({
      prepId: id,
      accountId,
      purpose: opts.purpose,
      estimatedCostWei: maxCostWei(op, PAYMASTER_GAS_ALLOWANCE),
      hypeUsdMicros: price.usdMicros,
      now,
    });
    if (!reserved.ok) {
      notice = noticeFor(reserved.reason);
    } else {
      try {
        const withPm: UnsignedUserOp = { ...op, ...(await bundler.sponsor(op)) };
        // the paymaster's own limits can exceed the plain estimate: cap them too (SR-M1)
        if (opGasRefusal(withPm, PAYMASTER_GAS_ALLOWANCE)) throw new OverGasCap();
        // ind1-M1: bind the hash now, before the paymaster-signed op leaves the server. A client that sends it
        // through another bundler is still settled from the receipt; if binding fails the signed op is dropped
        // (the reservation is released below and the unsponsored op is returned instead).
        await attachUserOpHash(id, userOpHash(withPm, chainId), paymasterValidUntil(withPm.paymasterData));
        op = withPm;
        sponsored = true;
      } catch (err) {
        await releaseSponsor(id);
        if (!(err instanceof NotSponsoredError) && !(err instanceof OverGasCap))
          logger.warn({ err: (err as Error).message }, 'sponsor request failed');
        notice = noticeFor(err instanceof OverGasCap ? 'op_cost' : 'declined');
      }
    }
  }

  const hash = userOpHash(op, chainId);
  const challenge = hashChallenge(hash);
  const prepared: Prepared = { accountId, op: opToJson(op), hash, challenge, sponsored };
  await getRedis().set(prepKey(id), JSON.stringify(prepared), 'EX', PREP_TTL_S);
  return { id, userOp: op, hash, challenge, sponsored, ...(notice ? { notice } : {}) };
}

// GET, check the owner, DEL: atomic, so a wrong account cannot burn someone else's prepared op.
const TAKE_PREP = `local v = redis.call('GET', KEYS[1])
if not v then return false end
local o = cjson.decode(v)
if o.accountId ~= ARGV[1] then return 'WRONG' end
redis.call('DEL', KEYS[1])
return v`;

async function takePrepared(accountId: string, id: string): Promise<Prepared> {
  if (!/^[0-9a-f-]{36}$/i.test(id))
    throw new AppError('NOT_FOUND', 'This operation expired. Prepare it again.');
  const raw = (await getRedis().eval(TAKE_PREP, 1, prepKey(id), accountId)) as string | null;
  if (raw === 'WRONG') throw new AppError('FORBIDDEN', 'This operation belongs to another account.');
  if (!raw) throw new AppError('NOT_FOUND', 'This operation expired. Prepare it again.');
  return JSON.parse(raw) as Prepared;
}

export async function submitUserOp(
  accountId: string,
  id: string,
  assertion: AuthenticationResponseJSON,
): Promise<{ userOpHash: Hex }> {
  const prepared = await takePrepared(accountId, id);
  const op = opFromJson(prepared.op);
  // ind1-M1: a failed submit never releases the reservation. The client holds the paymaster-signed op and may have
  // sent it elsewhere; the settle job settles it from the receipt or releases it once the signature has expired.
  const account = await getAccount(accountId);
  const { counter } = await verifyAssertion(assertion, credentialOf(account), {
    challenge: prepared.challenge,
    origin: config.WEBAUTHN_ORIGINS,
    rpId: account.rpId,
  });
  const signature = webauthnSignature(assertion);
  await db.update(passkeys).set({ counter }).where(eq(passkeys.id, accountId));
  const sent = await getDeps().bundler.send({ ...op, signature });
  if (sent !== '0x' && sent.toLowerCase() !== prepared.hash.toLowerCase()) {
    logger.error({ sent, expected: prepared.hash }, 'bundler returned a different userOpHash');
  }
  return { userOpHash: prepared.hash };
}

export async function opStatus(
  hash: Hex,
): Promise<{ status: 'pending' | 'success' | 'failed'; txHash: Hex | null }> {
  const r = await getDeps().bundler.receipt(hash);
  if (!r) return { status: 'pending', txHash: null };
  return { status: r.success ? 'success' : 'failed', txHash: r.txHash };
}

/** For the settle job: the bundler in use. */
export const currentBundler = (): Bundler => getDeps().bundler;
