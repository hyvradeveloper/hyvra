import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { closeQueues, getQueue } from '../../lib/queue';
import { closeRedis } from '../../lib/redis';
import { runnerDeps, runnerJobId } from './steps';

// BACKLOG 58: real BullMQ 6.4.0 against the test Redis (the lane's own db), not a mocked enqueue.
const EPOCH = 958_001;
const ids = [
  runnerJobId('hypercore:deliver', { epoch: EPOCH }),
  runnerJobId('runner:tick', { epoch: EPOCH }),
];

afterEach(async () => {
  for (const id of ids) await (await getQueue('money').getJob(id))?.remove();
});
afterAll(async () => {
  await closeQueues();
  await closeRedis();
});

describe('runner job ids', () => {
  test('the old "name:{json}" id is refused by BullMQ (the 20c repro)', async () => {
    const old = `hypercore:deliver:${JSON.stringify({ epoch: EPOCH })}`;
    await expect(
      getQueue('money').add('hypercore:deliver', { epoch: EPOCH }, { jobId: old }),
    ).rejects.toThrow(/cannot contain :/);
  });

  test('ids have no ":", are deterministic and differ by data and name', () => {
    const a = runnerJobId('hypercore:deliver', { epoch: 7 });
    expect(a).not.toContain(':');
    expect(a).toBe(runnerJobId('hypercore:deliver', { epoch: 7 }));
    expect(a).not.toBe(runnerJobId('hypercore:deliver', { epoch: 8 }));
    expect(a).not.toBe(runnerJobId('runner:tick', { epoch: 7 }));
    expect(a.startsWith('hypercore-deliver-')).toBe(true);
  });

  test('the run hand-off (hypercore:deliver) enqueues once, a retried step does not add a second job', async () => {
    await runnerDeps.enqueue('hypercore:deliver', { epoch: EPOCH });
    await runnerDeps.enqueue('hypercore:deliver', { epoch: EPOCH });
    const job = await getQueue('money').getJob(ids[0] as string);
    expect(job?.name).toBe('hypercore:deliver');
    expect(job?.data).toEqual({ epoch: EPOCH });
    const waiting = await getQueue('money').getJobs(['waiting', 'delayed', 'prioritized']);
    expect(waiting.filter((j) => j.name === 'hypercore:deliver' && j.data?.epoch === EPOCH)).toHaveLength(1);
  });

  test('runner:tick (runner.finalRun) enqueues under the worker job name', async () => {
    await runnerDeps.enqueue('runner:tick', { epoch: EPOCH });
    const job = await getQueue('money').getJob(ids[1] as string);
    expect(job?.name).toBe('runner:tick');
  });
});
