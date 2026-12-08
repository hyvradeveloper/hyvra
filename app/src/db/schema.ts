import { pgTable, text, timestamp } from 'drizzle-orm/pg-core';

/**
 * Todo 01 keeps one table so the migration and test-database plumbing is exercised.
 * Todo 10 writes the spec section 8 tables.
 */
export const schemaMeta = pgTable('schema_meta', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});
