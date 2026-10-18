#!/usr/bin/env node
import { fileURLToPath, pathToFileURL } from 'node:url';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { loadMigrationDatabaseUrl, withMigrationDatabase } from './lib/migration-database.mjs';

export const MIGRATE_OPTIONS = {
  migrationsFolder: fileURLToPath(new URL('../migrations', import.meta.url)),
  migrationsSchema: 'coffee',
  migrationsTable: '__drizzle_migrations',
};

/**
 * @param {string[]} argv
 * @param {Record<string, string | undefined>} [env]
 * @param {(env: Record<string, string | undefined>) => Promise<string>} [loadDatabaseUrl]
 */
export async function main(argv, env = process.env, loadDatabaseUrl = loadMigrationDatabaseUrl) {
  if (argv.length > 0) {
    console.error('Usage: migrate.mjs');
    return 2;
  }
  try {
    if (env.APP_DB_SCHEMA !== 'coffee') throw new Error('Invalid app schema');
    await withMigrationDatabase((sql) => migrate(drizzle(sql), MIGRATE_OPTIONS), env, loadDatabaseUrl);
    console.log('App migrations applied.');
    return 0;
  } catch {
    console.error('Migration failed: check APP_DB_SCHEMA, the app keystore, /jin DATABASE_URL approvals and database availability; no env fallback.');
    return 2;
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  process.exitCode = await main(process.argv.slice(2));
}
