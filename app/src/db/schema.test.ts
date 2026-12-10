import { afterAll, beforeAll, expect, test } from 'bun:test';
import { migrationFiles, setupTestDb, type TestDb } from '../../test/db-setup';
import { accounts, schemaMeta } from './schema';

let t: TestDb;
beforeAll(async () => {
  t = await setupTestDb();
});
afterAll(async () => {
  await t.close();
});

// Copied from the spec, section 8 "Data (Postgres)", one line per table (comments dropped).
const SPEC_SECTION_8 = `
accounts(id uuid pk, address bytea unique, number char(8) unique, device_pubkey bytea, tier smallint, frozen bool, created_at timestamptz)
cards(id uuid pk, account_id uuid, provider text, provider_card_id text unique, card_ref bytea unique, status text, last4 char(4))
reload_orders(id bigint pk, account_id uuid, card_id uuid, amount numeric, fee numeric, status text, provider_ref text, auto bool, opened_tx bytea, settled_tx bytea, deadline timestamptz)
card_txns(id text pk, card_id uuid, at timestamptz, amount numeric, currency char(3), mcc char(4), merchant text, status text, eligible bool)
card_balances(card_id uuid, at timestamptz, balance numeric, primary key(card_id, at))
reward_prefs(account_id uuid pk, mix jsonb, updated_at timestamptz)
hyper_links(account_id uuid pk, hyper_address bytea, sig bytea, linked_at timestamptz, pending_address bytea, pending_until timestamptz)
eligibility(account_id uuid pk, stock_ok bool, country_ip char(2), residence_sig bytea, checked_at timestamptz)
epochs(epoch int pk, pool_usd numeric, demand_usd numeric, scale numeric, status text, published_cid text)
epoch_routes(epoch int, route text, usd numeric, units numeric, exec_price numeric, tx bytea, root bytea, primary key(epoch, route))
reward_leaves(epoch int, account_id uuid, route text, usd numeric, units numeric, status text, ref text, primary key(epoch, account_id, route))
floats(chain text, asset text, balance numeric, at timestamptz)
risk_events(id bigserial pk, account_id uuid, kind text, detail jsonb, action text, at timestamptz)
`;

const PG_TYPE: Record<string, string> = {
  uuid: 'uuid',
  bytea: 'bytea',
  smallint: 'smallint',
  bool: 'boolean',
  timestamptz: 'timestamp with time zone',
  text: 'text',
  bigint: 'bigint',
  bigserial: 'bigint',
  numeric: 'numeric',
  jsonb: 'jsonb',
  int: 'integer',
};

function parseSpec(): Map<string, Map<string, { type: string; len: number | null }>> {
  const out = new Map<string, Map<string, { type: string; len: number | null }>>();
  for (const line of SPEC_SECTION_8.trim().split('\n')) {
    const m = /^(\w+)\((.*)\)$/.exec(line.trim());
    if (!m?.[1] || m[2] === undefined) throw new Error(`bad spec line ${line}`);
    const cols = new Map<string, { type: string; len: number | null }>();
    for (const part of m[2].split(/,(?![^(]*\))/)) {
      const [name, rawType] = part.trim().split(/\s+/);
      if (!name || !rawType || name === 'primary') continue;
      const char = /^char\((\d+)\)$/.exec(rawType);
      const type = char ? 'character' : PG_TYPE[rawType];
      if (!type) throw new Error(`unknown spec type ${rawType}`);
      cols.set(name, { type, len: char?.[1] ? Number(char[1]) : null });
    }
    out.set(m[1], cols);
  }
  return out;
}

test('spec section 8 columns', async () => {
  const spec = parseSpec();
  expect(spec.size).toBe(13);
  const rows = await t.sql<
    { table_name: string; column_name: string; data_type: string; character_maximum_length: number | null }[]
  >`select table_name, column_name, data_type, character_maximum_length
      from information_schema.columns where table_schema = 'public'`;
  for (const [table, cols] of spec) {
    const actual = rows.filter((r) => r.table_name === table);
    // exactly the spec's columns: none missing, none renamed, none added to a spec table
    expect([table, actual.map((r) => r.column_name).sort()]).toEqual([table, [...cols.keys()].sort()]);
    for (const [col, want] of cols) {
      const got = actual.find((r) => r.column_name === col);
      expect([table, col, got?.data_type, got?.character_maximum_length ?? null]).toEqual([
        table,
        col,
        want.type,
        want.len,
      ]);
    }
  }
  // the spec's primary keys and uniques
  const keys = await t.sql<{ table_name: string; column_name: string; constraint_type: string }[]>`
    select tc.table_name, kcu.column_name, tc.constraint_type
      from information_schema.table_constraints tc
      join information_schema.key_column_usage kcu on tc.constraint_name = kcu.constraint_name
     where tc.table_schema = 'public' and tc.constraint_type in ('PRIMARY KEY', 'UNIQUE')`;
  const has = (table: string, col: string, type: string) =>
    keys.some((k) => k.table_name === table && k.column_name === col && k.constraint_type === type);
  for (const [table, col] of [
    ['accounts', 'id'],
    ['cards', 'id'],
    ['reload_orders', 'id'],
    ['card_txns', 'id'],
    ['card_balances', 'card_id'],
    ['card_balances', 'at'],
    ['reward_prefs', 'account_id'],
    ['hyper_links', 'account_id'],
    ['eligibility', 'account_id'],
    ['epochs', 'epoch'],
    ['epoch_routes', 'route'],
    ['reward_leaves', 'account_id'],
    ['risk_events', 'id'],
  ] as const)
    expect([table, col, has(table, col, 'PRIMARY KEY')]).toEqual([table, col, true]);
  for (const [table, col] of [
    ['accounts', 'address'],
    ['accounts', 'number'],
    ['cards', 'provider_card_id'],
    ['cards', 'card_ref'],
  ] as const)
    expect([table, col, has(table, col, 'UNIQUE')]).toEqual([table, col, true]);
});

test('numeric columns are integers', async () => {
  await t.reset();
  const numeric = await t.sql<{ table_name: string; column_name: string }[]>`
    select table_name, column_name from information_schema.columns
     where table_schema = 'public' and data_type = 'numeric' and table_name <> 'passkeys'`;
  const checks = await t.sql<{ def: string }[]>`
    select pg_get_constraintdef(c.oid) as def from pg_constraint c
      join pg_namespace n on n.oid = c.connamespace where n.nspname = 'public' and c.contype = 'c'`;
  // todo 12: autoreload_rules floor, target, daily_cap, max_per_reload; todo 15: hl_deliveries amount, remainder, activation_micros;
  // BACKLOG 42: usdc_inflows amount; todo 17: account_transfers amount; issue fee 0010: card_payments amount,
  // on_card_amount, fee_due, fee_paid, max_total and card_pay_ops nonce, amount_in, fee
  expect(numeric.length).toBe(14 + 4 + 3 + 1 + 1 + 8);
  for (const { table_name, column_name } of numeric) {
    const found = checks.some((c) => c.def.includes(`(${column_name} = trunc(${column_name}))`));
    expect([table_name, column_name, found]).toEqual([table_name, column_name, true]);
  }
  // and the database refuses a fraction
  await t.sql`insert into epochs (epoch, status, pool_usd) values (1, 'draft', 1000000)`;
  await expect(t.sql`insert into epochs (epoch, status, pool_usd) values (2, 'draft', 1.5)`).rejects.toThrow(
    /epochs_pool_usd_int_chk/,
  );
  await expect(t.sql`update epochs set scale = 0.000001 where epoch = 1`).rejects.toThrow(
    /epochs_scale_int_chk/,
  );
});

test('migrations apply and schema_meta is writable', async () => {
  expect(migrationFiles().length).toBeGreaterThan(2);
  await t.reset();
  await t.db.insert(schemaMeta).values({ key: 'version', value: '1' });
  expect(await t.db.select().from(schemaMeta)).toHaveLength(1);
  // bytea round-trips as 0x hex
  const [row] = await t.db
    .insert(accounts)
    .values({ address: '0x00000000000000000000000000000000000a11ce' })
    .returning();
  expect(row?.address).toBe('0x00000000000000000000000000000000000a11ce');
});
