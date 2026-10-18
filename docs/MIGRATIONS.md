# Migrations — ownership rule

This app manages its own database with `drizzle-orm` + `drizzle-kit`, entirely separate from
the Imajin kernel's own database.

## The rule (ima-jin/imajin-ai#1991)

> An app owns tables only in its own Postgres schema. Cross-schema access from an app is a
> contract violation — it goes through the kernel API instead.

Concretely, for this app:

- This app owns exactly **one** Postgres schema, named by the `APP_DB_SCHEMA` env var
  (see `.env.example`). `src/db/schema.ts` defines every table inside that schema via
  `pgSchema(process.env.APP_DB_SCHEMA)` — there is no path to creating a table outside it.
- This app **never** connects to, queries, or migrates a kernel-owned schema (`registry`,
  `auth`, `profile`, …) or another app's schema. Every interaction with kernel-owned data goes
  through the kernel's public HTTP API (`IMAJIN_AUTH_URL`), authenticated the same way any
  other caller would be — see `docs/REGISTRATION.md` and `AGENTS.md` §2.
- `DATABASE_URL` from this app's operator-supplied vault declaration points at its own Postgres database (or
  a database this app has been granted a role scoped to `APP_DB_SCHEMA` in) — never the
  kernel's database.
- `APP_DB_SCHEMA` is set once, at registration time, and never changed afterwards. Renaming it
  would orphan every existing migration's tracking state.

## Coffee's schema

`APP_DB_SCHEMA=coffee`. `src/db/schema.ts` defines the two tables ported from the kernel's shared
migrations (`ima-jin/imajin-ai` `migrations/0001_seed.sql`, `apps/coffee/src/db/schema.ts`):

- `coffee.pages` — tip pages, one per owner DID (`did`, `handle` unique).
- `coffee.tips` — tip transactions, `page_id` references `coffee.pages(id)`.

`migrations/0000_coffee_schema.sql` creates the `coffee` schema (`CREATE SCHEMA IF NOT EXISTS`, because
drizzle's migrator creates it first for its tracking table) and both tables. Drizzle's own tracking table
lives at `coffee.__drizzle_migrations` (`migrations` in `drizzle.config.ts`) — **not** in the default shared
`drizzle` schema, so this app writes nothing outside `coffee`.

`drizzle.config.ts` refuses to run unless `APP_DB_SCHEMA=coffee`, so the schema file, the config's
`schemaFilter: ['coffee']`, and the committed SQL can't drift apart.

## Existing prod/dev databases: the baseline

Prod and dev already hold a `coffee` schema with real data, created by the kernel monorepo's shared seed migration,
in the same database this app now connects to. Nothing is moved: `scripts/migrate-baseline.mjs` verifies the live
schema matches `migrations/0000_*.sql` and records 0000 as applied in `coffee.__drizzle_migrations`, so
`pnpm db:migrate` then only runs newer migrations. It is idempotent, refuses (exit 1) on any mismatch, and never
drops, truncates or alters anything. `scripts/deploy.sh` runs it before every migrate. Details and exit codes:
[`DEPLOY.md`](./DEPLOY.md#migration-baseline).

## Workflow
Runtime credentials are loaded through `createVaultBoot` into memory, never server env.
Both `scripts/migrate-baseline.mjs` and `scripts/migrate.mjs` fetch `DATABASE_URL` directly into
memory with the published SDK's keystore-authenticated `loadFromVault` and `onMissing: 'fail'`.
Configure only the app DID, kernel URL and keystore path in `.env.local`; the same file passes
deploy preflight without any database value. Missing vault material fails closed before restart.
Never copy server connection strings into shell sessions or env files.

```bash
pnpm db:generate   # diff src/db/schema.ts against migrations/ and write new SQL
pnpm db:migrate    # load .env.local non-secret config, fetch from vault and migrate
```

`migrations/` is committed. `drizzle.config.ts` scopes `drizzle-kit` to `APP_DB_SCHEMA` only
(`schemaFilter`), so `pnpm db:generate` can never emit a migration for a table outside this
app's own schema. It contains no dbCredentials and is used only for generation.
The programmatic migrator explicitly uses `coffee.__drizzle_migrations`, matching baseline and health.

Test/CI jobs alone may use `MIGRATIONS_TEST_DATABASE_URL` with `NODE_ENV=test` or `CI=true`
for throwaway databases. This override is forbidden by server-env preflight. `DATABASE_URL`
in env is ignored by both migration entrypoints, even if vault loading fails.

## What this app does not do

- It does not squash, rewrite, or otherwise manage the kernel's own migration history — that is
  the kernel repo's concern (imajin-ai#1991's baseline-squash work), not this app's.
- It does not read another app's schema directly, even for apps that happen to share a Postgres
  instance in some deployments. If you need data another app owns, that app's owner exposes it
  through a kernel-consumed API — ask for that API, don't reach for its tables.
