/**
 * Todo 23 R9: writes every published epoch's leaves and proofs to web/public/withdraw/leaves/<epoch>.json plus
 * manifest.json (each epoch's root), so claims work with the API and worker stopped (withdraw page, explorer Write tab).
 * Before writing, every leaf's proof is checked against the root READ FROM THE CHAIN (RewardDistributor.epochs); a
 * leaf that does not prove (tampered DB row, wrong file, vetoed epoch) refuses the whole export and nothing is written.
 * Read-only: no transaction is sent.
 *   bun run scripts/shutdown/export-leaves.ts [--out <dir>] [--rpc <url>]     (from backend/)
 */
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { asc, eq } from 'drizzle-orm';
import { type Address, concat, createPublicClient, type Hex, http, keccak256 } from 'viem';
import { config } from '../../src/config';
import { db, sql } from '../../src/db/client';
import { epochFiles, epochs } from '../../src/db/schema';
import { treeRows } from '../../src/modules/rewards/leaves';
import type { PublishedFile } from '../../src/modules/runner/publish';
import { rewardDistributorAbi } from '../../src/shared/abi';
import { buildRewardTree, rewardLeafHash, rewardProof } from '../../src/shared/merkle';

export const DEFAULT_OUT = resolve(import.meta.dir, '../../../web/public/withdraw/leaves');

export type OnchainEpoch = { root: Hex; vetoed: boolean };
export type ReadRoot = (distributor: Address, chainEpoch: number) => Promise<OnchainEpoch>;

export type ExportedLeaf = { account: Address; asset: Address; amount: string; proof: Hex[] };
export type ExportedEpoch = {
  epoch: number;
  chainEpoch: number;
  distributor: Address;
  root: Hex;
  leaves: ExportedLeaf[];
};
export type Manifest = {
  version: 1;
  generatedAt: string;
  epochs: Array<{
    epoch: number;
    chainEpoch: number;
    distributor: Address;
    root: Hex;
    file: string;
    leaves: number;
  }>;
};

/** OpenZeppelin MerkleProof.processProof (sorted pairs), independent of the tree library that built the proof. */
export function processProof(leaf: Hex, proof: Hex[]): Hex {
  let h = leaf;
  for (const p of proof) h = BigInt(h) < BigInt(p) ? keccak256(concat([h, p])) : keccak256(concat([p, h]));
  return h;
}

export function rpcReadRoot(url: string): ReadRoot {
  const client = createPublicClient({ transport: http(url) });
  return async (distributor, chainEpoch) => {
    const [root, , vetoed] = (await client.readContract({
      address: distributor,
      abi: rewardDistributorAbi,
      functionName: 'epochs',
      args: [BigInt(chainEpoch)],
    })) as readonly [Hex, bigint, boolean];
    return { root, vetoed };
  };
}

export class ExportRefused extends Error {}

/** Builds every epoch's export in memory and verifies it; throws ExportRefused on the first mismatch. */
export async function buildExport(readRoot: ReadRoot): Promise<ExportedEpoch[]> {
  const rows = await db
    .select({ epoch: epochs.epoch, body: epochFiles.body })
    .from(epochs)
    .innerJoin(epochFiles, eq(epochFiles.epoch, epochs.epoch))
    .where(eq(epochs.status, 'published'))
    .orderBy(asc(epochs.epoch));
  const out: ExportedEpoch[] = [];
  for (const r of rows) {
    const file = r.body as PublishedFile;
    const chainEpoch = file.onchain?.chainEpoch;
    if (!chainEpoch) continue; // nothing posted on chain (empty epoch): nothing to claim
    const distributor = file.onchain.distributor as Address;
    const chain = await readRoot(distributor, chainEpoch);
    if (chain.vetoed)
      throw new ExportRefused(`epoch ${r.epoch} (chain epoch ${chainEpoch}) is vetoed on chain`);
    const leafRows = treeRows(file);
    const tree = buildRewardTree(leafRows);
    if (tree.root.toLowerCase() !== chain.root.toLowerCase()) {
      throw new ExportRefused(
        `epoch ${r.epoch}: leaves root ${tree.root} differs from the on-chain root ${chain.root}`,
      );
    }
    const leaves: ExportedLeaf[] = [];
    for (const l of leafRows) {
      const proof = rewardProof(tree, l.account, l.asset);
      const leaf = rewardLeafHash(l.account, l.asset, l.amount);
      if (processProof(leaf, proof).toLowerCase() !== chain.root.toLowerCase()) {
        throw new ExportRefused(
          `epoch ${r.epoch}: leaf ${l.account} ${l.asset} does not prove against the on-chain root`,
        );
      }
      leaves.push({ account: l.account, asset: l.asset, amount: l.amount.toString(), proof });
    }
    out.push({ epoch: r.epoch, chainEpoch, distributor, root: chain.root, leaves });
  }
  return out;
}

/** Writes <epoch>.json files and manifest.json (through a temp name, so a half-written file is never served). */
export function writeExport(dir: string, list: ExportedEpoch[], now = new Date()): Manifest {
  mkdirSync(dir, { recursive: true });
  const put = (name: string, v: unknown) => {
    const tmp = join(dir, `.${name}.tmp`);
    writeFileSync(tmp, `${JSON.stringify(v, null, 2)}\n`);
    renameSync(tmp, join(dir, name));
  };
  for (const e of list) put(`${e.epoch}.json`, e);
  const manifest: Manifest = {
    version: 1,
    generatedAt: now.toISOString(),
    epochs: list.map((e) => ({
      epoch: e.epoch,
      chainEpoch: e.chainEpoch,
      distributor: e.distributor,
      root: e.root,
      file: `${e.epoch}.json`,
      leaves: e.leaves.length,
    })),
  };
  put('manifest.json', manifest);
  return manifest;
}

export async function main(argv: string[]): Promise<number> {
  let out = DEFAULT_OUT;
  let rpcUrl = config.RPC_URLS[0] ?? config.PUBLIC_RPC_URL;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--out') out = resolve(argv[++i] ?? '');
    else if (argv[i] === '--rpc') rpcUrl = argv[++i] ?? rpcUrl;
    else throw new Error(`bad argument ${argv[i]}`);
  }
  try {
    const list = await buildExport(rpcReadRoot(rpcUrl));
    const m = writeExport(out, list);
    console.log(
      `exported ${m.epochs.length} epochs, ${list.reduce((n, e) => n + e.leaves.length, 0)} leaves to ${out}`,
    );
    return 0;
  } catch (err) {
    console.error(`refused: ${(err as Error).message}`);
    return 1;
  } finally {
    await sql.end({ timeout: 5 });
  }
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
