import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { setupTestDb, type TestDb } from '../../../test/db-setup';

// Issue fee step 2: migration 0010_card_pay (design section 10). Fake rows only.

let t: TestDb;
beforeAll(async () => {
  t = await setupTestDb();
});
afterAll(async () => {
  await t.close();
});
beforeEach(async () => {
  await t.reset();
});

async function account(): Promise<string> {
  const addr = Buffer.from(crypto.getRandomValues(new Uint8Array(20)));
  const [a] = await t.sql<{ id: string }[]>`insert into accounts (address) values (${addr}) returning id`;
  return (a as { id: string }).id;
}
async function card(accountId: string): Promise<string> {
  const [c] = await t.sql<{ id: string }[]>`
    insert into cards (account_id, provider, status) values (${accountId}, 'izipay', 'active') returning id`;
  return (c as { id: string }).id;
}
let n = 0;
function payment(p: {
  accountId: string;
  cardId?: string;
  kind: 'issue' | 'topup';
  status?: string;
  pid?: string;
}) {
  n += 1;
  return t.sql`
    insert into card_payments (account_id, card_id, kind, status, amount, network, payment_id, pay_address, pay_amount,
      invoice_expires_at)
    values (${p.accountId}, ${p.cardId ?? null}, ${p.kind}, ${p.status ?? 'invoiced'}, 10000000, 'bsc',
      ${p.pid ?? `pay_${n}`}, '0xpay', '10', now() + interval '1 hour')`;
}

test('0010: card_payments, card_pay_ops and card_emails exist with the seven statuses', async () => {
  const a = await account();
  for (const s of ['invoiced', 'deposited', 'processing', 'done', 'expired', 'refunded', 'review'])
    await payment({ accountId: await account(), kind: 'issue', status: s });
  await expect(payment({ accountId: a, kind: 'issue', status: 'paid' })).rejects.toThrow();
  await expect(payment({ accountId: a, kind: 'topup' })).rejects.toThrow(); // a top-up needs its card
  const c = await card(a);
  await t.sql`insert into card_emails (card_id, slot, email_hash) values (${c}, 1, ${Buffer.alloc(32)})`;
  await expect(
    t.sql`insert into card_emails (card_id, slot, email_hash) values (${c}, 2, ${Buffer.alloc(32)})`,
  ).rejects.toThrow();
});

test('0010: one open issue per account; a closed one frees the account', async () => {
  const a = await account();
  await payment({ accountId: a, kind: 'issue' });
  for (const s of ['invoiced', 'deposited', 'processing', 'review'])
    await expect(payment({ accountId: a, kind: 'issue', status: s })).rejects.toThrow();
  await t.sql`update card_payments set status = 'expired' where account_id = ${a}`;
  await payment({ accountId: a, kind: 'issue' });
  await payment({ accountId: await account(), kind: 'issue' });
});

test('0010: one open top-up per card; unique payment id, operation hash and Relay request id', async () => {
  const a = await account();
  const c1 = await card(a);
  const c2 = await card(a);
  await payment({ accountId: a, cardId: c1, kind: 'topup' });
  await expect(payment({ accountId: a, cardId: c1, kind: 'topup' })).rejects.toThrow();
  await payment({ accountId: a, cardId: c2, kind: 'topup', pid: 'same' });
  await expect(payment({ accountId: a, kind: 'issue', pid: 'same' })).rejects.toThrow();
  const [p] = await t.sql<{ id: string }[]>`select id from card_payments where payment_id = 'same'`;
  const op = (hash: number, req: string) => t.sql`
    insert into card_pay_ops (payment_id, user_op_hash, nonce, relay_request_id, amount_in)
    values (${(p as { id: string }).id}, ${Buffer.alloc(32, hash)}, 1, ${req}, 10050000)`;
  await op(1, 'r1');
  await expect(op(1, 'r2')).rejects.toThrow();
  await expect(op(2, 'r1')).rejects.toThrow();
  await op(2, 'r2');
  await expect(t.sql`update card_pay_ops set result = 'maybe'`).rejects.toThrow();
});
