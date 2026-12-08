import type { PostgresJsDatabase, PostgresJsTransaction } from 'drizzle-orm/postgres-js';
import type * as schema from './schema';

export type Db = PostgresJsDatabase<typeof schema>;
/** Either the db or a transaction; helpers accept this so callers compose them. */
export type Tx = Pick<Db, 'select' | 'insert' | 'update' | 'delete' | 'execute'>;
export type DbTransaction = PostgresJsTransaction<typeof schema, Record<string, never>>;
