import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppVaultCredentials } from '@ima-jin/auth-client';
import { main as baseline } from '../migrate-baseline.mjs';
import { main as migrate, MIGRATE_OPTIONS } from '../migrate.mjs';
import { loadMigrationDatabaseUrl } from '../lib/migration-database.mjs';
import { BaselineMismatchError } from '../lib/migrate-baseline-core.mjs';
import { validateEnv } from '../lib/env-manifest.mjs';

const { connect, runBaseline, drizzle, migrateMock, sql } = vi.hoisted(() => ({
  connect: vi.fn(),
  runBaseline: vi.fn(),
  drizzle: vi.fn(),
  migrateMock: vi.fn(),
  sql: { end: vi.fn() },
}));
vi.mock('postgres', () => ({ default: connect }));
vi.mock('drizzle-orm/postgres-js', () => ({ drizzle }));
vi.mock('drizzle-orm/postgres-js/migrator', () => ({ migrate: migrateMock }));
vi.mock('../lib/migrate-baseline-core.mjs', async (original) => ({
  ...await original<typeof import('../lib/migrate-baseline-core.mjs')>(),
  runBaseline,
}));

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const FAKE_DATABASE = 'FAKE_TEST_ONLY_DATABASE_NOT_A_URL';
const FAKE_PROVIDER = 'FAKE_TEST_ONLY_PROVIDER_TEXT';
const vaultFetch = vi.fn<NonNullable<Parameters<typeof loadMigrationDatabaseUrl>[1]>>();

function validEnv(): Record<string, string> {
  return {
    ...parseEnv(readFileSync(join(ROOT, '.env.prod.example'), 'utf8')),
    IMAJIN_APP_DID: 'did:imajin:fake-migration-test-app',
    NEXT_PUBLIC_IMAJIN_APP_ID: 'app_fake-migration-test',
  };
}

function testLoader(env: Record<string, string | undefined>) {
  return loadMigrationDatabaseUrl(env, vaultFetch);
}

describe('vault-backed migration entrypoints', () => {
  beforeEach(() => {
    vaultFetch.mockReset().mockResolvedValue({ values: { DATABASE_URL: FAKE_DATABASE }, degraded: [] });
    connect.mockReset().mockReturnValue(sql);
    sql.end.mockReset().mockResolvedValue(undefined);
    runBaseline.mockReset().mockResolvedValue({ status: 'fresh-database' });
    drizzle.mockReset().mockReturnValue('FAKE_TEST_ONLY_DRIZZLE');
    migrateMock.mockReset().mockResolvedValue(undefined);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each([['baseline', baseline], ['migrate', migrate]] as const)(
    '%s accepts the same check-env-valid file without DATABASE_URL, then loads from the vault',
    async (_name, entrypoint) => {
      const dir = mkdtempSync(join(tmpdir(), 'coffee-migration-env-'));
      try {
        const env = validEnv();
        expect(env).not.toHaveProperty('DATABASE_URL');
        expect(validateEnv(env, 'prod')).toEqual({ errors: [], warnings: [] });
        const file = join(dir, 'app.env');
        writeFileSync(file, Object.entries(env).map(([key, value]) => `${key}=${value}`).join('\n'));
        const check = spawnSync(process.execPath, [join(ROOT, 'scripts/check-env.mjs'), 'prod', '--file', file], {
          env: { PATH: process.env.PATH, NODE_ENV: 'test' }, encoding: 'utf8',
        });
        expect(check.status).toBe(0);
        // Exercise the default process.env path. Any legacy credential read is
        // a hard failure, even when a stale server entry might have existed.
        const guardedEnv = new Proxy(parseEnv(readFileSync(file, 'utf8')), {
          get(target, property) {
            if (property === 'DATABASE_URL') throw new Error('Legacy DATABASE_URL env access');
            return Reflect.get(target, property);
          },
          set(target, property, value) {
            if (property === 'DATABASE_URL') throw new Error('Legacy DATABASE_URL env write');
            return Reflect.set(target, property, value);
          },
        });
        vi.stubGlobal('process', Object.assign(Object.create(process), { env: guardedEnv }));
        expect(await entrypoint([], undefined, testLoader)).toBe(0);
        expect(vaultFetch).toHaveBeenCalledTimes(1);
        expect(vaultFetch).toHaveBeenCalledWith({
          appDid: env.IMAJIN_APP_DID, kernelUrl: env.IMAJIN_KERNEL_URL,
          keystorePath: env.IMAJIN_APP_KEYSTORE,
          keys: [{ key: 'DATABASE_URL', onMissing: 'fail' }],
        });
        expect(connect).toHaveBeenCalledWith(FAKE_DATABASE, { max: 1, onnotice: expect.any(Function) });
        expect(sql.end).toHaveBeenCalledWith({ timeout: 5 });
        expect(console.log).not.toHaveBeenCalledWith(expect.stringContaining(FAKE_DATABASE));
      } finally {
        vi.unstubAllGlobals();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it('uses programmatic migrate with app-owned tracking metadata', async () => {
    expect(await migrate([], validEnv(), testLoader)).toBe(0);
    expect(migrateMock).toHaveBeenCalledWith('FAKE_TEST_ONLY_DRIZZLE', {
      migrationsFolder: join(ROOT, 'migrations'),
      migrationsSchema: 'coffee', migrationsTable: '__drizzle_migrations',
    });
    expect(MIGRATE_OPTIONS.migrationsSchema).toBe('coffee');
  });

  it.each([baseline, migrate])('does not connect until the vault fetch resolves', async (entrypoint) => {
    let resolve!: (credentials: AppVaultCredentials) => void;
    vaultFetch.mockImplementation(() => new Promise((loaded) => { resolve = loaded; }));
    const result = entrypoint([], validEnv(), testLoader);
    expect(connect).not.toHaveBeenCalled();
    resolve({ values: { DATABASE_URL: FAKE_DATABASE }, degraded: [] });
    expect(await result).toBe(0);
  });

  it.each([
    { values: {} as Record<string, string>, degraded: [] },
    { values: { DATABASE_URL: '' }, degraded: [] },
    { values: { DATABASE_URL: '   ' }, degraded: [] },
    { values: { DATABASE_URL: FAKE_DATABASE }, degraded: ['DATABASE_URL'] },
  ])('refuses missing/empty/degraded vault material without an env fallback', async (credentials) => {
    vaultFetch.mockResolvedValue(credentials);
    for (const entrypoint of [baseline, migrate]) {
      expect(await entrypoint([], { ...validEnv(), DATABASE_URL: FAKE_PROVIDER }, testLoader)).toBe(2);
    }
    expect(connect).not.toHaveBeenCalled();
    expect(console.error).not.toHaveBeenCalledWith(expect.stringContaining(FAKE_PROVIDER));
  });

  it.each(['vault', 'driver', 'operation', 'cleanup'])('sanitizes %s failure for both CLIs', async (failure) => {
    if (failure === 'vault') vaultFetch.mockRejectedValue(new Error(FAKE_PROVIDER));
    if (failure === 'driver') connect.mockImplementation(() => { throw new Error(FAKE_PROVIDER); });
    if (failure === 'operation') {
      runBaseline.mockRejectedValue(new Error(FAKE_PROVIDER));
      migrateMock.mockRejectedValue(new Error(FAKE_PROVIDER));
    }
    if (failure === 'cleanup') sql.end.mockRejectedValue(new Error(FAKE_PROVIDER));
    for (const entrypoint of [baseline, migrate]) {
      expect(await entrypoint([], validEnv(), testLoader)).toBe(2);
    }
    expect(console.error).toHaveBeenCalledTimes(2);
    for (const [message] of vi.mocked(console.error).mock.calls) {
      expect(message).not.toContain(FAKE_PROVIDER);
      expect(message).toContain('no env fallback');
    }
  });

  it('preserves mismatch exit 1 without echoing schema-derived/provider values', async () => {
    runBaseline.mockRejectedValue(new BaselineMismatchError([FAKE_PROVIDER]));
    expect(await baseline([], validEnv(), testLoader)).toBe(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Refusing to baseline'));
    expect(console.error).not.toHaveBeenCalledWith(expect.stringContaining(FAKE_PROVIDER));
    expect(sql.end).toHaveBeenCalledTimes(1);
  });

  it('passes dry-run through to the baseline without changing migration options', async () => {
    expect(await baseline(['--dry-run'], validEnv(), testLoader)).toBe(0);
    expect(runBaseline).toHaveBeenCalledWith(sql, {
      schema: 'coffee', migrationsFolder: join(ROOT, 'migrations'), dryRun: true,
    });
  });

  it.each([baseline, migrate])('rejects unsupported arguments without echoing them', async (entrypoint) => {
    expect(await entrypoint([FAKE_PROVIDER], validEnv(), testLoader)).toBe(2);
    expect(vaultFetch).not.toHaveBeenCalled();
    expect(console.error).not.toHaveBeenCalledWith(expect.stringContaining(FAKE_PROVIDER));
  });

  it('rejects an invalid schema before opening a migration connection', async () => {
    expect(await migrate([], { ...validEnv(), APP_DB_SCHEMA: 'other' }, testLoader)).toBe(2);
    expect(vaultFetch).not.toHaveBeenCalled();
    expect(connect).not.toHaveBeenCalled();
  });

  it.each([{ NODE_ENV: 'test' }, { CI: 'true' }])('allows only the explicitly named test override in test/CI context', async (context) => {
    const env = { ...validEnv(), ...context, MIGRATIONS_TEST_DATABASE_URL: FAKE_DATABASE };
    expect(await migrate([], env, testLoader)).toBe(0);
    expect(vaultFetch).not.toHaveBeenCalled();
    expect(connect).toHaveBeenCalledWith(FAKE_DATABASE, expect.any(Object));
  });

  it('refuses a test override outside test/CI and server preflight rejects it even with CI=true', async () => {
    const env = { ...validEnv(), NODE_ENV: 'production', MIGRATIONS_TEST_DATABASE_URL: FAKE_DATABASE };
    expect(await migrate([], env, testLoader)).toBe(2);
    expect(connect).not.toHaveBeenCalled();
    expect(vaultFetch).not.toHaveBeenCalled();
    expect(validateEnv({ ...env, CI: 'true' }, 'prod').errors).toContainEqual(
      expect.stringContaining('MIGRATIONS_TEST_DATABASE_URL must not be set'),
    );
  });

  it('refuses missing non-secret config or whitespace-only test overrides without a fetch', async () => {
    for (const env of [{}, { ...validEnv(), IMAJIN_APP_DID: '' },
      { NODE_ENV: 'test', MIGRATIONS_TEST_DATABASE_URL: '   ' }]) {
      await expect(loadMigrationDatabaseUrl(env, vaultFetch)).rejects.toMatchObject({
        message: expect.stringContaining('no env fallback'),
      });
    }
    expect(vaultFetch).not.toHaveBeenCalled();
  });
});
