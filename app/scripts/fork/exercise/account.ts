/**
 * Todo 20b, rows R1 to R4: passkey Kernel accounts on the Elysium fork through the shipped account service (09), the
 * fork's Alto bundler and the sponsor proxy (the fork's VerifyingPaymaster, 20a). The API's Pimlico URL is hard-coded
 * (20a finding 2, BACKLOG 51), so the service is pointed at the sponsor proxy with its own test hook (setAccountsDeps)
 * instead of editing app/src. R3 runs contracts/test/fork/SameAddress.t.sol against both forks.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isoBase64URL } from '@simplewebauthn/server/helpers';
import { type Address, bytesToHex, encodeAbiParameters, encodeFunctionData, erc20Abi, type Hex } from 'viem';
import { BACKEND, env, FACTS, FORK_DIR, hevmUrl } from '../lib';
import type { Ctx } from './ctx';

/** Loads .fork/backend.env.fork into process.env (values never printed) before any app module reads config. */
export function loadForkEnv(): void {
  const text = readFileSync(join(FORK_DIR, 'backend.env.fork'), 'utf8');
  for (const line of text.split('\n')) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m && process.env[m[1] as string] === undefined)
      process.env[m[1] as string] = (m[2] as string).replace(/^"|"$/g, '');
  }
}

export async function services(c: Ctx) {
  loadForkEnv();
  const svc = await import('../../../src/modules/accounts/service');
  const { pimlicoBundler } = await import('../../../src/modules/accounts/bundler');
  const { softAuthenticator } = await import('../../../src/modules/accounts/testkit');
  const { registrationOptions } = await import('../../../src/modules/accounts/webauthn');
  const sponsorUrl = `http://127.0.0.1:${env('SPONSOR')}`;
  const bundler = pimlicoBundler(sponsorUrl);
  svc.setAccountsDeps({ client: c.client as never, bundler, chainId: await c.client.getChainId() });
  // the worker is stopped for the run: its runner:price job runs in-process (app.ts runPriceJob)
  const { runPriceJob } = await import('./app');
  await runPriceJob();
  const rpId = process.env.WEBAUTHN_RP_ID ?? 'localhost';
  const origin = (process.env.WEBAUTHN_ORIGINS ?? 'http://localhost:3000').split(',')[0] as string;
  const newAccount = async (name: string) => {
    const auth = softAuthenticator({ rpId, origin });
    const opts = await registrationOptions({ userHandle: `${name}-${Date.now()}`, rpId, rpName: 'Hyvra' });
    const reg = await svc.registerAccount(auth.register(opts.challenge));
    return { auth, ...reg };
  };
  const waitOp = async (hash: Hex) => {
    for (let i = 0; i < 240; i++) {
      const s = await svc.opStatus(hash);
      if (s.status !== 'pending') return s;
      await Bun.sleep(500);
    }
    throw new Error(`UserOp ${hash} not mined`);
  };
  return { svc, bundler, newAccount, waitOp, sponsorUrl };
}

export async function run(c: Ctx): Promise<void> {
  const { svc, bundler, newAccount, waitOp } = await services(c);
  const { predictAddress } = await import('../../../src/modules/accounts/kernel');
  const { P256_N, parseDerSignature } = await import('../../../src/modules/accounts/webauthn');
  const { db } = await import('../../../src/db/client');
  const { sponsorBudget } = await import('../../../src/db/schema');
  const { utcDay, defaultLimits, sponsorAllowed } = await import('../../../src/modules/accounts/sponsor');
  const { eq, sql } = await import('drizzle-orm');

  let acct: Awaited<ReturnType<typeof newAccount>> | undefined;
  /** R1 body. `fundFirst`: give the counterfactual account 1 HYPE before preparing (the finding-1 workaround). */
  const firstOp = async (fundFirst: boolean) => {
    const a = await newAccount(fundFirst ? 'fork-r1-funded' : 'fork-r1');
    const row = await svc.getAccount(a.accountId);
    const predicted = await predictAddress(c.client, svc.credentialOf(row), BigInt(row.salt));
    if (predicted.toLowerCase() !== a.address.toLowerCase())
      throw new Error(`stored ${a.address}, factory predicts ${predicted}`);
    if (await c.client.getCode({ address: a.address }))
      throw new Error('account already has code (not counterfactual)');
    if (fundFirst) await c.setHype(a.address, 10n ** 18n);
    const hype = await c.client.getBalance({ address: a.address });
    const to = await c.fresh(0n);
    const p = await svc.prepareUserOp(a.accountId, [{ to, value: 0n, data: '0x' }], { purpose: 'deploy' });
    if (!p.sponsored) throw new Error(`first op not sponsored: ${p.notice?.code ?? 'no notice'}`);
    if (!p.userOp.factory) throw new Error('first op has no factory (initCode)');
    const r = await svc.submitUserOp(a.accountId, p.id, a.auth.assert(p.challenge));
    const s = await waitOp(r.userOpHash);
    const code = await c.client.getCode({ address: a.address });
    if (s.status !== 'success' || !code) throw new Error(`first op ${s.status}, code ${code ? 'yes' : 'no'}`);
    if ((await c.client.getBalance({ address: a.address })) !== hype) throw new Error('the account paid gas');
    acct = a;
    const rc = await bundler.receipt(r.userOpHash);
    const gas = rc ? (await c.client.getTransactionReceipt({ hash: rc.txHash })).gasUsed : undefined;
    return {
      ...(rc ? { tx: rc.txHash } : {}),
      ...(gas ? { gasUsed: gas } : {}),
      note: `account ${a.address} = factory prediction; deployed by its first sponsored UserOp ${r.userOpHash} (paymaster ${p.userOp.paymaster}); account HYPE ${hype} unchanged`,
    };
  };
  await c.check('account.create-and-first-op', 'success', async () => {
    try {
      return await firstOp(false);
    } catch (err) {
      return {
        status: 'fail',
        revert: "AA21 didn't pay prefund (eth_estimateUserOperationGas)",
        note: `BUG: ${(err as Error).message} A new account holds 0 HYPE; prepareUserOp estimates gas before it asks the paymaster, without a paymaster or a balance override, so the bundler simulation fails AA21 and the first sponsored op is never built (app/src/modules/accounts/service.ts:225 bundler.estimate(op) runs before bundler.sponsor; bundler.ts:115)`,
      };
    }
  });
  await c.check('account.create-and-first-op.funded-workaround', 'success', async () => firstOp(true));

  await c.check('account.high-s-refused', 'expected-failure', async () => {
    if (!acct) throw new Error('no deployed account from R1');
    const p = await svc.prepareUserOp(acct.accountId, [{ to: await c.fresh(0n), value: 0n, data: '0x' }], {
      purpose: 'reload',
    });
    const high = acct.auth.assert(p.challenge, { highS: true });
    const { r, s } = parseDerSignature(isoBase64URL.toBuffer(high.response.signature));
    if (!(s > P256_N / 2n)) throw new Error('fixture is not high-s');
    const clientData = isoBase64URL.toUTF8String(high.response.clientDataJSON);
    const sig = encodeAbiParameters(
      [
        { type: 'bytes' },
        { type: 'string' },
        { type: 'uint256' },
        { type: 'uint256' },
        { type: 'uint256' },
        { type: 'bool' },
      ],
      [
        bytesToHex(isoBase64URL.toBuffer(high.response.authenticatorData)),
        clientData,
        BigInt(clientData.lastIndexOf('"type":"webauthn.get"')),
        r,
        s,
        false,
      ],
    );
    let refused = '';
    try {
      await bundler.send({ ...p.userOp, signature: sig } as never);
    } catch (err) {
      refused = (err as Error).message.slice(0, 160);
    }
    if (!refused) return { status: 'fail', note: 'the bundler accepted a high-s signature' };
    return {
      revert: 'validation failed (high s)',
      note: `raw high-s signature refused by simulation: ${refused}`,
    };
  });

  await c.check('account.paymaster-budget-exhausted', 'success', async () => {
    const a = acct ?? (await newAccount('fork-r4'));
    const day = utcDay(new Date());
    const daily = defaultLimits().dailyMicros;
    await db.insert(sponsorBudget).values({ key: day }).onConflictDoNothing();
    const [saved] = await db.select().from(sponsorBudget).where(eq(sponsorBudget.key, day));
    try {
      await db
        .update(sponsorBudget)
        .set({ spentMicros: sql`${daily.toString()}::bigint` })
        .where(eq(sponsorBudget.key, day));
      // a USDC transfer is a covered call shape for purpose pay (lane 11 call policy, BACKLOG 69), so the refusal comes
      // from the budget and not from SPONSOR_NOT_COVERED
      const { bank } = await import('./ctx');
      await c.transferUsdc(await bank(c, 1_000_000n), a.address, 1_000_000n);
      const p = await svc.prepareUserOp(
        a.accountId,
        [
          {
            to: FACTS.usdc as Address,
            value: 0n,
            data: encodeFunctionData({
              abi: erc20Abi,
              functionName: 'transfer',
              args: [await c.fresh(0n), 1n],
            }),
          },
        ],
        { purpose: 'pay' },
      );
      if (p.sponsored) throw new Error('sponsored with the daily budget used up');
      // daily_budget maps to SPONSOR_PAUSED ("You pay the gas in HYPE"); SPONSOR_QUOTA is the per-account limit
      const why = await sponsorAllowed(10n ** 12n, 30_000_000n, new Date(), a.accountId);
      if (p.notice?.code !== 'SPONSOR_PAUSED' || why.ok || why.reason !== 'daily_budget')
        throw new Error(`notice ${JSON.stringify(p.notice)}, reason ${JSON.stringify(why)}`);
      // own gas: the account pays in HYPE
      await c.setHype(a.address, 10n ** 18n);
      const r = await svc.submitUserOp(a.accountId, p.id, a.auth.assert(p.challenge));
      const s = await waitOp(r.userOpHash);
      if (s.status !== 'success') throw new Error(`own-gas op ${s.status}`);
      const rc = await bundler.receipt(r.userOpHash);
      return {
        ...(rc ? { tx: rc.txHash } : {}),
        note: `daily budget used (reason daily_budget): prepare returned unsponsored with "${p.notice?.message}"; own-gas op ${r.userOpHash} mined`,
      };
    } finally {
      if (saved)
        await db
          .update(sponsorBudget)
          .set({ spentMicros: saved.spentMicros })
          .where(eq(sponsorBudget.key, day));
    }
  });

  await c.check('SameAddress.t.sol::test_sameAddress_1000Salts', 'success', async () => {
    const r = spawnSync(
      `${process.env.HOME}/.foundry/bin/forge`,
      ['test', '--match-path', 'test/fork/SameAddress.t.sol'],
      {
        cwd: join(BACKEND, 'contracts'),
        env: { ...process.env, ELYSIUM_RPC: c.url, HYPEREVM_RPC: hevmUrl() },
        encoding: 'utf8',
      },
    );
    const line = (r.stdout ?? '').split('\n').find((l) => l.includes('test_sameAddress_1000Salts')) ?? '';
    return {
      status: r.status === 0 && line.includes('[PASS]') ? 'pass' : 'fail',
      note: line.trim() || (r.stderr ?? '').slice(0, 200),
    };
  });
}
