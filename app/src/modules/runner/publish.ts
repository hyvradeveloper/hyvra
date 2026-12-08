import { eq } from 'drizzle-orm';
import type { Address, Hex } from 'viem';
import { db } from '../../db/client';
import { accounts, epochFiles, epochs, notifications, rewardLeaves } from '../../db/schema';
import type { Tx } from '../../db/types';
import { AppError } from '../../lib/errors';
import { canonicalJson, sha256Hex } from '../../shared/canonical';
import type { LeavesFile } from '../rewards/leaves';
import type { RunState } from './run';
import { runnerDeps } from './steps';

/** R12: epochs.status only moves along these edges. */
const TRANSITIONS: Record<string, readonly string[]> = {
  '': ['draft'],
  draft: ['posted'],
  posted: ['published', 'vetoed'],
  published: ['vetoed'],
  vetoed: [],
};
export function assertTransition(from: string | null, to: string): void {
  if (!(TRANSITIONS[from ?? ''] ?? []).includes(to))
    throw new AppError('CONFLICT', `epoch status ${from ?? 'none'} -> ${to} is not allowed`);
}
export async function setStatus(q: Tx, epoch: number, to: string): Promise<void> {
  const [row] = await q
    .select({ status: epochs.status })
    .from(epochs)
    .where(eq(epochs.epoch, epoch))
    .for('update');
  assertTransition(row?.status ?? null, to);
  await q.update(epochs).set({ status: to }).where(eq(epochs.epoch, epoch));
}

/** The published leaves file: todo 13's canonical file plus where and how it went on chain (spec 6.5). */
export type PublishedFile = LeavesFile & {
  onchain: {
    distributor: string;
    chainEpoch: number | null;
    root: string | null;
    postTx: string | null;
    totals: string[];
  };
};

const parse = (s: string) =>
  JSON.parse(s, (_k, x) => (typeof x === 'string' && /^-?\d+n$/.test(x) ? x.slice(0, -1) : x));

/** R15: canonical bytes and sha256 of the body served at /v1/epochs/:epoch/leaves.json. */
export function fileBytes(body: unknown): { json: string; sha256: string } {
  const json = canonicalJson(body);
  return { json, sha256: sha256Hex(json) };
}

/** Step 6: file into epoch_files, published_cid, leaf rows with units, user notices. Runs inside the step commit. */
export async function publishEpoch(q: Tx, s: RunState): Promise<void> {
  if (!s.post?.file) throw new AppError('CHAIN_STATE', 'publish before post');
  const file = parse(s.post.file) as LeavesFile;
  const body: PublishedFile = {
    ...file,
    onchain: {
      distributor: runnerDeps.addrs().distributor.toLowerCase(),
      chainEpoch: s.post.chainEpoch || null,
      root: s.post.chainEpoch ? s.post.root : null,
      postTx: s.post.chainEpoch ? s.post.hash : null,
      totals: s.post.totals,
    },
  };
  const { sha256 } = fileBytes(body);
  await q.insert(epochFiles).values({ epoch: s.epoch, sha256, body }).onConflictDoNothing();
  await setStatus(q, s.epoch, 'published');
  await q
    .update(epochs)
    .set({ publishedCid: `sha256:${sha256}` })
    .where(eq(epochs.epoch, s.epoch));

  const ids = await q.select({ id: accounts.id, address: accounts.address }).from(accounts);
  const idOf = new Map(ids.map((a) => [a.address.toLowerCase(), a.id]));
  const exec = new Map(file.routes.map((r) => [r.route, r]));
  const perAccount = new Map<string, Array<Record<string, string | null | string[]>>>();
  for (const l of file.leaves) {
    const id = idOf.get(l.account);
    if (!id) continue;
    await q
      .insert(rewardLeaves)
      .values({
        epoch: s.epoch,
        accountId: id,
        route: l.route,
        usd: l.usdMicros,
        units: l.units,
        status: 'posted',
      })
      .onConflictDoUpdate({
        target: [rewardLeaves.epoch, rewardLeaves.accountId, rewardLeaves.route],
        set: { usd: l.usdMicros, units: l.units, status: 'posted' },
      });
    const r = exec.get(l.route);
    const list = perAccount.get(id) ?? [];
    list.push({
      route: l.route,
      units: l.units,
      usdMicros: l.usdMicros,
      execPriceMicros: r?.execPriceMicros ?? null,
      txs: r?.txs ?? [],
    });
    perAccount.set(id, list);
  }
  for (const [accountId, leaves] of perAccount)
    await q.insert(notifications).values({
      accountId,
      kind: 'reward_published',
      body: { epoch: s.epoch, chainEpoch: s.post.chainEpoch, leaves },
    });
}

/** The stored file (null when the epoch is not published). */
export async function readLeavesFile(
  epoch: number,
  q: Tx = db,
): Promise<{ json: string; sha256: string } | null> {
  const [row] = await q.select().from(epochFiles).where(eq(epochFiles.epoch, epoch));
  if (!row) return null;
  const out = fileBytes(row.body);
  if (out.sha256 !== row.sha256) throw new AppError('INTERNAL', 'stored leaves file hash mismatch');
  return out;
}

export type { Address, Hex };
