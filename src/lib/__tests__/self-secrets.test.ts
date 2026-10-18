import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  generateBootstrapKeypair, writeKeystore, createSessionToken, verifySessionToken,
  type AppSecretFetchPayload,
} from '@ima-jin/auth-client';
import { deriveXKeypairFromEd25519, wrapFieldKey, sealSecret } from '@ima-jin/vault-core';
import { register } from '../../../instrumentation';
import { bootstrapSigningIdentity, isAppClaimed, resetSigningIdentityForTests } from '../signing-identity';
import { loadSelfSecrets, serverConfig, SelfSecretsUnavailableError } from '../self-secrets';
import { authConfig } from '../auth-config';
import { db } from '../../db';

const { cookieGet, postgresMock, drizzleMock, database } = vi.hoisted(() => ({
  cookieGet: vi.fn(),
  postgresMock: vi.fn(),
  drizzleMock: vi.fn(),
  database: { execute: vi.fn(), query: { pages: {} } },
}));
vi.mock('next/headers', () => ({ cookies: async () => ({ get: cookieGet }) }));
vi.mock('postgres', () => ({ default: postgresMock }));
vi.mock('drizzle-orm/postgres-js', () => ({ drizzle: drizzleMock }));

const APP_DID = 'did:imajin:coffee-test';
const KERNEL = 'https://kernel.test';
const FAKE_DATABASE = 'FAKE_TEST_ONLY_DATABASE_NOT_A_URL';
const FAKE_SESSION = 'FAKE_TEST_ONLY_SESSION_GENERATION_ONE';
const FAKE_ROTATED = 'FAKE_TEST_ONLY_SESSION_GENERATION_TWO';
const user = { did: 'did:imajin:user-test', handle: 'test', displayName: 'Test', attestationId: 'fake-attestation' };

// Real SDK createVaultBoot/loadFromVault and real sealed envelopes; only the
// network and database driver are substituted. No usable credentials/DB URLs.
function envelope(request: AppSecretFetchPayload, values: Record<string, string>) {
  const sender = deriveXKeypairFromEd25519(generateBootstrapKeypair().privateKey, 'coffee-test-sender');
  const fieldKey = randomBytes(32);
  try {
    const key = request.keys[0];
    return {
      version: 1, senderXPub: sender.publicKey,
      wrappedKey: wrapFieldKey(fieldKey, request.recipientXPub, sender.privateKey),
      sealed: sealSecret(JSON.stringify({
        domain: request.domain, appDid: request.appDid, nonce: request.nonce, keys: request.keys,
        values: Object.hasOwn(values, key) ? { [key]: values[key] } : {},
        missing: Object.hasOwn(values, key) ? [] : [key],
      }), fieldKey),
    };
  } finally {
    fieldKey.fill(0);
  }
}

describe('vault-backed pre-import boot and sessions', () => {
  let dir: string;
  let keystorePath: string;
  let originalKeystore: string;
  let fetchMock: ReturnType<typeof vi.fn>;
  let values: Record<string, string>;
  let requested: string[];
  let blockFetch: ((key: string) => Promise<void>) | undefined;

  beforeEach(async () => {
    vi.spyOn(process, 'exit').mockImplementation(() => { throw new SelfSecretsUnavailableError(); });
    resetSigningIdentityForTests();
    vi.resetModules();
    postgresMock.mockReset().mockReturnValue({});
    drizzleMock.mockReset().mockReturnValue(database);
    database.execute.mockReset().mockImplementation(function (this: unknown) { return this; });
    dir = await mkdtemp(join(tmpdir(), 'coffee-vault-test-'));
    keystorePath = join(dir, 'keystore.json');
    // Only runtime-generated throwaway bootstrap material is written.
    writeKeystore(keystorePath, generateBootstrapKeypair());
    originalKeystore = await readFile(keystorePath, 'utf8');
    vi.stubEnv('IMAJIN_APP_KEYSTORE', keystorePath);
    vi.stubEnv('IMAJIN_APP_DID', APP_DID);
    vi.stubEnv('IMAJIN_KERNEL_URL', KERNEL);
    vi.stubEnv('IMAJIN_AUTH_URL', KERNEL);
    vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://coffee.test');
    vi.stubEnv('IMAJIN_APP_PRIVATE_KEY', '');
    vi.stubEnv('NEXT_RUNTIME', 'nodejs');
    vi.stubEnv('DATABASE_URL', undefined);
    vi.stubEnv('SESSION_SECRET', undefined);
    values = { DATABASE_URL: FAKE_DATABASE, SESSION_SECRET: FAKE_SESSION };
    requested = [];
    blockFetch = undefined;
    cookieGet.mockReset();
    fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      if (String(url).endsWith('/api/apps/secrets/fetch')) {
        const request = JSON.parse(init?.body as string) as AppSecretFetchPayload;
        requested.push(...request.keys);
        expect(init).toMatchObject({ method: 'POST', redirect: 'error', cache: 'no-store' });
        expect(request).toMatchObject({ domain: 'app-self-secrets-v1', appDid: APP_DID });
        expect(request).toHaveProperty('signature');
        if (blockFetch) await blockFetch(request.keys[0]);
        return Response.json(envelope(request, values));
      }
      return Response.json({
        appDid: APP_DID, privateKey: 'FAKE_TEST_SIGNING_KEY', publicKey: 'FAKE_TEST_PUBLIC_KEY',
      });
    });
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(async () => {
    resetSigningIdentityForTests();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    await rm(dir, { recursive: true, force: true });
  });

  it('loads required vault credentials and initializes the DB after browser claim, before readiness', async () => {
    vi.stubEnv('IMAJIN_APP_KEYSTORE', join(dir, 'claim-keystore.json'));
    await bootstrapSigningIdentity();
    expect(isAppClaimed()).toBe(false);
    const { POST } = await import('../../../app/api/claim/route');
    const response = await POST(new NextRequest('https://coffee.test/api/claim', {
      method: 'POST',
      body: JSON.stringify({ claimCode: 'FAKE_TEST_ONLY_BROWSER_CLAIM' }),
    }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ appDid: APP_DID, publicKey: 'FAKE_TEST_PUBLIC_KEY' });
    expect(requested).toEqual(['DATABASE_URL', 'SESSION_SECRET']);
    expect(postgresMock).toHaveBeenCalledTimes(1);
    expect(isAppClaimed()).toBe(true);
  });

  it('boots with no secret env and serves a session via the real SDK handlers', async () => {
    const { GET: callback } = await import('../../../app/api/auth/callback/route');
    const { GET: session } = await import('../../../app/api/auth/session/route');
    expect(() => authConfig.secret).toThrow(SelfSecretsUnavailableError);
    await register();
    expect(requested).toEqual(['DATABASE_URL', 'SESSION_SECRET']);
    expect(postgresMock).toHaveBeenCalledTimes(1);
    expect(postgresMock).toHaveBeenCalledWith(FAKE_DATABASE, { max: 1 });
    expect(Object.isFrozen(serverConfig())).toBe(true);
    fetchMock.mockResolvedValue(Response.json(user));
    const response = await callback(new NextRequest(
      'https://coffee.test/api/auth/callback?attestation_id=fake-attestation&user_did=did:imajin:user-test'
    ));
    const cookie = response.cookies.get('imajin_session');
    expect(cookie?.value).toBeTruthy();
    cookieGet.mockReturnValue(cookie);
    expect(await (await session()).json()).toMatchObject(user);
    expect(process.env.SESSION_SECRET).toBeUndefined();
    expect(process.env.DATABASE_URL).toBeUndefined();
    expect(await readFile(keystorePath, 'utf8')).toBe(originalKeystore);
    expect(await readdir(dir)).toEqual(['keystore.json']);
  });

  it.each(['DATABASE_URL', 'SESSION_SECRET'])('does not initialize a DB or enable signing while %s is pending', async (key) => {
    let release!: () => void;
    let entered!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { entered = resolve; });
    blockFetch = async (requestedKey) => {
      if (requestedKey === key) {
        entered();
        await pending;
      }
    };
    const boot = register();
    await started;
    expect(isAppClaimed()).toBe(false);
    expect(() => authConfig.secret).toThrow(SelfSecretsUnavailableError);
    expect(() => db.execute).toThrow(SelfSecretsUnavailableError);
    expect(postgresMock).not.toHaveBeenCalled();
    expect(drizzleMock).not.toHaveBeenCalled();
    await expect(loadSelfSecrets(APP_DID)).rejects.toThrow(SelfSecretsUnavailableError);
    release();
    await boot;
    expect(isAppClaimed()).toBe(true);
    expect(postgresMock).toHaveBeenCalledTimes(1);
    expect(postgresMock).toHaveBeenCalledWith(FAKE_DATABASE, { max: 1 });
    expect(db.query).toBe(database.query);
    expect(db.execute('FAKE_TEST_QUERY' as never)).toBe(database);
  });

  it('ignores stale env credentials without mutating them', async () => {
    vi.stubEnv('DATABASE_URL', 'FAKE_STALE_DATABASE_ENV_ONLY');
    vi.stubEnv('SESSION_SECRET', 'FAKE_STALE_SESSION_ENV_ONLY');
    expect(() => db.query).toThrow(SelfSecretsUnavailableError);
    await register();
    expect(authConfig.secret).toBe(FAKE_SESSION);
    expect(postgresMock).toHaveBeenCalledWith(FAKE_DATABASE, { max: 1 });
    expect(process.env.DATABASE_URL).toBe('FAKE_STALE_DATABASE_ENV_ONLY');
    expect(process.env.SESSION_SECRET).toBe('FAKE_STALE_SESSION_ENV_ONLY');
  });

  it.each(['DATABASE_URL', 'SESSION_SECRET'])('fails closed when %s is missing or empty', async (name) => {
    for (const failure of ['missing', 'empty', 'whitespace']) {
      resetSigningIdentityForTests();
      vi.resetModules();
      if (failure === 'missing') delete values[name];
      else values[name] = failure === 'empty' ? '' : '   ';
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      const error = await register().catch((reason: unknown) => reason) as Error;
      expect(error.name).toBe('SelfSecretsUnavailableError');
      expect(error.cause).toBeUndefined();
      expect(error.message).toContain('DATABASE_URL');
      expect(error.message).toContain('SESSION_SECRET');
      expect(error.message).toContain('owner countersign');
      expect(error.message).not.toContain('FAKE_');
      expect(log).toHaveBeenLastCalledWith(error.message);
      expect(process.exit).toHaveBeenCalledWith(1);
      expect(postgresMock).not.toHaveBeenCalled();
      expect(isAppClaimed()).toBe(false);
      expect(() => serverConfig()).toThrow(SelfSecretsUnavailableError);
      log.mockRestore();
    }
  });

  it.each(['network', 'refused', 'unsealed'] as const)('redacts %s failures without DB initialization', async (failure) => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const originalFetch = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string | URL, init?: RequestInit) => {
      if (!String(url).endsWith('/api/apps/secrets/fetch')) return originalFetch(url, init);
      if (failure === 'network') throw new Error('FAKE_PROVIDER_SENSITIVE_TEXT');
      if (failure === 'refused') return Response.json({ error: 'FAKE_PROVIDER_SENSITIVE_TEXT' }, { status: 403 });
      return Response.json({ appDid: APP_DID, values });
    });
    await expect(register()).rejects.toMatchObject({
      name: 'SelfSecretsUnavailableError', message: new SelfSecretsUnavailableError().message,
    });
    expect(log).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(new SelfSecretsUnavailableError().message);
    expect(postgresMock).not.toHaveBeenCalled();
    expect(isAppClaimed()).toBe(false);
    expect(() => db.query).toThrow(SelfSecretsUnavailableError);
  });

  it('clears config and blocks stale DB access if server initialization fails', async () => {
    postgresMock.mockImplementation(() => { throw new Error(FAKE_DATABASE); });
    await expect(loadSelfSecrets(APP_DID)).rejects.toThrow(SelfSecretsUnavailableError);
    expect(() => serverConfig()).toThrow(SelfSecretsUnavailableError);
    expect(() => db.execute).toThrow(SelfSecretsUnavailableError);
    await expect(loadSelfSecrets(APP_DID)).rejects.toThrow(SelfSecretsUnavailableError);
    expect(postgresMock).toHaveBeenCalledTimes(1);
  });

  it('sanitizes invalid non-secret configuration before any request', async () => {
    vi.stubEnv('IMAJIN_KERNEL_URL', '');
    await expect(loadSelfSecrets(APP_DID)).rejects.toThrow(SelfSecretsUnavailableError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('shares typed config and database across separately loaded Next bundles', async () => {
    await register();
    vi.resetModules();
    const routeCopy = await import('../auth-config');
    const databaseCopy = await import('../../db');
    expect(routeCopy.authConfig.secret).toBe(FAKE_SESSION);
    expect(databaseCopy.db.query).toBe(database.query);
    expect(postgresMock).toHaveBeenCalledTimes(1);
  });

  it('fetches a rotated generation on restart and rejects old sessions without file/env edits', async () => {
    await register();
    const oldToken = await createSessionToken(user, authConfig);
    expect(await verifySessionToken(oldToken, authConfig)).toEqual(user);
    resetSigningIdentityForTests();
    vi.resetModules();
    values.SESSION_SECRET = FAKE_ROTATED;
    await register();
    expect(authConfig.secret).toBe(FAKE_ROTATED);
    expect(await verifySessionToken(oldToken, authConfig)).toBeNull();
    expect(await readFile(keystorePath, 'utf8')).toBe(originalKeystore);
    expect(process.env.SESSION_SECRET).toBeUndefined();
    resetSigningIdentityForTests();
    expect(() => db.query).toThrow(SelfSecretsUnavailableError);
  });

  it('preserves restricted unclaimed boot without any vault or database access', async () => {
    vi.stubEnv('IMAJIN_APP_KEYSTORE', join(dir, 'absent.json'));
    await bootstrapSigningIdentity();
    expect(isAppClaimed()).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(postgresMock).not.toHaveBeenCalled();
    expect(() => authConfig.secret).toThrow(SelfSecretsUnavailableError);
  });
});
