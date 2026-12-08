import { afterAll, beforeAll, expect, test } from 'bun:test';
import { migrationFiles, setupTestDb, type TestDb } from '../../test/db-setup';
import { schemaMeta } from './schema';

let t: TestDb;
beforeAll(async () => {
  t = await setupTestDb();
});
afterAll(async () => {
  await t.close();
});

test('migrations apply and schema_meta is writable', async () => {
  expect(migrationFiles().length).toBeGreaterThan(0);
  await t.reset();
  await t.db.insert(schemaMeta).values({ key: 'version', value: '1' });
  const rows = await t.db.select().from(schemaMeta);
  expect(rows).toHaveLength(1);
});
