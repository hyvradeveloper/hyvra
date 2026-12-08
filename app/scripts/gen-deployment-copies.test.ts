import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generate, renderReadme, TS_PATH } from './gen-deployment-copies';

const REPO = new URL('../../', import.meta.url).pathname;
const A = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;

const record = {
  chainId: 99901,
  deployBlock: 19742618,
  commit: 'abc1234',
  phase1: {
    addresses: { perksBucket: A(1), rewardDistributor: A(2), reloadEscrow: A(5) },
    args: { usdc: A(100) },
  },
  phase2: { addresses: { hyvrStaking: A(9), hyvrBurner: A(10) }, args: { hyvr: A(200) } },
  wiring: { stakingTarget: A(9), burnTarget: A(10) },
};

function tempRepo(): string {
  const root = mkdtempSync(join(tmpdir(), 'hyvra-copies-'));
  mkdirSync(join(root, 'app', 'deployments'), { recursive: true });
  mkdirSync(join(root, 'app', 'src', 'shared', 'contracts'), { recursive: true });
  writeFileSync(join(root, 'app', 'deployments', '99901.json'), JSON.stringify(record, null, 2));
  // Local records are never copied.
  writeFileSync(
    join(root, 'app', 'deployments', '99901-fork.json'),
    JSON.stringify({ ...record, commit: 'fork' }),
  );
  writeFileSync(
    join(root, 'app', 'deployments', '31337.json'),
    JSON.stringify({ ...record, chainId: 31337 }),
  );
  writeFileSync(
    join(root, 'README.md'),
    '# Hyvra\n\n## Deployment\n\nNot deployed yet.\n\n## License\n\nMIT\n',
  );
  return root;
}

const pythonCheck = (root: string) =>
  Bun.spawnSync(['python3', join(REPO, '.github', 'scripts', 'readme-deployments.py'), '--check'], {
    env: { ...process.env, HYVRA_ROOT: root },
  });

describe('gen-deployment-copies', () => {
  test('copies match the record', () => {
    const root = tempRepo();
    expect(generate(root, false).sort()).toEqual(['README.md', TS_PATH].sort());
    expect(generate(root, true)).toEqual([]);

    const ts = readFileSync(join(root, TS_PATH), 'utf8');
    for (const a of [A(1), A(2), A(5), A(9), A(10)]) expect(ts).toContain(`'${a}'`);
    expect(ts).toContain('deployBlock: 19742618');
    expect(ts).not.toContain("'fork'");

    const readme = readFileSync(join(root, 'README.md'), 'utf8');
    expect(readme).toContain(
      '**Elysium mainnet (`99901`)**, deployed at block 19,742,618 from commit `abc1234`',
    );
    expect(readme).toContain(`| \`hyvrBurner\` | \`${A(10)}\` |`);
    expect(readme).toContain('## License\n\nMIT\n');
    expect(readme).not.toContain('31337');

    // The CI check (Python) agrees with this generator byte for byte.
    const py = pythonCheck(root);
    expect(py.exitCode).toBe(0);
  });

  test('check fails on a hand edit', () => {
    const root = tempRepo();
    generate(root, false);
    const tsPath = join(root, TS_PATH);
    writeFileSync(tsPath, readFileSync(tsPath, 'utf8').replace(A(5), A(6)));
    expect(generate(root, true)).toEqual([TS_PATH]);
    generate(root, false);
    const readmePath = join(root, 'README.md');
    writeFileSync(readmePath, readFileSync(readmePath, 'utf8').replace(A(9), A(8)));
    expect(generate(root, true)).toEqual(['README.md']);
    expect(pythonCheck(root).exitCode).toBe(1);
  });

  test('the committed copies match the committed records', () => {
    expect(generate(REPO, true)).toEqual([]);
  });

  test('no record reads "Not deployed yet."', () => {
    expect(renderReadme([])).toBe('Not deployed yet.\n');
  });
});
