# Deploying to Railway

traces.host runs as one Railway project with four services. The two app services build from the
same repository (a shared pnpm monorepo), each with its own config file.

| Service    | Source                              | Config file                 | What it runs                                                   |
| ---------- | ----------------------------------- | --------------------------- | -------------------------------------------------------------- |
| `web`      | this repo, root directory `/`       | `/apps/web/railway.json`    | Next.js standalone server, runs migrations before each deploy  |
| `worker`   | this repo, root directory `/`       | `/apps/worker/railway.json` | pg-boss job consumers and schedules                            |
| `Postgres` | Railway Postgres                    | –                           | app tables, search indexes, pg-boss queue (`pgboss` schema)    |
| `Bucket`   | Railway Bucket (S3-compatible)      | –                           | uploaded traces, revisions, export zips                        |

Use two environments, **staging** and **production**, with the same layout.

## What the config files do

- **Builder: Railpack.** It installs with pnpm (version from `packageManager`) and Node 24 (pinned
  in the root [`railpack.json`](../railpack.json), because `engines.node` is a range and would
  otherwise win).
- **`web`**
  - Build: `pnpm --filter @traces-host/web build`. This runs `next build --webpack` and then
    [`scripts/prepare-standalone.mjs`](../apps/web/scripts/prepare-standalone.mjs), which copies
    `.next/static` into the standalone bundle.
  - Pre-deploy: `node packages/core-server/scripts/migrate.ts` applies the Drizzle migrations.
    If it fails, the deploy stops and the previous version keeps serving.
  - Start: [`scripts/start-standalone.mjs`](../apps/web/scripts/start-standalone.mjs) starts the
    standalone server on `$PORT`, listening on `::` (IPv4 and IPv6).
  - Healthcheck: `GET /api/health` returns 200 once the server is up and its environment parses.
- **`worker`**
  - Build: `pnpm --filter @traces-host/worker build` (tsdown → `apps/worker/dist/index.js`).
  - Start: `node apps/worker/dist/index.js`. On SIGTERM it stops taking jobs and gives active
    ones 60 s; `drainingSeconds: 75` leaves room for that before SIGKILL.
  - It runs no migrations. It owns the pg-boss schema and creates it on first start.
- **Watch paths** limit rebuilds to the packages each service uses. CLI-only and docs-only
  changes do not redeploy the worker; CLI-only changes do not redeploy `web`.

## First-time setup

These are manual steps in the Railway dashboard.

1. Create the project and the **staging** environment.
2. Add **Postgres** and a **Bucket**.
3. Check that the search extensions are available. Run this in the Postgres service's query tab:
   `SELECT name FROM pg_available_extensions WHERE name IN ('pg_trgm', 'unaccent');`
   Both rows must be present. The first migration creates them.
4. Add the **`web`** service from the GitHub repo:
   - Settings → Source: leave the root directory empty (repo root).
   - Settings → Config-as-code: set the file path to `/apps/web/railway.json`.
   - Settings → Networking: generate a domain (later add `traces.host`).
   - Variables: see below.
5. Add the **`worker`** service from the same repo:
   - Config-as-code file path: `/apps/worker/railway.json`.
   - No public domain.
   - Add a volume mounted at `/data`, so the privacy-filter model (~900 MB) is downloaded once,
     not on every deploy.
   - Give it about 4 GB of memory when `NER_ENABLED=true`.
6. Deploy `web` first so the migrations run, then `worker`. Uploads can be created as soon as
   `web` is up, but `POST /uploads/:id/complete` can only enqueue processing after the worker
   has started once and created the `pgboss` schema.

## Variables

Reference the database and bucket instead of copying values, so rotated credentials propagate.

**Both services**

```
DATABASE_URL=${{Postgres.DATABASE_URL}}
BUCKET=${{Bucket.BUCKET}}
ACCESS_KEY_ID=${{Bucket.ACCESS_KEY_ID}}
SECRET_ACCESS_KEY=${{Bucket.SECRET_ACCESS_KEY}}
REGION=${{Bucket.REGION}}
ENDPOINT=${{Bucket.ENDPOINT}}
APP_URL=https://<web domain>
LOG_LEVEL=info
```

**`web` only** (full list with comments: [`apps/web/.env.example`](../apps/web/.env.example))

```
NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=pk_live_…
CLERK_SECRET_KEY=sk_live_…
CLERK_WEBHOOK_SIGNING_SECRET=whsec_…
NEXT_PUBLIC_CLERK_SIGN_IN_URL=/sign-in
NEXT_PUBLIC_CLERK_SIGN_UP_URL=/sign-up
CLERK_FRONTEND_API=https://clerk.<domain>
CLERK_OAUTH_CLIENT_ID=
CLERK_DEVICE_GRANT=false
MIN_CLI_VERSION=0.1.0
MIN_REDACTOR_VERSION=0.1.0
ADMIN_GITHUB_IDS=
TRUSTED_PROXY_HOPS=1
```

`NEXT_PUBLIC_*` values are inlined into the client bundle at build time, so changing them needs a
rebuild, not only a restart.

**`worker` only** (full list: [`apps/worker/.env.example`](../apps/worker/.env.example))

```
NER_ENABLED=true
NER_CACHE_DIR=/data/models
WORKER_CONCURRENCY=2
```

Buckets created before Railway switched to virtual-hosted URLs need `S3_FORCE_PATH_STYLE=true`
on both services; the bucket's Credentials tab says which style to use.

`GITHUB_TOKEN` is optional on both and raises the GitHub API rate limit for account-age lookups.

## Clerk

In the Clerk dashboard, for each environment's Clerk instance:

1. **Sign-in:** GitHub as the only method. Require usernames.
2. **Paths:** sign-in `/sign-in`, sign-up `/sign-up` (hosted inside the app).
3. **API keys:** enable user API keys. The fallback CLI login mints one per device.
4. **Webhook:** endpoint `https://<web domain>/api/webhooks/clerk`, events `user.created`,
   `user.updated`, `user.deleted`. Its signing secret goes in `CLERK_WEBHOOK_SIGNING_SECRET`.
5. **Optional, CLI device grant:** create a public OAuth application ("traces CLI") with the
   device authorization grant enabled. Put its client id in `CLERK_OAUTH_CLIENT_ID` and set
   `CLERK_DEVICE_GRANT=true`. Until then the CLI uses the fallback page at `/cli/device`.

## Not verified yet

The config files have not been run on Railway. Things to watch on the first staging deploy:

- Railpack picks Node 24 from `railpack.json` (check the build log).
- `onnxruntime-node`'s install script can download its native binaries during the build.
- The standalone bundle includes `pg-boss`, `postgres`, `pino` and `@aws-sdk/client-s3` (they
  are traced from `serverExternalPackages`; a local build includes them).
- Presigned uploads with the checksum header. If the bucket rejects them, set
  `S3_PRESIGN_CHECKSUM=false` on both services.
