import type { Hono } from 'hono';
import { z } from 'zod';
import { accountLimitKey, adminProcedure, authedProcedure, limit, publicProcedure, t } from '../../api/trpc';
import { AppError } from '../../lib/errors';
import type { Env } from '../../lib/http';
import { opToJson } from '../accounts/userop';
import { claimBuild } from './claims';
import { INDEXER_BEHIND } from './indexer-gate';
import { readLeavesFile } from './publish';
import { loadState, startRun } from './run';
import { runnerDeps } from './steps';

const epochInput = z.object({ epoch: z.number().int().min(1).max(100_000) });
export const claimBuildLimit = limit('rewards.claimBuild', 20, 60, accountLimitKey);

/** rewards.claimBuild (merged into the rewards router in api/root.ts). */
export const runnerRewardsRouter = t.router({
  claimBuild: authedProcedure
    .use(claimBuildLimit)
    .input(epochInput)
    .mutation(async ({ ctx, input }) => {
      const r = await claimBuild(ctx.session.accountId, input.epoch);
      // signed and sent with account.submit({ id: prepId, assertion })
      return {
        prepId: r.prepId,
        userOp: opToJson(r.userOp),
        hash: r.hash,
        challenge: r.challenge,
        sponsored: r.sponsored,
        assets: r.items.map((i) => ({ asset: i.asset, amount: i.amount.toString() })),
      };
    }),
});

/** epochs.leaves: the public leaves file (R15). */
export const epochsRouter = t.router({
  leaves: publicProcedure.input(epochInput).query(async ({ input }) => {
    const f = await readLeavesFile(input.epoch);
    if (!f) throw new AppError('NOT_FOUND', 'epoch is not published');
    return { sha256: f.sha256, file: JSON.parse(f.json) as unknown };
  }),
});

/** runner.*: admin only. finalRun starts the shutdown run (R16); the worker tick advances it. */
export const runnerAdminRouter = t.router({
  finalRun: adminProcedure.mutation(async () => {
    const r = await startRun({ final: true });
    // BACKLOG 37: same indexer check as the daily run; the run is recorded and computes on the first tick after it passes
    const s = await loadState(r.epoch);
    const g = s ? await runnerDeps.indexerSynced(new Date(s.window.end)) : null;
    await runnerDeps.enqueue('runner:tick', { epoch: r.epoch });
    return { ...r, waiting: g && !g.ok ? INDEXER_BEHIND : null };
  }),
  status: adminProcedure.input(epochInput).query(async ({ input }) => {
    const s = await loadState(input.epoch);
    if (!s) throw new AppError('NOT_FOUND', 'no run for this epoch');
    return {
      epoch: s.epoch,
      final: s.final,
      done: s.done,
      vetoed: !!s.vetoed,
      chainEpoch: s.post?.chainEpoch ?? null,
    };
  }),
});

/** GET /v1/epochs/:epoch/leaves.json: canonical bytes, sha256 header, 60 s cache (R15). */
export default function epochFileRoutes(app: Hono<Env>): void {
  app.get('/v1/epochs/:epoch/leaves.json', async (c) => {
    const n = Number(c.req.param('epoch'));
    if (!Number.isInteger(n) || n < 0 || n > 100_000)
      return c.json({ error: { code: 'VALIDATION', message: 'bad epoch' } }, 400);
    const f = await readLeavesFile(n);
    if (!f) return c.json({ error: { code: 'NOT_FOUND', message: 'epoch is not published' } }, 404);
    return c.body(f.json, 200, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'public, max-age=60',
      'x-content-sha256': f.sha256,
      etag: `"sha256:${f.sha256}"`,
    });
  });
}
