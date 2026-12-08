/**
 * Todo 22 R1: scripts/testnet/deploy.sh refuses any chain id but 99801 and refuses when not armed, before anything is
 * signed or sent. R5: no testnet script carries an anvil default key or a --private-key flag.
 *   bun test test/testnet/deploy-guard.int.test.ts   (from app/; local anvils only)
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { cast, PORT_BASE, run, startAnvil, TESTNET, tempHome } from './helpers';

const t = tempHome();
let local: Awaited<ReturnType<typeof startAnvil>>;
let tn: Awaited<ReturnType<typeof startAnvil>>;
beforeAll(async () => {
  local = await startAnvil(PORT_BASE + 1, ['--chain-id', '31337']);
  tn = await startAnvil(PORT_BASE + 2, ['--chain-id', '99801']);
});
afterAll(() => {
  local?.stop();
  tn?.stop();
  t.done();
});

describe('R1 deploy.sh guards', () => {
  test('refuses chain 31337 (armed or not) and sends nothing', () => {
    const before = cast(['block-number', '--rpc-url', local.rpc]);
    const r = run('deploy.sh', [], { HOME: t.home, HYVRA_TESTNET_RPC: local.rpc, HYVRA_ARMED_TESTNET: '1' });
    expect(r.code).not.toBe(0);
    expect(r.out).toContain('refused: RPC chain id is 31337, expected 99801');
    expect(cast(['block-number', '--rpc-url', local.rpc])).toBe(before);
  });

  test('refuses an unarmed 99801 node (no env flag, no flag file) and sends nothing', () => {
    const before = cast(['block-number', '--rpc-url', tn.rpc]);
    let r = run('deploy.sh', [], { HOME: t.home, HYVRA_TESTNET_RPC: tn.rpc });
    expect(r.code).not.toBe(0);
    expect(r.out).toContain(
      'refused: not armed: missing env HYVRA_ARMED_TESTNET=1 and file ~/.hyvra/armed-99801',
    );
    r = run('deploy.sh', [], { HOME: t.home, HYVRA_TESTNET_RPC: tn.rpc, HYVRA_ARMED_TESTNET: '1' });
    expect(r.code).not.toBe(0);
    expect(r.out).toContain('refused: not armed: missing file ~/.hyvra/armed-99801');
    expect(r.out).not.toContain('[3]');
    expect(cast(['block-number', '--rpc-url', tn.rpc])).toBe(before);
  });

  test('armed.sh needs both the env flag and the file', () => {
    expect(run('armed.sh', [], { HOME: t.home, HYVRA_ARMED_TESTNET: '1' }).code).toBe(1);
  });
});

describe('R5 no anvil default key, no --private-key in scripts/testnet', () => {
  test('grep', () => {
    const anvilKey0 = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80'; // test-key: anvil default account 0, public
    for (const f of readdirSync(TESTNET)) {
      const s = readFileSync(join(TESTNET, f), 'utf8');
      expect(s.includes('--private-key')).toBe(false);
      expect(s.toLowerCase().includes(anvilKey0.slice(2))).toBe(false);
    }
  });
});
