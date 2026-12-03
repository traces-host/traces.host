# Runbook: backups, restores and secrets

What to do when data is lost or a secret leaks. Infrastructure is described in
[DEPLOY.md](DEPLOY.md); the design is in
[BETA_READINESS_PLAN.md §I1](plans/BETA_READINESS_PLAN.md#backups-and-recovery). Every command
here touches production or staging: the owner runs them, or approves each one (AGENTS.md §9).

## What is backed up

| Copy | What | Where | Kept | Set up by |
| --- | --- | --- | --- | --- |
| Railway Postgres backups | volume snapshots and/or point-in-time recovery (pgBackRest to a Railway bucket) | Railway, same account | Railway's schedule and retention | Dashboard: Postgres → Backups (not expressible in `railway.ts`) |
| Off-site database dump | `pg_dump -Fc`, one file per run: `db/<UTC timestamp>.dump` | the off-site bucket | the off-site bucket's lifecycle rules | `backup` service ([ops/backup](../ops/backup)) |
| Off-site blobs | `rclone sync` of the app bucket into `blobs/`; anything a run would overwrite or delete is moved to `blobs-deleted/<UTC timestamp>/` | the off-site bucket | the off-site bucket's lifecycle rules (see the warning below) | `backup` service |
| Off-site error-tracker dump | `pg_dump -Fc` of `errors-postgres`: `errors-db/<UTC timestamp>.dump`, only when `ERRORS_DATABASE_URL` is set on `backup` | the off-site bucket | the off-site bucket's lifecycle rules | `backup` service |

Record here what is switched on, and update it when it changes:

- Railway Postgres backups (production): _owner: schedule / PITR, retention, date checked_
- Railway Postgres backups (staging): _owner_
- Off-site provider and bucket: _owner_
- Off-site retention (lifecycle rule, versioning or object lock): _owner; the Privacy page states
  it (`OFFSITE_BACKUP_PROVIDER`, `OFFSITE_BACKUP_RETENTION` in
  `apps/web/src/app/privacy/page.tsx`)_
- `backup` cron schedule: `BACKUP_CRON_SCHEDULE` in `.railway/railway.ts`
- Last restore drill: _date, environment, result_

The off-site copy exists because the Railway copies share one account and one failure domain with
the data: production's bucket was deleted on 2026-11-29 and purged on 2026-12-01.

## Setting up the off-site backup

1. Create a bucket at an S3-compatible provider outside Railway, with **versioning or object
   lock** and a lifecycle rule for the retention you chose (expire noncurrent versions, and
   `db/`, `errors-db/` and `blobs-deleted/` objects, after that long). Make the
   `blobs-deleted/` retention long enough to notice an incident in: after one, that prefix may
   hold the **only** copy of every blob (see [Blobs moved to `blobs-deleted/`](#blobs-moved-to-blobs-deleted)). Create a key scoped to that bucket that
   can list, read, write and delete: `rclone sync --backup-dir` moves replaced or deleted blobs
   into `blobs-deleted/`, which is a copy plus a delete, so a put-only key can't run it.
   Versioning or object lock is what makes those deletes, or a leaked key, recoverable. Note the
   bucket's size cost against the current app bucket's size.
2. Set the variables on the `backup` service, for each environment (paste, then Ctrl-D):

   ```sh
   for v in OFFSITE_BUCKET OFFSITE_ENDPOINT OFFSITE_ACCESS_KEY_ID OFFSITE_SECRET_ACCESS_KEY; do
     railway variable set $v --stdin --service backup --environment production
   done
   ```

   Optional, preserved too: `OFFSITE_REGION` (default `auto`), `OFFSITE_PROVIDER` (rclone's S3
   provider name, default `Other`), `OFFSITE_FORCE_PATH_STYLE` (default `false`), and:

   | Variable | Default | What it does |
   | --- | --- | --- |
   | `BACKUP_ALERT_WEBHOOK_URL` | unset (no alert) | On any failed run, POSTs `{"content": …, "text": …}` (Discord and Slack both read it) saying which step failed. The message holds no URLs, secrets, bucket names or object keys. A secret: set it with `--stdin`. |
   | `BACKUP_HEARTBEAT_URL` | unset | GET after every successful run, for a dead man's switch (a monitor that alerts when pings stop). The vendor is the owner's choice. A failed ping is logged, not a failed run. |
   | `BACKUP_MAX_DELETE_PERCENT` | `5` | The most of the off-site `blobs/` copy one run may move into `blobs-deleted/`, as a whole percent (0–100). See [the delete guard](#the-delete-guard). |
   | `BACKUP_FORCE_SYNC` | unset | `1` skips the delete guard and its `--max-delete` backstop for that run. Set it for one run only, then remove it. |
   | `ERRORS_DATABASE_URL` | unset (not backed up) | The error tracker's database (a reference to `errors-postgres`'s `DATABASE_URL`). When set, each run also dumps it to `errors-db/`. Before setting it, check the Privacy page's Backups section covers error reports (AGENTS.md §8). |

   Until `.railway/railway.ts` declares these on `backup` (as `preserve()`, or a reference for
   `ERRORS_DATABASE_URL`), the next apply plans to remove them (the guard refuses that unless
   they are named in `--allow`): set them only after that change ships.
3. In one PR: set `BACKUP_CRON_SCHEDULE` in `.railway/railway.ts` (UTC, daily at a quiet hour),
   set `OFFSITE_BACKUP_PROVIDER` and `OFFSITE_BACKUP_RETENTION` in
   `apps/web/src/app/privacy/page.tsx` (check-railway fails while the service is declared and
   either is unset), and set `LEGAL_LAST_UPDATED` to the day it ships. After merging, apply with
   `node scripts/railway-apply.mjs --environment <env>`: the plan should show `1 to add (backup)`
   and nothing to destroy.
4. Trigger one run (Railway → `backup` → Cron Runs → Run now) and check its log ends with
   `backup: done`.
5. Run the restore drill below once.

A run fails, and Railway records a failed cron run, when a dump fails, `pg_restore --list`
can't read it, an upload or listing fails, or the delete guard refuses the sync (below). A
failed run posts to `BACKUP_ALERT_WEBHOOK_URL` if it is set; a run that never starts (the
service is gone, the cron is off) is only caught by `BACKUP_HEARTBEAT_URL`'s monitor. Set both;
until then, check the `backup` service's cron runs after each deploy and weekly.

### The delete guard

`rclone sync --backup-dir` moves every off-site blob the app bucket no longer has (or has with a
different size) into `blobs-deleted/<stamp>/`. Normally that is a handful of deleted traces. If
the app bucket is lost and re-created, it is everything. So before syncing, each run lists both
sides and:

- refuses when the app bucket lists no objects, even with `BACKUP_FORCE_SYNC=1`;
- refuses when the sync would move more than `BACKUP_MAX_DELETE_PERCENT` (default 5) of the
  objects in `blobs/`, unless `BACKUP_FORCE_SYNC=1`;
- passes `--max-delete` (that percentage of `blobs/`, rounded down) to the sync, so objects
  deleted between the listing and the sync can't push it past the limit either.

The log line `app bucket: N objects; off-site blobs/: M; the sync would move K` shows the counts.
When a run is refused, find out why before anything else: compare the app bucket with
`blobs/`, and check the bucket wasn't deleted or swapped ([DEPLOY.md,
Troubleshooting](DEPLOY.md#troubleshooting)). Only when the moves are intended (a large cleanup),
set `BACKUP_FORCE_SYNC=1`, run once, and remove it.

### Blobs moved to `blobs-deleted/`

`blobs-deleted/<stamp>/` holds what each run moved out of `blobs/`. Usually that is blobs deleted
on purpose. But after an incident (the app bucket lost, emptied or replaced) it may hold the
**only** copy of data that is still live. Don't let the lifecycle rule expire it, and don't
delete it by hand, until you have checked what the database still points at: extend the
retention or copy the prefix aside first.

## Restore the database

Pick the newest copy that predates the problem.

**From Railway (preferred when Railway itself is fine).** Postgres → Backups → restore a snapshot,
or restore to a point in time. Railway restores into the same service; check the service's
`DATABASE_URL` reference still resolves afterwards.

**From an off-site dump.**

1. Stop writes: scale `worker` and `gateway` to zero replicas in the dashboard and put `web`
   behind a maintenance response, or accept that writes after the dump are lost.
2. Download the dump: `rclone copyto offsite:<bucket>/db/<stamp>.dump ./restore.dump` (rclone
   remote configured as in `ops/backup/run.sh`).
3. Restore into a new, empty database (a new Railway Postgres, or the existing one after
   `DROP SCHEMA public CASCADE; DROP SCHEMA drizzle CASCADE; DROP SCHEMA pgboss CASCADE;`):

   ```sh
   pg_restore --no-owner --no-privileges --exit-on-error --dbname "$DATABASE_URL" restore.dump
   ```

4. Run `node packages/core-server/scripts/migrate.ts` against it; it applies only migrations newer
   than the dump.
5. Point `DATABASE_URL` at the restored database if it is a new service (edit `railway.ts`, merge,
   `node scripts/railway-apply.mjs`), restore the replicas, and check `/api/health`.

Accounts and traces deleted after the dump come back with it. Delete them again before reopening:
check the admin audit log and Clerk's deleted users for the gap.

## Restore blobs

The off-site `blobs/` prefix mirrors the app bucket's keys.

1. If the app bucket was deleted, follow [DEPLOY.md, Troubleshooting](DEPLOY.md#troubleshooting):
   create a bucket under a **new** name and point `bucket(...)` in `railway.ts` at it. Never apply
   a plan that wants to re-create the old bucket; `scripts/railway-apply.mjs` refuses it.
2. Copy the blobs back (configure a `railway` remote with the new bucket's credentials):

   ```sh
   rclone copy offsite:<bucket>/blobs railway:<new bucket> --size-only --transfers 16
   ```

3. Check `blobs-deleted/<stamp>/` for the runs since the incident began. Blobs deleted on purpose
   (trace deletions, cleanup) sit there too and shouldn't come back, but if a run synced the lost
   or re-created bucket, live blobs were moved there and it may be their only copy. Copy back
   the keys the database still points at (`trace_revisions.blob_key`, as `verify.mjs` samples
   them) that are missing from `blobs/`, and pause the lifecycle rule on `blobs-deleted/` until
   you have.
4. Run the drill's blob check (`ops/backup/verify.mjs` samples `trace_revisions.blob_key`) against
   the restored bucket, or open a few published traces.

## Restore drill (quarterly, and after any backup change)

On the owner's machine, never in CI, from a checkout of the commit the environment runs (normally
`origin/main`; the migrator step fails on a dump older than the checkout's migrations). Needs
Postgres 18 client tools, rclone, Node 24, `pnpm install`, and a local Postgres with a new, empty
database:

```sh
createdb traces_restore_drill
VERIFY_DATABASE_URL=postgres://localhost/traces_restore_drill \
OFFSITE_BUCKET=… OFFSITE_ENDPOINT=… OFFSITE_ACCESS_KEY_ID=… OFFSITE_SECRET_ACCESS_KEY=… \
  node ops/backup/verify.mjs            # newest dump; --dump db/<stamp>.dump for another
dropdb traces_restore_drill
```

It restores the dump, runs the migrator (which must apply nothing), prints row counts (failing on
an empty `users` or `traces` unless `--allow-empty`), and checks 100 sampled revision blobs exist
off-site. Record the date and result above. Delete the local database afterwards: it holds
personal data.

Once a year, restore into staging end to end instead (both database and blobs) and open the site.

## Rotate a secret

Set each with `railway variable set <NAME> --stdin --service <svc> --environment <env>`; setting a
variable redeploys the service. Keep the escrowed copy (Phase 0 of the plan) in step.

| Secret | Services | Effect of rotating | Steps |
| --- | --- | --- | --- |
| `SECRETS_ENCRYPTION_KEY` | web, worker, gateway (same value) | Sealed provider API keys and manual-redaction strings become unreadable | Avoid unless leaked. Set the new value on all three; re-enter every provider key in `/admin` → Inference; manual redactions already applied to stored revisions stay applied, but later uploads of those traces skip them until re-made |
| `AGENT_TOKEN_SECRET` | web, gateway (same value) | Outstanding gateway tokens stop working; agents mint new ones on their next request | Set on both, gateway first |
| `CLERK_SECRET_KEY` | web | — | Roll it in the Clerk dashboard, set it, redeploy |
| `CLERK_WEBHOOK_SIGNING_SECRET` | web | Webhooks fail until it matches | Roll the endpoint secret in Clerk, set it straight away |
| `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` | web | Inlined at build time | Set it; the redeploy rebuilds |
| `GITHUB_TOKEN` | web, worker | — | Revoke at GitHub, create a new one, set it |
| Bucket credentials | web, worker, backup | — | Railway → bucket → Credentials → reset; the services read them by reference and pick them up on redeploy |
| `OFFSITE_ACCESS_KEY_ID`, `OFFSITE_SECRET_ACCESS_KEY` | backup | — | Create a new key at the provider, set both, revoke the old key |
| Postgres password | everything with `DATABASE_URL` | — | Railway → Postgres → reset password; references update, redeploy the services |
