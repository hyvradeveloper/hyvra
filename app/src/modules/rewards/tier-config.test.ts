import { describe, expect, test } from 'bun:test';
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { check, readTiers, write } from '../../../scripts/gen-tier-copies';
import { hyvrStakingAbi } from '../../shared/abi';
import { rewardSettings } from './tiers';

const ROOT = resolve(import.meta.dir, '..', '..', '..', '..');

describe('one shared tier config (crypto-token-utility #2)', () => {
  test('every copy equals contracts/config/tiers.json', () => {
    expect(check(ROOT)).toEqual([]);
  });

  test('the running reward settings are the shared numbers (no env override in tests)', () => {
    const t = readTiers(ROOT);
    expect(rewardSettings.tierMultiplierBps).toEqual(t.rewardMultiplierBps);
    expect(rewardSettings.mixSlots).toEqual(t.mixSlots);
  });

  test('the gate is read-only: tierOf, thresholds and stakeOf are views', () => {
    for (const name of ['tierOf', 'thresholds', 'stakeOf']) {
      const f = hyvrStakingAbi.find((x) => x.type === 'function' && x.name === name) as {
        stateMutability: string;
      };
      expect(f?.stateMutability).toBe('view');
    }
  });

  test('a drifted copy is caught and rewritten', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tiers-'));
    cpSync(join(ROOT, 'contracts', 'config'), join(dir, 'contracts', 'config'), { recursive: true });
    cpSync(join(ROOT, 'contracts', 'test', 'fork'), join(dir, 'contracts', 'test', 'fork'), {
      recursive: true,
    });
    cpSync(join(ROOT, 'app', 'src', 'config.ts'), join(dir, 'app', 'src', 'config.ts'));
    const p = join(dir, 'contracts', 'config', '99901.json');
    writeFileSync(
      p,
      readFileSync(p, 'utf8').replace(/"tiersBpsOfSupply":\s*\[[^\]]*\]/, '"tiersBpsOfSupply": [1, 10, 40]'),
    );
    const c = join(dir, 'app', 'src', 'config.ts');
    writeFileSync(
      c,
      readFileSync(c, 'utf8').replace("'10000,12500,15000,20000'", "'10000,12500,15000,30000'"),
    );
    expect(
      check(dir)
        .map((d) => d.label)
        .sort(),
    ).toEqual(['REWARD_TIER_MULTIPLIER_BPS default', 'staking.tiersBpsOfSupply']);
    write(dir);
    expect(check(dir)).toEqual([]);
  });
});
