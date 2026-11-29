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

Same repo as `web`, separate service:

- **Build command:** `pnpm install --frozen-lockfile && pnpm --filter @traces-host/worker build`
- **Start command:** `node apps/worker/dist/index.js` (Procfile equivalent: `worker: node apps/worker/dist/index.js`)
- **Restart policy:** on failure. SIGTERM triggers a graceful stop (active jobs get 60 s).
- **Memory:** ~4 GB when the privacy-filter NER model is enabled.
- **Volume (optional):** mount at `/data` so the NER model in `NER_CACHE_DIR` survives deploys.
- Migrations are run by the `web` service's pre-deploy command (`node packages/core-server/scripts/migrate.ts`), not by the worker.

Example `railway.json` for the worker service:

```json
{
  "$schema": "https://railway.com/railway.schema.json",
  "build": {
    "buildCommand": "pnpm install --frozen-lockfile && pnpm --filter @traces-host/worker build"
  },
  "deploy": {
    "startCommand": "node apps/worker/dist/index.js",
    "restartPolicyType": "ON_FAILURE",
    "restartPolicyMaxRetries": 10
  }
}
```

## Environment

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
