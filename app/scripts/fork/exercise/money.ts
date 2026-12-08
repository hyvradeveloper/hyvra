/**
 * Todo 20b, rows R12 to R15: FeeSplitter, RewardVault and RewardDistributor on the Elysium fork with the real USDC,
 * kHYPE and native HYPE. USDC comes from the bank (real holders); kHYPE from a real holder by impersonation.
 */
import {
  type Abi,
  type Address,
  decodeEventLog,
  encodeFunctionData,
  erc20Abi,
  type Hex,
  toEventSelector,
  zeroAddress,
} from 'viem';
import { feeSplitterAbi, rewardDistributorAbi, rewardVaultAbi } from '../../../src/shared/abi';
import { buildRewardTree, rewardProof } from '../../../src/shared/merkle';
import { FACTS, rpc } from '../lib';
import { bank, type Ctx, ref, USDC } from './ctx';

const perksAbi = [
  {
    type: 'function',
    name: 'perksHeld',
    inputs: [],
    outputs: [{ type: 'uint256' }],
    stateMutability: 'view',
  },
  { type: 'function', name: 'burnHeld', inputs: [], outputs: [{ type: 'uint256' }], stateMutability: 'view' },
] as const satisfies Abi;

/** Deterministic pseudo-random amounts (xorshift), mixed scales: 1 micro to 1,000 USDC, with the edge values. */
function amounts(n: number): bigint[] {
  let x = 0x2545f491n;
  const out: bigint[] = [1n, 2n, 3n, 9n, 10n, 19n, 20n, 99n, 101n, 9_999n, 10_001n, 999_999n];
  while (out.length < n) {
    x ^= (x << 13n) & 0xffffffffn;
    x ^= x >> 17n;
    x ^= (x << 5n) & 0xffffffffn;
    const scale = [10n, 1_000n, 1_000_000n, 10_000_000n][Number(x % 4n)] as bigint;
    out.push((x % scale) + 1n);
  }
  return out;
}

async function splitOnce(c: Ctx, from: Address, amount: bigint) {
  const sp = c.a.feeSplitter as Address;
  const pb = c.a.perksBucket as Address;
  const vault = c.a.rewardVault as Address;
  const treasury = c.role('treasury');
  const read = async () => ({
    v: await c.usdc(vault),
    t: await c.usdc(treasury),
    p: await c.read<bigint>(pb, perksAbi, 'perksHeld'),
    b: await c.read<bigint>(pb, perksAbi, 'burnHeld'),
  });
  const before = await read();
  const pre = await c.usdc(sp);
  if (amount > 0n) await c.transferUsdc(from, sp, amount);
  const total = pre + amount;
  const r = await c.send(from, sp, feeSplitterAbi, 'split');
  const after = await read();
  const v = (total * 8000n) / 10_000n;
  const t = (total * 1000n) / 10_000n;
  const p = (total * 500n) / 10_000n;
  const b = total - v - t - p;
  const got = { v: after.v - before.v, t: after.t - before.t, p: after.p - before.p, b: after.b - before.b };
  if (got.v !== v || got.t !== t || got.p !== p || got.b !== b || (await c.usdc(sp)) !== 0n) {
    const e = new Error(
      `split ${total}: want ${v}/${t}/${p}/${b}, got ${got.v}/${got.t}/${got.p}/${got.b}`,
    ) as Error & { tx?: Hex };
    e.tx = r.hash;
    throw e;
  }
  return { ...r, toVault: v };
}

/** One JSON-RPC batch (anvil runs the calls in order). */
async function batch(url: string, calls: { method: string; params: unknown[] }[]): Promise<unknown[]> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(calls.map((x, i) => ({ jsonrpc: '2.0', id: i, ...x }))),
  });
  const out = (await res.json()) as { id: number; result?: unknown; error?: { message: string } }[];
  out.sort((a, b) => a.id - b.id);
  for (const o of out) if (o.error) throw new Error(o.error.message);
  return out.map((o) => o.result);
}

const SPLIT = toEventSelector('Split(uint256,uint256,uint256,uint256,uint256)');

/**
 * The 1,000-amount fuzz, kept fast on a slow fork: each amount is a USDC transfer to the splitter and a split() sent in
 * one RPC batch from the impersonated bank; each Split event must equal floor 80/10/5 with the remainder to burn and
 * every receipt must succeed; the recipients' cumulative deltas must equal the sums at the end.
 */
async function fuzzSplits(c: Ctx, from: Address, xs: bigint[]): Promise<string> {
  const sp = c.a.feeSplitter as Address;
  const pb = c.a.perksBucket as Address;
  const vault = c.a.rewardVault as Address;
  const treasury = c.role('treasury');
  const read = async () => ({
    v: await c.usdc(vault),
    t: await c.usdc(treasury),
    p: await c.read<bigint>(pb, perksAbi, 'perksHeld'),
    b: await c.read<bigint>(pb, perksAbi, 'burnHeld'),
  });
  const before = await read();
  const want = { v: 0n, t: 0n, p: 0n, b: 0n };
  const splitData = encodeFunctionData({ abi: feeSplitterAbi, functionName: 'split' });
  await rpc(c.url, 'anvil_impersonateAccount', [from]);
  try {
    for (const a of xs) {
      const transfer = encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [sp, a] });
      const [h1, h2] = (await batch(c.url, [
        { method: 'eth_sendTransaction', params: [{ from, to: FACTS.usdc, data: transfer, gas: '0x30000' }] },
        { method: 'eth_sendTransaction', params: [{ from, to: sp, data: splitData, gas: '0x40000' }] },
      ])) as Hex[];
      type Rc = { status: Hex; logs: { address: string; topics: Hex[]; data: Hex }[] } | null;
      let r1: Rc = null;
      let r2: Rc = null;
      for (let n = 0; n < 200 && (!r1 || !r2); n++) {
        if (n > 0) await Bun.sleep(50);
        [r1, r2] = (await batch(c.url, [
          { method: 'eth_getTransactionReceipt', params: [h1] },
          { method: 'eth_getTransactionReceipt', params: [h2] },
        ])) as [Rc, Rc];
      }
      if (r1?.status !== '0x1' || r2?.status !== '0x1') {
        const e = new Error(`amount ${a}: transfer ${r1?.status} split ${r2?.status}`) as Error & {
          tx?: Hex;
        };
        e.tx = (h2 ?? h1) as Hex;
        throw e;
      }
      const log = r2.logs.find((l) => l.address.toLowerCase() === sp.toLowerCase() && l.topics[0] === SPLIT);
      if (!log) throw new Error(`amount ${a}: no Split event`);
      const ev = decodeEventLog({ abi: feeSplitterAbi, data: log.data, topics: log.topics as [Hex] })
        .args as unknown as Record<string, bigint>;
      const vals = Object.values(ev);
      const [total, toV, toT, toP, toB] = vals as [bigint, bigint, bigint, bigint, bigint];
      const v = (total * 8000n) / 10_000n;
      const t = (total * 1000n) / 10_000n;
      const p = (total * 500n) / 10_000n;
      if (total !== a || toV !== v || toT !== t || toP !== p || toB !== total - v - t - p) {
        const e = new Error(`amount ${a}: Split(${vals.join(',')})`) as Error & { tx?: Hex };
        e.tx = h2 as Hex;
        throw e;
      }
      want.v += v;
      want.t += t;
      want.p += p;
      want.b += total - v - t - p;
    }
  } finally {
    await rpc(c.url, 'anvil_stopImpersonatingAccount', [from]);
  }
  const after = await read();
  const got = { v: after.v - before.v, t: after.t - before.t, p: after.p - before.p, b: after.b - before.b };
  if (
    got.v !== want.v ||
    got.t !== want.t ||
    got.p !== want.p ||
    got.b !== want.b ||
    (await c.usdc(sp)) !== 0n
  )
    throw new Error(
      `cumulative: want ${JSON.stringify(want, (_k, x) => String(x))}, got ${JSON.stringify(got, (_k, x) => String(x))}`,
    );
  return `vault +${want.v}, treasury +${want.t}, perks +${want.p}, burn +${want.b}`;
}

export async function splitter(c: Ctx): Promise<void> {
  await c.check('splitter.80-10-5-5', 'success', async () => {
    const from = await bank(c, USDC(5000));
    const first = await splitOnce(c, from, USDC('1.5'));
    const xs = amounts(1000);
    const sums = await fuzzSplits(c, from, xs);
    return {
      tx: first.hash,
      gasUsed: first.gasUsed,
      note: `1.50 USDC fee split exactly; ${xs.length} fuzzed amounts (1 micro to 10 USDC plus edge values) each split floor 80/10/5 with the remainder to burn (Split event per amount; cumulative ${sums}); splitter left at 0`,
    };
  });
  await c.check('splitter.zero-balance-noop', 'success', async () => {
    const stranger = await c.fresh();
    const r = await c.send(stranger, c.a.feeSplitter as Address, feeSplitterAbi, 'split');
    return { tx: r.hash, gasUsed: r.gasUsed, note: 'split() with nothing to split by a stranger: no revert' };
  });
}

const DRAW = toEventSelector('Draw(uint64,uint8,uint256,bytes32)');

async function drawRow(c: Ctx, route: number, epoch: bigint, amount: bigint, dest: Address) {
  const vault = c.a.rewardVault as Address;
  const txRef = ref('draw');
  const before = await c.usdc(dest);
  const r = await c.send(c.role('runner'), vault, rewardVaultAbi, 'draw', [route, epoch, amount, txRef]);
  if ((await c.usdc(dest)) - before !== amount)
    throw new Error(`route ${route}: destination got the wrong amount`);
  const rc = await c.client.getTransactionReceipt({ hash: r.hash });
  const log = rc.logs.find((l) => l.address.toLowerCase() === vault.toLowerCase() && l.topics[0] === DRAW);
  if (!log) throw new Error('no Draw event');
  const ev = decodeEventLog({ abi: rewardVaultAbi, data: log.data, topics: log.topics }) as {
    args: { epoch: bigint; route: number; amount: bigint; txRef: Hex };
  };
  if (
    ev.args.epoch !== epoch ||
    Number(ev.args.route) !== route ||
    ev.args.amount !== amount ||
    ev.args.txRef !== txRef
  )
    throw new Error(
      `Draw event args differ: ${JSON.stringify(ev.args, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))}`,
    );
  return r;
}

export async function vault(c: Ctx): Promise<void> {
  const v = c.a.rewardVault as Address;
  await c.check('vault.donation-first', 'success', async () => {
    // GEN-3 / VAULT-1: a plain transfer before any fee, then dust fees, then a large one; every later step works
    const from = await bank(c, USDC(3000));
    const start = await c.usdc(v);
    const don = await c.transferUsdc(from, v, USDC(7));
    // each split is checked exact inside splitOnce; the vault must hold the donation plus exactly those shares
    let shares = 0n;
    for (const a of [1n, 1n, 2n, 3n, 7n, USDC(1000)]) shares += (await splitOnce(c, from, a)).toVault;
    const exact = start + USDC(7) + shares;
    const bal = await c.usdc(v);
    if (bal !== exact) throw new Error(`vault ${bal}, want ${exact}`);
    // biome-ignore lint/complexity/useMathMinMax: bigint (Math.min takes numbers)
    const first = bal > USDC(500) ? USDC(500) : bal;
    // fresh UTC day: the 20c reward runs (state kept) may have used today's vault day cap on this fork
    const now = await c.now();
    await c.warp(86_400n - (now % 86_400n) + 60n);
    const d = await drawRow(c, 0, 1n, first, c.a.rewardDistributor as Address);
    return {
      tx: don,
      note: `vault holds donation + exact 80% shares (${bal}); draw after donation ok ${d.hash}`,
    };
  });
  await c.check('vault.draw-roles', 'success', async () => {
    const from = await bank(c, USDC(3000));
    await c.transferUsdc(from, v, USDC(2500));
    const now = await c.now();
    await c.warp(86_400n - (now % 86_400n) + 60n); // fresh UTC day: day caps start at zero
    const a = await drawRow(c, 0, 7n, USDC(100), c.a.rewardDistributor as Address);
    const b = await drawRow(c, 3, 7n, USDC(400), c.role('reserveBridge'));
    const stranger = await c.fresh();
    const s = await c.expectRevert('NotRunner', stranger, v, rewardVaultAbi, 'draw', [
      0,
      7n,
      USDC(1),
      ref('x'),
    ]);
    if (s.status !== 'pass') throw new Error(`stranger draw: ${s.note}`);
    const over = await c.expectRevert('DayCap', c.role('runner'), v, rewardVaultAbi, 'draw', [
      3,
      7n,
      USDC('100.000001'),
      ref('x'),
    ]);
    if (over.status !== 'pass') throw new Error(`bridge over cap: ${over.note}`);
    const edge = await drawRow(c, 3, 7n, USDC(100), c.role('reserveBridge'));
    // total cap 2,000: 600 drawn; 1,400 more passes, then 0.000001 reverts
    await drawRow(c, 1, 7n, USDC(1400), c.role('swapExecutor'));
    const tot = await c.expectRevert('DayCap', c.role('runner'), v, rewardVaultAbi, 'draw', [
      2,
      7n,
      1n,
      ref('x'),
    ]);
    if (tot.status !== 'pass') throw new Error(`total over cap: ${tot.note}`);
    const p = await c.send(c.role('guardian'), v, rewardVaultAbi, 'pause');
    await c.warp(86_400n);
    const paused = await c.expectRevert('IsPaused', c.role('runner'), v, rewardVaultAbi, 'draw', [
      0,
      8n,
      1n,
      ref('x'),
    ]);
    await c.send(c.role('guardian'), v, rewardVaultAbi, 'unpause');
    if (paused.status !== 'pass') throw new Error(`paused draw: ${paused.note}`);
    return {
      tx: a.hash,
      gasUsed: a.gasUsed,
      note: `distributor route ${a.hash}, bridge route ${b.hash}, bridge to exactly 500 ${edge.hash}; stranger NotRunner ${s.tx}; bridge 500.000001 DayCap ${over.tx}; total 2,000.000001 DayCap ${tot.tx}; pause ${p.hash} blocks draw ${paused.tx}`,
    };
  });
}

/** kHYPE from a real holder (recent Transfer recipients without code), by impersonation. */
async function fundKhype(c: Ctx, to: Address, amount: bigint): Promise<void> {
  const head = await c.client.getBlockNumber();
  const TRANSFER = toEventSelector('Transfer(address,address,uint256)');
  for (let back = 0n; back < 400_000n; back += 20_000n) {
    const logs = await rpc<{ topics: Hex[] }[]>(c.url, 'eth_getLogs', [
      {
        address: FACTS.khype,
        topics: [TRANSFER],
        fromBlock: `0x${(head - back - 20_000n).toString(16)}`,
        toBlock: `0x${(head - back).toString(16)}`,
      },
    ]);
    const seen = new Set<string>();
    for (const l of logs.reverse()) {
      const h = `0x${(l.topics[2] ?? '').slice(26)}` as Address;
      if (seen.has(h) || h === zeroAddress) continue;
      seen.add(h);
      const code = await c.client.getCode({ address: h });
      if (code && code.length > 2 && !code.startsWith('0xef0100')) continue;
      const bal = await c.read<bigint>(FACTS.khype as Address, erc20Abi, 'balanceOf', [h]);
      if (bal < amount) continue;
      await c.setHype(h, 10n ** 18n + (await c.client.getBalance({ address: h })));
      await c.send(h, FACTS.khype as Address, erc20Abi, 'transfer', [to, amount]);
      return;
    }
  }
  throw new Error('no kHYPE holder found with enough balance');
}

export async function distributor(c: Ctx): Promise<void> {
  const d = c.a.rewardDistributor as Address;
  const abi = rewardDistributorAbi as unknown as Abi;
  const n = await c.read<bigint>(d, abi, 'assetCount');
  const assets: Address[] = [];
  for (let i = 0n; i < n; i++) assets.push(await c.read<Address>(d, abi, 'assetAt', [i]));
  const usdc = FACTS.usdc as Address;
  const khype = assets.find((a) => a.toLowerCase() === FACTS.khype.toLowerCase());
  const hasNative = assets.includes(zeroAddress);
  const veto = BigInt(await c.read<bigint>(d, abi, 'vetoWindow'));
  const publisher = c.role('publisher');
  const guardian = c.role('guardian');
  const from = await bank(c, USDC(5000));
  const totals = (m: Record<string, bigint>) => assets.map((a) => m[a.toLowerCase()] ?? 0n);
  const reserved = (a: Address) => c.read<bigint>(d, abi, 'reserved', [a]);
  const free = async (a: Address) =>
    (a === zeroAddress
      ? await c.client.getBalance({ address: d })
      : await c.read<bigint>(a, erc20Abi, 'balanceOf', [d])) - (await reserved(a));
  let epoch = (await c.read<bigint>(d, abi, 'lastEpoch')) + 1n;

  await c.check('distributor.post-short-balance-reverts', 'expected-failure', async () => {
    const short = (await free(usdc)) + 1n;
    return c.expectRevert('Insolvent', publisher, d, abi, 'postEpoch', [
      epoch,
      ref('root'),
      totals({ [usdc.toLowerCase()]: short }),
    ]);
  });

  // fund: USDC through the vault's distributor route (the shipped path), HYPE native, kHYPE from a holder
  const users = await Promise.all([1, 2, 3].map(() => c.fresh()));
  const [u1, u2, u3] = users as [Address, Address, Address];
  const rows: { account: Address; asset: Address; amount: bigint }[] = [
    { account: u1, asset: usdc, amount: USDC('12.345678') },
    { account: u2, asset: usdc, amount: USDC('0.000001') },
  ];
  if (hasNative) rows.push({ account: u1, asset: zeroAddress, amount: 1_234_567_890_123_456n });
  if (khype) rows.push({ account: u3, asset: khype, amount: 987_654_321_000n });
  await c.transferUsdc(from, c.a.rewardVault as Address, USDC(100));
  const dayNow = await c.now();
  void dayNow;
  await c.send(c.role('runner'), c.a.rewardVault as Address, rewardVaultAbi, 'draw', [
    0,
    epoch,
    USDC(20),
    ref('draw'),
  ]);
  if (hasNative) await c.setHype(d, (await c.client.getBalance({ address: d })) + 10n ** 16n);
  if (khype) await fundKhype(c, d, 10n ** 15n);
  const tree = buildRewardTree(rows);
  const sum: Record<string, bigint> = {};
  for (const r of rows) sum[r.asset.toLowerCase()] = (sum[r.asset.toLowerCase()] ?? 0n) + r.amount;
  const post = await c.send(publisher, d, abi, 'postEpoch', [epoch, tree.root as Hex, totals(sum)]);
  const e1 = epoch++;
  const proof = (a: Address, asset: Address) => rewardProof(tree, a, asset);
  const claimArgs = (r: (typeof rows)[number]) =>
    [e1, r.account, r.asset, r.amount, proof(r.account, r.asset)] as const;
  const r0 = rows[0] as (typeof rows)[number];

  await c.check('distributor.claim-before-window', 'expected-failure', async () =>
    c.expectRevert('NotYetClaimable', u1, d, abi, 'claim', claimArgs(r0)),
  );

  await c.check('distributor.veto-in-window', 'success', async () => {
    const t2 = buildRewardTree([{ account: u2, asset: usdc, amount: USDC(1) }]);
    await c.send(publisher, d, abi, 'postEpoch', [
      epoch,
      t2.root as Hex,
      totals({ [usdc.toLowerCase()]: USDC(1) }),
    ]);
    const resBefore = await reserved(usdc);
    const v = await c.send(guardian, d, abi, 'veto', [epoch]);
    if (resBefore - (await reserved(usdc)) !== USDC(1))
      throw new Error('veto did not release the reservation');
    await c.warp(veto + 1n);
    const blocked = await c.expectRevert('EpochIsVetoed', u2, d, abi, 'claim', [
      epoch,
      u2,
      usdc,
      USDC(1),
      rewardProof(t2, u2, usdc),
    ]);
    epoch++;
    if (blocked.status !== 'pass') throw new Error(`claim of vetoed epoch: ${blocked.note}`);
    const late = await c.expectRevert('VetoWindowClosed', guardian, d, abi, 'veto', [e1]);
    if (late.status !== 'pass') throw new Error(`veto after the window: ${late.note}`);
    return {
      tx: v.hash,
      gasUsed: v.gasUsed,
      note: `veto in window ok; claim on vetoed epoch EpochIsVetoed ${blocked.tx}; veto of epoch ${e1} after 1 h VetoWindowClosed ${late.tx}`,
    };
  });

  const claimRow = (name: string, r: (typeof rows)[number] | undefined) =>
    c.check(name, 'success', async () => {
      if (!r) return { status: 'fail', note: 'asset not in the distributor allowlist' };
      const bal = async () =>
        r.asset === zeroAddress
          ? c.client.getBalance({ address: r.account })
          : c.read<bigint>(r.asset, erc20Abi, 'balanceOf', [r.account]);
      const before = await bal();
      const caller = await c.fresh(); // claims are permissionless and always pay the leaf's account
      const x = await c.send(caller, d, abi, 'claim', claimArgs(r));
      if ((await bal()) - before !== r.amount) throw new Error('claimed amount differs from the leaf');
      return {
        tx: x.hash,
        gasUsed: x.gasUsed,
        note: `paid ${r.amount} to the leaf account (caller ${caller})`,
      };
    });
  await claimRow('distributor.claim-usdc', r0);
  await claimRow(
    'distributor.claim-hype-native',
    rows.find((r) => r.asset === zeroAddress),
  );
  await claimRow(
    'distributor.claim-khype',
    rows.find((r) => khype && r.asset === khype),
  );

  await c.check('distributor.double-claim', 'expected-failure', async () =>
    c.expectRevert('AlreadyClaimed', u1, d, abi, 'claim', claimArgs(r0)),
  );
  await c.check('distributor.bad-proof', 'expected-failure', async () => {
    const r1 = rows[1] as (typeof rows)[number];
    return c.expectRevert('BadProof', u2, d, abi, 'claim', [
      e1,
      r1.account,
      r1.asset,
      r1.amount + 1n,
      proof(r1.account, r1.asset),
    ]);
  });

  await c.check('distributor.root-cap-2000', 'success', async () => {
    const cap = await c.read<bigint>(d, abi, 'capPerEpoch', [usdc]);
    if (cap !== USDC(2000)) throw new Error(`USDC cap per epoch ${cap}, want 2,000`);
    const need = cap + 1n - (await free(usdc));
    if (need > 0n) await c.transferUsdc(from, d, need);
    const over = await c.expectRevert('OverCap', publisher, d, abi, 'postEpoch', [
      epoch,
      ref('root'),
      totals({ [usdc.toLowerCase()]: cap + 1n }),
    ]);
    if (over.status !== 'pass') throw new Error(`2,000.000001: ${over.note}`);
    const ok = await c.send(publisher, d, abi, 'postEpoch', [
      epoch,
      ref('root'),
      totals({ [usdc.toLowerCase()]: cap }),
    ]);
    return {
      tx: ok.hash,
      gasUsed: ok.gasUsed,
      note: `2,000.000001 OverCap ${over.tx}; exactly 2,000 posted`,
    };
  });
  void post;
  void encodeFunctionData;
}
