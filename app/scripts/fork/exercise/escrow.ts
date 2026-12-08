/**
 * Todo 20b, rows R5 to R10 (spec 3.2 "two exits only"): ReloadEscrow on the Elysium fork with the real USDC and the
 * contracts ForkDeploy deployed. Users are fresh EOAs (cards bound by the filler, as the card adapter does).
 * After every row the escrow's USDC balance must equal openTotal and the sum of every Open order (checked on chain).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Abi, Address, Hex } from 'viem';
import { reloadEscrowAbi } from '../../../src/shared/abi';
import { BACKEND, FACTS } from '../lib';
import { bank, type Ctx, ref, USDC } from './ctx';

export type Order = {
  account: Address;
  cardRef: Hex;
  amount: bigint;
  fee: bigint;
  deadline: bigint;
  day: number;
  status: number;
};
const OPEN = 1;
const FILLED = 2;
const REFUNDED = 3;

export class EscrowKit {
  readonly escrow: Address;
  readonly filler: Address;
  readonly guardian: Address;
  constructor(readonly c: Ctx) {
    this.escrow = c.a.reloadEscrow as Address;
    this.filler = c.role('filler');
    this.guardian = c.role('guardian');
  }
  quote(amount: bigint): Promise<readonly [bigint, bigint]> {
    return this.c.read(this.escrow, reloadEscrowAbi, 'quote', [amount]);
  }
  order(id: bigint): Promise<Order> {
    return this.c.read(this.escrow, reloadEscrowAbi, 'orders', [id]);
  }
  /** A fresh user with `usdc` micros, an approval and a card bound by the filler. */
  async user(usdc: bigint): Promise<{ addr: Address; card: Hex }> {
    const addr = await this.c.fresh();
    if (usdc > 0n) await this.c.transferUsdc(await bank(this.c, usdc), addr, usdc);
    await this.c.approveUsdc(addr, this.escrow);
    const card = ref(`card-${addr}`);
    await this.c.send(this.filler, this.escrow, reloadEscrowAbi, 'bindCard', [card, addr]);
    return { addr, card };
  }
  async open(
    u: { addr: Address; card: Hex },
    amount: bigint,
  ): Promise<{ id: bigint; hash: Hex; gasUsed: bigint }> {
    const id = await this.c.read<bigint>(this.escrow, reloadEscrowAbi, 'nextId');
    const r = await this.c.send(u.addr, this.escrow, reloadEscrowAbi, 'open', [u.card, amount, ref('order')]);
    return { id, ...r };
  }
  /** Invariant: balance == openTotal == sum of Open orders. Throws with the numbers when broken. */
  async invariant(): Promise<string> {
    const next = await this.c.read<bigint>(this.escrow, reloadEscrowAbi, 'nextId');
    let sum = 0n;
    for (let i = 1n; i < next; i++) {
      const o = await this.order(i);
      if (o.status === OPEN) sum += o.amount + o.fee;
    }
    const total = await this.c.read<bigint>(this.escrow, reloadEscrowAbi, 'openTotal');
    const bal = await this.c.usdc(this.escrow);
    if (bal !== total || total !== sum)
      throw new Error(
        `escrow invariant broken: balance ${bal}, openTotal ${total}, sum of open orders ${sum}`,
      );
    return `escrow ${bal} = openTotal = sum(open)`;
  }
}

/** Runs a row, then the escrow invariant; the row fails if the invariant breaks. */
async function step(
  c: Ctx,
  k: EscrowKit,
  name: string,
  kind: 'success' | 'expected-failure',
  fn: () => Promise<Partial<import('./ctx').Row> | undefined>,
) {
  await c.check(name, kind, async () => {
    const r = (await fn()) ?? {};
    const inv = await k.invariant();
    return { ...r, note: [r.note, inv].filter(Boolean).join('; ') };
  });
}

function forgeAbi(name: string): Abi {
  const p = join(BACKEND, 'contracts', 'out', `${name}.sol`, `${name}.json`);
  return (JSON.parse(readFileSync(p, 'utf8')) as { abi: Abi }).abi;
}

/** The generated privileged-functions table in SECURITY.md: (contract, function, caller). */
export function privilegedTable(): { contract: string; fn: string; caller: string }[] {
  const md = readFileSync(join(BACKEND, 'SECURITY.md'), 'utf8');
  const out: { contract: string; fn: string; caller: string }[] = [];
  const known = [
    'HyvrBurner',
    'PerksBucket',
    'ReloadEscrow',
    'RewardDistributor',
    'RewardVault',
    'HYVRStaking',
  ];
  for (const line of md.split('\n')) {
    const cells = line.split('|').map((s) => s.trim());
    if (cells.length < 6) continue;
    const [, contract, fn, caller] = cells;
    if (contract && fn && caller && known.includes(contract) && /^\w+$/.test(fn))
      out.push({ contract, fn, caller });
  }
  return out;
}

export async function run(c: Ctx): Promise<void> {
  const k = new EscrowKit(c);
  const timeout = BigInt(c.args.timeout as string);
  await bank(c, USDC(9000));

  // R5 escrow.open-fill
  await step(c, k, 'escrow.open-fill', 'success', async () => {
    const u = await k.user(USDC(300));
    const amount = USDC(100);
    const [fee, total] = await k.quote(amount);
    const before = await c.usdc(u.addr);
    const o = await k.open(u, amount);
    if (before - (await c.usdc(u.addr)) !== total) throw new Error('open did not pull amount + fee');
    await k.invariant();
    const settlement = c.role('settlement');
    const sBefore = await c.usdc(settlement);
    const spBefore = await c.usdc(c.a.feeSplitter as Address);
    const f = await c.send(k.filler, k.escrow, reloadEscrowAbi, 'fill', [o.id, ref('provider')]);
    const st = await k.order(o.id);
    if (st.status !== FILLED) throw new Error(`status ${st.status} after fill`);
    if ((await c.usdc(settlement)) - sBefore !== amount) throw new Error('settlement did not get the amount');
    if ((await c.usdc(c.a.feeSplitter as Address)) - spBefore !== fee)
      throw new Error('splitter did not get the fee');
    return { tx: f.hash, gasUsed: f.gasUsed, note: `open ${o.hash} fee ${fee}` };
  });

  // R6 escrow.refund-by-stranger
  await step(c, k, 'escrow.refund-by-stranger', 'success', async () => {
    const u = await k.user(USDC(300));
    const before = await c.usdc(u.addr);
    const o = await k.open(u, USDC(50));
    await c.warp(timeout);
    const stranger = await c.fresh();
    const r = await c.send(stranger, k.escrow, reloadEscrowAbi, 'refund', [o.id]);
    if ((await c.usdc(u.addr)) !== before)
      throw new Error('refund did not return amount + fee to the account');
    if ((await k.order(o.id)).status !== REFUNDED) throw new Error('status not Refunded');
    const after = await c.expectRevert('NotOpen', k.filler, k.escrow, reloadEscrowAbi, 'fill', [
      o.id,
      ref('p'),
    ]);
    if (after.status !== 'pass') throw new Error(`fill after refund: ${after.note}`);
    return { tx: r.hash, gasUsed: r.gasUsed, note: `fill after refund reverted NotOpen (${after.tx})` };
  });

  // R7 the four named reverts
  {
    const u = await k.user(USDC(1000));
    const a = await k.open(u, USDC(10));
    await c.send(k.filler, k.escrow, reloadEscrowAbi, 'fill', [a.id, ref('p')]);
    await step(c, k, 'escrow.double-fill', 'expected-failure', () =>
      c.expectRevert('NotOpen', k.filler, k.escrow, reloadEscrowAbi, 'fill', [a.id, ref('p2')]),
    );
    const b = await k.open(u, USDC(10));
    await step(c, k, 'escrow.refund-before-deadline', 'expected-failure', async () =>
      c.expectRevert('DeadlineNotReached', await c.fresh(), k.escrow, reloadEscrowAbi, 'refund', [b.id]),
    );
    await step(c, k, 'escrow.fill-by-stranger', 'expected-failure', async () =>
      c.expectRevert('NotFiller', await c.fresh(), k.escrow, reloadEscrowAbi, 'fill', [b.id, ref('p')]),
    );
    await c.warp(timeout);
    await step(c, k, 'escrow.fill-after-deadline', 'expected-failure', () =>
      c.expectRevert('DeadlinePassed', k.filler, k.escrow, reloadEscrowAbi, 'fill', [b.id, ref('p')]),
    );
    await c.send(u.addr, k.escrow, reloadEscrowAbi, 'refund', [b.id]);
  }

  // R8 escrow.caps-exact (fresh UTC day so the day buckets start at zero)
  await step(c, k, 'escrow.caps-exact', 'success', async () => {
    const now = await c.now();
    await c.warp(86_400n - (now % 86_400n) + 60n);
    const day = await c.day();
    const notes: string[] = [];
    const u = await k.user(USDC(600));
    const big = await c.expectRevert('AboveMaxPerReload', u.addr, k.escrow, reloadEscrowAbi, 'open', [
      u.card,
      USDC('250.01'),
      ref('o'),
    ]);
    if (big.status !== 'pass') throw new Error(`250.01: ${big.note}`);
    notes.push(`250.01 AboveMaxPerReload ${big.tx}`);
    const ok = await k.open(u, USDC(250));
    notes.push(`250.00 ok ${ok.hash}`);
    const u2 = await k.user(USDC(600));
    await k.open(u2, USDC(100));
    await k.open(u2, USDC(150));
    const acct = await c.expectRevert('AccountDayCap', u2.addr, k.escrow, reloadEscrowAbi, 'open', [
      u2.card,
      USDC(1),
      ref('o'),
    ]);
    if (acct.status !== 'pass') throw new Error(`account-day +1: ${acct.note}`);
    notes.push(`account-day 250 ok, +1.00 (min reload) AccountDayCap ${acct.tx}`);
    // account-day +0.01: 249.99 used then 0.02 is below min; use 248.99 + 1.01 (= 250.00) passes, then 1.00 reverts
    const u3 = await k.user(USDC(600));
    await k.open(u3, USDC('248.99'));
    const acct2 = await c.expectRevert('AccountDayCap', u3.addr, k.escrow, reloadEscrowAbi, 'open', [
      u3.card,
      USDC('1.02'),
      ref('o'),
    ]);
    if (acct2.status !== 'pass') throw new Error(`account-day 250.01: ${acct2.note}`);
    await k.open(u3, USDC('1.01'));
    notes.push(`account-day 248.99+1.02 AccountDayCap, 248.99+1.01 ok`);
    // global-day 5,000: fill up to 4,999.00 with fresh users, then 1.01 reverts and 1.00 passes
    const max = BigInt(c.args.maxGlobalDay as string);
    let used = await c.read<bigint>(k.escrow, reloadEscrowAbi, 'usedGlobalDay', [day]);
    while (max - used > USDC(1)) {
      const want = max - used - USDC(1);
      // biome-ignore lint/complexity/useMathMinMax: bigint (Math.min takes numbers)
      const amt = want > USDC(250) ? USDC(250) : want;
      // biome-ignore lint/complexity/useMathMinMax: bigint
      const floor = amt < USDC(1) ? USDC(1) : amt;
      await k.open(await k.user(USDC(260)), floor);
      used = await c.read<bigint>(k.escrow, reloadEscrowAbi, 'usedGlobalDay', [day]);
    }
    if (used !== max - USDC(1)) throw new Error(`global used ${used}, wanted ${max - USDC(1)}`);
    const last = await k.user(USDC(10));
    const g = await c.expectRevert('GlobalDayCap', last.addr, k.escrow, reloadEscrowAbi, 'open', [
      last.card,
      USDC('1.01'),
      ref('o'),
    ]);
    if (g.status !== 'pass') throw new Error(`global 5,000.01: ${g.note}`);
    const at = await k.open(last, USDC(1));
    const total = await c.read<bigint>(k.escrow, reloadEscrowAbi, 'usedGlobalDay', [day]);
    if (total !== max) throw new Error(`global used ${total} after the exact-limit open`);
    notes.push(`global 5,000.01 GlobalDayCap ${g.tx}; exactly 5,000.00 ok ${at.hash}`);
    return { tx: at.hash, gasUsed: at.gasUsed, note: notes.join('; ') };
  });

  // R9 escrow.pause-blocks-open-only
  await step(c, k, 'escrow.pause-blocks-open-only', 'success', async () => {
    await c.warp(86_400n); // new day: R8 left the global cap full
    const u = await k.user(USDC(100));
    const a = await k.open(u, USDC(10));
    const b = await k.open(u, USDC(10));
    const stranger = await c.fresh();
    const np = await c.expectRevert('NotGuardian', stranger, k.escrow, reloadEscrowAbi, 'pause');
    if (np.status !== 'pass') throw new Error(`stranger pause: ${np.note}`);
    const p = await c.send(k.guardian, k.escrow, reloadEscrowAbi, 'pause');
    const blocked = await c.expectRevert('IsPaused', u.addr, k.escrow, reloadEscrowAbi, 'open', [
      u.card,
      USDC(10),
      ref('o'),
    ]);
    if (blocked.status !== 'pass') throw new Error(`open while paused: ${blocked.note}`);
    await c.send(k.filler, k.escrow, reloadEscrowAbi, 'fill', [a.id, ref('p')]);
    await c.warp(timeout);
    await c.send(stranger, k.escrow, reloadEscrowAbi, 'refund', [b.id]);
    const v = await c.read<string>(k.escrow, reloadEscrowAbi, 'guardian');
    const up = await c.send(k.guardian, k.escrow, reloadEscrowAbi, 'unpause');
    const again = await k.open(u, USDC(10));
    return {
      tx: p.hash,
      gasUsed: p.gasUsed,
      note: `paused: open IsPaused ${blocked.tx}, fill and refund ok; unpause by guardian ${v} ${up.hash}; open ok ${again.hash}`,
    };
  });

  // R10 escrow.admin-cannot-redirect
  await step(c, k, 'escrow.admin-cannot-redirect', 'success', async () => {
    const u = await k.user(USDC(100));
    const target = await k.open(u, USDC(20));
    const before = await k.order(target.id);
    const decoyUser = await k.user(USDC(100));
    const decoy = await k.open(decoyUser, USDC(5));
    const attacker = await c.fresh();
    const holders: Record<string, Address> = {
      filler: k.filler,
      guardian: k.guardian,
      publisher: c.role('publisher'),
      runner: c.role('runner'),
      admin: c.role('admin'),
      splitter: c.a.feeSplitter as Address,
    };
    const addrOf: Record<string, Address | undefined> = {
      ReloadEscrow: k.escrow,
      PerksBucket: c.a.perksBucket,
      RewardDistributor: c.a.rewardDistributor,
      RewardVault: c.a.rewardVault,
    };
    const lastEpoch = await c.read<bigint>(
      c.a.rewardDistributor as Address,
      forgeAbi('RewardDistributor'),
      'lastEpoch',
    );
    const nAssets = await c.read<bigint>(
      c.a.rewardDistributor as Address,
      forgeAbi('RewardDistributor'),
      'assetCount',
    );
    const argsFor: Record<string, readonly unknown[]> = {
      'ReloadEscrow.bindCard': [before.cardRef, attacker],
      'ReloadEscrow.fill': [decoy.id, ref('p')],
      'ReloadEscrow.pause': [],
      'ReloadEscrow.unpause': [],
      'PerksBucket.credit': [1n, 1n],
      'PerksBucket.forwardBurn': [],
      'PerksBucket.setBurnTarget': [k.escrow],
      'PerksBucket.setStakingTarget': [k.escrow],
      'RewardDistributor.postEpoch': [
        lastEpoch + 1n,
        ref('root'),
        Array.from({ length: Number(nAssets) }, () => 0n),
      ],
      'RewardDistributor.veto': [lastEpoch + 1n],
      'RewardVault.draw': [0, 1n, USDC(1), ref('tx')],
      'RewardVault.pause': [],
      'RewardVault.unpause': [],
    };
    // contract callers (the splitter) and the admin Safe hold no HYPE on the fork: gas only, nothing else changes
    for (const h of Object.values(holders))
      if ((await c.client.getBalance({ address: h })) < 10n ** 17n) await c.setHype(h, 10n ** 18n);
    const done: string[] = [];
    const skipped: string[] = [];
    for (const p of privilegedTable()) {
      const key = `${p.contract}.${p.fn}`;
      const to = addrOf[p.contract];
      const from = holders[p.caller];
      const args = argsFor[key];
      if (!to || !from || !args) {
        skipped.push(`${key} (${p.caller}: not deployed in phase 1 or no holder)`);
        continue;
      }
      const data = (await import('viem')).encodeFunctionData({
        abi: forgeAbi(p.contract),
        functionName: p.fn,
        args,
      } as never);
      const r = await c.sendRaw(from, to, data, { gas: 1_500_000n });
      const now = await k.order(target.id);
      const same =
        now.account === before.account &&
        now.amount === before.amount &&
        now.fee === before.fee &&
        now.cardRef === before.cardRef &&
        now.deadline === before.deadline &&
        now.status === OPEN;
      if (!same) {
        const e = new Error(`${key} by ${p.caller} changed the open order`) as Error & { tx?: Hex };
        e.tx = r.hash;
        throw e;
      }
      done.push(`${key}:${r.status}`);
    }
    // the escrow is still un-paused for the refund path; the order still pays its own account, exactly
    const bal = await c.usdc(u.addr);
    await c.warp(timeout);
    await c.send(attacker, k.escrow, reloadEscrowAbi, 'refund', [target.id]);
    if ((await c.usdc(u.addr)) - bal !== before.amount + before.fee) throw new Error('refund amount changed');
    if ((await c.read<Address>(k.escrow, reloadEscrowAbi, 'cardOwner', [before.cardRef])) !== u.addr)
      throw new Error('card binding changed');
    return {
      note: `${done.length} privileged calls (${done.join(', ')}); skipped ${skipped.join(', ') || 'none'}`,
    };
  });
  void FACTS;
}
