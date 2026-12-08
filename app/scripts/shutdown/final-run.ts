/**
 * Todo 23 R8: the last reward run at shutdown (plans/00 Rule zero: "plus a final run at shutdown"). It goes through the
 * shipped runner entry points (startRun({ final: true }) then runToEnd, todo 14: the window ends at SHUTDOWN_AT or now),
 * and records a SHUTDOWN flag in the kv table. Once the final run has finished the flag refuses any further run; a final
 * run that stopped part way (delayed step, Kyber down) resumes the SAME epoch on the next call, never a new one.
 * The worker's daily tick must be stopped first (runbook 23): this script does not stop it.
 * Sends nothing by itself beyond the runner's own keeper transactions (the runner key the worker already uses).
 *   bun run scripts/shutdown/final-run.ts            (from backend/)
 */
import { eq } from 'drizzle-orm';
import { db, sql } from '../../src/db/client';
import { kv } from '../../src/db/schema';

export const SHUTDOWN_KEY = 'SHUTDOWN';
export type ShutdownFlag = {
  state: 'running' | 'done';
  epoch: number;
  startedAt: string;
  finishedAt?: string;
};

export type FinalRunDeps = {
  startRun: (o: { final: boolean }) => Promise<{ epoch: number }>;
  runToEnd: (epoch: number) => Promise<string | null>;
  /** True when every runner step of the epoch is done. */
  isDone: (epoch: number) => Promise<boolean>;
};

async function shippedDeps(): Promise<FinalRunDeps> {
  const run = await import('../../src/modules/runner/run');
  return {
    startRun: (o) => run.startRun(o),
    runToEnd: (e) => run.runToEnd(e),
    isDone: async (e) => (await run.loadState(e))?.done.length === run.STEPS.length,
  };
}

export async function readFlag(): Promise<ShutdownFlag | null> {
  const [row] = await db.select().from(kv).where(eq(kv.key, SHUTDOWN_KEY));
  return (row?.value as ShutdownFlag | undefined) ?? null;
}

export class ShutdownRefused extends Error {}

/** Runs (or resumes) the final run once. Throws ShutdownRefused when the final run already finished. */
export async function finalRun(
  deps?: FinalRunDeps,
  now: () => Date = () => new Date(),
): Promise<{ epoch: number; last: string | null; done: boolean }> {
  const d = deps ?? (await shippedDeps());
  const flag = await readFlag();
  if (flag?.state === 'done') {
    throw new ShutdownRefused(
      `the final run already ran (epoch ${flag.epoch}, ${flag.finishedAt}); SHUTDOWN is set`,
    );
  }
  let epoch: number;
  if (flag) {
    epoch = flag.epoch; // resume the same final epoch
  } else {
    ({ epoch } = await d.startRun({ final: true }));
    const value: ShutdownFlag = { state: 'running', epoch, startedAt: now().toISOString() };
    const ins = await db.insert(kv).values({ key: SHUTDOWN_KEY, value }).onConflictDoNothing().returning();
    if (ins.length === 0) {
      // another caller won the race: follow its epoch
      const other = await readFlag();
      if (!other || other.state === 'done')
        throw new ShutdownRefused('the final run already ran; SHUTDOWN is set');
      epoch = other.epoch;
    }
  }
  const last = await d.runToEnd(epoch);
  const done = await d.isDone(epoch);
  if (done) {
    const cur = (await readFlag()) as ShutdownFlag;
    const value: ShutdownFlag = { ...cur, state: 'done', finishedAt: now().toISOString() };
    await db.update(kv).set({ value, updatedAt: now() }).where(eq(kv.key, SHUTDOWN_KEY));
  }
  return { epoch, last, done };
}

export async function main(_argv: string[]): Promise<number> {
  try {
    const r = await finalRun();
    console.log(
      r.done
        ? `final run done: epoch ${r.epoch}; SHUTDOWN set, no further run will start`
        : `final run epoch ${r.epoch} stopped at ${r.last ?? 'start'}; run this again to resume the same epoch`,
    );
    return r.done ? 0 : 2;
  } catch (err) {
    console.error(`refused: ${(err as Error).message}`);
    return 1;
  } finally {
    await sql.end({ timeout: 5 });
  }
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
