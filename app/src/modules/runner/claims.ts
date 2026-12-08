import { eq } from 'drizzle-orm';
import { type Address, encodeFunctionData, type Hex } from 'viem';
import { db } from '../../db/client';
import { accounts, epochFiles, epochs } from '../../db/schema';
import { AppError } from '../../lib/errors';
import { publicClient } from '../../lib/viem';
import { rewardDistributorAbi } from '../../shared/abi';
import { prepareUserOp } from '../accounts/service';
import type { Call } from '../accounts/userop';
import { treeRows } from '../rewards/leaves';
import { buildRewardTree, rewardProof } from '../rewards/merkle';
import type { PublishedFile } from './publish';

export type ClaimItem = { epoch: bigint; account: Address; asset: Address; amount: bigint; proof: Hex[] };

export const claimDeps = {
  isClaimed: (dist: Address, chainEpoch: number, account: Address, asset: Address) =>
    publicClient.readContract({
      address: dist,
      abi: rewardDistributorAbi,
      functionName: 'isClaimed',
      args: [BigInt(chainEpoch), account, asset],
    } as never) as Promise<boolean>,
  prepare: prepareUserOp,
};

/** Every unclaimed on-chain leaf of `address` in a published, not vetoed epoch, with proofs. */
export async function claimItems(
  epoch: number,
  address: Address,
): Promise<{ distributor: Address; items: ClaimItem[] }> {
  const [e] = await db.select({ status: epochs.status }).from(epochs).where(eq(epochs.epoch, epoch));
  if (e?.status !== 'published') throw new AppError('NOT_FOUND', 'epoch is not claimable');
  const [f] = await db.select().from(epochFiles).where(eq(epochFiles.epoch, epoch));
  if (!f) throw new AppError('NOT_FOUND', 'epoch is not published');
  const file = f.body as PublishedFile;
  const chainEpoch = file.onchain?.chainEpoch;
  if (!chainEpoch) throw new AppError('NOT_FOUND', 'epoch has no on-chain root');
  const dist = file.onchain.distributor as Address;
  const rows = treeRows(file);
  const tree = buildRewardTree(rows);
  const me = address.toLowerCase();
  const items: ClaimItem[] = [];
  for (const r of rows) {
    if (r.account.toLowerCase() !== me) continue;
    if (await claimDeps.isClaimed(dist, chainEpoch, r.account, r.asset)) continue;
    items.push({
      epoch: BigInt(chainEpoch),
      account: r.account,
      asset: r.asset,
      amount: r.amount,
      proof: rewardProof(tree, r.account, r.asset),
    });
  }
  return { distributor: dist, items };
}

/** One call: RewardDistributor.claimMany over every asset leaf of the account (spec 3.6 batch claim). */
export function claimCall(distributor: Address, items: ClaimItem[]): Call {
  return {
    to: distributor,
    value: 0n,
    data: encodeFunctionData({
      abi: rewardDistributorAbi,
      functionName: 'claimMany',
      args: [items],
    } as never),
  };
}

/** rewards.claimBuild: a sponsored-if-possible UserOp the user signs with their passkey (account.submit). */
export async function claimBuild(accountId: string, epoch: number) {
  const [acct] = await db
    .select({ address: accounts.address })
    .from(accounts)
    .where(eq(accounts.id, accountId));
  if (!acct) throw new AppError('NOT_FOUND', 'Account not found.');
  const { distributor, items } = await claimItems(epoch, acct.address as Address);
  if (items.length === 0) throw new AppError('NOT_FOUND', 'nothing to claim in this epoch');
  const r = await claimDeps.prepare(accountId, [claimCall(distributor, items)], { purpose: 'claim' });
  return {
    prepId: r.id,
    userOp: r.userOp,
    hash: r.hash,
    challenge: r.challenge,
    sponsored: r.sponsored,
    items,
  };
}
