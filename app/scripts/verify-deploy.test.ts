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
  type DeploymentRecord,
  loadArtifacts,
  rpcChain,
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
  wrapper('2', { HYVR_TOKEN: hyvr });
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

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

describe('verify-deploy', () => {
  test('passes on the anvil deployment', async () => {
    expect(record.phase2).not.toBeNull();
    expect(await verifyDeployment(record, artifacts, rpcChain(RPC))).toEqual([]);
  });

  test('fails when a role differs', async () => {
    const r = clone(record);
    r.phase1.args.filler = ADMIN;
    const problems = await verifyDeployment(r, artifacts, rpcChain(RPC));
    expect(problems.some((p) => p.startsWith('reloadEscrow.filler (role)'))).toBe(true);
    const k = clone(record);
    if (k.phase2) k.phase2.args.keeper = ADMIN;
    expect(
      (await verifyDeployment(k, artifacts, rpcChain(RPC))).some((p) => p.startsWith('hyvrBurner.keeper')),
    ).toBe(true);
  });

  test('fails when bytecode differs', async () => {
    const a = clone(artifacts);
    const fs = a.FeeSplitter as Artifact;
    const code = fs.deployedBytecode.object;
    // Flip the last byte (metadata is off, so it is code, never an immutable slot).
    const last = code.slice(-2) === 'ff' ? '00' : 'ff';
    fs.deployedBytecode.object = `${code.slice(0, -2)}${last}`;
    const problems = await verifyDeployment(record, a, rpcChain(RPC));
    expect(problems.some((p) => p.startsWith('FeeSplitter: bytecode at'))).toBe(true);
    const moved = clone(record);
    moved.phase1.addresses.numberRegistry = moved.phase1.addresses.autoReloadPolicy as string;
    expect(
      (await verifyDeployment(moved, artifacts, rpcChain(RPC))).some((p) =>
        p.startsWith('NumberRegistry: bytecode'),
      ),
    ).toBe(true);
  });

  test('fails when a set-once target differs', async () => {
    const r = clone(record);
    r.wiring.burnTarget = ZERO;
    const problems = await verifyDeployment(r, artifacts, rpcChain(RPC));
    expect(problems).toEqual([
      `perksBucket.burnTarget (wiring) is ${record.wiring.burnTarget}, record says ${ZERO}`,
    ]);
  });

  test('fails on the wrong chain id', async () => {
    const r = clone(record);
    r.chainId = 99901;
    expect(await verifyDeployment(r, artifacts, rpcChain(RPC))).toContain(
      'chain id is 31337, record says 99901',
    );
  });
});
