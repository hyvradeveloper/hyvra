/**
 * Fork proof for the usage report: seeds KNOWN activity on a local anvil (fork of Elysium, --chain-id 31337) with the
 * real NumberRegistry, ReloadEscrow and HYVRStaking bytecode (contracts/out, run `forge build` first) and mock tokens,
 * then writes the addresses as a deployment-shaped record and the expected counts.
 * Refuses any chain but 31337. Uses impersonated fresh addresses (anvil_impersonateAccount): no keys anywhere.
 *
 *   bun run scripts/usage-report/seed-fork.ts --rpc http://127.0.0.1:8805 --out <dir>
 * Writes <dir>/record.json, <dir>/exclude.json (the team wallet), <dir>/expected.json, <dir>/api.log (synthetic).
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  type Abi,
  type Address,
  createTestClient,
  createWalletClient,
  encodeDeployData,
  getAddress,
  type Hex,
  http,
  keccak256,
  publicActions,
  toHex,
} from 'viem';

const OUT = resolve(import.meta.dir, '..', '..', '..', 'contracts', 'out');
const art = (file: string, name: string) => {
  const j = JSON.parse(readFileSync(join(OUT, file, `${name}.json`), 'utf8')) as {
    abi: Abi;
    bytecode: { object: Hex };
  };
  return { abi: j.abi, bytecode: j.bytecode.object };
};

const argv = process.argv.slice(2);
const arg = (k: string) => {
  const i = argv.indexOf(`--${k}`);
  return i >= 0 ? (argv[i + 1] as string) : undefined;
};
const rpc = arg('rpc') ?? 'http://127.0.0.1:8805';
const dir = resolve(arg('out') ?? '.usage-proof');
mkdirSync(dir, { recursive: true });

const test = createTestClient({ mode: 'anvil', transport: http(rpc) }).extend(publicActions);
const wallet = createWalletClient({ transport: http(rpc) });
const chainId = await test.getChainId();
if (chainId !== 31337) throw new Error(`refusing chain ${chainId}: seed runs on a local anvil (31337) only`);

const who = (label: string) => getAddress(`0x${keccak256(toHex(`hyvra-usage-proof:${label}`)).slice(26)}`);
const team = who('team');
const alice = who('alice');
const bob = who('bob');
const carol = who('carol');
for (const a of [team, alice, bob, carol]) {
  await test.setBalance({ address: a, value: 10n ** 20n });
  await test.impersonateAccount({ address: a });
}

async function send(from: Address, to: Address | null, abi: Abi, fn: string, args: unknown[]) {
  const hash = await wallet.writeContract({
    account: from,
    chain: null,
    address: to as Address,
    abi,
    functionName: fn,
    args,
  });
  const r = await test.waitForTransactionReceipt({ hash });
  if (r.status !== 'success') throw new Error(`${fn} reverted`);
}
async function deploy(file: string, name: string, args: unknown[]): Promise<{ address: Address; abi: Abi }> {
  const { abi, bytecode } = art(file, name);
  const hash = await wallet.sendTransaction({
    account: team,
    chain: null,
    data: encodeDeployData({ abi, bytecode, args }),
  });
  const r = await test.waitForTransactionReceipt({ hash });
  if (r.status !== 'success' || !r.contractAddress) throw new Error(`deploy ${name} failed`);
  return { address: getAddress(r.contractAddress), abi };
}

const startBlock = (await test.getBlockNumber()) + 1n;
const usdc = await deploy('MockUSDC.sol', 'MockUSDC', []);
const hyvr = await deploy('MockERC20.sol', 'MockERC20', ['Mock token', 'MOCK', 18]);
const registry = await deploy('NumberRegistry.sol', 'NumberRegistry', []);
const U = 1_000_000n;
const escrow = await deploy('ReloadEscrow.sol', 'ReloadEscrow', [
  usdc.address,
  team,
  team,
  team,
  team,
  150,
  3600n,
  { minReload: 5n * U, maxPerReload: 250n * U, maxPerAccountDay: 250n * U, maxGlobalDay: 10_000n * U },
]);
const E = 10n ** 18n;
const staking = await deploy('HYVRStaking.sol', 'HYVRStaking', [
  hyvr.address,
  usdc.address,
  usdc.address,
  3600n,
  100n * E,
  1_000n * E,
  5_000n * E,
]);

// Team activity (must be left out): an account, a reload and a stake.
// Outside: alice account + 2 reloads; bob account + stake; carol stake only.
const plan: { who: Address; label: string; number?: number; reloads?: number; stake?: bigint }[] = [
  { who: team, label: 'team', number: 10_000_001, reloads: 1, stake: 100n * E },
  { who: alice, label: 'alice', number: 10_000_002, reloads: 2 },
  { who: bob, label: 'bob', number: 10_000_003, stake: 1_000n * E },
  { who: carol, label: 'carol', stake: 5_000n * E },
];
let order = 0;
for (const p of plan) {
  if (p.number) await send(p.who, registry.address, registry.abi, 'register', [p.number]);
  if (p.reloads) {
    const cardRef = keccak256(toHex(`card:${p.label}`));
    await send(team, escrow.address, escrow.abi, 'bindCard', [cardRef, p.who]);
    await send(team, usdc.address, usdc.abi, 'mint', [p.who, 1_000n * U]);
    await send(p.who, usdc.address, usdc.abi, 'approve', [escrow.address, 1_000n * U]);
    for (let i = 0; i < p.reloads; i++) {
      await send(p.who, escrow.address, escrow.abi, 'open', [
        cardRef,
        20n * U,
        keccak256(toHex(`order:${order++}`)),
      ]);
    }
  }
  if (p.stake) {
    await send(team, hyvr.address, hyvr.abi, 'mint', [p.who, p.stake]);
    await send(p.who, hyvr.address, hyvr.abi, 'approve', [staking.address, p.stake]);
    await send(p.who, staking.address, staking.abi, 'stake', [p.stake]);
  }
}
const endBlock = await test.getBlockNumber();

writeFileSync(
  join(dir, 'record.json'),
  JSON.stringify(
    {
      chainId,
      deployBlock: Number(startBlock),
      phase1: { addresses: { numberRegistry: registry.address, reloadEscrow: escrow.address } },
      phase2: { addresses: { hyvrStaking: staking.address } },
    },
    null,
    2,
  ),
);
// Documentation-range IPs only (RFC 5737 / RFC 3849): our own = 192.0.2.10 and 2001:db8::10.
writeFileSync(
  join(dir, 'exclude.json'),
  JSON.stringify({ wallets: [team], ips: ['192.0.2.10', '2001:db8::10'] }, null, 2),
);
const t0 = Math.floor(Date.now() / 1000) - 3600;
const req = (ts: number, ip: string, uri: string) =>
  JSON.stringify({
    level: 'info',
    ts,
    logger: 'http.log.access',
    msg: 'handled request',
    request: { remote_ip: '127.0.0.1', client_ip: ip, method: 'POST', uri },
    status: 200,
  });
const log = [
  req(t0, '192.0.2.10', '/trpc/account.get'), // ours
  req(t0 + 1, '2001:db8::10', '/trpc/account.get'), // ours (v6)
  req(t0 + 2, '127.0.0.1', '/health'), // loopback
  req(t0 + 3, '198.51.100.7', '/trpc/auth.verify'),
  req(t0 + 4, '198.51.100.7', '/trpc/account.get'),
  req(t0 + 5, '203.0.113.9', '/trpc/status.get'),
  req(t0 + 6, '2001:db8::beef', '/trpc/auth.verify'),
  'not json',
];
writeFileSync(join(dir, 'api.log'), `${log.join('\n')}\n`);
const expected = {
  fromBlock: Number(startBlock),
  toBlock: Number(endBlock),
  users: 3,
  excludedAccounts: 1,
  accountCreated: { events: 2, accounts: 2, excludedEvents: 1 },
  reload: { events: 2, accounts: 1, excludedEvents: 1 },
  stake: { events: 2, accounts: 2, excludedEvents: 1 },
  access: { ips: 3, requests: 4, signIns: 2, excludedRequests: 3 },
};
writeFileSync(join(dir, 'expected.json'), JSON.stringify(expected, null, 2));
console.log(
  JSON.stringify({ chainId, startBlock: String(startBlock), endBlock: String(endBlock), dir }, null, 2),
);
