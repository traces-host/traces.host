# Deploying to Railway

traces.host runs as one Railway project. Everything in it is declared in
[`.railway/railway.ts`](../.railway/railway.ts) (Railway Infrastructure as Code), and the Railway
CLI creates or updates an environment to match that file.

| Resource   | Kind                           | What it runs                                                  |
| ---------- | ------------------------------ | ------------------------------------------------------------- |
| `web`      | this repo, `main` branch       | Next.js standalone server, runs migrations before each deploy |
| `worker`   | this repo, `main` branch       | pg-boss job consumers and schedules                           |
| `gateway`  | this repo, `main` branch       | agent-only inference gateway for Traces Code (`/tc/1/*`)      |
| `errors`   | this repo, `main` branch       | error tracker for admins ([apps/errors](../apps/errors/README.md)), runs its own migrations |
| `Postgres` | Railway Postgres               | app tables, search indexes, pg-boss queue (`pgboss` schema)   |
| `errors-postgres` | Railway Postgres        | the error tracker's issues and events only                    |
| `traces-blobs` | Railway Bucket (S3-compatible) | uploaded traces, revisions, export zips                   |
| `backup`   | this repo, `ops/backup/Dockerfile` | long-running; its crond backs up both Postgres databases (with a restore check) and mirrors the bucket daily at 09:00 UTC onto the `backup-volume` volume at `/backups` ([RUNBOOK.md](RUNBOOK.md)) |
| `backup-volume` | Railway volume, 5000 MB (Hobby's maximum) | the backups: `db/`, `errors-db/`, `blobs/`, `blobs-deleted/`. Protected by the apply guard like the databases and the bucket |

Redaction runs only in the CLI, on the user's machine. Neither service redacts uploads or loads a
model. Environments created before that change still have a `worker-models` volume and the
worker's `NER_ENABLED`/`NER_CACHE_DIR` variables: their next `plan` lists them as removals, which is
expected (the volume only held the old server-side model cache). The apply guard refuses those
removals until you name them: `--allow=worker-models,NER_ENABLED,NER_CACHE_DIR`.

Use two environments, **staging** and **production**. The same file describes both.

The file owns the whole environment: a resource that is not in it is **deleted** by
`railway config apply`, and variables are managed (a literal value changed in the dashboard is
reverted on the next apply).

**Apply only through [`scripts/railway-apply.mjs`](../scripts/railway-apply.mjs)**, never with a
bare `railway config apply`. The script refuses unless the working tree is clean and `HEAD` is
`origin/main` (so an uncommitted edit in some worktree can't be applied), pins the plan with
`railway config plan --out`, checks it, and then applies exactly the pinned plan
(`railway config apply --plan`). The check fails closed: a change passes only when the script
can tell it is harmless (setting a variable, an in-place update, or creating a service or group
whose name isn't a declared bucket, database or volume). Everything else is refused unless each
change is named with `--allow=<name>` (a resource's or a variable's name):

- creating, deleting or replacing a bucket, database or volume, and deleting or replacing any
  resource or variable;
- any change the plan marks destructive;
- any change whose wording the script doesn't recognise. If it can't even read a name from it,
  no `--allow` clears it.

It also refuses a plan file whose shape it doesn't know, one with `ok: false` or error
diagnostics, one flagged destructive where it can't find the destructive change, and one whose
`Plan: N to add, … to destroy` header counts more resources than it can see. Those mean the CLI's
plan format changed: update the script and its fixtures (`scripts/test/fixtures`) rather than
applying by hand.

```sh
node scripts/railway-apply.mjs --environment staging --dry-run   # plan and guard only
node scripts/railway-apply.mjs --environment staging             # then apply (asks to confirm)
```

`--yes` and `--confirm-destructive` are passed through to `railway config apply`. Restores,
backups and secret rotation are in [RUNBOOK.md](RUNBOOK.md).

## What the file sets

- **Deploys wait for CI.** Every GitHub source sets `checkSuites: true`, so Railway deploys a
  `main` commit only after its GitHub checks pass. CI ([`ci.yml`](../.github/workflows/ci.yml))
  runs the same build commands as Railway, checks the start files exist, and runs
  [`scripts/check-railway.ts`](../scripts/check-railway.ts), which evaluates this file for
  staging and production offline and checks it (CI gating, healthchecks, no literal secrets,
  start files, minimum versions no higher than the repo's). A red `main` blocks deploys.
- **Builder: Railpack** (Railway's default). It installs with pnpm (version from
  `packageManager`) and Node 24 (pinned in the root [`railpack.json`](../railpack.json), because
  `engines.node` is a range and would otherwise win).
- **`web`**
  - Build: `pnpm --filter @traces-host/web build`. This runs `next build --webpack` and then
    [`scripts/prepare-standalone.mjs`](../apps/web/scripts/prepare-standalone.mjs), which copies
    `.next/static` into the standalone bundle.
  - Pre-deploy: `node packages/core-server/scripts/migrate.ts` applies the Drizzle migrations.
    If it fails, the deploy stops and the previous version keeps serving.
    Lock timeout, retries, rollback and expand/contract: [MIGRATIONS.md](MIGRATIONS.md).
  - Start: [`scripts/start-standalone.mjs`](../apps/web/scripts/start-standalone.mjs) starts the
    standalone server on `$PORT`, listening on `::` (IPv4 and IPv6).
  - Healthcheck: `GET /api/health` (120 s timeout) returns 200 once the server is up and its
    environment parses.
- **`worker`**
  - Build: `pnpm --filter @traces-host/worker build` (tsdown → `apps/worker/dist/index.js`).
  - Start: `node apps/worker/dist/index.js`. On SIGTERM it stops taking jobs and gives active
    ones 60 s; `drainingSeconds: 75` leaves room for that before SIGKILL.
  - It runs no migrations. It owns the pg-boss schema and creates it on first start.
  - Healthcheck: `GET /healthz` on `$PORT` (60 s timeout) returns 200 once its consumers are
    polling and Postgres answers `select 1` within 2 s. After 5 minutes unhealthy the worker
    exits itself so the restart policy replaces it (healthchecks only gate deploys).
  - One replica: its schedules and pool sizes assume a single process.
- **`gateway`** ([apps/gateway](../apps/gateway/README.md))
  - Build: `pnpm --filter @traces-host/gateway build` (tsdown → `apps/gateway/dist/index.js`).
  - Start: `node apps/gateway/dist/index.js`, listening on `$PORT`.
  - Healthcheck: `GET /healthz` (60 s timeout). It does not touch the database.
  - On SIGTERM it stops accepting connections, gives in-flight streams 60 s, records their
    usage (a last attempt at any spooled rows included) and flushes key stamps by 68 s, and exits
    by 73 s whatever is left, logging what it couldn't write; `drainingSeconds: 75` leaves room
    for that.
  - It needs Postgres but not the bucket, and runs no migrations (`web` does).
  - One replica: the per-user in-flight cap is held in process memory.
- **`errors`** ([apps/errors](../apps/errors/README.md), see [Error tracker](#error-tracker))
  - Build: `pnpm --filter @traces-host/errors build` (tsdown → `apps/errors/dist/index.js`).
  - Pre-deploy: `node apps/errors/scripts/migrate.ts` applies its own migrations to
    `errors-postgres`.
  - Start: `node apps/errors/dist/index.js` on `PORT=8080` (fixed, because the other services'
    private ingest URL names it). Healthcheck `GET /healthz` (process up, database answers).
  - Its GitHub source waits for CI (`checkSuites`).
- All four restart whenever they exit (`restartPolicyType: "ALWAYS"`, no retry cap). Railway's
  default, on failure with up to 10 retries, would leave a service down for good after a bad
  hour.
- **Watch paths** limit rebuilds to the packages each service uses. CLI-only and docs-only
  changes do not redeploy the worker or the gateway; CLI-only changes do not redeploy `web`.

## Variables

**Set by the file.** Database and bucket values are references, so rotated credentials propagate:

| Variable                                                             | Services             | Value                                      |
| -------------------------------------------------------------------- | -------------------- | ------------------------------------------ |
| `DATABASE_URL`                                                       | web, worker, gateway | `${{Postgres.DATABASE_URL}}`               |
| `BUCKET`, `ACCESS_KEY_ID`, `SECRET_ACCESS_KEY`, `REGION`, `ENDPOINT` | web, worker          | `${{traces-blobs.*}}`                      |
| `APP_URL`                                                            | web, worker          | `https://${{web.RAILWAY_PUBLIC_DOMAIN}}`   |
| `GATEWAY_URL`                                                        | web                  | `https://${{gateway.RAILWAY_PUBLIC_DOMAIN}}` |
| `LOG_LEVEL`                                                          | web, worker, gateway | `info`                                     |
| `NEXT_PUBLIC_CLERK_SIGN_IN_URL`, `NEXT_PUBLIC_CLERK_SIGN_UP_URL`     | web                  | `/sign-in`, `/sign-up`                     |
| `CLERK_DEVICE_GRANT`                                                 | web                  | `false`                                    |
| `MIN_CLI_VERSION`                                                    | web                  | `0.4.0`                                    |
| `MIN_REDACTOR_VERSION`                                               | web                  | `0.3.0`                                    |
| `MIN_AGENT_VERSION`                                                  | web, gateway         | `0.1.0` (one constant in the file)         |
| `TRUSTED_PROXY_HOPS`                                                 | web                  | `1`                                        |
| `WORKER_CONCURRENCY`                                                 | worker               | `2`                                        |
| `ERRORS_INGEST_URL`                                                  | web, worker, gateway, backup | `http://${{errors.RAILWAY_PRIVATE_DOMAIN}}:8080/api/ingest` |
| `ERRORS_ALERT_MAX_PER_SERVICE_PER_HOUR`                              | errors               | `20` (owner value)                         |
| `ERRORS_OAUTH_CLIENT_ID`                                             | web, errors          | `traces-errors` (one constant in the file) |
| `ERRORS_OAUTH_REDIRECT_URI`                                          | web                  | `https://${{errors.RAILWAY_PUBLIC_DOMAIN}}/oauth/callback` |
| `ERRORS_PUBLIC_URL`, `TRACES_URL`                                    | errors               | `https://${{errors.RAILWAY_PUBLIC_DOMAIN}}`, `https://${{web.RAILWAY_PUBLIC_DOMAIN}}` |
| `DATABASE_URL`, `PORT`                                               | errors               | `${{errors-postgres.DATABASE_URL}}`, `8080` |
| `DATABASE_URL`, `ERRORS_DATABASE_URL`, `BUCKET`, `ACCESS_KEY_ID`, `SECRET_ACCESS_KEY`, `REGION`, `ENDPOINT` | backup | `${{Postgres.DATABASE_URL}}`, `${{errors-postgres.DATABASE_URL}}`, `${{traces-blobs.*}}` |
| `BACKUP_CRON_SCHEDULE`, `BACKUP_KEEP_DAILY`, `BACKUP_KEEP_WEEKLY`, `BACKUP_DELETED_RETENTION_DAYS` | backup | `0 9 * * *`, `7`, `4`, `30` (owner values; the Privacy page states the retention, and check-railway compares) |

To change one of these, edit the file and apply it. Full lists with comments:
[`apps/web/.env.example`](../apps/web/.env.example), [`apps/worker/.env.example`](../apps/worker/.env.example),
[`apps/gateway/.env.example`](../apps/gateway/.env.example). Railway sets `PORT` for the gateway
itself.

**Set by hand, per environment.** These are `preserve()` in the file: the value lives only on
Railway, and apply leaves it alone.

| Variable                            | Service | Required                                   |
| ----------------------------------- | ------- | ------------------------------------------ |
| `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` | web     | yes (inlined into the client at build time) |
| `CLERK_SECRET_KEY`                  | web     | yes                                        |
| `CLERK_WEBHOOK_SIGNING_SECRET`      | web     | yes                                        |
| `CLERK_FRONTEND_API`                | web     | yes, e.g. `https://clerk.traces.host`      |
| `CLERK_OAUTH_CLIENT_ID`             | web     | only with the device grant (see Clerk). OAuth tokens from any other client are rejected, and all of them while it's unset; a wrong value locks out device-grant users |
| `ADMIN_GITHUB_IDS`                  | web     | no                                         |
| `GITHUB_TOKEN`                      | web, worker | no; raises the GitHub API rate limit   |
| `SECRETS_ENCRYPTION_KEY`            | web, worker, gateway | yes for the gateway; web and the worker need it for inference admin and manual redactions, and web for reports without an account (unset → those answer 503). **Same value on all three.** |
| `AGENT_TOKEN_SECRET`                | web, gateway | yes for the gateway; web answers 503 at token mint without it. **Same value on both.** |
| `ERRORS_INGEST_KEY`                 | web, worker, gateway, backup | no; unset → that service reports nothing (a failed backup then only alerts through `BACKUP_ALERT_WEBHOOK_URL` and the logs). Its own key from `ERRORS_INGEST_KEYS` |
| `ERRORS_CLIENT_INGEST_KEY`          | web     | no; unset → browser errors are not forwarded (`web-client` key) |
| `ERRORS_OAUTH_CLIENT_SECRET`        | web, errors | for tracker sign-in. **Same value on both.** Unset on web → `/oauth/*` answer 404 |
| `ERRORS_INGEST_KEYS`                | errors  | yes for reporting (`service:key,…`)        |
| `ERRORS_SESSION_SECRET`             | errors  | for tracker sign-in                        |
| `ERRORS_SESSION_TTL_HOURS`          | errors  | for tracker sign-in (owner value)          |
| `ERRORS_ALERT_WEBHOOK_URL`          | errors  | no; unset → no alerts                      |
| `ERRORS_ALERT_MAX_PER_SERVICE_PER_HOUR` | errors | no; unset → no cap on alerts per service per hour (owner value) |
| `ERRORS_ALERT_MUTED_SERVICES`       | errors  | no; unset → every service alerts (owner value, e.g. `web-client`) |
| `ERRORS_EVENT_RETENTION_DAYS`       | errors  | no; unset → every event is kept. Owner value: 30, which the Privacy page states |
| `OFFSITE_BUCKET`, `OFFSITE_ENDPOINT`, `OFFSITE_ACCESS_KEY_ID`, `OFFSITE_SECRET_ACCESS_KEY` | backup | no; unset → no second copy outside Railway ([RUNBOOK.md](RUNBOOK.md#optional-off-site-copy)); `OFFSITE_REGION`, `OFFSITE_PROVIDER`, `OFFSITE_FORCE_PATH_STYLE` are optional |
| `BACKUP_ALERT_WEBHOOK_URL`, `BACKUP_HEARTBEAT_URL`, `BACKUP_MAX_DELETE_PERCENT` | backup | no; unset → no failure alert, no heartbeat, a 5% delete limit (owner values, [RUNBOOK.md](RUNBOOK.md#backup-settings)). `BACKUP_FORCE_SYNC` is not in the file: set it by hand for one run, then remove it |

Set a secret without it landing in shell history (paste the value, then Ctrl-D):

```sh
railway variable set CLERK_SECRET_KEY --stdin --service web --environment staging
```

Setting a variable redeploys the service. `NEXT_PUBLIC_*` values are inlined at build time, so
that redeploy is what picks them up.

To add a new variable to the app: add it to the file (a literal, a reference or `preserve()`),
then plan and apply. A variable that exists on Railway but not in the file is removed on apply.

**Database timeouts (per service).** Web's, the worker's and the gateway's session timeouts have
defaults in code (`packages/core-server/src/db/profiles.ts`, the owner's values):

| Service | Statement | Lock wait | Idle in transaction | Pool queue |
|---|---|---|---|---|
| web | 15 s | 5 s | 30 s | 10 s |
| gateway | 5 s | 2 s | 15 s | 5 s |
| worker | 10 min | 30 s | 5 min | 60 s |

`DB_STATEMENT_TIMEOUT_MS`, `DB_LOCK_TIMEOUT_MS`, `DB_IDLE_IN_TX_TIMEOUT_MS` (milliseconds) and
`DB_QUEUE_TIMEOUT_SEC` (seconds) override them for one service; `0` turns that timeout off. Set an
override as a literal in the service's `env` in the file, so apply keeps it. `scripts/migrate.ts`
and pg-boss's own connections ignore all of them. After a deploy that changes them, watch the logs
for `57014` (statement cancelled) and `55P03` (lock timeout).

**Parse cap (web).** `MAX_SYNC_PARSE_BYTES` (default 67108864, 64 MiB) is the largest canonical
trace web parses inside a request: above it, uncached download conversions answer `409` and owner
edits run one at a time.

**Worker concurrency and memory (optional).** A large trace can hold over 1 GB of worker memory
while it is processed or exported, so these bound how many run at once on one replica:

| Variable                     | Default                                   | Sets                                |
| ---------------------------- | ----------------------------------------- | ----------------------------------- |
| `WORKER_CONCURRENCY`         | `2` (set by the file)                     | the base for the two below          |
| `WORKER_PROCESS_CONCURRENCY` | `WORKER_CONCURRENCY`                      | `trace.process` jobs at once        |
| `WORKER_EXPORT_CONCURRENCY`  | half of `WORKER_CONCURRENCY`, at least 1  | `export.build` jobs at once         |
| `MAX_DECOMPRESSED_BYTES`     | 200 MiB (`packages/core-server/src/limits.ts`) | largest decompressed upload accepted (web reads it too) |

Like every variable, add them to the worker's `env` in the file so apply keeps them. If you raise
the worker's RAM, also set `NODE_OPTIONS=--max-old-space-size=<MiB>` to about 75% of it, or Node
keeps its default heap limit.

**Connection budget.** Every service's pools share the one Postgres, and its `max_connections`
(100 unless changed) must stay above the sum, with room for `railway connect`, backups and a
deploy overlap (old and new replicas both connected for a moment):

| Service  | Connections per replica                                         | At today's values |
| -------- | --------------------------------------------------------------- | ----------------- |
| web      | `DB_POOL_MAX` (default 10) + 2 for pg-boss sends                 | 12                |
| worker   | every handler at once + 2 for queries, `WORKER_CONCURRENCY` + 4 for pg-boss, 1 for `/healthz` | 12 + 6 + 1 = 19 |
| gateway  | 10                                                              | 10                |
| migrate  | 1, during web's pre-deploy step                                 | 1                 |

The worker's handlers are `WORKER_PROCESS_CONCURRENCY` + `WORKER_EXPORT_CONCURRENCY` + 2 for
`github.refresh` + 1 for each other queue (`totalConcurrency` in
[`apps/worker/src/consumers.ts`](../apps/worker/src/consumers.ts)); its query pool is that plus 2,
so a job never waits for a connection. With one replica each that is 42, doubled during a
deploy overlap. Adding web replicas or raising a concurrency adds to it; check the sum before
you do. `errors` uses its own database.

**Bucket timeouts (optional, per service).** Every bucket call has a connection timeout (5 s), a
request timeout from sending to the response headers (web 15 s, worker 60 s), an idle-socket
timeout that also bounds a download's body (30 s), and 3 attempts
(`S3_TIMEOUT_PROFILES` in `packages/core-server/src/storage/s3.ts`). `S3_CONNECTION_TIMEOUT_MS`,
`S3_REQUEST_TIMEOUT_MS`, `S3_SOCKET_TIMEOUT_MS` and `S3_MAX_ATTEMPTS` override them for the service
they are set on; add them to that service's `env` in the file. A timed-out call fails with
`TimeoutError` in the logs.

**What `/api/health` checks.** Web's healthcheck fails (and the previous deploy keeps serving)
when a setting is malformed. On Railway (`RAILWAY_ENVIRONMENT` or `RAILWAY_ENVIRONMENT_NAME` is
set) it also requires:

- `APP_URL` set and not a localhost or loopback address (the worker checks this at start too);
- `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` (`pk_test_` or `pk_live_`), `CLERK_SECRET_KEY` (`sk_test_`
  or `sk_live_`) and `CLERK_WEBHOOK_SIGNING_SECRET` (`whsec_`) all set;
- in the `production` environment, live Clerk keys (`pk_live_`, `sk_live_`);
- `MIN_CLI_VERSION`, `MIN_REDACTOR_VERSION` and `MIN_AGENT_VERSION` as semver versions (everywhere).

Error messages name the variable, never its value.

## First-time setup

Needs the Railway CLI (5.42.1 or newer for the file; `scripts/railway-apply.mjs` also needs
`config plan --out` and `config apply --plan`, which 5.77.1 has) and `pnpm install` (the file
imports the `railway` package, a root dev dependency). Railway's GitHub app must have access to
the repo. Run from the repo root:

1. Link the project and create the environment if it does not exist:

   ```sh
   railway link --project traces.host
   railway environment new staging
   ```

2. Preview, then create everything. Creating the database and the bucket is exactly what the
   apply guard refuses by default, so name them:

   ```sh
   node scripts/railway-apply.mjs --environment staging --dry-run
   node scripts/railway-apply.mjs --environment staging --allow=Postgres,traces-blobs,errors-postgres,backup-volume
   ```

   Expect `9 to add` (Postgres, `traces-blobs`, `web`, `worker`, `gateway`, `errors-postgres`,
   `errors`, `backup` and its `backup-volume`) and nothing to destroy; name `errors-postgres`
   and `backup-volume` in `--allow` too. The services start building as soon as they exist.

3. Generate the public domains for `web` and `gateway` straight away. `APP_URL` and
   `GATEWAY_URL` are built from them, and web and the worker refuse to start while `APP_URL` is
   empty. Generated domains are not part of the file.

   ```sh
   railway domain --service web --environment staging
   railway domain --service gateway --environment staging
   railway domain --service errors --environment staging   # target port 8080
   ```

4. Set the hand-managed variables from the table above. The first `web` build runs without
   the Clerk keys, so let the redeploy these trigger replace it. The gateway crash-loops until
   its two secrets are set (see [Inference gateway](#inference-gateway)); that is expected.

5. Check that the search extensions are available (the first migration creates them):

   ```sh
   railway connect Postgres --environment staging
   ```

   ```sql
   SELECT name FROM pg_available_extensions WHERE name IN ('pg_trgm', 'unaccent');
   ```

   Both rows must be present.

6. Wait for the deployments to reach `SUCCESS`, then check the healthchecks:

   ```sh
   railway deployment list --service web --environment staging
   railway deployment list --service worker --environment staging
   railway deployment list --service gateway --environment staging
   curl https://<web domain>/api/health
   curl https://<gateway domain>/healthz
   ```

   Uploads can be created as soon as `web` is up, but `POST /uploads/:id/complete` can only
   enqueue processing after the worker has started once and created the `pgboss` schema.

After setup, a push to `main` redeploys the services whose watch paths match, once CI passes.
Changes to the file itself take effect only when you run `node scripts/railway-apply.mjs` again.

## Inference gateway

The gateway serves free inference to the Traces Code agent (design: [AGENT_PLAN.md](plans/AGENT_PLAN.md)
§3–§4). It starts with inference **switched off**, so deploying it changes nothing for users until
an admin turns it on.

1. **Generate the two secrets**, once per environment, and keep them out of shell history:

   ```sh
   openssl rand -base64 32   # SECRETS_ENCRYPTION_KEY (exactly 32 bytes, base64)
   openssl rand -base64 48   # AGENT_TOKEN_SECRET (at least 32 bytes)
   ```

2. **Set them on every service that reads them**, with the same value each time (paste, then
   Ctrl-D):

   ```sh
   for s in web worker gateway; do
     railway variable set SECRETS_ENCRYPTION_KEY --stdin --service $s --environment staging
   done
   for s in web gateway; do
     railway variable set AGENT_TOKEN_SECRET --stdin --service $s --environment staging
   done
   ```

   - `SECRETS_ENCRYPTION_KEY` seals provider API keys at rest. Changing it makes every stored
     provider key unreadable (the gateway logs `cannot open provider key` and benches them):
     re-enter the keys in the admin panel after a rotation.
   - Rotating `AGENT_TOKEN_SECRET` invalidates outstanding gateway tokens. Agents mint a new one
     on their next request, so a rotation costs at most one failed request per agent.

3. **Configure inference in the admin panel** (`/admin`, **Inference** tab):
   1. **Providers:** add each upstream with its format (`anthropic` or `openai`) and base URL,
      e.g. `https://api.anthropic.com/v1` or an OpenAI-compatible `https://…/v1`. Add one or
      more API keys; only the last four characters are ever shown again.
   2. **Models:** create the public catalog entries with their USD prices per 1M tokens (input,
      output, cache read, cache write) and capabilities. Mark one as the default. A model is
      served only with non-zero input, output and cache read prices, and a route to an
      `anthropic`-format provider also needs a cache write price.
   3. **Routes:** for each model, add the providers that serve it with the upstream model name.
      Lower priority wins; weight splits traffic within a priority tier.
   4. **Settings:** set the default 5-hour and weekly limits and the per-user concurrency cap,
      then switch **Enabled** on. Changes reach the gateway within about 15 seconds.
   5. **Request rate (optional):** `GATEWAY_USER_REQUESTS_PER_MINUTE` on the gateway service
      caps how many inference requests one user may start per minute (per replica). Unset means
      no limit. Set it with `railway variable set … --stdin --service gateway`.

4. **Check it:** `curl https://<gateway domain>/healthz` returns `{"ok":true}`. Every other path
   answers a bare 404 unless the request carries a valid agent token and signature, so a browser
   or plain `curl` can't test inference itself; use the agent.

Raise `MIN_AGENT_VERSION` in the file when old agents must stop working (a protocol change or a
client-side fix). Web and the gateway read the same constant and apply the same check
(`meetsMinimumVersion` in `packages/agent-protocol`). Only MAJOR.MINOR.PATCH counts: prerelease
and build tags are ignored, so `0.3.0-beta.1` and source runs reporting `0.0.0-local` count as
`0.3.0` and `0.0.0`. A version that isn't semver is always refused.

The minimum is `0.1.0`, the first release on npm (`@traces-host/code`). Source runs report
`0.0.0-local`, so they get 426 from deployed environments; run them against a local stack, whose
`.env.example` files keep `MIN_AGENT_VERSION=0.0.0`. A new agent version is released through a
release PR (`pnpm --filter @traces-host/agent release prepare <bump>`) and published by
`.github/workflows/release-agent.yml` after the owner approves the `release` environment (see
[AGENTS.md §5](../AGENTS.md#5-versions-and-releases) and
[packages/release-tools](../packages/release-tools/README.md), which also lists the one-time GitHub
and npm setup). Raise `MIN_AGENT_VERSION` only after the CI publish succeeds and npm's `latest`
shows that version; the same goes for `MIN_CLI_VERSION` and `release-cli.yml`.

## Error tracker

`errors` ([apps/errors](../apps/errors/README.md)) collects unexpected errors from web (server
and browser), the worker and the gateway, groups them into issues and alerts a webhook. Only
admins can open it: they sign in through traces.host, which acts as its OAuth server. It has its
own Postgres. Until it is configured, the other services keep working and report nothing.

1. **Deploy it.** `node scripts/railway-apply.mjs --environment <env> --allow=errors-postgres`
   creates `errors` and `errors-postgres` (the guard refuses a new database unless it is named). Generate its
   domain (first-time setup, step 3), or attach a custom one: add `domains: ["errors.traces.host"]`
   on `errors` for production (as for `web` under [Production](#production)), apply, add the DNS
   records Railway returns, and wait for the certificate. `ERRORS_PUBLIC_URL` and web's
   `ERRORS_OAUTH_REDIRECT_URI` follow `RAILWAY_PUBLIC_DOMAIN`, which a custom domain fills once
   its DNS is verified. The service starts and passes `/healthz` with nothing else set.

2. **Generate the secrets**, once per environment, and keep them out of shell history:

   ```sh
   openssl rand -base64 32   # one ingest key each for web, web-client, worker, gateway, backup
   openssl rand -base64 48   # ERRORS_OAUTH_CLIENT_SECRET
   openssl rand -base64 48   # ERRORS_SESSION_SECRET
   ```

3. **Set them** (paste, then Ctrl-D). The tracker gets every key in one variable; each service
   gets its own:

   ```sh
   # web:<k1>,web-client:<k2>,worker:<k3>,gateway:<k4>,backup:<k5>  (one line, no spaces)
   railway variable set ERRORS_INGEST_KEYS --stdin --service errors --environment staging
   railway variable set ERRORS_INGEST_KEY --stdin --service web --environment staging        # k1
   railway variable set ERRORS_CLIENT_INGEST_KEY --stdin --service web --environment staging # k2
   railway variable set ERRORS_INGEST_KEY --stdin --service worker --environment staging     # k3
   railway variable set ERRORS_INGEST_KEY --stdin --service gateway --environment staging    # k4
   railway variable set ERRORS_INGEST_KEY --stdin --service backup --environment staging     # k5
   for s in web errors; do
     railway variable set ERRORS_OAUTH_CLIENT_SECRET --stdin --service $s --environment staging
   done
   railway variable set ERRORS_SESSION_SECRET --stdin --service errors --environment staging
   ```

4. **Owner values** on `errors`: `ERRORS_SESSION_TTL_HOURS` (sign-in stays off until it is set),
   `ERRORS_EVENT_RETENTION_DAYS` (30, which the Privacy page's retention table states; unset keeps
   every event, so change the page with the value) and `ERRORS_ALERT_WEBHOOK_URL` (a Discord or Slack incoming webhook;
   unset means no alerts). Optionally `ERRORS_ALERT_MUTED_SERVICES` and
   `ERRORS_ALERT_MAX_PER_SERVICE_PER_HOUR`, which keep a flood of browser errors from getting the
   webhook rate-limited ([apps/errors/README.md](../apps/errors/README.md#alert-limits)).

5. **Check it.** `curl https://<errors domain>/healthz` returns `{"ok":true}`. Open the domain,
   sign in as an admin (`users.role = 'admin'` or a GitHub id in `ADMIN_GITHUB_IDS`); a non-admin
   is turned away by traces.host. To see a first issue, trigger an error you know about or wait
   for one; the issue list shows events dropped by the ingest rate limit, if any.

Notes:

- Ingest travels over Railway's private network (`errors.railway.internal:8080`), so it never
  leaves the project. The tracker listens on `::`.
- Rotating an ingest key: set the new key on both sides (in `ERRORS_INGEST_KEYS` and on the
  service); that service's reports are refused between the two redeploys. Rotating
  `ERRORS_SESSION_SECRET` signs every admin out. `ERRORS_OAUTH_CLIENT_SECRET` must stay the same
  on `web` and `errors`.
- Readiness for an external uptime monitor: `GET /api/health/ready` on web (Postgres and bucket,
  cached 10 s), `/healthz` on the gateway and on `errors`. A monitor hosted on Railway can't tell
  you Railway is down, so use an outside one.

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
- **`web` healthcheck fails with HTTP 503 and the logs say `Invalid web environment
  configuration` or `Invalid environment configuration`:** the lines after it name each bad
  variable (see [What `/api/health` checks](#variables)). Fix it on Railway; the previous
  deploy keeps serving until then.
- **`web` healthcheck fails with HTTP 500 and the logs say `Clerk keys are missing`:** set the
  hand-managed Clerk variables (step 4) in that environment. The Clerk middleware runs on
  `/api/health` too, so no request succeeds without them.
- **The error tracker shows "Sign-in is not configured":** set the variables it names on
  `errors` ([Error tracker](#error-tracker), steps 2–4).
- **Signing in to the error tracker ends on traces.host with a plain "Not found":** web's
  `ERRORS_OAUTH_CLIENT_SECRET` is unset or shorter than 32 bytes, or `ERRORS_OAUTH_REDIRECT_URI`
  doesn't resolve yet (no `errors` domain). "Redirect URI mismatch" means the two services
  disagree about the tracker's domain.
- **`gateway` restarts in a loop and the logs say `Invalid environment configuration`:** set
  `AGENT_TOKEN_SECRET` and `SECRETS_ENCRYPTION_KEY` on the gateway (see
  [Inference gateway](#inference-gateway)).
- **Agents get `upstream_error` or `no_capacity`:** check the gateway logs for
  `upstream rejected key` (the key was marked invalid; re-activate it in the admin panel once
  fixed), `upstream rate limited` (add keys or providers) or `cannot open provider key`
  (`SECRETS_ENCRYPTION_KEY` differs from the one the keys were sealed with).
- **`railway config plan` wants to create the bucket in an environment whose `web` already
  reads a bucket:** the bucket was deleted. Do not apply. A deleted bucket keeps serving its
  objects until Railway purges it (production's did for about two days), so nothing looks
  wrong yet, but applying does not bring it back: the apply records the dead bucket again and
  creates nothing. When the purge comes, every bucket variable resolves empty, traces fail with
  `Bucket not found` and new deploys fail their healthcheck with `Invalid environment
  configuration`. Instead:
  1. Copy what you need out of the old bucket while it still answers. Its objects are gone
     after the purge.
  2. Create a bucket under a new name, `railway bucket create <name> --region iad --environment
     <env>`, and pass that name to `bucket(...)` in the file. The old name keeps resolving to
     the deleted bucket.
  3. `node scripts/railway-apply.mjs --environment <env> --dry-run` should now show only the
     bucket variables changing and nothing to add. Apply it with the script, and check that
     `railway variables --service web` shows a non-empty `BUCKET`.
  4. Restore the objects from the backup volume's mirror ([RUNBOOK.md](RUNBOOK.md#restore-blobs)).
- **Traces fail with `Bucket not found` (`BucketNotFoundError`):** `BUCKET`/`ENDPOINT` point at
  a bucket that does not exist. See the previous item.
- **The worker logs `cleanup step failed` or `queued blob deletions failed again`:** one cleanup
  step threw (the report's `failedSteps` names it; the other steps still ran), or the bucket
  refused deletes. Deletions owed by trace and account deletions, purges, manual redactions and
  invalidated exports wait in the `pending_blob_deletes` table with the bucket's answer in
  `last_error`, and the hourly cleanup retries them with backoff (2^attempts minutes, at most a
  day). Check that the bucket credentials may delete. Rows disappear once the bucket confirms the
  delete, so a growing table means deletion is still failing.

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
   `/cli/device`. Web accepts OAuth access tokens only from that client and only with the
   `profile` scope, so double-check the value: a wrong or missing `CLERK_OAUTH_CLIENT_ID` signs
   out every device-grant user (API keys from the fallback page keep working).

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
  `S3_PRESIGN_CHECKSUM: "false"` to `web` and `worker` in the file.
- New buckets use virtual-hosted URLs. If the bucket's Credentials tab says path-style, add
  `S3_FORCE_PATH_STYLE: "true"` to `web` and `worker`.
- The `gateway` service and its variables have not been through `railway config plan` yet.
  Check that `GATEWAY_URL` on `web` resolves to the gateway's generated domain, and that
  Railway's proxy streams SSE responses without buffering (the gateway sends
  `x-accel-buffering: no`).
