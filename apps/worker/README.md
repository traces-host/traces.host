# @traces-host/worker

Background job runner for traces.host. It consumes pg-boss queues (stored in the same Postgres,
schema `pgboss`) and calls services from `@traces-host/core-server`.

| Queue                  | Trigger                      | What it does                                                                                                                              |
| ---------------------- | ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `trace.process`        | `POST /uploads/:id/complete` | gunzip (200 MB guard) → validate (client redaction summary required) → metadata → blob → search index → draft/published                 |
| `export.build`         | `POST /exports`              | streams traces into JSONL shards inside a zip, multipart-uploaded to the bucket                                                           |
| `reputation.recompute` | daily 03:00 UTC              | re-weights votes and rebuilds counters, reputation and scores from the vote table + penalty ledger                                        |
| `ranking.hot-refresh`  | every 15 min                 | recomputes `hot_score` for traces published in the last 30 days                                                                           |
| `cleanup`              | hourly                       | expired exports, orphaned `incoming/` uploads, superseded revision blobs (the Railway bucket has no lifecycle rules)                      |
| `github.refresh`       | Clerk webhook                | fetches GitHub account creation date for vote eligibility                                                                                 |
| `pricing.recompute`    | daily 04:00 UTC, `/admin`    | re-estimates traces priced with an older price list (new revision when the estimate changed); one batch per job, continues itself        |

Retries follow `JOB_POLICIES` in core-server; on the last attempt, `trace.process`/`export.build`
mark the trace/export as failed instead of throwing.

## Build & run

```sh
pnpm --filter @traces-host/worker build   # tsdown → dist/index.js (workspace packages bundled)
pnpm --filter @traces-host/worker start   # node dist/index.js
```

`pg-boss` and `pino` stay external (runtime-loaded) and are listed as worker dependencies so they
resolve from `apps/worker/node_modules`.

The worker does not redact. Traces are redacted only on the user's machine by the CLI; uploads
without a client redaction summary fail processing.

## Railway service

Same repo as `web`, separate service. Both are declared, with their variables, in
[`.railway/railway.ts`](../../.railway/railway.ts); setup steps are in
[docs/DEPLOY.md](../../docs/DEPLOY.md).

- **Build:** Railpack installs with pnpm, then `pnpm --filter @traces-host/worker build`.
- **Start:** `node apps/worker/dist/index.js`, restart policy `ALWAYS`, one replica. SIGTERM
  triggers a graceful stop (active jobs get 60 s; `drainingSeconds` is 75).
- **Health:** `GET /healthz` on `$PORT` (bound to `::`; no listener when `PORT` is unset, as in
  local dev) answers 200 only when the consumers are registered and active, one of them fetched
  in the last 60 s, and `select 1` answered within 2 s; 503 otherwise, including during startup
  and shutdown. Railway uses it to gate deploys. It doesn't restart a running service, so a
  watchdog exits the process after 5 minutes unhealthy and the restart policy starts a new one
  ([`src/health.ts`](src/health.ts)).
- Migrations run in the `web` service's pre-deploy command, not in the worker.

## Environment

Every variable, with comments: [`.env.example`](.env.example).

| Variable                                       | Required | Notes                                                                                        |
| ---------------------------------------------- | -------- | -------------------------------------------------------------------------------------------- |
| `DATABASE_URL`                                 | yes      | Railway Postgres                                                                             |
| `BUCKET`, `ACCESS_KEY_ID`, `SECRET_ACCESS_KEY` | yes      | Railway Bucket credentials                                                                   |
| `REGION`                                       | no       | default `auto`                                                                               |
| `ENDPOINT`                                     | no       | S3 endpoint of the bucket                                                                    |
| `S3_FORCE_PATH_STYLE`                          | no       | default `false`                                                                              |
| `S3_PRESIGN_CHECKSUM`                          | no       | default `true`; sign `x-amz-checksum-sha256` into upload URLs                                |
| `S3_CONNECTION_TIMEOUT_MS`, `S3_REQUEST_TIMEOUT_MS`, `S3_SOCKET_TIMEOUT_MS`, `S3_MAX_ATTEMPTS` | no | bucket timeouts; defaults 5 s, 60 s, 30 s, 3 attempts |
| `APP_URL`                                      | on Railway | public origin used in dataset cards; localhost is rejected on Railway                      |
| `GITHUB_TOKEN`                                 | no       | raises the GitHub API rate limit for `github.refresh`                                        |
| `WORKER_CONCURRENCY`                           | no       | default `2`; the base for the two below                                                      |
| `WORKER_PROCESS_CONCURRENCY`                   | no       | `trace.process` jobs at once; default `WORKER_CONCURRENCY`                                   |
| `WORKER_EXPORT_CONCURRENCY`                    | no       | `export.build` jobs at once; default half of `WORKER_CONCURRENCY`, at least 1                |
| `MAX_DECOMPRESSED_BYTES`                       | no       | largest decompressed upload accepted; default 200 MiB                                        |
| `LOG_LEVEL`                                    | no       | default `info`                                                                               |
| `PORT`                                         | no       | `GET /healthz` port; Railway sets it. Unset: no health listener                              |
