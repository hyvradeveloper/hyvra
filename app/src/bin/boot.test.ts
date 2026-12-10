import { expect, test } from 'bun:test';

// Issue fee wiring: the API and the worker run the cardholder email pool check at start. Live izipay with no active
// cardholder email has nothing to issue cards under, so both refuse to start (exit 1) instead of serving card.create.
async function startExit(
  entry: string,
  extra: Record<string, string>,
): Promise<{ code: number; out: string }> {
  const proc = Bun.spawn([process.execPath, entry], {
    cwd: `${import.meta.dir}/../..`,
    env: {
      ...process.env,
      NODE_ENV: 'development',
      IZIPAY_MODE: 'live',
      IZIPAY_CARDHOLDER_EMAILS: '',
      IZIPAY_CARDHOLDER_EMAIL: '',
      LOG_LEVEL: 'error',
      ...extra,
    },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const timer = setTimeout(() => proc.kill(), 20_000);
  const code = await proc.exited;
  clearTimeout(timer);
  const out = (await new Response(proc.stdout).text()) + (await new Response(proc.stderr).text());
  return { code, out };
}

test('issue fee wiring: the API refuses to start in live mode with an empty cardholder email pool', async () => {
  const r = await startExit('src/bin/server.ts', { ROLE: 'api', PORT: '9046' });
  expect(r.out).toContain('no active cardholder email');
  expect(r.code).toBe(1);
}, 30_000);

test('issue fee wiring: the worker refuses to start in live mode with an empty cardholder email pool', async () => {
  const r = await startExit('src/bin/worker.ts', { ROLE: 'worker', WORKER_JOBS: 'cards' });
  expect(r.out).toContain('no active cardholder email');
  expect(r.code).toBe(1);
}, 30_000);
