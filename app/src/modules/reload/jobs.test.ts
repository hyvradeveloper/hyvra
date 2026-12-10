import { expect, test } from 'bun:test';
import type { Job } from 'bullmq';
import { logger } from '../../lib/logger';
import { selectJobs } from '../../lib/modules';
import type { QueueName, WorkerCtx } from '../../lib/queue';

test('money queue registered first and separate', async () => {
  const order = selectJobs([]).map((j) => j.name);
  expect(order.indexOf('money')).toBeLessThan(order.indexOf('cards'));
  expect(selectJobs(['cards', 'money']).map((j) => j.name)).toEqual(['cards', 'money']);

  const registered: { queue: QueueName; name: string }[] = [];
  const scheduled: { queue: QueueName; name: string; every: number }[] = [];
  const ctx: WorkerCtx = {
    logger: logger.child({}, { level: 'silent' }),
    process: (queue, name, _h: (job: Job) => Promise<unknown>) => void registered.push({ queue, name }),
    schedule: async (queue, name, every) => void scheduled.push({ queue, name, every }),
  };
  for (const job of selectJobs(['money', 'cards'])) await job.register(ctx);
  const byName = Object.fromEntries(registered.map((r) => [r.name, r.queue]));
  expect(byName['reload:refund']).toBe('money');
  expect(byName['reload:fill']).toBe('money');
  expect(byName['cards:sync']).toBe('cards');
  expect(byName['cards:bind']).toBe('cards');
  // issue fee: without cards:pay in the worker no direct card payment is ever followed to done, expired or review
  expect(byName['cards:pay']).toBe('cards');
  // refunds before fills, money before cards (the worker creates queues in registration order)
  expect(registered.map((r) => r.name)).toEqual([
    'reload:refund',
    'reload:fill',
    'cards:sync',
    'cards:bind',
    'cards:pay',
  ]);
  const every = Object.fromEntries(scheduled.map((s) => [s.name, s.every]));
  expect(every['reload:refund']).toBeLessThanOrEqual(60_000);
  expect(every['reload:fill']).toBe(2_000);
  expect(every['cards:sync']).toBe(60_000);
  expect(every['cards:pay']).toBe(10_000);
});

test('issue fee: the default worker (empty WORKER_JOBS) registers and schedules cards:pay', async () => {
  const registered: string[] = [];
  const scheduled: string[] = [];
  const ctx: WorkerCtx = {
    logger: logger.child({}, { level: 'silent' }),
    process: (_queue, name) => void registered.push(name),
    schedule: async (_queue, name) => void scheduled.push(name),
  };
  const cards = selectJobs([]).find((j) => j.name === 'cards');
  expect(cards).toBeDefined();
  await cards?.register(ctx);
  expect(registered).toContain('cards:pay');
  expect(scheduled).toContain('cards:pay');
});
