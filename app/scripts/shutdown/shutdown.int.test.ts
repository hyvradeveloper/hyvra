/**
 * Todo 23 R8: the final run goes through the runner entry points once; the SHUTDOWN flag refuses a second run, and a
 * run that stopped part way resumes the same epoch. Runner calls are recorded stubs (the runner itself is tested in
 * src/modules/runner and on the fork, todo 20c); the flag lives in the real test database.
 *   TEST_DATABASE_URL=postgres://localhost/<db> bun test ./scripts/shutdown/shutdown.int.test.ts   (from app/)
 */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { setupTestDb } from '../../test/db-setup';
import { type FinalRunDeps, finalRun, readFlag, ShutdownRefused } from './final-run';

const t = await setupTestDb();
afterAll(() => t.close());
beforeEach(() => t.reset());

function stub(doneAfter: number) {
  const calls: string[] = [];
  let runs = 0;
  const deps: FinalRunDeps = {
    startRun: async (o) => {
      calls.push(`start:${o.final}`);
      return { epoch: 3 };
    },
    runToEnd: async (e) => {
      runs++;
      calls.push(`run:${e}`);
      return runs >= doneAfter ? 'hypercore_handed_off' : 'drawn';
    },
    isDone: async () => runs >= doneAfter,
  };
  return { deps, calls };
}

describe('final-run', () => {
  test('final run runs once', async () => {
    const s = stub(1);
    const r = await finalRun(s.deps);
    expect(r).toEqual({ epoch: 3, last: 'hypercore_handed_off', done: true });
    expect(s.calls).toEqual(['start:true', 'run:3']);
    expect((await readFlag())?.state).toBe('done');
    await expect(finalRun(s.deps)).rejects.toBeInstanceOf(ShutdownRefused);
    expect(s.calls).toEqual(['start:true', 'run:3']); // nothing ran the second time
  });

  test('a stopped final run resumes the same epoch, then refuses', async () => {
    const s = stub(2);
    const first = await finalRun(s.deps);
    expect(first.done).toBe(false);
    expect((await readFlag())?.state).toBe('running');
    const second = await finalRun(s.deps);
    expect(second).toMatchObject({ epoch: 3, done: true });
    expect(s.calls).toEqual(['start:true', 'run:3', 'run:3']); // startRun once, no new epoch
    await expect(finalRun(s.deps)).rejects.toThrow('SHUTDOWN is set');
  });
});
