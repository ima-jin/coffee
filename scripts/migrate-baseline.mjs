#!/usr/bin/env node
/**
 * Idempotent migration baseline for an EXISTING `coffee` schema
 * (refs ima-jin/imajin-ai#2498). Run it once per database before the first
 * `pnpm db:migrate`; it is safe to re-run on every deploy.
 *
 *   node --env-file=.env.local scripts/migrate-baseline.mjs [--dry-run]
 *
 * Fetches DATABASE_URL into memory using this app's bootstrap keystore.
 * Env supplies non-secret app configuration only. See docs/DEPLOY.md and
 * scripts/lib/migrate-baseline-core.mjs for the full safety contract.
 *
 * Exit codes:
 *   0  baselined, already baselined, or fresh database (nothing to baseline)
 *   1  REFUSED: live schema (or migration history) does not match what this
 *      app expects — nothing was changed; fix by hand, do not force
 *   2  usage / configuration / connection error
 */
import { fileURLToPath, pathToFileURL } from 'node:url';
import { BaselineMismatchError, assertIdentifier, runBaseline } from './lib/migrate-baseline-core.mjs';
import { loadMigrationDatabaseUrl, withMigrationDatabase } from './lib/migration-database.mjs';

const MIGRATIONS_FOLDER = fileURLToPath(new URL('../migrations', import.meta.url));

const MESSAGES = {
  baselined: (tag) => `Baselined: recorded ${tag} as applied. Next: pnpm db:migrate`,
  'already-baselined': (tag) => `Already baselined (${tag} is recorded) — nothing to do.`,
  'fresh-database': () => 'Fresh database: the app schema has no tables yet — nothing to baseline. Next: pnpm db:migrate',
  'would-baseline': (tag) => `Dry run: live schema matches; would record ${tag} as applied. Nothing was written.`,
};

/**
 * @param {string[]} argv
 * @param {Record<string, string | undefined>} [env]
 * @param {(env: Record<string, string | undefined>) => Promise<string>} [loadDatabaseUrl]
 */
export async function main(argv, env = process.env, loadDatabaseUrl = loadMigrationDatabaseUrl) {
  const unknown = argv.filter((arg) => arg !== '--dry-run');
  if (unknown.length > 0) {
    console.error('Unknown argument. Usage: migrate-baseline.mjs [--dry-run]');
    return 2;
  }

  try {
    const schema = assertIdentifier(env.APP_DB_SCHEMA || 'coffee', 'APP_DB_SCHEMA');
    const { status, tag } = await withMigrationDatabase(
      (sql) => runBaseline(sql, {
        schema,
        migrationsFolder: MIGRATIONS_FOLDER,
        dryRun: argv.includes('--dry-run'),
      }),
      env,
      loadDatabaseUrl,
    );
    console.log(MESSAGES[status](tag));
    return 0;
  } catch (error) {
    if (error instanceof BaselineMismatchError) {
      console.error('Refusing to baseline: schema or migration history mismatch. Nothing was changed; reconcile the schema before retrying.');
      return 1;
    }
    console.error('Baseline failed: check APP_DB_SCHEMA, the app keystore, /jin DATABASE_URL approvals and database availability; no env fallback.');
    return 2;
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  process.exitCode = await main(process.argv.slice(2));
}
