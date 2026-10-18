import { createRequire } from 'node:module';
import postgres from 'postgres';

// The published SDK's CommonJS entry resolves Next's extensionless imports
// under plain Node, outside Next's bundler. No registry/auth workaround.
const { loadFromVault, resolveKeystorePath } = createRequire(import.meta.url)('@ima-jin/auth-client');

const UNAVAILABLE = 'DATABASE_URL unavailable for migrations — check the app keystore and /jin App secrets approvals; no env fallback.';

/**
 * The fetch parameter is an in-process test seam, never a CLI/env setting.
 * @param {Record<string, string | undefined>} [env]
 * @param {typeof import('@ima-jin/auth-client').loadFromVault} [fetchSecrets]
 * @returns {Promise<string>}
 */
export async function loadMigrationDatabaseUrl(env = process.env, fetchSecrets = loadFromVault) {
  try {
    const testUrl = env.MIGRATIONS_TEST_DATABASE_URL;
    if (testUrl) {
      if (env.NODE_ENV !== 'test' && env.CI !== 'true') throw new Error(UNAVAILABLE);
      if (testUrl.trim().length === 0) throw new Error(UNAVAILABLE);
      return testUrl;
    }
    if (!env.IMAJIN_APP_DID || !env.IMAJIN_KERNEL_URL) throw new Error(UNAVAILABLE);
    const credentials = await fetchSecrets({
      appDid: env.IMAJIN_APP_DID,
      kernelUrl: env.IMAJIN_KERNEL_URL,
      keystorePath: resolveKeystorePath(env.IMAJIN_APP_KEYSTORE),
      keys: [{ key: 'DATABASE_URL', onMissing: 'fail' }],
    });
    const value = credentials.values.DATABASE_URL;
    if (typeof value !== 'string' || value.trim().length === 0 || credentials.degraded.includes('DATABASE_URL')) {
      throw new Error(UNAVAILABLE);
    }
    return value;
  } catch {
    throw new Error(UNAVAILABLE);
  }
}

/**
 * Construct a client only after vault loading; callers sanitize all errors.
 * @template Result
 * @param {(sql: import('postgres').Sql) => Promise<Result>} operation
 * @param {Record<string, string | undefined>} env
 * @param {(env: Record<string, string | undefined>) => Promise<string>} [loadDatabaseUrl]
 * @returns {Promise<Result>}
 */
export async function withMigrationDatabase(operation, env, loadDatabaseUrl = loadMigrationDatabaseUrl) {
  const databaseUrl = await loadDatabaseUrl(env);
  const sql = postgres(databaseUrl, { max: 1, onnotice: () => {} });
  try {
    return await operation(sql);
  } finally {
    await sql.end({ timeout: 5 });
  }
}
