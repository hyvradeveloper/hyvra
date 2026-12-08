/**
 * Post-deploy check: does the chain hold what this commit builds, configured the way the deployment record says?
 * Compares runtime bytecode against `contracts/out` with immutables masked, reads every immutable getter against the
 * record's args, every role (filler, runner, guardian, publisher, keeper, admin), the PerksBucket set-once targets
 * against `wiring`, and the chain id. GUARDIAN and ADMIN must be Safes: code, `getThreshold() >= 2`, distinct owners,
 * neither the role nor an owner a hot role or the deployer (audit ind2-L2); a failure prints FAIL. Read-only: it never
 * signs anything. Exits non-zero on any mismatch or FAIL.
 *
 *   (cd ../contracts && forge build) && bun run scripts/verify-deploy.ts --rpc <url> [--manifest deployments/<id>.json]
 *       [--deployer 0x...] [--allow-eoa-roles]   (the last one: anvil and the testnet only, refused on mainnet ids)
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createPublicClient, getAddress, http, parseAbi } from 'viem';

export type Artifact = {
  deployedBytecode: {
    object: string;
    immutableReferences?: Record<string, { start: number; length: number }[]>;
  };
};
type Section = { addresses: Record<string, string>; args: Record<string, string | number | boolean> };
export type DeploymentRecord = {
  chainId: number;
  deployBlock: number;
  commit: string;
  phase1: Section;
  phase2: Section | null;
  wiring: { stakingTarget: string; burnTarget: string };
};
export type Chain = {
  chainId: () => Promise<number>;
  code: (address: string) => Promise<string | undefined>;
  read: (address: string, signature: string, args?: readonly unknown[]) => Promise<unknown>;
};

/** Record key to contract name in contracts/out. */
export const PHASE1 = {
  perksBucket: 'PerksBucket',
  rewardDistributor: 'RewardDistributor',
  rewardVault: 'RewardVault',
  feeSplitter: 'FeeSplitter',
  reloadEscrow: 'ReloadEscrow',
  hyperAddressRegistry: 'HyperAddressRegistry',
  numberRegistry: 'NumberRegistry',
  autoReloadPolicy: 'AutoReloadPolicy',
} as const;
export const PHASE2 = { hyvrStaking: 'HYVRStaking', hyvrBurner: 'HyvrBurner' } as const;

export const ZERO = '0x0000000000000000000000000000000000000000';

/** Blanks the immutable ranges, which legitimately differ from the build output. */
export function maskImmutables(code: string, artifact: Artifact): string {
  const chars = code.replace(/^0x/, '').toLowerCase().split('');
  for (const refs of Object.values(artifact.deployedBytecode.immutableReferences ?? {})) {
    for (const { start, length } of refs) chars.fill('0', start * 2, (start + length) * 2);
  }
  return chars.join('');
}

const sameValue = (want: unknown, got: unknown) =>
  typeof want === 'string' && want.startsWith('0x')
    ? String(got).toLowerCase() === want.toLowerCase()
    : String(want) === String(got);

type Check = [
  address: string | undefined,
  label: string,
  signature: string,
  want: unknown,
  args?: readonly unknown[],
];

/** Every getter the record fixes: immutables, roles and set-once targets. */
export function checksFor(r: DeploymentRecord): Check[] {
  const a = r.phase1.addresses;
  const g = r.phase1.args;
  const sig = (name: string, out: string) => `function ${name} view returns (${out})`;
  const c: Check[] = [
    [a.perksBucket, 'perksBucket.usdc', sig('usdc()', 'address'), g.usdc],
    [a.perksBucket, 'perksBucket.splitter', sig('splitter()', 'address'), a.feeSplitter],
    [a.perksBucket, 'perksBucket.admin (role)', sig('admin()', 'address'), g.admin],
    [
      a.perksBucket,
      'perksBucket.stakingTarget (wiring)',
      sig('stakingTarget()', 'address'),
      r.wiring.stakingTarget,
    ],
    [a.perksBucket, 'perksBucket.burnTarget (wiring)', sig('burnTarget()', 'address'), r.wiring.burnTarget],
    [a.rewardDistributor, 'rewardDistributor.publisher (role)', sig('publisher()', 'address'), g.publisher],
    [a.rewardDistributor, 'rewardDistributor.guardian (role)', sig('guardian()', 'address'), g.guardian],
    [a.rewardDistributor, 'rewardDistributor.vault', sig('vault()', 'address'), a.rewardVault],
    [a.rewardDistributor, 'rewardDistributor.vetoWindow', sig('vetoWindow()', 'uint64'), g.vetoWindow],
    [a.rewardDistributor, 'rewardDistributor.claimWindow', sig('claimWindow()', 'uint64'), g.claimWindow],
    [a.rewardDistributor, 'rewardDistributor.assetCount', sig('assetCount()', 'uint256'), 3],
    [a.rewardDistributor, 'rewardDistributor.assetAt[0]', sig('assetAt(uint256)', 'address'), g.usdc, [0n]],
    [a.rewardDistributor, 'rewardDistributor.assetAt[1]', sig('assetAt(uint256)', 'address'), ZERO, [1n]],
    [a.rewardDistributor, 'rewardDistributor.assetAt[2]', sig('assetAt(uint256)', 'address'), g.khype, [2n]],
    [
      a.rewardDistributor,
      'rewardDistributor.cap[usdc]',
      sig('capPerEpoch(address)', 'uint256'),
      g.capUsdc,
      [g.usdc],
    ],
    [
      a.rewardDistributor,
      'rewardDistributor.cap[native]',
      sig('capPerEpoch(address)', 'uint256'),
      g.capNative,
      [ZERO],
    ],
    [
      a.rewardDistributor,
      'rewardDistributor.cap[khype]',
      sig('capPerEpoch(address)', 'uint256'),
      g.capKhype,
      [g.khype],
    ],
    [a.rewardVault, 'rewardVault.usdc', sig('usdc()', 'address'), g.usdc],
    [a.rewardVault, 'rewardVault.runner (role)', sig('runner()', 'address'), g.runner],
    [a.rewardVault, 'rewardVault.guardian (role)', sig('guardian()', 'address'), g.guardian],
    [a.rewardVault, 'rewardVault.distributor', sig('distributor()', 'address'), a.rewardDistributor],
    [a.rewardVault, 'rewardVault.swapExecutor (role)', sig('swapExecutor()', 'address'), g.swapExecutor],
    [a.rewardVault, 'rewardVault.reserveBridge (role)', sig('reserveBridge()', 'address'), g.reserveBridge],
    [a.rewardVault, 'rewardVault.maxDrawPerDay', sig('maxDrawPerDay()', 'uint256'), g.maxDrawPerDay],
    [a.rewardVault, 'rewardVault.maxBridgePerDay', sig('maxBridgePerDay()', 'uint256'), g.maxBridgePerDay],
    [a.feeSplitter, 'feeSplitter.usdc', sig('usdc()', 'address'), g.usdc],
    [a.feeSplitter, 'feeSplitter.rewardVault', sig('rewardVault()', 'address'), a.rewardVault],
    [a.feeSplitter, 'feeSplitter.treasury (role)', sig('treasury()', 'address'), g.treasury],
    [a.feeSplitter, 'feeSplitter.perksBucket', sig('perksBucket()', 'address'), a.perksBucket],
    [a.reloadEscrow, 'reloadEscrow.usdc', sig('usdc()', 'address'), g.usdc],
    [a.reloadEscrow, 'reloadEscrow.filler (role)', sig('filler()', 'address'), g.filler],
    [a.reloadEscrow, 'reloadEscrow.guardian (role)', sig('guardian()', 'address'), g.guardian],
    [a.reloadEscrow, 'reloadEscrow.settlement (role)', sig('settlement()', 'address'), g.settlement],
    [a.reloadEscrow, 'reloadEscrow.feeSplitter', sig('feeSplitter()', 'address'), a.feeSplitter],
    [a.reloadEscrow, 'reloadEscrow.feeBps', sig('feeBps()', 'uint16'), g.feeBps],
    [a.reloadEscrow, 'reloadEscrow.timeout', sig('timeout()', 'uint64'), g.timeout],
    [
      a.reloadEscrow,
      'reloadEscrow.limits',
      sig('limits()', '(uint128 a, uint128 b, uint128 c, uint128 d)'),
      [g.minReload, g.maxPerReload, g.maxPerAccountDay, g.maxGlobalDay].join(','),
    ],
    [
      a.hyperAddressRegistry,
      'hyperAddressRegistry.CHANGE_DELAY',
      sig('CHANGE_DELAY()', 'uint64'),
      g.changeDelay,
    ],
    [a.autoReloadPolicy, 'autoReloadPolicy.escrow', sig('escrow()', 'address'), a.reloadEscrow],
  ];
  if (r.phase2) {
    const b = r.phase2.addresses;
    const h = r.phase2.args;
    c.push(
      [b.hyvrStaking, 'hyvrStaking.token', sig('token()', 'address'), h.hyvr],
      [b.hyvrStaking, 'hyvrStaking.tokenDecimals', sig('tokenDecimals()', 'uint8'), h.hyvrDecimals],
      [b.hyvrStaking, 'hyvrStaking.usdc', sig('usdc()', 'address'), h.usdc],
      [b.hyvrStaking, 'hyvrStaking.rewardVault', sig('rewardVault()', 'address'), a.rewardVault],
      [b.hyvrStaking, 'hyvrStaking.unstakeDelay', sig('unstakeDelay()', 'uint64'), h.unstakeDelay],
      [
        b.hyvrStaking,
        'hyvrStaking.thresholds',
        sig('thresholds()', 'uint256 t1, uint256 t2, uint256 t3'),
        [h.t1, h.t2, h.t3].join(','),
      ],
      [b.hyvrBurner, 'hyvrBurner.hyvr', sig('hyvr()', 'address'), h.hyvr],
      [b.hyvrBurner, 'hyvrBurner.usdc', sig('usdc()', 'address'), h.usdc],
      [b.hyvrBurner, 'hyvrBurner.router', sig('router()', 'address'), h.router],
      [b.hyvrBurner, 'hyvrBurner.keeper (role)', sig('keeper()', 'address'), h.keeper],
      [b.hyvrBurner, 'hyvrBurner.maxPerCall', sig('maxPerCall()', 'uint256'), h.maxPerCall],
    );
  }
  return c;
}

/** Chain ids where GUARDIAN and ADMIN must be Safes whatever the flags say (Elysium, HyperEVM). */
export const MAINNET_CHAIN_IDS = [99901, 999];
export type VerifyOptions = { allowEoaRoles?: boolean; deployer?: string };
export const SAFE_ROLES = ['guardian', 'admin'] as const;
/** Hot keys that must never be a Safe owner (they sign from servers). */
export const HOT_ROLES = ['filler', 'runner', 'swapExecutor', 'reserveBridge', 'settlement'] as const;
/** Phase 2 hot keys, by their phase2.args key: the burn keeper (BURN_KEEPER, audit r2-L2, BACKLOG 48). */
export const HOT_ROLES_PHASE2 = ['keeper'] as const;

const lower = (v: unknown) => String(v).toLowerCase();

/** GUARDIAN and ADMIN are Safes with threshold >= 2 and distinct owners, none of them a hot role or the deployer. */
export async function safeProblems(
  record: DeploymentRecord,
  chain: Chain,
  opts: VerifyOptions = {},
): Promise<string[]> {
  if (opts.allowEoaRoles) {
    return MAINNET_CHAIN_IDS.includes(record.chainId)
      ? [`--allow-eoa-roles is refused on mainnet chain ${record.chainId}`]
      : [];
  }
  const g = record.phase1.args;
  const hot = new Set(HOT_ROLES.map((k) => lower(g[k])));
  const p2 = record.phase2?.args;
  if (p2) for (const k of HOT_ROLES_PHASE2) if (typeof p2[k] === 'string') hot.add(lower(p2[k]));
  const deployer = opts.deployer ? lower(opts.deployer) : null;
  const out: string[] = [];
  for (const role of SAFE_ROLES) {
    const name = role.toUpperCase();
    const safe = g[role];
    if (typeof safe !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(safe)) {
      out.push(`${name}: not in the record`);
      continue;
    }
    if (lower(safe) === ZERO) out.push(`${name} ${safe} is the zero address`);
    else if (deployer && lower(safe) === deployer) out.push(`${name} ${safe} is the deployer`);
    else if (hot.has(lower(safe))) out.push(`${name} ${safe} is a hot role`);
    else {
      const code = await chain.code(safe);
      if (!code || code === '0x') {
        out.push(`${name} ${safe} has no code (an EOA, not a Safe)`);
        continue;
      }
      let threshold: bigint;
      let owners: string[];
      try {
        threshold = BigInt(String(await chain.read(safe, 'function getThreshold() view returns (uint256)')));
        owners = ((await chain.read(safe, 'function getOwners() view returns (address[])')) as unknown[]).map(
          lower,
        );
      } catch {
        out.push(`${name} ${safe} is not a Safe (getThreshold/getOwners failed)`);
        continue;
      }
      if (threshold < 2n) out.push(`${name} ${safe} threshold is ${threshold}, below 2`);
      if (BigInt(owners.length) < threshold) out.push(`${name} ${safe} has fewer owners than its threshold`);
      if (new Set(owners).size !== owners.length) out.push(`${name} ${safe} has a repeated owner`);
      if (deployer && owners.includes(deployer)) out.push(`${name} ${safe} has the deployer as an owner`);
      for (const o of owners) if (hot.has(o)) out.push(`${name} ${safe} has a hot role ${o} as an owner`);
    }
  }
  return out;
}

const flatten = (v: unknown): string =>
  Array.isArray(v)
    ? v.map(flatten).join(',')
    : v !== null && typeof v === 'object'
      ? Object.values(v as Record<string, unknown>)
          .map(flatten)
          .join(',')
      : String(v);

/** The contracts the record names, with their build artifact names. */
export function contractsIn(r: DeploymentRecord): [key: string, name: string, address: string | undefined][] {
  const out: [string, string, string | undefined][] = Object.entries(PHASE1).map(([k, n]) => [
    k,
    n,
    r.phase1.addresses[k],
  ]);
  if (r.phase2) for (const [k, n] of Object.entries(PHASE2)) out.push([k, n, r.phase2.addresses[k]]);
  return out;
}

/** Returns what is wrong; empty means the deployment matches the record and this build. */
export async function verifyDeployment(
  record: DeploymentRecord,
  artifacts: Record<string, Artifact>,
  chain: Chain,
  opts: VerifyOptions = {},
): Promise<string[]> {
  const problems: string[] = [];
  const live = await chain.chainId();
  if (live !== record.chainId) problems.push(`chain id is ${live}, record says ${record.chainId}`);

  for (const [key, name, address] of contractsIn(record)) {
    const artifact = artifacts[name];
    if (!address || !artifact) {
      problems.push(`${name}: ${key} missing from the record or the build`);
      continue;
    }
    const code = await chain.code(address);
    if (!code || code === '0x') {
      problems.push(`${name}: no code at ${address}`);
      continue;
    }
    if (maskImmutables(code, artifact) !== maskImmutables(artifact.deployedBytecode.object, artifact)) {
      problems.push(`${name}: bytecode at ${address} differs from this build`);
    }
  }

  for (const [address, label, signature, want, callArgs] of checksFor(record)) {
    if (!address) {
      problems.push(`${label}: contract missing from the record`);
      continue;
    }
    if (want === undefined || String(want).includes('undefined')) {
      problems.push(`${label}: not in the record`);
      continue;
    }
    try {
      const got = flatten(await chain.read(address, signature, callArgs));
      if (!sameValue(want, got)) problems.push(`${label} is ${got}, record says ${want}`);
    } catch (err) {
      problems.push(`${label}: could not read (${err instanceof Error ? err.message.split('\n')[0] : err})`);
    }
  }
  for (const p of await safeProblems(record, chain, opts)) problems.push(`FAIL ${p}`);
  return problems;
}

export function loadArtifacts(contractsOut: string, record: DeploymentRecord): Record<string, Artifact> {
  return Object.fromEntries(
    contractsIn(record).map(([, name]) => [
      name,
      JSON.parse(readFileSync(join(contractsOut, `${name}.sol`, `${name}.json`), 'utf8')) as Artifact,
    ]),
  );
}

export function rpcChain(rpc: string): Chain {
  const client = createPublicClient({ transport: http(rpc) });
  return {
    chainId: () => client.getChainId(),
    code: (address) => client.getCode({ address: getAddress(address) }),
    read: (address, signature, args) =>
      client.readContract({
        address: getAddress(address),
        abi: parseAbi([signature] as readonly string[]) as never,
        functionName: signature.split(' ')[1]?.split('(')[0] as never,
        args: args as never,
      }) as Promise<unknown>,
  };
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const opt = (name: string) => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const rpc = opt('rpc');
  if (!rpc) throw new Error('usage: verify-deploy.ts --rpc <url> [--manifest deployments/<chainId>.json]');
  const appRoot = new URL('../', import.meta.url).pathname;
  const chain = rpcChain(rpc);
  const manifestPath = opt('manifest') ?? join(appRoot, 'deployments', `${await chain.chainId()}.json`);
  const record = JSON.parse(readFileSync(manifestPath, 'utf8')) as DeploymentRecord;
  const artifacts = loadArtifacts(join(appRoot, '..', 'contracts', 'out'), record);
  const deployer = opt('deployer');
  const opts: VerifyOptions = { allowEoaRoles: argv.includes('--allow-eoa-roles'), deployer };
  const problems = await verifyDeployment(record, artifacts, chain, opts);
  for (const p of problems) console.error(p.startsWith('FAIL ') ? p : `MISMATCH ${p}`);
  if (problems.length > 0) process.exit(1);
  const n = contractsIn(record).length;
  console.log(
    `OK: ${manifestPath} matches this build on chain ${record.chainId} (${n} contracts, every role and immutable)`,
  );
  if (opts.allowEoaRoles)
    console.log('NOTE: --allow-eoa-roles: GUARDIAN and ADMIN Safe check skipped (not mainnet)');
  else if (!deployer) console.log('NOTE: pass --deployer 0x... to also check it is not a Safe owner');
  if (!record.phase2) console.log('NOTE: phase 2 not deployed yet; HYVRStaking and HyvrBurner not checked');
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(2);
  });
}
