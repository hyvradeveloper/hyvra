import { expect, test } from 'bun:test';

// F14: a worker whose startup fails must exit non-zero, so systemd restarts it and deploy.sh sees it fail.
test('F14: a startup failure (route on, no rewards keystore) exits 1, not 0', async () => {
  const proc = Bun.spawn([process.execPath, 'src/bin/worker.ts'], {
    cwd: `${import.meta.dir}/../..`,
    env: {
      ...process.env,
      ROLE: 'worker',
      WORKER_JOBS: 'hyper',
      HL_ROUTE_ENABLED: 'true',
      HL_REWARDS_KEYSTORE: '',
      HL_REWARDS_KEYSTORE_PASSWORD: '',
      LOG_LEVEL: 'fatal',
    },
    stdout: 'ignore',
    stderr: 'ignore',
  });
  const timer = setTimeout(() => proc.kill(), 20_000);
  const code = await proc.exited;
  clearTimeout(timer);
  expect(code).toBe(1);
}, 30_000);
