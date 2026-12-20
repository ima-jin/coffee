import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  // tsconfig keeps `jsx: preserve` for Next; tests compile JSX with the automatic runtime.
  esbuild: { jsx: 'automatic' },
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
      // @ima-jin/auth-client transitively imports 'next/headers' (getSession's
      // cookie read) — not resolvable under plain-Node vitest, only inside a
      // real Next.js runtime. See test/stubs/next-headers.ts.
      'next/headers': fileURLToPath(new URL('./test/stubs/next-headers.ts', import.meta.url)),
    },
  },
  test: {
    environment: 'node',
    // src/db/schema.ts requires APP_DB_SCHEMA at import time (see docs/MIGRATIONS.md).
    env: { APP_DB_SCHEMA: 'coffee' },
    include: ['**/__tests__/**/*.test.{ts,tsx}'],
    exclude: ['node_modules/**', '.next/**'],
    server: {
      // Otherwise vitest hands @ima-jin/auth-client's ESM import of
      // 'next/headers' (and @ima-jin/config's extensionless import of
      // 'next/server') straight to Node's own resolver, which bypasses
      // resolve.alias above and can't find them outside a real Next.js runtime.
      deps: { inline: ['@ima-jin/auth-client', '@ima-jin/config'] },
    },
    coverage: {
      // lcov is what SonarCloud ingests (sonar.javascript.lcov.reportPaths).
      provider: 'v8',
      reporter: ['text-summary', 'lcov'],
      reportsDirectory: 'coverage',
      include: ['app/**/*.ts', 'app/**/*.tsx', 'src/**/*.ts', 'src/**/*.tsx', 'scripts/ci-guard-db-pools.mjs', 'scripts/check-db-client-bundle.mjs'],
      exclude: [
        '**/__tests__/**',
        '**/*.test.ts',
        '**/*.d.ts',
        '**/.next/**',
        '**/node_modules/**',
      ],
    },
  },
});
