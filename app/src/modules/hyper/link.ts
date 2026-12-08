import { eq } from 'drizzle-orm';
import {
  type Address,
  encodeFunctionData,
  getAddress,
  type Hex,
  hexToBigInt,
  isAddress,
  isAddressEqual,
  recoverTypedDataAddress,
  size,
  sliceHex,
  zeroAddress,
} from 'viem';
import { config } from '../../config';
import { db } from '../../db/client';
import { hyperLinks } from '../../db/schema';
import { AppError } from '../../lib/errors';
import { logger } from '../../lib/logger';
import { publicClient } from '../../lib/viem';
import { hyperAddressRegistryAbi } from '../../shared/abi';
import { getAccount, prepareUserOp } from '../accounts/service';
import type { UnsignedUserOp } from '../accounts/userop';
import { allowHyperDestination } from '../risk';

/** Spec 3.7: the registry's EIP-712 typed data (todo 05). Name, version, chain and contract are read on chain (R1). */
/** Details reason on the link refusal for a screened HyperCore address (BACKLOG 60). */
export const HYPER_ADDRESS_SCREENED = 'HYPER_ADDRESS_SCREENED';
export const SCREENED_LINK_MESSAGE = 'This Hyperliquid address cannot be linked.';

export const LINK_TYPES = {
  LinkHyperAddress: [
    { name: 'account', type: 'address' },
    { name: 'hyperAddress', type: 'address' },
    { name: 'nonce', type: 'uint256' },
  ],
} as const;
export const REGISTRY_DOMAIN_NAME = 'HyvraHyperAddressRegistry';
/** secp256k1 group order; the registry (OZ ECDSA) refuses s above n / 2. */
const secp256k1N = BigInt(`0x${'f'.repeat(31)}e${'baaedce6af48a03bbfd25e8cd0364141'}`);
const HALF_N = secp256k1N / 2n;

export type TypedData = {
  domain: { name: string; version: string; chainId: number; verifyingContract: Address };
  types: typeof LINK_TYPES;
  primaryType: 'LinkHyperAddress';
  message: { account: Address; hyperAddress: Address; nonce: bigint };
};
export type OnChainLink = { current: Address; pending: Address; pendingUntil: bigint };

const read = <T>(functionName: string, args: unknown[] = []) =>
  linkDeps.client().readContract({
    address: linkDeps.registry(),
    abi: hyperAddressRegistryAbi,
    functionName,
    args,
  } as never) as Promise<T>;

/** Chain and account hooks (swapped in tests). */
export const linkDeps = {
  client: (): Pick<typeof publicClient, 'readContract'> => publicClient,
  registry: (): Address => {
    if (!config.HYPER_REGISTRY_ADDRESS)
      throw new AppError('CHAIN_STATE', 'HYPER_REGISTRY_ADDRESS is not set');
    return getAddress(config.HYPER_REGISTRY_ADDRESS);
  },
  chainId: (): number => config.CHAIN_ID,
  accountAddress: async (accountId: string): Promise<Address> =>
    getAddress((await getAccount(accountId)).address),
  /** EIP-5267 eip712Domain() of the registry. */
  domain: async () => {
    const d =
      await read<readonly [Hex, string, string, bigint, Address, Hex, readonly bigint[]]>('eip712Domain');
    return { name: d[1], version: d[2], chainId: Number(d[3]), verifyingContract: getAddress(d[4]) };
  },
  nonce: (account: Address) => read<bigint>('nonces', [account]),
  linkOf: (account: Address) => read<OnChainLink>('linkOf', [account]),
  prepare: prepareUserOp,
  /**
   * BACKLOG 60 (todo 20 R29): the same destination screen delivery runs before each send (delivery.ts, todo 16). A hit
   * is recorded and freezes the account, as it does at send time.
   */
  screen: (addr: Address, accountId: string) => allowHyperDestination(addr, accountId),
};

/** R1: the domain must be the registry's own (name, chain, contract) before anyone signs or we build. */
async function checkedDomain(): Promise<TypedData['domain']> {
  const d = await linkDeps.domain();
  if (
    d.name !== REGISTRY_DOMAIN_NAME ||
    d.chainId !== linkDeps.chainId() ||
    !isAddressEqual(d.verifyingContract, linkDeps.registry())
  )
    throw new AppError('CHAIN_STATE', 'registry EIP-712 domain does not match the configured registry');
  return d;
}

function hyper(addr: string): Address {
  if (!isAddress(addr, { strict: false }) || isAddressEqual(addr as Address, zeroAddress))
    throw new AppError('VALIDATION', 'Enter a valid Hyperliquid address.');
  return getAddress(addr);
}

/** Typed data the HyperCore key signs: LinkHyperAddress(account, hyperAddress, nonce), nonce read on chain. */
export async function linkChallenge(
  accountId: string,
  hyperAddress: Address,
): Promise<{ typedData: TypedData; nonce: bigint }> {
  const h = hyper(hyperAddress);
  // BACKLOG 60: a listed (sanctioned or exploit) HyperCore address is refused at link time; delivery keeps its own
  // per-send screen for lists that change after the link
  if (!(await linkDeps.screen(h, accountId)).ok)
    throw new AppError('FORBIDDEN', SCREENED_LINK_MESSAGE, 403, { reason: HYPER_ADDRESS_SCREENED });
  const account = await linkDeps.accountAddress(accountId);
  const [domain, nonce] = await Promise.all([checkedDomain(), linkDeps.nonce(account)]);
  return {
    typedData: {
      domain,
      types: LINK_TYPES,
      primaryType: 'LinkHyperAddress',
      message: { account, hyperAddress: h, nonce },
    },
    nonce,
  };
}

/** R1: the signature must recover to `hyperAddress` over the on-chain domain and nonce; else nothing is built. */
export async function buildLink(accountId: string, hyperAddress: Address, sig: Hex): Promise<LinkBuilt> {
  const h = hyper(hyperAddress);
  if (!/^0x[0-9a-fA-F]{130}$/.test(sig) || size(sig) !== 65)
    throw new AppError('VALIDATION', 'The signature must be 65 bytes.');
  if (hexToBigInt(sliceHex(sig, 32, 64)) > HALF_N)
    throw new AppError('VALIDATION', 'The signature is not in canonical form.');
  const { typedData } = await linkChallenge(accountId, h);
  let signer: Address;
  try {
    signer = await recoverTypedDataAddress({ ...typedData, signature: sig });
  } catch {
    throw new AppError('VALIDATION', 'The signature does not verify.');
  }
  if (!isAddressEqual(signer, h))
    throw new AppError('FORBIDDEN', 'Sign the link with the key of the Hyperliquid address you are linking.');
  const data = encodeFunctionData({
    abi: hyperAddressRegistryAbi,
    functionName: 'link',
    args: [h, sig],
  } as never);
  const r = await linkDeps.prepare(accountId, [{ to: linkDeps.registry(), value: 0n, data }], {
    purpose: 'link',
  });
  return built(r);
}

/**
 * BACKLOG 71.3: what a link or unlink build hands the site. Like the number claim, it carries `sponsored` and the
 * sponsor `notice`, so a fresh 0-HYPE account (BACKLOG 54: sponsored through the paymaster estimate, purpose `link`
 * in the SR-M1 call policy) is told when it would have to pay gas itself.
 */
export type LinkBuilt = {
  prepId: string;
  userOp: UnsignedUserOp;
  hash: Hex;
  challenge: string;
  sponsored: boolean;
  notice?: { code: string; message: string };
};
const built = (r: Awaited<ReturnType<typeof prepareUserOp>>): LinkBuilt => ({
  prepId: r.id,
  userOp: r.userOp,
  hash: r.hash,
  challenge: r.challenge,
  sponsored: r.sponsored,
  ...(r.notice ? { notice: r.notice } : {}),
});

/** Spec 3.7: unlinking is immediate (also clears a pending change). */
export async function buildUnlink(accountId: string): Promise<LinkBuilt> {
  const data = encodeFunctionData({ abi: hyperAddressRegistryAbi, functionName: 'unlink' } as never);
  const r = await linkDeps.prepare(accountId, [{ to: linkDeps.registry(), value: 0n, data }], {
    purpose: 'link',
  });
  return built(r);
}

export type LinkState = {
  address: Address | null;
  pending: Address | null;
  pendingUntil: Date | null;
  verified: boolean;
};

const orNull = (a: Address | null | undefined): Address | null =>
  a && !isAddressEqual(a, zeroAddress) ? getAddress(a) : null;

/**
 * The registry is the truth; the indexer's hyper_links row is the cache when the chain read fails, for display only.
 * SR-L3: a money send passes `{ cache: false }`, so a failed registry read throws (the caller waits and retries)
 * instead of paying an address from a cache that may not have indexed a just-made unlink (fail closed).
 */
export async function linkState(accountId: string, opts: { cache?: boolean } = {}): Promise<LinkState> {
  const account = await linkDeps.accountAddress(accountId);
  try {
    const l = await linkDeps.linkOf(account);
    const pending = orNull(l.pending);
    return {
      address: orNull(l.current),
      pending,
      pendingUntil: pending ? new Date(Number(l.pendingUntil) * 1000) : null,
      verified: !!orNull(l.current),
    };
  } catch (err) {
    if (opts.cache === false) throw err;
    logger.warn({ err: (err as Error).message }, 'hyper: registry read failed, using the indexer cache');
    const [row] = await db.select().from(hyperLinks).where(eq(hyperLinks.accountId, accountId));
    const address = orNull(row?.hyperAddress as Address | undefined);
    const pending = orNull(row?.pendingAddress as Address | undefined);
    return {
      address,
      pending,
      pendingUntil: pending ? (row?.pendingUntil ?? null) : null,
      verified: !!address,
    };
  }
}
