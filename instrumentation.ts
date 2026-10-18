/**
 * Next.js instrumentation hook (stable since Next 15) — runs once when the
 * server process starts, before it serves any request. Not invoked by
 * `next build`, so CI builds are not gated on runtime secrets.
 *
 * This app is registered with the Imajin kernel (see docs/REGISTRATION.md)
 * and is identified by its own DID. It never reads a raw private key out of
 * an env file — its signing key comes from `@ima-jin/auth-client`'s
 * `loadAppSigningKey()` boot path (local bootstrap keystore after browser
 * claiming; see #7 and docs/REGISTRATION.md). Signing bootstrap then awaits
 * createVaultBoot's required credential load before dynamically importing
 * src/server.ts to initialize the database. Route imports remain build-safe.
 * Refusing to boot on a misconfigured env catches the problem immediately
 * instead of serving requests no kernel call could ever authenticate.
 *
 * Unclaimed boot mode (#2427): `bootstrapSigningIdentity()` no longer
 * throws when no keystore is present —
 * it boots without a signing identity, and `middleware.ts` serves a
 * minimal "not claimed yet" page for every route except `/claim`,
 * `/api/claim`, and `/api/health` until an operator pastes a claim code at
 * `/claim`. `IMAJIN_APP_DID` is still required unconditionally: it's a
 * registration concern (assigned when the kernel provisions this app),
 * independent of whether the signing-key claim has happened yet.
 */
export function validateSigningKeyBootEnv(): void {
  if (process.env.IMAJIN_APP_PRIVATE_KEY) {
    throw new Error(
      'IMAJIN_APP_PRIVATE_KEY is set, but this app no longer reads a raw signing key from env. ' +
        "Remove it — loadAppSigningKey() now bootstraps this app's identity from a one-time claim " +
        'code and a local keystore instead. See docs/REGISTRATION.md and @ima-jin/auth-client\'s ' +
        'README ("Fetch this app\'s own signing key at boot").'
    );
  }

  if (!process.env.IMAJIN_APP_DID) {
    throw new Error(
      'IMAJIN_APP_DID is not set. Register this app with the kernel first — see docs/REGISTRATION.md.'
    );
  }
}

export async function register(): Promise<void> {
  // The NEXT_RUNTIME check must wrap the node-only import (not early-return):
  // with a middleware.ts present Next also compiles this file for the edge
  // runtime, and only this shape lets it drop the keystore's node:fs/crypto code.
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    validateSigningKeyBootEnv();
    const { bootstrapSigningIdentity } = await import('@/lib/signing-identity');
    const { SelfSecretsUnavailableError } = await import('@/lib/self-secrets');
    try {
      await bootstrapSigningIdentity();
    } catch (error) {
      if (error instanceof SelfSecretsUnavailableError) {
        // Next logs instrumentation rejections but can leave its listener alive.
        // Emit only the sanitized diagnostic and abort before serving requests.
        console.log(error.message);
        process.exit(1);
      }
      throw error;
    }
  }
}
