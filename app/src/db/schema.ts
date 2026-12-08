import { sql } from 'drizzle-orm';
import {
  bigint,
  date,
  index,
  integer,
  numeric,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

/**
 * Todo 01 keeps one table so the migration and test-database plumbing is exercised.
 * Todo 10 writes the spec section 8 tables.
 */
export const schemaMeta = pgTable('schema_meta', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

// Todo 09: passkey accounts and the sponsor budget. The spec section 8 `accounts` table is todo 10's; until it lands a
// passkey row IS the account (its id is the accountId and it carries the device key the spec puts on accounts).
export const passkeys = pgTable(
  'passkeys',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    credentialId: text('credential_id').notNull(),
    rpId: text('rp_id').notNull(),
    pubX: text('pub_x').notNull(),
    pubY: text('pub_y').notNull(),
    /** Uncompressed SEC1 point 0x04 || x || y (65 bytes), the spec's accounts.device_pubkey. */
    devicePubkey: text('device_pubkey').notNull(),
    counter: integer('counter').notNull().default(0),
    /** Kernel account address from factory.getAddress (eth_call), lowercase. */
    address: text('address').notNull(),
    salt: numeric('salt', { precision: 78, scale: 0 }).notNull().default('0'),
    deployedAt: timestamp('deployed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('passkeys_credential_id_uq').on(t.credentialId),
    index('passkeys_address_idx').on(t.address),
  ],
);

/** One row per sponsored UserOp: reserved before send, settled to the actual cost on receipt, released if never mined. */
export const sponsorSpend = pgTable(
  'sponsor_spend',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    prepId: text('prep_id').notNull(),
    accountId: text('account_id').notNull(),
    purpose: text('purpose').notNull(),
    day: date('day').notNull(),
    userOpHash: text('user_op_hash'),
    status: text('status', { enum: ['reserved', 'settled', 'released'] }).notNull(),
    reservedMicros: bigint('reserved_micros', { mode: 'bigint' }).notNull(),
    actualMicros: bigint('actual_micros', { mode: 'bigint' }),
    hypeUsdMicros: bigint('hype_usd_micros', { mode: 'bigint' }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('sponsor_spend_prep_uq').on(t.prepId),
    uniqueIndex('sponsor_spend_hash_uq').on(t.userOpHash),
    index('sponsor_spend_account_day_idx').on(t.accountId, t.day),
    index('sponsor_spend_status_idx').on(t.status),
  ],
);

/** Budget rows locked FOR UPDATE: key 'total' (all time) and one per UTC day 'YYYY-MM-DD'. */
export const sponsorBudget = pgTable('sponsor_budget', {
  key: text('key').primaryKey(),
  spentMicros: bigint('spent_micros', { mode: 'bigint' }).notNull().default(sql`0`),
  reservedMicros: bigint('reserved_micros', { mode: 'bigint' }).notNull().default(sql`0`),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});
