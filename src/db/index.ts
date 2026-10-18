import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type * as schema from './schema';
import { serverConfig } from '../lib/self-secrets';

type Database = PostgresJsDatabase<typeof schema>;
const DATABASE_KEY = Symbol.for('imajin.coffee.database');
interface DatabaseStore {
  [DATABASE_KEY]?: Database;
}

/** Only the dynamically imported runtime server installs a database client. */
export function setDatabase(database: Database): void {
  (globalThis as DatabaseStore)[DATABASE_KEY] = database;
}

// Next evaluates route imports during builds and in restricted unclaimed mode.
// A facade permits those imports, but never constructs a client or permits a
// query until vault configuration AND runtime initialization have succeeded.
export const db = new Proxy({} as Database, {
  get(_target, property) {
    serverConfig();
    const database = (globalThis as DatabaseStore)[DATABASE_KEY];
    if (!database) throw new Error('Database unavailable before vault boot');
    const value: unknown = Reflect.get(database, property);
    return typeof value === 'function' ? value.bind(database) : value;
  },
});
export * from './schema';
