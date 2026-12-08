/**
 * Todo 20c, rows R22 to R24, R29, R30: service flows through the API on the Elysium fork. Each row asserts the chain
 * effect AND the running API's view after the shipped indexer applied the blocks (spec M4: under 1 s; the row note
 * carries the measured index + read time). Harness and workarounds: ./app.ts.
 */
import type { Address, Hex } from 'viem';
import { reloadEscrowAbi } from '../../../src/shared/abi';
import { type Harness, type HUser, harness, WORKAROUND } from './app';
import type { Ctx, Row } from './ctx';
import { bank, USDC } from './ctx';

type Built = { prepId: string; challenge: string; quote: { amount: string; fee: string; total: string } };
const M4_MS = 1_000;
/** A fork-only sanctions row (the real list is loaded from the committed snapshot first, so this only adds one). */
const listedRow = (a: Address) =>
  ({ address: a.toLowerCase() as Hex, listSha256: 'fork-20c', listDate: '2026-12-08' }) as never;

/** Builds, signs and sends one manual reload through the API; returns the Opened event. */
async function reload(h: Harness, u: HUser, amount: bigint) {
  const b = await h.write<Built & { sponsored: boolean }>(
    'reload.build',
    { cardId: u.cardId, amount: amount.toString() },
    u.cookie,
  );
  if (!b.sponsored) {
    const { sponsorAllowed } = await import('../../../src/modules/accounts/sponsor');
    const why = await sponsorAllowed(10n ** 12n, 30_000_000n, new Date(), u.accountId);
    throw new Error(`reload.build for ${u.address} not sponsored (sponsorAllowed ${JSON.stringify(why)})`);
  }
  const s = await h.submit(u, b.prepId, b.challenge);
  const o = await h.opened(s.tx);
  return { ...o, tx: s.tx, quote: b.quote };
}

/** Index, then read reload.status from the running API until it shows `want` (bounded); returns the ms it took. */
async function statusView(h: Harness, u: HUser, id: bigint, want: string) {
  const idxMs = await h.index();
  const v = await h.live<{ status: string; source: string }>(
    'reload.status',
    { orderId: id.toString() },
    u.cookie,
  );
  if (v.status !== 200 || v.data?.status !== want)
    throw new Error(`reload.status ${id}: HTTP ${v.status} ${JSON.stringify(v.data)} (want ${want})`);
  return { view: `reload.status=${v.data.status} (${v.data.source})`, ms: idxMs + v.ms };
}

function m4(ms: number): Partial<Row> {
  return ms < M4_MS ? {} : { status: 'fail', note: `M4: index + API read took ${ms} ms (limit ${M4_MS})` };
}

export async function apiReload(c: Ctx): Promise<void> {
  const h = await harness(c);
  const { fillOne } = await import('../../../src/modules/reload/filler');
  const { mockControl } = await import('../../../src/modules/cards/adapter');
  const { refundPass } = await import('../../../src/modules/reload/refunder');
  const u = await h.newUser('fork-r22', { usdc: 200 });

  let firstOrder: Awaited<ReturnType<typeof reload>> | undefined;
  await c.check('api.reload-lifecycle', 'success', async () => {
    const amount = USDC('25.37');
    const q = await h.live<{ amount: string; fee: string; total: string }>(
      'reload.quote',
      { amount: amount.toString() },
      u.cookie,
    );
    if (q.status !== 200) throw new Error(`reload.quote HTTP ${q.status}`);
    const o = await reload(h, u, amount);
    firstOrder = o;
    const open = await statusView(h, u, o.id, 'open');
    const bad1 = await h.escrowConsistent();
    if (bad1) throw new Error(`after open: ${bad1}`);
    // supplier success (mock credits at reload time) then the filler's fill
    const r = await fillOne(o.id);
    if (r !== 'filled') throw new Error(`fillOne ${o.id} = ${r}`);
    const filled = await statusView(h, u, o.id, 'filled');
    const bad2 = await h.escrowConsistent();
    if (bad2) throw new Error(`after fill: ${bad2}`);
    // failing supplier: the reload is rejected, the order is not filled, the refunder refunds after the deadline
    const o2 = await reload(h, u, USDC(10));
    mockControl.nextReloadState = 'rejected';
    const r2 = await fillOne(o2.id);
    mockControl.nextReloadState = 'credited';
    if (r2 !== 'not_credited') throw new Error(`rejected reload: fillOne = ${r2}`);
    const before = await c.usdc(u.address);
    await c.warp(15 * 60 + 1);
    const rf = await refundPass(await h.chainDate());
    if (rf.refunded < 1) throw new Error(`refundPass refunded ${rf.refunded}`);
    const back = (await c.usdc(u.address)) - before;
    if (back !== o2.amount + o2.fee) throw new Error(`refund returned ${back}, want ${o2.amount + o2.fee}`);
    const refunded = await statusView(h, u, o2.id, 'refunded');
    const bad3 = await h.escrowConsistent();
    if (bad3) throw new Error(`after refund: ${bad3}`);
    const worst = Math.max(open.ms, filled.ms, refunded.ms);
    return {
      tx: o.tx,
      gasUsed: o.gasUsed,
      apiView: `${open.view} -> ${filled.view}; order ${o2.id}: ${refunded.view}`,
      note: `quote ${q.data.amount}+${q.data.fee}; order ${o.id} opened by a passkey UserOp, supplier (mock adapter, IZIPAY_MODE=mock) credited, filled by the filler; order ${o2.id} supplier rejected, refunded ${back} micros by the refunder after 15 min; escrow = open orders after each step; slowest index+read ${worst} ms. ${WORKAROUND}`,
      ...m4(worst),
    };
  });

  await c.check('api.quote-equals-execution', 'success', async () => {
    // its own fresh user: the lifecycle user's order was just refunded, and the BACKLOG 56 reload gate refuses to
    // sponsor that account's next open for the refund cooldown, by design
    const u = await h.newUser('fork-r23', { usdc: 200 });
    const amounts = [USDC(1), USDC('33.33'), USDC('99.999999')];
    const seen: string[] = [];
    for (const amount of amounts) {
      const q = await h.live<{ amount: string; fee: string }>(
        'reload.quote',
        { amount: amount.toString() },
        u.cookie,
      );
      const o = await reload(h, u, amount);
      if (BigInt(q.data.amount) !== o.amount || BigInt(q.data.fee) !== o.fee)
        throw new Error(`quote ${q.data.amount}+${q.data.fee} vs open ${o.amount}+${o.fee}`);
      if (BigInt(o.quote.amount) !== o.amount || BigInt(o.quote.fee) !== o.fee)
        throw new Error(`build quote ${o.quote.amount}+${o.quote.fee} vs open ${o.amount}+${o.fee}`);
      seen.push(`${o.amount}+${o.fee}`);
      await fillOne(o.id);
    }
    return {
      ...(firstOrder ? { tx: firstOrder.tx } : {}),
      note: `reload.quote (running API) = reload.build quote = escrow Opened amount+fee to the micro: ${seen.join(', ')}. ${WORKAROUND}`,
    };
  });
}

export async function keeper(c: Ctx): Promise<void> {
  const h = await harness(c);
  const { autoreloadPass } = await import('../../../src/modules/autoreload/keeper');
  const { encodeFunctionData, erc20Abi } = await import('viem');
  const escrow = c.a.reloadEscrow as Address;

  /** A user with a standing max approval and an auto-reload rule installed through autoreload.set. */
  async function withRule(
    name: string,
    rule: { floor: bigint; target: bigint; dailyCap: bigint; maxPerReload: bigint },
  ) {
    const u = await h.newUser(name, { usdc: 400 });
    const approve = await h.svc.prepareUserOp(
      u.accountId,
      [
        {
          to: h.usdc,
          value: 0n,
          data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [escrow, 2n ** 255n] }),
        },
      ],
      { purpose: 'reload' },
    );
    await h.submit(u, approve.id, approve.challenge);
    const b = await h.write<{ prepId: string; challenge: string }>(
      'autoreload.set',
      {
        cardId: u.cardId,
        floor: rule.floor.toString(),
        target: rule.target.toString(),
        dailyCap: rule.dailyCap.toString(),
        maxPerReload: rule.maxPerReload.toString(),
      },
      u.cookie,
    );
    await h.submit(u, b.prepId, b.challenge);
    // the keeper only sends for an active rule (12: active after the install op is indexed)
    await h.index();
    return u;
  }
  async function openOf(u: HUser): Promise<{ id: bigint; amount: bigint; tx?: Hex }> {
    const [row] = (
      await h.db.select().from(h.schema.reloadOrders).where(h.eq(h.schema.reloadOrders.cardId, u.cardId))
    ).filter((r) => r.status === 'open');
    if (!row) return { id: 0n, amount: 0n };
    return { id: BigInt(row.id), amount: BigInt(row.amount), tx: (row as { openTx?: Hex }).openTx };
  }
  async function waitOpen(u: HUser) {
    for (let i = 0; i < 60; i++) {
      await h.index();
      const o = await openOf(u);
      if (o.id > 0n) return o;
      await Bun.sleep(500);
    }
    throw new Error('the keeper op never opened an order');
  }

  await c.check('keeper.floor-target', 'success', async () => {
    const { fillOne } = await import('../../../src/modules/reload/filler');
    const R = { floor: USDC(20), target: USDC(50), dailyCap: USDC(200), maxPerReload: USDC(100) };
    const a = await withRule('fork-r24-a', R);
    // daily cap 60, max per reload 40: the first reload is 40 (max per reload), the second only 20 (cap left)
    const capped = await withRule('fork-r24-cap', { ...R, dailyCap: USDC(60), maxPerReload: USDC(40) });
    const frozen = await withRule('fork-r24-frozen', R);
    // card A holds 7.25 (a manual reload through the API, filled); the others hold 0
    const m = await reload(h, a, USDC('7.25'));
    if ((await fillOne(m.id)) !== 'filled') throw new Error('manual 7.25 reload not filled');
    await h.index();
    const balA = await h.cardBalance(a.providerCardId);
    if (balA !== USDC('7.25')) throw new Error(`card A balance ${balA}`);
    await h.write('card.freeze', undefined, frozen.cookie);
    // the worker passes the wall clock (balance freshness is wall time); escrow days are read from the chain
    const pass = await autoreloadPass(new Date());
    const oa = await waitOpen(a);
    const oc = await waitOpen(capped);
    const of = await openOf(frozen);
    // second pass for the capped card: fill the first order, card spent back to 0
    if ((await fillOne(oc.id)) !== 'filled') throw new Error(`fill ${oc.id} failed`);
    await h.index();
    await h.setCardBalance(capped.providerCardId, 0n);
    const pass2 = await autoreloadPass(new Date());
    let oc2 = { id: 0n, amount: 0n };
    for (let i = 0; i < 60 && oc2.id === 0n; i++) {
      await h.index();
      const rows = await h.db
        .select()
        .from(h.schema.reloadOrders)
        .where(h.eq(h.schema.reloadOrders.cardId, capped.cardId));
      const r = rows.find((x) => BigInt(x.id) !== oc.id);
      if (r) oc2 = { id: BigInt(r.id), amount: BigInt(r.amount) };
      else await Bun.sleep(500);
    }
    const want = R.target - balA;
    const problems: string[] = [];
    if (oa.amount !== want) problems.push(`opened ${oa.amount}, want target-balance ${want}`);
    if (oc.amount !== USDC(40)) problems.push(`max per reload 40: opened ${oc.amount}`);
    if (oc2.amount !== USDC(20)) problems.push(`daily cap 60 after 40: second open ${oc2.amount}`);
    if (of.id !== 0n) problems.push(`frozen card got order ${of.id}`);
    if (!pass.skipped.card_frozen) problems.push(`no card_frozen skip: ${JSON.stringify(pass.skipped)}`);
    const v = await h.live<{ status: string }>('reload.status', { orderId: oa.id.toString() }, a.cookie);
    if (v.data?.status !== 'open') problems.push(`API reload.status ${JSON.stringify(v.data)}`);
    if (problems.length) throw new Error(problems.join('; '));
    return {
      ...(oa.tx ? { tx: oa.tx } : {}),
      apiView: `reload.status=${v.data.status}`,
      note: `pass ${JSON.stringify(pass)}; balance 7.25 floor 20 target 50 -> session-key open ${oa.amount} (order ${oa.id}); cap 60/max 40 -> ${oc.amount} then ${oc2.amount} (pass2 ${JSON.stringify(pass2)}); frozen card skipped (card_frozen). ${WORKAROUND}`,
    };
  });
}

export async function risk(c: Ctx): Promise<void> {
  const h = await harness(c);
  const { privateKeyToAccount, generatePrivateKey } = await import('viem/accounts');

  await c.check('risk.velocity', 'expected-failure', async () => {
    const u = await h.newUser('fork-r29-vel', { usdc: 600 });
    const o = await reload(h, u, USDC(200));
    const r = await h.tryWrite('reload.build', { cardId: u.cardId, amount: USDC(51).toString() }, u.cookie);
    const body = JSON.stringify(r.body);
    if (r.status === 200) throw new Error('a 251st USDC of the day was built');
    if (!/50 USDC more today/.test(body)) throw new Error(`refusal ${r.status}: ${body.slice(0, 200)}`);
    const ok = await h.tryWrite('reload.build', { cardId: u.cardId, amount: USDC(50).toString() }, u.cookie);
    if (ok.status !== 200) throw new Error(`the last 50 USDC was refused: ${ok.status}`);
    return {
      tx: o.tx,
      revert: `HTTP ${r.status} VALIDATION "You can reload 50 USDC more today."`,
      note: `new account: 200 opened, +51 refused by reload.build before any UserOp, +50 still builds. ${WORKAROUND}`,
    };
  });

  await c.check('risk.screened-address-refused', 'expected-failure', async () => {
    const listed = privateKeyToAccount(generatePrivateKey());
    await (await import('../../../src/modules/risk/sanctions')).ensureSanctionsLoaded();
    await h.db.insert(h.schema.sanctionedAddresses).values(listedRow(listed.address)).onConflictDoNothing();
    // link: a user tries to link the listed HyperCore address
    const u = await h.newUser('fork-r29-link', { card: false });
    const ch = await h.tryWrite('hyper.linkChallenge', { hyperAddress: listed.address }, u.cookie);
    let linkRefused = ch.status !== 200 ? `linkChallenge HTTP ${ch.status}` : '';
    if (!linkRefused) {
      const td = (ch.body as { result: { data: Record<string, unknown> } }).result.data as never as {
        domain: never;
        types: never;
        primaryType: never;
        message: Record<string, unknown>;
      };
      const sig = await listed.signTypedData({
        ...td,
        message: { ...td.message, nonce: BigInt(td.message.nonce as string) },
      } as never);
      const l = await h.tryWrite('hyper.link', { hyperAddress: listed.address, sig }, u.cookie);
      linkRefused = l.status !== 200 ? `link HTTP ${l.status} ${JSON.stringify(l.body).slice(0, 120)}` : '';
    }
    // pay: the listed address owns an account with a number; a payer pays that number
    const payee = await h.newUser('fork-r29-payee', { card: false });
    const claim = await h.write<{ prepId: string; challenge: string }>(
      'account.claimNumber',
      undefined,
      payee.cookie,
    );
    await h.submit(payee, claim.prepId, claim.challenge);
    await h.index();
    const [num] = await h.db
      .select({ number: h.schema.accounts.number })
      .from(h.schema.accounts)
      .where(h.eq(h.schema.accounts.id, payee.accountId));
    const number = num?.number ?? undefined;
    if (!number) throw new Error('payee has no indexed number');
    await h.db.insert(h.schema.sanctionedAddresses).values(listedRow(payee.address)).onConflictDoNothing();
    const payer = await h.newUser('fork-r29-payer', { usdc: 20, card: false });
    const p = await h.tryWrite('pay.build', { number, amount: USDC(1).toString() }, payer.cookie);
    const payRefused = p.status !== 200 ? `pay.build HTTP ${p.status}` : '';
    const { allowHyperSend } = await import('../../../src/modules/risk');
    const send = await allowHyperSend(u.accountId, listed.address);
    if (!payRefused) throw new Error(`pay to a listed account was built (HTTP ${p.status})`);
    if (!linkRefused)
      return {
        status: 'fail',
        revert: `${payRefused}; link NOT refused; send-time screen ${send.ok ? 'ALLOWED' : `refused (${(send as { reason?: string }).reason})`}`,
        note: `FINDING: hyper.linkChallenge and hyper.link accept a listed HyperCore address (app/src/modules/hyper/link.ts buildLink has no screen; todo 16 screens only before each send, delivery.ts:50). Todo 20 R29 asks the link to be refused. Pay to a listed account is refused. ${WORKAROUND}`,
      };
    return {
      revert: `${linkRefused}; ${payRefused}`,
      note: `listed addresses in sanctioned_addresses; ${WORKAROUND}`,
    };
  });

  await c.check('risk.stock-route-off', 'expected-failure', async () => {
    const u = await h.newUser('fork-r29-stock', { card: false });
    const m = await h.live<Array<{ asset: string; offered: boolean }>>('rewards.menu', undefined, u.cookie);
    const stocks = (m.data ?? []).filter((x) => /on$/.test(x.asset));
    if (m.status !== 200 || stocks.length === 0) throw new Error(`rewards.menu HTTP ${m.status}`);
    if (stocks.some((s) => s.offered)) throw new Error(`a stock is offered: ${JSON.stringify(stocks)}`);
    const set = await h.tryWrite('rewards.setMix', { mix: { SPYon: 100 } }, u.cookie);
    if (set.status === 200) throw new Error('rewards.setMix accepted a stock asset');
    return {
      apiView: `rewards.menu: ${stocks.map((s) => `${s.asset} offered=${s.offered}`).join(', ')}`,
      revert: `rewards.setMix {SPYon:100} HTTP ${set.status}`,
    };
  });
}

export async function statementsArea(c: Ctx): Promise<void> {
  const h = await harness(c);
  const { fillOne } = await import('../../../src/modules/reload/filler');
  await c.check('statements.csv', 'success', async () => {
    const u = await h.newUser('fork-r30', { usdc: 100 });
    const o1 = await reload(h, u, USDC(12));
    await fillOne(o1.id);
    const o2 = await reload(h, u, USDC('7.5'));
    await h.index();
    const r = await h.live<{ csv: string }>('statements.csv', undefined, u.cookie);
    if (r.status !== 200) throw new Error(`statements.csv HTTP ${r.status}`);
    const lines = r.data.csv.trim().split('\n');
    const [dbRows] = [
      await h.db
        .select()
        .from(h.schema.reloadOrders)
        .where(h.eq(h.schema.reloadOrders.accountId, u.accountId)),
    ];
    const problems: string[] = [];
    for (const o of [o1, o2]) {
      const amt = `,reload,-${Number(o.amount) / 1e6},`;
      if (!lines.some((l) => l.includes(amt))) problems.push(`no CSV row with ${amt}`);
    }
    if ((dbRows ?? []).length !== 2) problems.push(`indexed orders ${(dbRows ?? []).length}`);
    if (problems.length) throw new Error(`${problems.join('; ')}\n${lines.slice(0, 6).join(' | ')}`);
    return {
      tx: o1.tx,
      apiView: `statements.csv ${lines.length - 1} rows: ${lines.slice(1, 4).join(' | ').slice(0, 300)}`,
      note: `two reloads (one filled, one open) indexed and listed. ${WORKAROUND}`,
    };
  });
}

export async function status(c: Ctx): Promise<void> {
  const h = await harness(c);
  await c.check('status.public', 'success', async () => {
    await h.index();
    // the API caches the status for STATUS_CACHE_SEC; read until it reflects the current chain
    const vault = await c.usdc(c.a.rewardVault as Address);
    let last: unknown;
    for (let i = 0; i < 40; i++) {
      const r = await h.live<{
        floats: unknown[];
        pool: { vaultUsdc: string };
        lastRun: { epoch: number; status: string } | null;
        caps: { perReload: string; perAccountDay: string; globalDay: string };
        escrow: { openOrders: number; openUsdc: string };
        indexerLagSec: number;
      }>('status.public', undefined);
      last = r.data;
      const d = r.data;
      const poolOk = d && BigInt(d.pool.vaultUsdc) === vault;
      if (r.status === 200 && d && poolOk && d.caps.perReload) {
        const caps = `${d.caps.perReload}/${d.caps.perAccountDay}/${d.caps.globalDay}`;
        const problems: string[] = [];
        if (d.caps.perReload !== USDC(250).toString()) problems.push(`perReload ${d.caps.perReload}`);
        if (d.caps.globalDay !== USDC(5000).toString()) problems.push(`globalDay ${d.caps.globalDay}`);
        if (!Array.isArray(d.floats)) problems.push('no floats');
        if (problems.length) throw new Error(problems.join('; '));
        return {
          apiView: `pool ${d.pool.vaultUsdc}, caps ${caps}, lastRun ${JSON.stringify(d.lastRun)}, escrow ${d.escrow.openOrders} open / ${d.escrow.openUsdc}, floats ${d.floats.length}, indexer lag ${d.indexerLagSec}s`,
          note: 'status.public from the running API: floats, last run, pool (= vault USDC on chain), caps',
          ...(d.lastRun
            ? {}
            : {
                status: 'fail' as const,
                note: "BUG: status.public lastRun is null after published runs: app/src/modules/status/status.ts:136 selects epochs with status in ('posted','final') only, and a run ends 'published', so the last run disappears from the status page once it is published.",
              }),
        };
      }
      await Bun.sleep(1_000);
    }
    throw new Error(`status never matched the vault ${vault}: ${JSON.stringify(last).slice(0, 300)}`);
  });
  void bank;
  void reloadEscrowAbi;
}

export async function pay(c: Ctx): Promise<void> {
  const h = await harness(c);
  await c.check('pay.by-number', 'success', async () => {
    const payee = await h.newUser('fork-pay-payee', { card: false });
    const claim = await h.write<{ prepId: string; challenge: string }>(
      'account.claimNumber',
      undefined,
      payee.cookie,
    );
    await h.submit(payee, claim.prepId, claim.challenge);
    await h.index();
    const [num] = await h.db
      .select({ number: h.schema.accounts.number })
      .from(h.schema.accounts)
      .where(h.eq(h.schema.accounts.id, payee.accountId));
    if (!num?.number) throw new Error('claimed number not indexed');
    const payer = await h.newUser('fork-pay-payer', { usdc: 30, card: false });
    const look = await h.live<{ found: boolean }>('pay.lookup', { number: num.number }, payer.cookie);
    if (!look.data?.found) throw new Error(`pay.lookup ${JSON.stringify(look.data)}`);
    const before = await c.usdc(payee.address);
    const b = await h.write<{ prepId: string; challenge: string }>(
      'pay.build',
      { number: num.number, amount: USDC('4.2').toString() },
      payer.cookie,
    );
    const s = await h.submit(payer, b.prepId, b.challenge);
    const got = (await c.usdc(payee.address)) - before;
    if (got !== USDC('4.2')) throw new Error(`payee received ${got}`);
    const idx = await h.index();
    const list = await h.live<Array<{ kind: string; amount: { raw: string } }>>(
      'statements.list',
      undefined,
      payee.cookie,
    );
    const row = (list.data ?? []).find((r) => r.amount?.raw === USDC('4.2').toString());
    if (!row)
      throw new Error(`payee statements.list has no 4.2 row: ${JSON.stringify(list.data).slice(0, 200)}`);
    return {
      tx: s.tx,
      apiView: `pay.lookup found; payee statements.list ${row.kind} ${row.amount.raw}`,
      note: `number ${num.number} claimed through account.claimNumber; 4.20 USDC paid by number through pay.build; index+read ${idx + list.ms} ms. ${WORKAROUND}`,
      ...m4(idx + list.ms),
    };
  });
}
