// R10 on anvil: RewardDistributor (forge artifact, todo 04) accepts proofs built by this module. Works on a plain
// anvil or an Elysium fork (ELYSIUM_RPC_URL). Test tokens are etched at the launch USDC/kHYPE addresses (like the
// Solidity vector test); fresh keys only, funded with anvil_setBalance. Skips without ELYSIUM_RPC_URL.
import { beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import {
  type Abi,
  type Address,
  createPublicClient,
  createWalletClient,
  erc20Abi,
  type Hex,
  http,
  type PublicClient,
  parseAbi,
  toHex,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { rewardDistributorAbi } from '../../shared/abi';
import { computeCore } from './engine';
import { leavesFile, NATIVE, routeAsset, treeRows } from './leaves';
import { buildRewardTree, rewardProof } from './merkle';
import { acct } from './testkit';
import type { Mix } from './types';

const url = process.env.ELYSIUM_RPC_URL;
const contractsDir = new URL('../../../../contracts/', import.meta.url).pathname;
const artifact = (file: string, name: string) => {
  const p = `${contractsDir}out/${file}/${name}.json`;
  if (!existsSync(p)) spawnSync('forge', ['build'], { cwd: contractsDir, stdio: 'ignore' });
  const j = JSON.parse(readFileSync(p, 'utf8'));
  return {
    bytecode: j.bytecode.object as Hex,
    deployed: j.deployedBytecode.object as Hex,
    abi: j.abi as Abi,
  };
};
const rpc = async (method: string, params: unknown[]) => {
  const r = await fetch(url as string, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const j = (await r.json()) as { result?: unknown; error?: { message: string } };
  if (j.error) throw new Error(j.error.message);
  return j.result;
};
const mintAbi = parseAbi(['function mint(address to, uint256 amount)']);

describe.skipIf(!url)('reward claims on anvil', () => {
  let client: PublicClient;
  let dist: Address;
  const publisher = privateKeyToAccount(generatePrivateKey());
  const deployer = privateKeyToAccount(generatePrivateKey());
  const USDC = routeAsset('elysium:USDC') as Address;
  const KHYPE = routeAsset('elysium:kHYPE') as Address;

  beforeAll(async () => {
    client = createPublicClient({ transport: http(url), pollingInterval: 100 }) as PublicClient;
    for (const a of [publisher.address, deployer.address])
      await rpc('anvil_setBalance', [a, toHex(10n ** 21n)]);
    // etch test tokens at the launch addresses
    await rpc('anvil_setCode', [USDC, artifact('MockUSDC.sol', 'MockUSDC').deployed]);
    await rpc('anvil_setCode', [KHYPE, artifact('MockERC20.sol', 'MockERC20').deployed]);
    const d = artifact('RewardDistributor.sol', 'RewardDistributor');
    const wallet = createWalletClient({ account: deployer, transport: http(url) });
    const hash = await wallet.deployContract({
      abi: rewardDistributorAbi,
      bytecode: d.bytecode,
      chain: null,
      args: [
        publisher.address,
        privateKeyToAccount(generatePrivateKey()).address,
        privateKeyToAccount(generatePrivateKey()).address,
        60n,
        86_400n,
        [USDC, NATIVE, KHYPE],
        [10n ** 12n, 10n ** 24n, 10n ** 24n],
      ],
    });
    const rc = await client.waitForTransactionReceipt({ hash });
    dist = rc.contractAddress as Address;
  });

  test('claim with TS proof', async () => {
    // the engine's own output: three accounts, mixes over every Elysium asset
    const accts = [0, 1, 2].map((i) => acct(i + 0x100, BigInt((i + 1) * 3_000_000)));
    const mixes = new Map<string, Mix>([
      [accts[0]?.accountId as string, { USDC: 100 }],
      [accts[1]?.accountId as string, { HYPE: 60, USDC: 40 }],
      [accts[2]?.accountId as string, { HYPE: 25, kHYPE: 25, USDC: 50 }],
    ]);
    const core = computeCore(accts, mixes, 100_000_000n, 2_000_000_000n);
    const file = leavesFile(
      { window: { epoch: 1, start: new Date(0), end: new Date(86_400_000) }, ...core },
      [
        { route: 'elysium:HYPE', status: 'executed', units: 123_456_789_000_000_000n },
        { route: 'elysium:kHYPE', status: 'executed', units: 22_000_000_000_000_000n },
      ],
    );
    const rows = treeRows(file);
    const tree = buildRewardTree(rows);
    const totals = [USDC, NATIVE, KHYPE].map((a) =>
      rows.filter((r) => r.asset === a).reduce((s, r) => s + r.amount, 0n),
    );
    const w = createWalletClient({ account: deployer, transport: http(url) });
    const send = async (
      address: Address,
      abi: Abi,
      functionName: string,
      args: unknown[],
      account = deployer,
    ) => {
      const h = await createWalletClient({ account, transport: http(url) }).writeContract({
        address,
        abi,
        functionName,
        args,
        chain: null,
      });
      const r = await client.waitForTransactionReceipt({ hash: h });
      expect(r.status).toBe('success');
    };
    await send(USDC, mintAbi, 'mint', [dist, totals[0]]);
    await send(KHYPE, mintAbi, 'mint', [dist, totals[2]]);
    await rpc('anvil_setBalance', [dist, toHex(totals[1] as bigint)]);
    await send(dist, rewardDistributorAbi, 'postEpoch', [1n, tree.root as Hex, totals], publisher);
    await rpc('evm_increaseTime', [61]);
    await rpc('evm_mine', []);
    for (const r of rows) {
      const before =
        r.asset === NATIVE
          ? await client.getBalance({ address: r.account })
          : await client.readContract({
              address: r.asset,
              abi: erc20Abi,
              functionName: 'balanceOf',
              args: [r.account],
            });
      await send(dist, rewardDistributorAbi, 'claim', [
        1n,
        r.account,
        r.asset,
        r.amount,
        rewardProof(tree, r.account, r.asset),
      ]);
      const after =
        r.asset === NATIVE
          ? await client.getBalance({ address: r.account })
          : await client.readContract({
              address: r.asset,
              abi: erc20Abi,
              functionName: 'balanceOf',
              args: [r.account],
            });
      expect(after - before).toBe(r.amount);
    }
    expect(rows.length).toBeGreaterThanOrEqual(6);
    // a tampered amount is refused on chain
    const r0 = rows[0] as (typeof rows)[number];
    await expect(
      w.writeContract({
        address: dist,
        abi: rewardDistributorAbi,
        functionName: 'claim',
        args: [1n, r0.account, r0.asset, r0.amount + 1n, rewardProof(tree, r0.account, r0.asset)],
        chain: null,
      }),
    ).rejects.toThrow();
  }, 60_000);
});
