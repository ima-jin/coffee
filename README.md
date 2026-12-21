# coffee — a third-party app on Imajin

> Forked from [`ima-jin/imajin-app-template`](https://github.com/ima-jin/imajin-app-template). **Read
> [`AGENTS.md`](./AGENTS.md) first** — it defines the boundary this app must not cross.

**Platform:** [Imajin](https://imajin.ai) (sovereign-tech kernel) · **Reference app:** `ima-jin/imajin-scorecard`

This repository **is the app** — a real, arms-length third-party application that composes the Imajin platform
**only through its public app surface** (`requireAppAuth` + the documented kernel API). It holds **no `workspace:*`
deps, no monorepo internals, no DB access, no in-process bus** — it talks to Imajin as an external client. Published
`@ima-jin/*` SDK packages (from npmjs.org, no auth needed) are fine to depend on; they're the same versioned
artifact every app — first-party or third-party — consumes.

## Source of truth is the user's

This app holds nothing authoritative. The signed records are **the user's own**, on their per-DID path. The kernel is
the authoritative **index/projection** of those records — not their owner. The user can walk with their records and
everything still verifies. (See `AGENTS.md` §3.)

## How it composes Imajin

| Header | Meaning |
|--------|---------|
| `X-App-DID` | this app's DID (from registration) |
| `X-App-Authorization` | the attestation ID from the user's consent flow |

The kernel verifies both and returns `{ appDid, userDid, scopes }` — that triple is the app's entire authority.

## Getting started

1. **Create your app repo WITH template history** — clone + rename, **not** GitHub's "Use this template" button
   (see [Creating a new app](#creating-a-new-app-with-template-history) below).
2. **Register this app with the kernel** — see [`docs/REGISTRATION.md`](./docs/REGISTRATION.md).
   You'll get back this app's `appDid` and registry `id`.
3. **Set env**: `cp .env.example .env.local`, then fill in `IMAJIN_APP_DID`,
   `NEXT_PUBLIC_IMAJIN_APP_ID`, `APP_DB_SCHEMA`, and
   `IMAJIN_KERNEL_URL`. This app refuses to start without `IMAJIN_APP_DID` set, or if a raw
   `IMAJIN_APP_PRIVATE_KEY` is present (see `instrumentation.ts`) — it fetches its own signing key
   at boot via `@ima-jin/auth-client`'s `loadAppSigningKey()` instead. The only claim path is
   *approve on `/jin` → open `<this app>/claim` → paste the code →
   done* — see [`docs/REGISTRATION.md`](./docs/REGISTRATION.md).
4. **Prepare vault credentials and this app's own database** (see
   [`docs/MIGRATIONS.md`](./docs/MIGRATIONS.md) and the
   [vault adoption prerequisite](./docs/DEPLOY.md#vault-database-adoption-prerequisite)).
   Do not put database credentials in `.env.local`. Establish this app's bootstrap keystore
   through browser claim and the owner-approved vault declaration before running migrations.
   Both the baseline and `pnpm db:migrate` fetch the required credential into memory.
   ```bash
   pnpm install
   ```
5. **Run it**:
   ```bash
   pnpm dev
   ```
   `/api/health` and `/api/spec` should respond immediately; `/api/me` returns your DID once
   you sign in through the header's "Sign in with Imajin" link.

## Identity
Required database credentials must load from the kernel vault before server/DB initialization (see #25).
The manifest declares `DATABASE_URL` as `operator-supplied`. Sync its name/kind on `/jin`,
then use **App secrets → Set** (or **Rotate**) with the masked input and owner countersign.
Sync alone does not supply a value. This is a per-environment operator prerequisite, not
authorization to import, rotate, remove env entries, deploy or restart from this PR.
`createVaultBoot` loads the required values through keystore-authenticated encrypted fetch;
only its start callback dynamically imports `src/server.ts` to initialize the DB.

Each deployment (dev, prod) is its own app identity — its own DID, keystore and claim code — minted through
the kernel's claim flow. Nothing is hand-made, and no key material ever lands in the repo, the env file or the logs.

1. **Register the app** with the kernel and note the returned `appDid` and registry `id`
   ([`docs/REGISTRATION.md`](./docs/REGISTRATION.md) §1–2). Set `IMAJIN_APP_DID` and `NEXT_PUBLIC_IMAJIN_APP_ID`
   in the target's `.env.local`.
2. **Mint a claim code** (operator step, on the kernel): open the `apps.provision` approval card on `/jin` for this
   app and approve it. It yields a **one-time claim code**. Use `reissueClaim: true` to get a fresh one after a
   lost keystore.
3. **Spend it in the browser.** The app redeems the code together with a freshly minted bootstrap keypair, and
   persists only that bootstrap keypair in the `0600` keystore (`IMAJIN_APP_KEYSTORE`). The signing key itself is
   memory-only.
   - Start the app without a keystore — it boots in *unclaimed* mode, serving only
     `/claim`, `/api/claim` and `/api/health`. Open `/coffee/claim` and paste the code from the `/jin` approval card.
     The code is redeemed server-side (`POST /api/claim`), the keystore is written, and the app is live with no
     restart. `/claim` then 404s — the code is single-use. Failed attempts are rate-limited per client.
4. **Keep the keystore.** Every later boot
   re-authenticates with the keystore alone, so ordinary restarts need no operator action.

Session credentials are declared as names/recipes in `imajin.app.json`, issued and sealed by the
kernel on provision/claim, and loaded through the app keystore with `loadFromVault` into process
memory before sessions are enabled. They never belong in env. For already-claimed apps, use
**Sync manifest secrets** on `/jin`, review and sign the proposal, then restart through the approved
tool. For rotation, use **Rotate** on `/jin`, sign and restart (existing sessions are invalidated).
See [Vault-backed sessions](./docs/ENVIRONMENTS.md#vault-backed-sessions).

## Deploy
The [vault prerequisite](./docs/DEPLOY.md#vault-database-adoption-prerequisite) applies to
both app startup and deploy-path migrations. Env files contain non-secret configuration only.
No deploy or operator secret action is performed by this PR.

Coffee runs as its own pm2 process on the kernel host (`prod-coffee` :7100, `dev-coffee` :3100) behind the
unchanged Caddy `/coffee` route. From the target's checkout (`~/prod/coffee` or `~/dev/coffee`) on the server:

```bash
scripts/deploy.sh dev    # or: scripts/deploy.sh prod   (add --dry-run to print the plan, --ref <tag> to pin/rollback)
```

It checks out the ref, validates `.env.local` (`scripts/check-env.mjs`), installs, builds, runs the idempotent
[migration baseline](./docs/DEPLOY.md#migration-baseline) + the programmatic `scripts/migrate.mjs`,
both with vault-fetched credentials in memory, reloads pm2, and gates on
`/coffee/api/health`. First-deploy steps, the Caddy snippet, the cutover checklist and rollback are in
[`docs/DEPLOY.md`](./docs/DEPLOY.md); every environment variable is documented in
[`docs/ENVIRONMENTS.md`](./docs/ENVIRONMENTS.md) (`.env.example`, `.env.dev.example`, `.env.prod.example`).

## Creating a new app (with template history)

> **Do not use GitHub's "Use this template" button.** It creates a repo with a brand-new, unrelated root
> commit. Such an app can never merge template changes cleanly — its first sync is an
> `--allow-unrelated-histories` merge with add/add conflicts on nearly every file (that's why `/claim` had to be
> hand-ported into `links` and `dykil`). Instead, keep the template's history as the app's ancestry:

```bash
# 1. Clone the template under your app's name; the template becomes the `template` remote.
git clone https://github.com/ima-jin/imajin-app-template.git <app-name>
cd <app-name>
git remote rename origin template

# 2. Create the (empty) app repo on GitHub and make it `origin`. No README/license/.gitignore — it must be empty.
gh repo create ima-jin/<app-name> --private --source=. --remote=origin --push

# 3. Rename the template identity (one commit), then push.
#    package.json "name", api-spec/openapi.yaml (title + example), app/api/health/route.ts (+ its test),
#    app/layout.tsx description, sonar-project.properties (projectKey), the README title, and AGENTS.md §8.
git checkout -b chore/rename-app
# ...edit the files above...
git commit -am "chore: rename template → <app-name>" && git push -u origin chore/rename-app
```

Because the app was cloned from the template, `git merge-base HEAD template/main` finds a common ancestor from
the very first commit — there is nothing to "join".

### Pulling template changes later

```bash
scripts/sync-from-template.sh --check   # list pending template commits; no merge, no branch
scripts/sync-from-template.sh           # merge template/main onto chore/sync-from-template → open a PR
```

The script adds the `template` remote if missing, fetches `template/main`, and checks for a common ancestor:

- **Histories joined** → prints `histories already joined; incremental merge` and runs a normal
  `git merge template/main --no-edit` on a `chore/sync-from-template` branch (never straight to `main`).
- **Not joined** (app created with "Use this template") → exits with status 2 and prints the one-time join. The
  join is history-only — it changes **no files**:
  ```bash
  git checkout -b chore/join-template-history
  git merge -s ours --allow-unrelated-histories <template-sha> -m "chore: join template history (one-time)"
  ```
  Use the template commit the app was **generated from** (the template's state when the app repo was created),
  not `template/main`: `-s ours` marks everything up to that commit as already merged, so joining at the tip
  would silently skip every template change since the app was created. After the join PR merges, the script
  reports `histories already joined` and pulls later template changes as an ordinary merge.

On a conflict (almost always AGENTS.md §8, or the renamed identity files from step 3), keep your version of
what is yours and take the template's side of the shared contract.

## Consuming `@ima-jin/*`

Published `@ima-jin/*` packages (e.g. `@ima-jin/auth-client`, `@ima-jin/config`, `@ima-jin/ui`) are served from
npmjs.org, the default registry — no `.npmrc` scoping and no auth token needed to install them:

```bash
pnpm add @ima-jin/auth-client
```

## Layout

```
AGENTS.md          ← boundary + scope for coding agents (read first)
README.md          ← this file
docs/
  ARCHITECTURE.md  ← design notes
  REGISTRATION.md  ← how to register this app with the kernel
  MIGRATIONS.md    ← this app's schema-ownership rule
  DEPLOY.md        ← deploy runbook: one command, baseline, pm2, Caddy, cutover
  ENVIRONMENTS.md  ← every env var, dev vs prod
scripts/           ← deploy.sh, check-env.mjs, migrate-baseline.mjs (+ tests)
ecosystem.config.cjs ← pm2 entries: prod-coffee (7100), dev-coffee (3100)
app/               ← Next.js App Router: pages + API routes
src/
  components/      ← client components
  lib/             ← auth config, signing-identity (loadAppSigningKey boot path), base-path, other helpers
  db/              ← this app's own drizzle schema (never a kernel schema)
migrations/        ← generated by `pnpm db:generate`, applied by `pnpm db:migrate`
api-spec/          ← this app's own OpenAPI document, served at /api/spec
instrumentation.ts ← boot-env guards + loadAppSigningKey() bootstrap (see docs/REGISTRATION.md)
middleware.ts      ← gates every route on claim state — unclaimed page, /claim 404 once claimed (#2427)
```

`app/claim/page.tsx` + `app/api/claim/route.ts` are the operator-facing claim page and its server
route (#2427) — see "This app's own signing key" below.

## This app's own signing key — operator claim page only

This app never reads a raw private key from env. `instrumentation.ts` fails loud at boot if
`IMAJIN_APP_PRIVATE_KEY` is set, and instead calls `@ima-jin/auth-client`'s `loadAppSigningKey()`.
Without a keystore yet, this app boots in **unclaimed mode** (#2427): every route
except `/claim`, `/api/claim`, and `/api/health` serves a minimal "not claimed yet" page. The
operator path: approve provisioning on the kernel's `/jin` → open `<this app>/claim` → paste the
one-time claim code → done — no ssh, no env edit, no restart. Only the browser claim page bootstraps
a local `0600` keystore (`IMAJIN_APP_KEYSTORE`); every later boot re-authenticates with that
keystore, no operator action needed. See
[`docs/REGISTRATION.md`](./docs/REGISTRATION.md#4-claim-this-apps-own-signing-key-7-2427).

## Mounting under a path prefix

Set `NEXT_PUBLIC_BASE_PATH` (e.g. `/coffee`) when this fork is served behind a reverse-proxy path
prefix instead of at `/`. `next.config.js` reads it for Next's own `basePath` (covers `<Link>` and
`router.push` automatically); route any raw `fetch()`, `<a href>`, or `redirect()` through
`src/lib/base-path.ts`'s `withBasePath()` helper, since Next.js doesn't rewrite those.

## The honest test

Every Imajin app before the external integrators was first-party (same repo, same server, privileged access). Apps
built from this template are the **external-integrator** test: if this app can do everything it needs through app-auth
and the public API alone, the federated-app boundary is real.

<!-- Delegated mutations follow the shared @ima-jin/auth policy (issue #26). -->

## Shared database pool
Runtime DB adapters consume the published `@ima-jin/db/server` implementation (`^0.9.6`).
`DB_POOL_MAX` defaults to **1**; any other allocation is rejected before runtime client creation.
The package provides the global HMR-safe singleton, 20s idle/10s connect timeouts,
10s acquisition/40s query deadlines, 30s statement and 60s idle-transaction limits.
Existing credential boot gates and URL sources are unchanged; vault-backed initializers
pass the in-memory URL explicitly and never substitute an environment credential.
Browser code may import only the browser-safe `@ima-jin/db/client` policy/types entry.
The raw-client guard permits only fixed, reasoned test/schema/data-migration exceptions.
