# Deploying to Railway

traces.host runs as one Railway project. Everything in it is declared in
[`.railway/railway.ts`](../.railway/railway.ts) (Railway Infrastructure as Code), and the Railway
CLI creates or updates an environment to match that file.

| Resource   | Kind                           | What it runs                                                  |
| ---------- | ------------------------------ | ------------------------------------------------------------- |
| `web`      | this repo, `main` branch       | Next.js standalone server, runs migrations before each deploy |
| `worker`   | this repo, `main` branch       | pg-boss job consumers and schedules                           |
| `Postgres` | Railway Postgres               | app tables, search indexes, pg-boss queue (`pgboss` schema)   |
| `Bucket`   | Railway Bucket (S3-compatible) | uploaded traces, revisions, export zips                       |

Redaction runs only in the CLI, on the user's machine. Neither service redacts uploads or loads a
model. Environments created before that change still have a `worker-models` volume and the
worker's `NER_ENABLED`/`NER_CACHE_DIR` variables: their next `plan` lists them as removals, which is
expected (the volume only held the old server-side model cache).

Use two environments, **staging** and **production**. The same file describes both.

The file owns the whole environment: a resource that is not in it is **deleted** by
`railway config apply`, and variables are managed (a literal value changed in the dashboard is
reverted on the next apply). Always run `plan` before `apply`.

## What the file sets

- **Builder: Railpack** (Railway's default). It installs with pnpm (version from
  `packageManager`) and Node 24 (pinned in the root [`railpack.json`](../railpack.json), because
  `engines.node` is a range and would otherwise win).
- **`web`**
  - Build: `pnpm --filter @traces-host/web build`. This runs `next build --webpack` and then
    [`scripts/prepare-standalone.mjs`](../apps/web/scripts/prepare-standalone.mjs), which copies
    `.next/static` into the standalone bundle.
  - Pre-deploy: `node packages/core-server/scripts/migrate.ts` applies the Drizzle migrations.
    If it fails, the deploy stops and the previous version keeps serving.
  - Start: [`scripts/start-standalone.mjs`](../apps/web/scripts/start-standalone.mjs) starts the
    standalone server on `$PORT`, listening on `::` (IPv4 and IPv6).
  - Healthcheck: `GET /api/health` (120 s timeout) returns 200 once the server is up and its
    environment parses.
- **`worker`**
  - Build: `pnpm --filter @traces-host/worker build` (tsdown → `apps/worker/dist/index.js`).
  - Start: `node apps/worker/dist/index.js`. On SIGTERM it stops taking jobs and gives active
    ones 60 s; `drainingSeconds: 75` leaves room for that before SIGKILL.
  - It runs no migrations. It owns the pg-boss schema and creates it on first start.
- Both restart on failure, up to 10 times (Railway's default).
- **Watch paths** limit rebuilds to the packages each service uses. CLI-only and docs-only
  changes do not redeploy the worker; CLI-only changes do not redeploy `web`.

## Variables

**Set by the file.** Database and bucket values are references, so rotated credentials propagate:

| Variable                                                          | Services | Value                                         |
| ----------------------------------------------------------------- | -------- | --------------------------------------------- |
| `DATABASE_URL`                                                    | both     | `${{Postgres.DATABASE_URL}}`                  |
| `BUCKET`, `ACCESS_KEY_ID`, `SECRET_ACCESS_KEY`, `REGION`, `ENDPOINT` | both     | `${{Bucket.*}}`                               |
| `APP_URL`                                                         | both     | `https://${{web.RAILWAY_PUBLIC_DOMAIN}}`      |
| `LOG_LEVEL`                                                       | both     | `info`                                        |
| `NEXT_PUBLIC_CLERK_SIGN_IN_URL`, `NEXT_PUBLIC_CLERK_SIGN_UP_URL`  | web      | `/sign-in`, `/sign-up`                        |
| `CLERK_DEVICE_GRANT`                                              | web      | `false`                                       |
| `MIN_CLI_VERSION`                                                 | web      | `0.2.1`                                       |
| `MIN_REDACTOR_VERSION`                                            | web      | `0.1.0`                                       |
| `TRUSTED_PROXY_HOPS`                                              | web      | `1`                                           |
| `WORKER_CONCURRENCY`                                              | worker   | `2`                                           |

To change one of these, edit the file and apply it. Full lists with comments:
[`apps/web/.env.example`](../apps/web/.env.example), [`apps/worker/.env.example`](../apps/worker/.env.example).

**Set by hand, per environment.** These are `preserve()` in the file: the value lives only on
Railway, and apply leaves it alone.

| Variable                            | Service | Required                                   |
| ----------------------------------- | ------- | ------------------------------------------ |
| `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` | web     | yes (inlined into the client at build time) |
| `CLERK_SECRET_KEY`                  | web     | yes                                        |
| `CLERK_WEBHOOK_SIGNING_SECRET`      | web     | yes                                        |
| `CLERK_FRONTEND_API`                | web     | yes, e.g. `https://clerk.traces.host`      |
| `CLERK_OAUTH_CLIENT_ID`             | web     | only with the device grant (see Clerk)     |
| `ADMIN_GITHUB_IDS`                  | web     | no                                         |
| `GITHUB_TOKEN`                      | both    | no; raises the GitHub API rate limit       |

Set a secret without it landing in shell history (paste the value, then Ctrl-D):

```sh
railway variable set CLERK_SECRET_KEY --stdin --service web --environment staging
```

Setting a variable redeploys the service. `NEXT_PUBLIC_*` values are inlined at build time, so
that redeploy is what picks them up.

To add a new variable to the app: add it to the file (a literal, a reference or `preserve()`),
then plan and apply. A variable that exists on Railway but not in the file is removed on apply.

## First-time setup

Needs the Railway CLI (5.42.1 or newer) and `pnpm install` (the file imports the `railway`
package, a root dev dependency). Railway's GitHub app must have access to the repo. Run from the
repo root:

1. Link the project and create the environment if it does not exist:

   ```sh
   railway link --project traces.host
   railway environment new staging
   ```

2. Preview, then create everything:

   ```sh
   railway config plan  --environment staging
   railway config apply --environment staging
   ```

   Expect `4 to add` (Postgres, Bucket, `web`, `worker`) and nothing to destroy.
   Both services start building as soon as they exist.

3. Generate the public domain for `web` straight away. `APP_URL` is built from it, and both
   services refuse to start while it is empty. Generated domains are not part of the file.

   ```sh
   railway domain --service web --environment staging
   ```

4. Set the hand-managed `web` variables from the table above. The first `web` build runs without
   the Clerk keys, so let the redeploy these trigger replace it.

5. Check that the search extensions are available (the first migration creates them):

   ```sh
   railway connect Postgres --environment staging
   ```

   ```sql
   SELECT name FROM pg_available_extensions WHERE name IN ('pg_trgm', 'unaccent');
   ```

   Both rows must be present.

6. Wait for both deployments to reach `SUCCESS`, then check the healthcheck:

   ```sh
   railway deployment list --service web --environment staging
   railway deployment list --service worker --environment staging
   curl https://<web domain>/api/health
   ```

   Uploads can be created as soon as `web` is up, but `POST /uploads/:id/complete` can only
   enqueue processing after the worker has started once and created the `pgboss` schema.

After setup, a push to `main` redeploys the services whose watch paths match. Changes to the
file itself take effect only when you run `railway config apply` again.

## Production

The same steps with `--environment production`, plus:

- Use the production Clerk instance's keys.
- Add the custom domain: put `domains: ["traces.host"]` on `web` for production only (the
  callback receives `ctx`, so use `ctx.isEnvironment("production")`), apply, and add the DNS
  records Railway returns. Then point `APP_URL` at `https://traces.host` for production.

## Troubleshooting

- **`web` build fails with `TypeError: Invalid URL` (`input: 'https:/'`) while collecting page
  data for `/_not-found`:** `web` has no generated domain, so `APP_URL` resolves to `https://`.
  Run step 3 (`railway domain --service web`) for that environment and redeploy. A custom domain
  fills `RAILWAY_PUBLIC_DOMAIN` only once its DNS is verified. The worker fails at start for the
  same reason.
- **`web` healthcheck fails with HTTP 500 and the logs say `Clerk keys are missing`:** set the
  hand-managed Clerk variables (step 4) in that environment. The Clerk middleware runs on
  `/api/health` too, so no request succeeds without them.
- **`railway config plan` wants to create `Bucket` in an environment that already has the
  `${{Bucket.*}}` variables:** the bucket exists in the project but is not deployed to that
  environment. Apply the plan to add it.

## Clerk

In the Clerk dashboard, for each environment's Clerk instance:

1. **Sign-in:** GitHub as the only method. Require usernames.
2. **Paths:** sign-in `/sign-in`, sign-up `/sign-up` (hosted inside the app).
3. **API keys:** enable user API keys. The fallback CLI login mints one per device.
4. **Webhook:** endpoint `https://<web domain>/api/webhooks/clerk`, events `user.created`,
   `user.updated`, `user.deleted`. Its signing secret goes in `CLERK_WEBHOOK_SIGNING_SECRET`.
5. **Optional, CLI device grant:** create a public OAuth application ("traces CLI") with the
   device authorization grant enabled. Put its client id in `CLERK_OAUTH_CLIENT_ID` and set
   `CLERK_DEVICE_GRANT` to `true` in the file. Until then the CLI uses the fallback page at
   `/cli/device`.

## Not verified yet

`railway config plan` against an empty staging environment produced the expected 5 creates. The
apply and the deploys themselves have not run yet. Things to watch on the first staging deploy:

- The generated `web` domain is left alone by later applies (Railway's docs say generated
  domains are outside the file).
- Railpack picks Node 24 from `railpack.json` (check the build log).
- `onnxruntime-node`'s install script can download its native binaries during the build.
- The standalone bundle includes `pg-boss`, `postgres`, `pino` and `@aws-sdk/client-s3` (they
  are traced from `serverExternalPackages`; a local build includes them).
- Presigned uploads with the checksum header. If the bucket rejects them, add
  `S3_PRESIGN_CHECKSUM: "false"` to both services in the file.
- New buckets use virtual-hosted URLs. If the bucket's Credentials tab says path-style, add
  `S3_FORCE_PATH_STYLE: "true"` to both services.
