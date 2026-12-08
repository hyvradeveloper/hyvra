/**
 * R9: the post-deploy check against a real anvil deployment made by the owner wrapper (both phases plus the wiring
 * executed by the admin account), then against records and builds that are wrong in one place each.
 * Needs anvil and forge (~/.foundry/bin); CI installs Foundry for the app job. Port 8565 (contracts lane offset 20).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type Artifact,
  type Chain,
  type DeploymentRecord,
  loadArtifacts,
  rpcChain,
  safeProblems,
  verifyDeployment,
  ZERO,
} from './verify-deploy';

const REPO = new URL('../../', import.meta.url).pathname;
const CONTRACTS = join(REPO, 'contracts');
const FOUNDRY = join(homedir(), '.foundry', 'bin');
const PORT = Number(process.env.VERIFY_DEPLOY_ANVIL_PORT ?? 8565);
const RPC = `http://127.0.0.1:${PORT}`;
const RECORD = join(REPO, 'app', 'deployments', '31337.json'); // gitignored local record
const ANVIL0 = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const ADMIN = '0x23618e81E3f5cdF7f54C3d65f7FBc0aBf5B21E8f'; // roles-31337.env ADMIN (anvil account 8)

let anvil: ReturnType<typeof Bun.spawn> | undefined;

function run(cmd: string[], env: Record<string, string> = {}): string {
  const r = Bun.spawnSync(cmd, { cwd: CONTRACTS, env: { ...process.env, ...env } });
  const out = `${r.stdout.toString()}${r.stderr.toString()}`;
  if (r.exitCode !== 0) throw new Error(`${cmd.join(' ')} failed:\n${out}`);
  return out;
}

const cast = (...args: string[]) => run([join(FOUNDRY, 'cast'), ...args]).trim();
const wrapper = (phase: string, env: Record<string, string> = {}) =>
  run(
    [
      '/bin/bash',
      'script/owner/deploy.sh',
      '--phase',
      phase,
      '--chain',
      '31337',
      '--rpc',
      RPC,
      '--anvil-key-for-tests',
    ],
    {
      REPLACE_RECORD: '1',
      // anvil accounts stand in for the GUARDIAN and ADMIN Safes (ind2-L2 check skipped, never on mainnet)
      ALLOW_EOA_ROLES: '1',
      ...env,
    },
  );

let record: DeploymentRecord;
let artifacts: Record<string, Artifact>;

beforeAll(async () => {
  anvil = Bun.spawn([join(FOUNDRY, 'anvil'), '--port', String(PORT), '--silent'], {
    stdout: 'ignore',
    stderr: 'ignore',
  });
  for (let i = 0; i < 50; i++) {
    const r = Bun.spawnSync([join(FOUNDRY, 'cast'), 'chain-id', '--rpc-url', RPC]);
    if (r.exitCode === 0) break;
    await Bun.sleep(100);
  }
  wrapper('1');
  const created = run([
    join(FOUNDRY, 'forge'),
    'create',
    'src/mocks/MockERC20.sol:MockERC20',
    '--rpc-url',
    RPC,
    '--unlocked',
    '--from',
    ANVIL0,
    '--broadcast',
    '--constructor-args',
    'Hyvra',
    'HYVR',
    '9',
  ]);
  const hyvr = /Deployed to: (0x[0-9a-fA-F]{40})/.exec(created)?.[1];
  if (!hyvr) throw new Error(`no mock HYVR address in:\n${created}`);
  cast(
    'send',
    hyvr,
    'mint(address,uint256)',
    ANVIL0,
    '1000000000000000000',
    '--unlocked',
    '--from',
    ANVIL0,
    '--rpc-url',
    RPC,
  );
  wrapper('2', { HYVR_TOKEN: hyvr, HYVR_NAME: 'Hyvra', HYVR_SYMBOL: 'HYVR', HYVR_DECIMALS: '9' });
  const out = join(mkdtempSync(join(tmpdir(), 'hyvra-batch-')), 'batch.json');
  run(['/bin/bash', 'script/owner/make-wiring-batch.sh', '--chain', '31337', '--out', out]);
  const batch = JSON.parse(readFileSync(out, 'utf8')) as {
    transactions: {
      to: string;
      contractMethod: { name: string };
      contractInputsValues: Record<string, string>;
    }[];
  };
  expect(batch.transactions.map((t) => t.contractMethod.name)).toEqual(['setStakingTarget', 'setBurnTarget']);
  for (const t of batch.transactions) {
    const value = Object.values(t.contractInputsValues)[0] as string;
    cast(
      'send',
      t.to,
      `${t.contractMethod.name}(address)`,
      value,
      '--unlocked',
      '--from',
      ADMIN,
      '--rpc-url',
      RPC,
    );
  }
  record = JSON.parse(readFileSync(RECORD, 'utf8')) as DeploymentRecord;
  artifacts = loadArtifacts(join(CONTRACTS, 'out'), record);
}, 300_000);

afterAll(() => {
  anvil?.kill();
});

const EOA = { allowEoaRoles: true };
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

describe('verify-deploy', () => {
  test('passes on the anvil deployment', async () => {
    expect(record.phase2).not.toBeNull();
    expect(await verifyDeployment(record, artifacts, rpcChain(RPC), EOA)).toEqual([]);
  });

  test('fails when a role differs', async () => {
    const r = clone(record);
    r.phase1.args.filler = ADMIN;
    const problems = await verifyDeployment(r, artifacts, rpcChain(RPC), EOA);
    expect(problems.some((p) => p.startsWith('reloadEscrow.filler (role)'))).toBe(true);
    const k = clone(record);
    if (k.phase2) k.phase2.args.keeper = ADMIN;
    expect(
      (await verifyDeployment(k, artifacts, rpcChain(RPC), EOA)).some((p) =>
        p.startsWith('hyvrBurner.keeper'),
      ),
    ).toBe(true);
  });

  test('fails when bytecode differs', async () => {
    const a = clone(artifacts);
    const fs = a.FeeSplitter as Artifact;
    const code = fs.deployedBytecode.object;
    // Flip the last byte (metadata is off, so it is code, never an immutable slot).
    const last = code.slice(-2) === 'ff' ? '00' : 'ff';
    fs.deployedBytecode.object = `${code.slice(0, -2)}${last}`;
    const problems = await verifyDeployment(record, a, rpcChain(RPC), EOA);
    expect(problems.some((p) => p.startsWith('FeeSplitter: bytecode at'))).toBe(true);
    const moved = clone(record);
    moved.phase1.addresses.numberRegistry = moved.phase1.addresses.autoReloadPolicy as string;
    expect(
      (await verifyDeployment(moved, artifacts, rpcChain(RPC), EOA)).some((p) =>
        p.startsWith('NumberRegistry: bytecode'),
      ),
    ).toBe(true);
  });

  test('fails when a set-once target differs', async () => {
    const r = clone(record);
    r.wiring.burnTarget = ZERO;
    const problems = await verifyDeployment(r, artifacts, rpcChain(RPC), EOA);
    expect(problems).toEqual([
      `perksBucket.burnTarget (wiring) is ${record.wiring.burnTarget}, record says ${ZERO}`,
    ]);
  });

  test('fails on the wrong chain id', async () => {
    const r = clone(record);
    r.chainId = 99901;
    expect(await verifyDeployment(r, artifacts, rpcChain(RPC), EOA)).toContain(
      'chain id is 31337, record says 99901',
    );
  });
});

// ------------------------------------------------------------------ ind2-L2: GUARDIAN and ADMIN are Safes

const GUARD = '0x00000000000000000000000000000000000005a1';
const ADM = '0x00000000000000000000000000000000000005a2';
const O = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
type FakeSafe = { threshold: bigint; owners: string[] } | 'eoa' | 'reverts';

/** The anvil record's roles, with GUARDIAN and ADMIN pointed at fake Safes answered by a mocked chain. */
function safeCase(guardian: FakeSafe, admin: FakeSafe = { threshold: 2n, owners: [O(1), O(2), O(3)] }) {
  const r = clone(record);
  r.phase1.args.guardian = GUARD;
  r.phase1.args.admin = ADM;
  const safes: Record<string, FakeSafe> = { [GUARD]: guardian, [ADM]: admin };
  const chain: Chain = {
    chainId: async () => r.chainId,
    code: async (a) => (safes[a.toLowerCase()] === 'eoa' ? '0x' : '0x6080'),
    read: async (a, sig) => {
      const s = safes[a.toLowerCase()];
      if (!s || s === 'eoa' || s === 'reverts') throw new Error('execution reverted');
      return sig.includes('getThreshold') ? s.threshold : s.owners;
    },
  };
  return { r, chain };
}

describe('verify-deploy Safe roles (ind2-L2)', () => {
  test('the anvil deployment with EOA roles FAILs without the flag', async () => {
    const problems = await verifyDeployment(record, artifacts, rpcChain(RPC));
    expect(problems.filter((p) => p.startsWith('FAIL '))).toEqual([
      `FAIL GUARDIAN ${record.phase1.args.guardian} has no code (an EOA, not a Safe)`,
      `FAIL ADMIN ${record.phase1.args.admin} has no code (an EOA, not a Safe)`,
    ]);
    const cli = Bun.spawnSync(
      ['/opt/homebrew/bin/bun', 'run', 'scripts/verify-deploy.ts', '--rpc', RPC, '--manifest', RECORD],
      { cwd: join(REPO, 'app') },
    );
    expect(cli.exitCode).toBe(1);
    expect(cli.stderr.toString()).toContain('FAIL GUARDIAN');
  });

  test('--allow-eoa-roles is refused on a mainnet chain id', async () => {
    const r = clone(record);
    r.chainId = 99901;
    expect(await safeProblems(r, rpcChain(RPC), EOA)).toEqual([
      '--allow-eoa-roles is refused on mainnet chain 99901',
    ]);
  });

  test('a 2-of-3 Safe with cold owners passes', async () => {
    const { r, chain } = safeCase({ threshold: 2n, owners: [O(4), O(5), O(6)] });
    expect(await safeProblems(r, chain, { deployer: ANVIL0 })).toEqual([]);
  });

  test('a 1-of-1 Safe, a repeated owner, a hot or deployer owner and a non-Safe contract FAIL', async () => {
    const run1 = async (g: FakeSafe, deployer?: string) => {
      const { r, chain } = safeCase(g);
      return safeProblems(r, chain, { deployer });
    };
    expect(await run1({ threshold: 1n, owners: [O(4)] })).toEqual([
      `GUARDIAN ${GUARD} threshold is 1, below 2`,
    ]);
    expect(await run1({ threshold: 2n, owners: [O(4), O(4)] })).toEqual([
      `GUARDIAN ${GUARD} has a repeated owner`,
    ]);
    expect(await run1({ threshold: 3n, owners: [O(4), O(5)] })).toEqual([
      `GUARDIAN ${GUARD} has fewer owners than its threshold`,
    ]);
    const runner = String(record.phase1.args.runner).toLowerCase();
    expect(await run1({ threshold: 2n, owners: [O(4), runner] })).toEqual([
      `GUARDIAN ${GUARD} has a hot role ${runner} as an owner`,
    ]);
    expect(await run1({ threshold: 2n, owners: [O(4), ANVIL0.toLowerCase()] }, ANVIL0)).toEqual([
      `GUARDIAN ${GUARD} has the deployer as an owner`,
    ]);
    expect(await run1('reverts')).toEqual([
      `GUARDIAN ${GUARD} is not a Safe (getThreshold/getOwners failed)`,
    ]);
    expect(await run1('eoa')).toEqual([`GUARDIAN ${GUARD} has no code (an EOA, not a Safe)`]);
    const hot = clone(record);
    hot.phase1.args.admin = hot.phase1.args.filler as string;
    expect(await safeProblems(hot, safeCase('eoa').chain)).toContain(
      `ADMIN ${hot.phase1.args.admin} is a hot role`,
    );
  });

  test('r2-L2: the burn keeper (phase2.args.keeper) is a hot role too', async () => {
    const keeper = O(9);
    const { r, chain } = safeCase({ threshold: 2n, owners: [O(4), keeper] });
    expect(await safeProblems(r, chain)).toEqual([]); // keeper not an owner yet
    const p2 = (r.phase2 ?? { addresses: {}, args: {} }) as NonNullable<typeof r.phase2>;
    p2.args.keeper = keeper;
    r.phase2 = p2;
    expect(await safeProblems(r, chain)).toEqual([`GUARDIAN ${GUARD} has a hot role ${keeper} as an owner`]);
    r.phase1.args.admin = keeper;
    expect(await safeProblems(r, chain)).toContain(`ADMIN ${keeper} is a hot role`);
  });
});
