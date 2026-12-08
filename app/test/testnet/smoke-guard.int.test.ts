/**
 * Todo 22 R8: smoke.ts asserts `cast chain-id` == 99801 before every send. On a 31337 anvil it stops before asking
 * for a password and sends nothing.
 *   bun test test/testnet/smoke-guard.int.test.ts   (from app/; local anvil only)
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { BACKEND, cast, PORT_BASE, startAnvil, tempHome } from './helpers';

const t = tempHome();
let local: Awaited<ReturnType<typeof startAnvil>>;
beforeAll(async () => {
  local = await startAnvil(PORT_BASE + 3, ['--chain-id', '31337']);
});
afterAll(() => {
  local?.stop();
  t.done();
});

test('R8 smoke.ts refuses chain 31337 before any send', () => {
  const before = cast(['block-number', '--rpc-url', local.rpc]);
  const r = spawnSync(process.execPath, ['run', join(BACKEND, 'scripts/testnet/smoke.ts')], {
    cwd: BACKEND,
    env: { PATH: '/usr/bin:/bin', HOME: t.home, HYVRA_TESTNET_RPC: local.rpc },
    input: 'not-used\n',
    encoding: 'utf8',
    timeout: 60_000,
  });
  const out = `${r.stdout}\n${r.stderr}`;
  expect(r.status).not.toBe(0);
  expect(out).toContain('refused: RPC chain id is 31337, expected 99801');
  expect(out).not.toContain('Password');
  expect(cast(['block-number', '--rpc-url', local.rpc])).toBe(before);
});
