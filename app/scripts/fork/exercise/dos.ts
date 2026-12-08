/**
 * Todo 20b, rows R18 to R21 (audit lesson S-1: DoS and griefing are in scope). The worker (filler, refunder, keeper)
 * is stopped for the whole exercise run, so R19 and R20 run with the filler and the keeper down.
 */
import { type Address, encodeFunctionData, erc20Abi } from 'viem';
import { reloadEscrowAbi } from '../../../src/shared/abi';
import { env, FACTS } from '../lib';
import { services } from './account';
import type { Ctx } from './ctx';
import { USDC } from './ctx';
import { EscrowKit } from './escrow';

export async function run(c: Ctx): Promise<void> {
  const k = new EscrowKit(c);
  const timeout = BigInt(c.args.timeout as string);
  const max = BigInt(c.args.maxGlobalDay as string);

  await c.check('dos.sybil-global-cap', 'success', async () => {
    const now = await c.now();
    await c.warp(86_400n - (now % 86_400n) + 60n); // a fresh UTC day
    const day = await c.day();
    const sybils = [];
    for (let i = 0; i < 20; i++) sybils.push(await k.user(USDC('253.75')));
    const ids: bigint[] = [];
    for (const s of sybils) ids.push((await k.open(s, USDC(250))).id);
    const used = await c.read<bigint>(k.escrow, reloadEscrowAbi, 'usedGlobalDay', [day]);
    const honest = await k.user(USDC(50));
    const blocked = await c.expectRevert('GlobalDayCap', honest.addr, k.escrow, reloadEscrowAbi, 'open', [
      honest.card,
      USDC(10),
      `0x${'ab'.repeat(32)}`,
    ]);
    await c.warp(timeout);
    const stranger = await c.fresh();
    for (const id of ids) await c.send(stranger, k.escrow, reloadEscrowAbi, 'refund', [id]);
    const freed = await c.read<bigint>(k.escrow, reloadEscrowAbi, 'usedGlobalDay', [day]);
    const ok = await k.open(honest, USDC(10));
    // the same sybils can re-open at once after their refunds (they lose only gas): the block repeats
    let reopened = 0;
    for (const s of sybils.slice(0, 19)) {
      await k.open(s, USDC(250));
      reopened++;
    }
    // 19 x 250 + 10 = 4,760 used: a second honest user's 240.01 no longer fits
    const honest2 = await k.user(USDC(300));
    const again = await c.expectRevert('GlobalDayCap', honest2.addr, k.escrow, reloadEscrowAbi, 'open', [
      honest2.card,
      USDC('240.01'),
      `0x${'cd'.repeat(32)}`,
    ]);
    await k.invariant();
    const rule = used === max && blocked.status === 'pass' && freed === 0n;
    return {
      status: rule ? 'pass' : 'fail',
      tx: blocked.tx,
      revert: blocked.revert,
      note:
        `20 sybils x 250 filled the global day (${used}); honest open blocked GlobalDayCap ${blocked.tx}; after 15 min a stranger refunded all 20 ` +
        `and the cap freed to ${freed} (02 rule: refunds restore the day buckets); honest open ok ${ok.hash}; ${reopened} sybils re-opened at once ` +
        `and blocked honest users again (${again.revert} ${again.tx}). FINDING: honest users are blocked while sybil orders sit open, repeatably; ` +
        `the only on-chain gate is the filler's bindCard (one card per account), so the off-chain card issue gate is the defence`,
    };
  });

  await c.check('dos.filler-down', 'success', async () => {
    await c.warp(86_400n);
    const users = [await k.user(USDC(100)), await k.user(USDC(100)), await k.user(USDC(100))];
    const before = await Promise.all(users.map((u) => c.usdc(u.addr)));
    const ids = [];
    for (const [i, u] of users.entries()) ids.push((await k.open(u, USDC(10 * (i + 1)))).id);
    await c.warp(timeout);
    const stranger = await c.fresh();
    const hashes: `0x${string}`[] = [];
    for (const id of ids)
      hashes.push((await c.send(stranger, k.escrow, reloadEscrowAbi, 'refund', [id])).hash);
    const after = await Promise.all(users.map((u) => c.usdc(u.addr)));
    if (after.some((a, i) => a !== before[i])) throw new Error('a user did not get amount + fee back');
    await k.invariant();
    return {
      tx: hashes[0],
      note: `worker (filler) stopped; ${ids.length} open orders refunded in full by a stranger after the deadline (${hashes.join(', ')})`,
    };
  });

  await c.check('dos.keeper-down', 'success', async () => {
    // keeper and worker stopped: a passkey account moves its own USDC, and an order it opened refunds to it
    const { svc, newAccount, waitOp } = await services(c);
    const u = await newAccount('fork-r20');
    await c.setHype(u.address, 10n ** 18n); // account.create-and-first-op finding: an unfunded new account cannot be estimated
    const { bank } = await import('./ctx');
    await c.transferUsdc(await bank(c, USDC(100)), u.address, USDC(20));
    const card =
      `0x${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex')}` as `0x${string}`;
    await c.send(k.filler, k.escrow, reloadEscrowAbi, 'bindCard', [card, u.address]);
    const ref =
      `0x${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex')}` as `0x${string}`;
    const p1 = await svc.prepareUserOp(
      u.accountId,
      [
        {
          to: FACTS.usdc as Address,
          value: 0n,
          data: encodeFunctionData({
            abi: erc20Abi,
            functionName: 'approve',
            args: [k.escrow, USDC('5.075')],
          }),
        },
        {
          to: k.escrow,
          value: 0n,
          data: encodeFunctionData({
            abi: reloadEscrowAbi,
            functionName: 'open',
            args: [card, USDC(5), ref],
          }),
        },
      ],
      { purpose: 'reload' },
    );
    const r1 = await svc.submitUserOp(u.accountId, p1.id, u.auth.assert(p1.challenge));
    if ((await waitOp(r1.userOpHash)).status !== 'success') throw new Error('own reload op failed');
    const id = (await c.read<bigint>(k.escrow, reloadEscrowAbi, 'nextId')) - 1n;
    const out = await c.fresh(0n);
    const p2 = await svc.prepareUserOp(
      u.accountId,
      [
        {
          to: FACTS.usdc as Address,
          value: 0n,
          data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [out, USDC(10)] }),
        },
      ],
      { purpose: 'pay' },
    );
    const r2 = await svc.submitUserOp(u.accountId, p2.id, u.auth.assert(p2.challenge));
    if ((await waitOp(r2.userOpHash)).status !== 'success') throw new Error('own transfer op failed');
    if ((await c.usdc(out)) !== USDC(10)) throw new Error('transfer did not arrive');
    await c.warp(timeout);
    const before = await c.usdc(u.address);
    const rf = await c.send(await c.fresh(), k.escrow, reloadEscrowAbi, 'refund', [id]);
    if ((await c.usdc(u.address)) - before !== USDC('5.075'))
      throw new Error('refund to the account differs');
    return {
      tx: rf.hash,
      note: `keeper down: the passkey opened its own reload (${r1.userOpHash}) and sent 10 USDC out (${r2.userOpHash}); the order refunded to the account`,
    };
  });

  await c.check('dos.api-rate-limit', 'success', async () => {
    const api = `http://127.0.0.1:${env('API')}`;
    const { loadForkEnv } = await import('./account');
    loadForkEnv();
    const origin = (process.env.CORS_ORIGINS ?? '').split(',')[0] ?? '';
    const post = (ip: string) =>
      fetch(`${api}/trpc/auth.siweNonce`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin, 'x-forwarded-for': ip },
        body: '{}',
      }).then((r) => r.status);
    const ipA = `198.51.100.${Math.floor(Math.random() * 200) + 10}`;
    const t0 = Date.now();
    const codes = await Promise.all(Array.from({ length: 200 }, () => post(ipA)));
    const secs = (Date.now() - t0) / 1000;
    const n429 = codes.filter((x) => x === 429).length;
    const n200 = codes.filter((x) => x === 200).length;
    const other = await post(`203.0.113.${Math.floor(Math.random() * 200) + 10}`);
    const health = await Promise.all(
      Array.from({ length: 200 }, () =>
        fetch(`${api}/health`, { headers: { 'x-forwarded-for': ipA } }).then((r) => r.status),
      ),
    );
    const h429 = health.filter((x) => x === 429).length;
    const pass = secs <= 10 && n429 > 0 && n200 <= 10 && other === 200;
    return {
      status: pass ? 'pass' : 'fail',
      apiView: `auth.siweNonce x200 from one IP in ${secs.toFixed(1)} s: ${n200} ok, ${n429} x 429; another IP: ${other}; /health x200 more from the same IP: ${h429} x 429 (global 300/min)`,
      note: 'per-IP limit (auth 10/min) and the global IP limit; the per-session write limit (30/min) needs a signed-in session and runs in 20c',
    };
  });
}
