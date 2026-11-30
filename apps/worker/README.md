# @traces-host/worker

Background job runner for traces.host. It consumes pg-boss queues (stored in the same Postgres,
schema `pgboss`) and calls services from `@traces-host/core-server`.

| Queue                  | Trigger                      | What it does                                                                                                                              |
| ---------------------- | ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `trace.process`        | `POST /uploads/:id/complete` | gunzip (200 MB guard) → validate → server redaction (+ privacy-filter NER) → metadata → blob → search index → draft/published/quarantined |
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

`onnxruntime-node`, `pg-boss`, `@huggingface/tokenizers` and `pino` stay external (native code or
runtime-loaded) and are listed as worker dependencies so they resolve from `apps/worker/node_modules`.

## Railway service

Same repo as `web`, separate service. Both are declared, with their variables and the volume, in
[`.railway/railway.ts`](../../.railway/railway.ts); setup steps are in
[docs/DEPLOY.md](../../docs/DEPLOY.md).

- **Build:** Railpack installs with pnpm, then `pnpm --filter @traces-host/worker build`.
- **Start:** `node apps/worker/dist/index.js`, restart on failure (Railway's default). SIGTERM
  triggers a graceful stop (active jobs get 60 s; `drainingSeconds` is 75).
- **Memory:** ~4 GB when the privacy-filter NER model is enabled.
- **Volume:** mount at `/data` so the NER model in `NER_CACHE_DIR` survives deploys.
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
| `APP_URL`                                      | no       | public origin used in dataset cards                                                          |
| `GITHUB_TOKEN`                                 | no       | raises the GitHub API rate limit for `github.refresh`                                        |
| `NER_ENABLED`                                  | no       | default `true`; when the model can't load the worker logs a warning and continues rules-only |
| `NER_CACHE_DIR`                                | no       | default `/data/models`                                                                       |
| `WORKER_CONCURRENCY`                           | no       | default `2` (`trace.process` local concurrency)                                              |
| `LOG_LEVEL`                                    | no       | default `info`                                                                               |
