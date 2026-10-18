import { createVaultBoot, resolveKeystorePath, type AppVaultKeySpec, type VaultBoot } from '@ima-jin/auth-client';
import manifest from '../../imajin.app.json';
import { kernelUrl } from './env';

// Instrumentation and routes are separate Next bundles: share memory, not env or disk.
const SELF_SECRETS_KEY = Symbol.for('imajin.coffee.selfSecrets');

export interface ServerConfig {
  DATABASE_URL: string;
  SESSION_SECRET: string;
}

interface SelfSecretsStore {
  [SELF_SECRETS_KEY]?: VaultBoot<ServerConfig>;
}

const requiredKeys: AppVaultKeySpec[] = manifest.secrets.map(({ name }) => ({
  key: name,
  onMissing: 'fail',
}));

export class SelfSecretsUnavailableError extends Error {
  constructor() {
    super(
      `${requiredKeys.map(({ key }) => key).join(', ')} unavailable from vault — ` +
      'on /jin select Sync manifest secrets for coffee and sign the proposal; ' +
      'use App secrets Set/Rotate for operator-supplied material with owner countersign, then restart; no env fallback.'
    );
    this.name = 'SelfSecretsUnavailableError';
  }
}

/**
 * Called only after signing bootstrap/claim establishes this app's keystore.
 * No provider error/cause is retained: instrumentation logs this single
 * value-free diagnostic and exits, without a duplicate log or untrusted response.
 */
export async function loadSelfSecrets(appDid: string): Promise<void> {
  const store = globalThis as SelfSecretsStore;
  // A failed or concurrent claim must not replace an in-flight boot. Restart
  // (or bootstrap's explicit reset) is the only retry boundary.
  if (store[SELF_SECRETS_KEY]) throw new SelfSecretsUnavailableError();
  try {
    const boot = createVaultBoot<ServerConfig>({
      vault: {
        appDid,
        kernelUrl: kernelUrl(),
        keystorePath: resolveKeystorePath(process.env.IMAJIN_APP_KEYSTORE),
        keys: requiredKeys,
      },
      configure: (credentials) => {
        for (const { key } of requiredKeys) {
          const value = credentials.values[key];
          if (typeof value !== 'string' || value.trim().length === 0 || credentials.degraded.includes(key)) {
            throw new SelfSecretsUnavailableError();
          }
        }
        return {
          DATABASE_URL: credentials.values.DATABASE_URL,
          SESSION_SECRET: credentials.values.SESSION_SECRET,
        };
      },
    });
    store[SELF_SECRETS_KEY] = boot;
    await boot.start(async () => {
      // Neither this module nor instrumentation statically imports server/DB code.
      const server = await import('../server');
      server.start();
    });
  } catch {
    throw new SelfSecretsUnavailableError();
  }
}
/** Shared by separate Next bundles; no server/DB import or environment bridge. */
export function serverConfig(): Readonly<ServerConfig> {
  try {
    const boot = (globalThis as SelfSecretsStore)[SELF_SECRETS_KEY];
    if (!boot) throw new SelfSecretsUnavailableError();
    return boot.getConfig();
  } catch {
    throw new SelfSecretsUnavailableError();
  }
}

/** Fail closed even if a handler is imported before boot, or a stale env value exists. */
export function sessionSecret(): string {
  return serverConfig().SESSION_SECRET;
}

/** Clear readiness at boot; tests also use this to simulate a process restart. */
export function clearSelfSecrets(): void {
  delete (globalThis as SelfSecretsStore)[SELF_SECRETS_KEY];
}
