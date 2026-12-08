/**
 * Todo 20b, row group R11 (spec 3.3): the AutoReloadPolicy session key on the ForkDeploy contracts. The passkey installs
 * the permission (12's buildInstall), then the session key sends ops through the shipped sessionOp code to the sponsor
 * proxy (fork VerifyingPaymaster) and Alto. "refused" = the bundler's simulation rejected the op (no tx is created).
 * Runs last: its 90-day warp is reverted with the area snapshot.
 */
import { type Address, encodeFunctionData, erc20Abi, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAddress } from 'viem/accounts';
import { autoReloadPolicyAbi, reloadEscrowAbi } from '../../../src/shared/abi';
import { FACTS, rpc } from '../lib';
import { services } from './account';
import { bank, type Ctx, ref, USDC } from './ctx';

export async function run(c: Ctx): Promise<void> {
  const { svc, newAccount, waitOp, sponsorUrl } = await services(c);
  const { db } = await import('../../../src/db/client');
  const { eq } = await import('drizzle-orm');
  const { accounts, autoreloadRules, cards } = await import('../../../src/db/schema');
  const { createCard } = await import('../../../src/modules/cards/service');
  // the app's live izipay provider refuses a non-https base URL (cards/provider.ts endpoint()), so the fork's http
  // izipay mock is unreachable (finding in docs/handoffs/20b.md); the card is issued by the in-process mock adapter
  // (the on-chain bindCard by the filler key is the shipped path either way)
  const { cardSettings } = await import('../../../src/modules/cards/settings');
  cardSettings.mode = 'mock';
  const { orderRefOf } = await import('../../../src/modules/reload/build');
  const { buildInstall, buildClear, PERMISSION_ID_32 } = await import(
    '../../../src/modules/autoreload/install'
  );
  const { loadSessionKey } = await import('../../../src/modules/autoreload/sessionKeys');
  const { openCallData, sendSessionOp, sessionOpDeps } = await import(
    '../../../src/modules/autoreload/sessionOp'
  );
  const { encodeExecute } = await import('../../../src/modules/accounts/userop');
  const escrow = c.a.reloadEscrow as Address;
  const policy = c.a.autoReloadPolicy as Address;

  // the session op RPC: the sponsor proxy (pm_sponsorUserOperation, the rest forwarded to Alto); BACKLOG 51 workaround
  sessionOpDeps.rpc = (async (method: string, params: unknown[]) =>
    rpc(sponsorUrl, method, params, 1)) as never;
  sessionOpDeps.client = (() => c.client) as never;

  type User = Awaited<ReturnType<typeof setup>>;
  async function setup(name: string, rule: { target: bigint; dailyCap: bigint; maxPerReload: bigint }) {
    const u = await newAccount(name);
    await c.setHype(u.address, 10n ** 18n); // account.create-and-first-op finding: an unfunded new account cannot be estimated
    await db
      .insert(accounts)
      .values({ id: u.accountId, address: u.address.toLowerCase() as Hex })
      .onConflictDoNothing();
    await c.transferUsdc(await bank(c, USDC(500)), u.address, USDC(300));
    const cardId = (await createCard(u.accountId)).id;
    const [row] = await db.select().from(cards).where(eq(cards.id, cardId));
    const cardRef = row?.cardRef as Hex;
    // the passkey approves the escrow and installs the permission (sponsored)
    const approve = await svc.prepareUserOp(
      u.accountId,
      [
        {
          to: FACTS.usdc as Address,
          value: 0n,
          data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [escrow, 2n ** 255n] }),
        },
      ],
      { purpose: 'reload' },
    );
    const a1 = await svc.submitUserOp(u.accountId, approve.id, u.auth.assert(approve.challenge));
    if ((await waitOp(a1.userOpHash)).status !== 'success') throw new Error('approve op failed');
    const b = await buildInstall(u.accountId, { cardId, floor: USDC(20), ...rule });
    const r = await svc.submitUserOp(u.accountId, b.prepId, u.auth.assert(b.challenge));
    if ((await waitOp(r.userOpHash)).status !== 'success') throw new Error('install UserOp failed');
    const cfg = await c.read<{ dailyCap: bigint; cardRef: Hex }>(policy, autoReloadPolicyAbi, 'configOf', [
      PERMISSION_ID_32,
      u.address,
    ]);
    if (cfg.dailyCap !== rule.dailyCap || cfg.cardRef !== cardRef)
      throw new Error('policy config differs from the rule');
    return { ...u, cardId, cardRef, installOp: r.userOpHash };
  }
  const key = async (u: User) => {
    const [rule] = await db.select().from(autoreloadRules).where(eq(autoreloadRules.accountId, u.accountId));
    if (!rule) throw new Error('no rule row');
    return loadSessionKey(rule);
  };
  async function session(
    u: User,
    callData: Hex,
  ): Promise<{ result: 'mined' | 'reverted' | 'refused' | 'not-sent'; detail: string }> {
    const r = await sendSessionOp({
      accountId: u.accountId,
      sender: u.address,
      key: await key(u),
      callData,
      day: await c.day(),
      now: new Date(),
    });
    if (r.status !== 'sent')
      return {
        // only a simulation revert (the policy or the escrow) counts as refused; a declined sponsor is not a refusal
        result: r.status === 'refused' ? 'refused' : 'not-sent',
        detail: `${r.status}: ${String((r as { reason?: string }).reason ?? '').slice(0, 400)}`,
      };
    for (let i = 0; i < 240; i++) {
      const rc = await svc.currentBundler().receipt(r.opHash);
      if (rc) return { result: rc.success ? 'mined' : 'reverted', detail: rc.txHash };
      await Bun.sleep(500);
    }
    throw new Error('session op not mined');
  }
  const open = (u: User, amount: bigint, card: Hex = u.cardRef) =>
    session(u, openCallData(escrow, card, amount, orderRefOf(u.accountId, u.cardId)));
  const expectRefused = async (u: User, calldata: Hex | Promise<{ result: string; detail: string }>) => {
    const r = typeof calldata === 'string' ? await session(u, calldata) : await calldata;
    return r.result === 'refused' && r.detail.startsWith('refused: estimate:')
      ? { revert: 'policy FAIL (simulation)', note: r.detail }
      : { status: 'fail' as const, note: `expected refused, got ${r.result} ${r.detail}` };
  };

  const rule = { target: USDC(100), dailyCap: USDC(60), maxPerReload: USDC(40) };
  let u: User | undefined;
  let late: User | undefined;
  try {
    u = await setup('fork-r11', rule);
    late = await setup('fork-r11-expiry', rule);
  } catch (err) {
    c.add({
      name: 'policy.setup',
      kind: 'success',
      status: 'fail',
      note: (err as Error).message.slice(0, 400),
    });
    return;
  }
  const A = u;
  const B = late;
  const preB = await open(B, USDC(5));

  await c.check('policy.session-key-in-limits', 'success', async () => {
    const before = await c.read<bigint>(escrow, reloadEscrowAbi, 'nextId');
    const gas = await c.client.getBalance({ address: A.address });
    const r = await open(A, USDC(40));
    if (r.result !== 'mined') throw new Error(`open 40: ${r.result} ${r.detail}`);
    const o = await c.read<{ account: Address; amount: bigint }>(escrow, reloadEscrowAbi, 'orders', [before]);
    if (o.account.toLowerCase() !== A.address.toLowerCase() || o.amount !== USDC(40))
      throw new Error('order differs');
    if ((await c.client.getBalance({ address: A.address })) !== gas)
      throw new Error('the account paid gas (not sponsored)');
    const spent = await c.read<bigint>(policy, autoReloadPolicyAbi, 'spentOnDay', [
      PERMISSION_ID_32,
      A.address,
      await c.day(),
    ]);
    return {
      tx: r.detail as Hex,
      note: `install ${A.installOp}; open 40 within limits, sponsored; spentOnDay ${spent}`,
    };
  });
  await c.check('policy.other-card-refused', 'expected-failure', async () => {
    const other = ref('other-card');
    await c.send(c.role('filler'), escrow, reloadEscrowAbi, 'bindCard', [other, A.address]); // same owner: only the policy blocks it
    return expectRefused(A, open(A, USDC(5), other));
  });
  await c.check('policy.other-selector-refused', 'expected-failure', async () =>
    expectRefused(
      A,
      encodeExecute([
        {
          to: escrow,
          value: 0n,
          data: encodeFunctionData({ abi: reloadEscrowAbi, functionName: 'refund', args: [1n] }),
        },
      ]),
    ),
  );
  await c.check('policy.other-target-refused', 'expected-failure', async () => {
    const thief = privateKeyToAddress(generatePrivateKey());
    return expectRefused(
      A,
      encodeExecute([
        {
          to: FACTS.usdc as Address,
          value: 0n,
          data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [thief, USDC(1)] }),
        },
      ]),
    );
  });
  await c.check('policy.over-max-per-reload', 'expected-failure', async () =>
    expectRefused(A, open(A, USDC('40.000001'))),
  );
  await c.check('policy.over-daily-cap', 'expected-failure', async () => {
    const over = await open(A, USDC(30)); // 40 + 30 > 60
    if (over.result !== 'refused') return { status: 'fail', note: `40+30 ${over.result}` };
    const fit = await open(A, USDC(20)); // exactly 60
    if (fit.result !== 'mined') return { status: 'fail', note: `40+20 ${fit.result} ${fit.detail}` };
    const one = await open(A, USDC(1));
    return one.result === 'refused'
      ? {
          revert: 'policy FAIL (simulation)',
          note: `40+30 refused; 40+20 = cap mined ${fit.detail}; +1 refused`,
        }
      : { status: 'fail', note: `+1 over the cap ${one.result}` };
  });
  await c.check('policy.revoked', 'expected-failure', async () => {
    const b = await buildClear(A.accountId);
    const r = await svc.submitUserOp(A.accountId, b.prepId, A.auth.assert(b.challenge));
    if ((await waitOp(r.userOpHash)).status !== 'success') throw new Error('uninstall op failed');
    await c.warp(86_400n); // a new day, so only the revoke stands in the way
    const res = await expectRefused(A, open(A, USDC(5)));
    return { ...res, note: `revoked by the passkey (${r.userOpHash}); next day open: ${res.note}` };
  });
  await c.check('policy.after-expiry', 'expected-failure', async () => {
    const pre = preB; // sent before any warp (see setup)
    if (pre.result !== 'mined') return { status: 'fail', note: `before expiry: ${pre.result} ${pre.detail}` };
    await c.warp(90n * 86_400n + 1n);
    const res = await expectRefused(B, open(B, USDC(5)));
    return { ...res, note: `open before expiry mined ${pre.detail}; after 90 d + 1 s: ${res.note}` };
  });
}
