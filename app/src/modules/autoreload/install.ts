import { eq } from 'drizzle-orm';
import {
  type Address,
  concat,
  encodeAbiParameters,
  encodeFunctionData,
  erc20Abi,
  getAddress,
  type Hex,
  maxUint256,
  padHex,
  parseAbi,
  toFunctionSelector,
} from 'viem';
import { config } from '../../config';
import { db } from '../../db/client';
import { accounts, autoreloadRules, cards } from '../../db/schema';
import { contractAddresses } from '../../lib/contracts';
import { AppError } from '../../lib/errors';
import { publicClient } from '../../lib/viem';
import { autoReloadPolicyAbi } from '../../shared/abi';
import { prepareUserOp } from '../accounts/service';
import type { Call, UnsignedUserOp } from '../accounts/userop';
import { FROZEN_MESSAGE } from '../cards/settings';
import { requireEscrow } from '../reload/escrow';
import { accountAddress } from '../reload/quote';
import { newSessionKey } from './sessionKeys';

// Kernel v3.3 (zerodevapp/kernel cd697c7e, docs chain-facts F11): the permission-validation calls the passkey makes.
// Fragments copied from lib/kernel/src/Kernel.sol and core/ValidationManager.sol; exercised on the fork in
// autoreload.fork.test.ts and in contracts/test/integration/AutoReloadKernel.t.sol (same encoding).
export const kernelPermissionAbi = parseAbi([
  'function installValidations(bytes21[] vIds, (uint32 nonce, address hook)[] configs, bytes[] validationData, bytes[] hookData) payable',
  'function grantAccess(bytes21 vId, bytes4 selector, bool allow) payable',
  'function uninstallValidation(bytes21 vId, bytes deinitData, bytes hookDeinitData) payable',
  'function currentNonce() view returns (uint32)',
  'function validationConfig(bytes21 vId) view returns ((uint32 nonce, address hook))',
]);

/** One permission per account: the same 4-byte id for every Hyvra account ("HAR1"). */
export const PERMISSION_ID: Hex = '0x48415231';
/** bytes32 permissionId as the policy keys it (Kernel passes bytes32(PermissionId)). */
export const PERMISSION_ID_32: Hex = padHex(PERMISSION_ID, { size: 32, dir: 'right' });
/** ValidationId = 0x02 (permission type) ‖ permissionId ‖ 16 zero bytes (ValidatorLib.permissionToIdentifier). */
export const PERMISSION_VID: Hex = padHex(concat(['0x02', PERMISSION_ID]), { size: 21, dir: 'right' });
/** Entry-point nonce key: mode 0x00 ‖ type 0x02 ‖ permissionId ‖ 16 zero bytes ‖ uint16 0 (encodeAsNonceKey). */
export const PERMISSION_NONCE_KEY: bigint = BigInt(PERMISSION_VID) << 16n;
export const EXECUTE_SELECTOR: Hex = toFunctionSelector('execute(bytes32,bytes)');

export const DAY_SEC = 86_400n;
export const EXPIRY_SEC = 90n * DAY_SEC;
export const MAX_USDC_MICROS = 250_000_000n;

export type RuleInput = {
  cardId: string;
  floor: bigint;
  target: bigint;
  dailyCap: bigint;
  maxPerReload: bigint;
};

/** R2 (KEEP-2): integers in micros, all > 0, floor < target <= 250 USDC, maxPerReload and dailyCap <= 250 USDC. */
export function validateRule(p: Omit<RuleInput, 'cardId'>): void {
  const all = [p.floor, p.target, p.dailyCap, p.maxPerReload];
  if (all.some((v) => typeof v !== 'bigint' || v <= 0n))
    throw new AppError('VALIDATION', 'Every amount must be above zero.');
  if (p.floor >= p.target) throw new AppError('VALIDATION', 'The target must be above the floor.');
  if (p.target > MAX_USDC_MICROS) throw new AppError('VALIDATION', 'The target can be at most 250 USDC.');
  if (p.maxPerReload > MAX_USDC_MICROS)
    throw new AppError('VALIDATION', 'Each reload can be at most 250 USDC.');
  if (p.dailyCap > MAX_USDC_MICROS)
    throw new AppError('VALIDATION', 'The daily cap can be at most 250 USDC.');
  if (p.maxPerReload > p.dailyCap)
    throw new AppError('VALIDATION', 'Each reload must fit inside the daily cap.');
  if (config.AUTORELOAD_MIN_RELOAD_MICROS > p.maxPerReload)
    throw new AppError('VALIDATION', 'Each reload must allow at least the smallest reload.');
}

export const installDeps = {
  prepare: prepareUserOp,
  policy(): Address {
    const a = contractAddresses().autoreload;
    if (!a) throw new AppError('CHAIN_STATE', 'Auto-reload is not available right now.', 503);
    return a;
  },
  signer: (): Address => getAddress(config.AUTORELOAD_SIGNER_ADDRESS),
  paymaster: (): string => config.AUTORELOAD_PAYMASTER_ADDRESS,
  minReload: (): bigint => config.AUTORELOAD_MIN_RELOAD_MICROS,
  client: () => publicClient as Pick<typeof publicClient, 'readContract' | 'getCode'>,
};

const configComponents = () => {
  const f = autoReloadPolicyAbi.find((x) => x.type === 'function' && x.name === 'configOf');
  const out = f?.type === 'function' ? f.outputs[0] : undefined;
  if (out?.type !== 'tuple') throw new Error('AutoReloadPolicy ABI: configOf has no Config tuple');
  return out;
};
/** True when the deployed policy's Config carries `field` (the generated ABI is the source). */
export const configHasField = (field: string): boolean =>
  (configComponents() as { components: readonly { name: string }[] }).components.some(
    (c) => c.name === field,
  );

export type PolicyConfig = {
  cardRef: Hex;
  floor: bigint;
  target: bigint;
  dailyCap: bigint;
  maxPerReload: bigint;
  expiry: number;
  minReload: bigint;
  paymaster: Address;
};

/** abi.encode(Config) from the generated ABI's struct, so the field order always matches the contract. */
export function encodePolicyConfig(c: PolicyConfig): Hex {
  return encodeAbiParameters([configComponents()], [c as never]);
}

/** Kernel PolicyData (bytes22): 2 flag bytes (0: check userOp and signature) ‖ module address. */
const policyData = (module: Address): Hex => concat(['0x0000', module]);

/** The Kernel calls that install the permission (policy + session-key signer) and allow it `execute` only. */
export function permissionInstallCalls(
  account: Address,
  cfg: PolicyConfig,
  sessionKey: Address,
  validationNonce: number,
  policy: Address = installDeps.policy(),
  signer: Address = installDeps.signer(),
): Call[] {
  const perm = [
    concat([policyData(policy), encodePolicyConfig(cfg)]),
    concat([policyData(signer), sessionKey]),
  ];
  return [
    {
      to: account,
      value: 0n,
      data: encodeFunctionData({
        abi: kernelPermissionAbi,
        functionName: 'installValidations',
        args: [
          [PERMISSION_VID],
          [{ nonce: validationNonce, hook: '0x0000000000000000000000000000000000000000' }],
          [encodeAbiParameters([{ type: 'bytes[]' }], [perm])],
          ['0x'],
        ],
      }),
    },
    {
      to: account,
      value: 0n,
      data: encodeFunctionData({
        abi: kernelPermissionAbi,
        functionName: 'grantAccess',
        args: [PERMISSION_VID, EXECUTE_SELECTOR, true],
      }),
    },
  ];
}

/** Uninstall: one empty deinit entry per permission module (policy, signer); Kernel prepends the permission id. */
export function permissionUninstallCall(account: Address): Call {
  return {
    to: account,
    value: 0n,
    data: encodeFunctionData({
      abi: kernelPermissionAbi,
      functionName: 'uninstallValidation',
      args: [PERMISSION_VID, encodeAbiParameters([{ type: 'bytes[]' }], [['0x', '0x']]), '0x'],
    }),
  };
}

/** On-chain state of the permission for `account` (dailyCap 0 = not installed). */
export async function chainConfig(
  account: Address,
): Promise<{ installed: boolean; config: Record<string, unknown> | null }> {
  const client = installDeps.client();
  if (!(await client.getCode({ address: account }))) return { installed: false, config: null };
  const c = (await client.readContract({
    address: installDeps.policy(),
    abi: autoReloadPolicyAbi,
    functionName: 'configOf',
    args: [PERMISSION_ID_32, account],
  })) as Record<string, unknown>;
  return { installed: BigInt(c.dailyCap as bigint) !== 0n, config: c };
}

/** The ValidationConfig nonce installValidations must carry (Kernel _installValidation). */
async function nextValidationNonce(account: Address): Promise<number> {
  const client = installDeps.client();
  if (!(await client.getCode({ address: account }))) return 1; // Kernel.initialize sets currentNonce = 1
  const [current, stored] = await Promise.all([
    client.readContract({ address: account, abi: kernelPermissionAbi, functionName: 'currentNonce' }),
    client.readContract({
      address: account,
      abi: kernelPermissionAbi,
      functionName: 'validationConfig',
      args: [PERMISSION_VID],
    }),
  ]);
  return stored.nonce === current ? current + 1 : current;
}

type Built = { prepId: string; userOp: UnsignedUserOp; hash: Hex; challenge: string; sponsored: boolean };

/**
 * One passkey UserOp: [uninstall the old permission if one is on chain], install the permission with a fresh session
 * key, allow it `execute`, and approve the escrow (the escrow pulls only from msg.sender inside `open`, 02 R1).
 * The rule row is stored `pending`; the keeper marks it `active` once the chain shows the config.
 */
export async function buildInstall(accountId: string, p: RuleInput): Promise<Built> {
  validateRule(p);
  const [card] = await db.select().from(cards).where(eq(cards.id, p.cardId));
  if (!card || card.accountId !== accountId) throw new AppError('FORBIDDEN', 'This card is not yours.');
  if (card.status === 'frozen') throw new AppError('CONFLICT', `${FROZEN_MESSAGE}.`);
  if (card.status !== 'issued' || !card.cardRef)
    throw new AppError('CONFLICT', 'Your card is not ready yet.');
  const [acct] = await db
    .select({ frozen: accounts.frozen })
    .from(accounts)
    .where(eq(accounts.id, accountId));
  if (!acct || acct.frozen) throw new AppError('FORBIDDEN', 'Reloads are paused for this account.');

  const paymasterRaw = installDeps.paymaster();
  if (configHasField('paymaster') && !paymasterRaw)
    throw new AppError('CHAIN_STATE', 'Auto-reload is not available right now.', 503);
  const policy = installDeps.policy();
  const e = requireEscrow();
  const address = await accountAddress(accountId);
  const [chainNow, usdc, onChain, vNonce] = await Promise.all([
    e.chainNow(),
    e.usdc(),
    chainConfig(address),
    nextValidationNonce(address),
  ]);
  const expiry = chainNow + EXPIRY_SEC;
  const key = await newSessionKey(accountId);
  const cfg: PolicyConfig = {
    cardRef: card.cardRef,
    floor: p.floor,
    target: p.target,
    dailyCap: p.dailyCap,
    maxPerReload: p.maxPerReload,
    expiry: Number(expiry),
    minReload: installDeps.minReload(),
    paymaster: paymasterRaw ? getAddress(paymasterRaw) : '0x0000000000000000000000000000000000000000',
  };
  const calls: Call[] = [
    ...(onChain.installed ? [permissionUninstallCall(address)] : []),
    ...permissionInstallCalls(address, cfg, key.address, vNonce, policy),
    {
      to: usdc,
      value: 0n,
      data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [e.address, maxUint256] }),
    },
  ];
  const prep = await installDeps.prepare(accountId, calls, { purpose: 'autoreload_install' });
  const row = {
    cardId: card.id,
    floor: p.floor.toString(),
    target: p.target.toString(),
    dailyCap: p.dailyCap.toString(),
    maxPerReload: p.maxPerReload.toString(),
    sessionKeyAddress: key.address.toLowerCase() as Hex,
    sessionKeyEnc: key.enc,
    expiresAt: new Date(Number(expiry) * 1000),
    installedTx: null,
    status: 'pending' as const,
    pendingOrderRef: null,
    pendingOpHash: null,
    pendingAt: null,
    lastSkip: null,
    expiryNoticeAt: null,
    pausedNoticeAt: null,
    updatedAt: new Date(),
  };
  await db
    .insert(autoreloadRules)
    .values({ accountId, ...row })
    .onConflictDoUpdate({ target: autoreloadRules.accountId, set: row });
  return {
    prepId: prep.id,
    userOp: prep.userOp,
    hash: prep.hash,
    challenge: prep.challenge,
    sponsored: prep.sponsored,
  };
}

/**
 * R6: the passkey UserOp that uninstalls the permission and sets the escrow allowance back to 0. The rule is
 * `cleared` at once (the keeper stops before the chain confirms); the key is deleted after the uninstall confirms.
 */
export async function buildClear(accountId: string): Promise<Built> {
  const [rule] = await db.select().from(autoreloadRules).where(eq(autoreloadRules.accountId, accountId));
  if (!rule) throw new AppError('NOT_FOUND', 'Auto-reload is not on.');
  await db
    .update(autoreloadRules)
    .set({ status: 'cleared', updatedAt: new Date() })
    .where(eq(autoreloadRules.accountId, accountId));
  const address = await accountAddress(accountId);
  const e = requireEscrow();
  const usdc = await e.usdc();
  const calls: Call[] = [
    ...((await chainConfig(address)).installed ? [permissionUninstallCall(address)] : []),
    {
      to: usdc,
      value: 0n,
      data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [e.address, 0n] }),
    },
  ];
  const prep = await installDeps.prepare(accountId, calls, { purpose: 'autoreload_install' });
  return {
    prepId: prep.id,
    userOp: prep.userOp,
    hash: prep.hash,
    challenge: prep.challenge,
    sponsored: prep.sponsored,
  };
}
