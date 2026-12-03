# Runbook: backups, restores and secrets

What to do when data is lost or a secret leaks. Infrastructure is described in
[DEPLOY.md](DEPLOY.md); the design is in
[BETA_READINESS_PLAN.md §I1](plans/BETA_READINESS_PLAN.md#backups-and-recovery). Every command
here touches production or staging: the owner runs them, or approves each one (AGENTS.md §9).

## What is backed up

Railway's own Postgres backups need a Pro workspace, and production is on Hobby, so the
`backup` service ([ops/backup](../ops/backup)) makes our own. It is a long-running container
with a 5000 MB volume, `backup-volume`, mounted at `/backups`. Its crond starts a run on
`BACKUP_CRON_SCHEDULE` (`0 9 * * *`, daily at 09:00 UTC, in `.railway/railway.ts`).

| On the volume | What | Kept |
| --- | --- | --- |
| `/backups/db/<UTC date>.dump` | `pg_dump -Fc` of `Postgres`, restore-checked (below) | `BACKUP_KEEP_DAILY` days (7); dumps taken on a Sunday `BACKUP_KEEP_WEEKLY` weeks (4) |
| `/backups/errors-db/<UTC date>.dump` | `pg_dump -Fc` of `errors-postgres` (the error tracker), restore-checked | the same |
| `/backups/blobs/` | `rclone sync` mirror of the `traces-blobs` bucket, same keys | as long as the bucket has them |
| `/backups/blobs-deleted/<UTC timestamp>/` | what each run's sync would have overwritten or deleted in `blobs/` | `BACKUP_DELETED_RETENTION_DAYS` days (30) |
| `/backups/.last-success` | time of the last run in which every step succeeded | |

Each run:

1. dumps each database to a temporary name, checks it reads back (`pg_restore --list`) and
   renames it into place (a re-run the same day replaces that day's dump);
2. **restore check:** restores the dump into a throwaway Postgres cluster inside the container
   (`initdb` in a temporary directory, Unix socket only, 16 MB of shared buffers, deleted after)
   and requires `users`, `traces` and `drizzle.__drizzle_migrations` (tracker: `issues`,
   `events`, `drizzle.__drizzle_migrations`) to exist, with rows wherever the database had rows
   when the dump started;
3. mirrors the bucket into `blobs/` behind [the delete guard](#the-delete-guard) and the
   [disk guard](#the-disk-guard);
4. copies everything to the [optional off-site bucket](#optional-off-site-copy) if one is set.

A failed step doesn't stop the others. Retention pruning runs only after the step it belongs to
succeeded, so a failing backup never deletes older copies: while runs fail, copies can outlive
the retention above. The Privacy page states the retention (`BACKUP_DUMP_RETENTION`,
`BACKUP_DELETED_FILES_RETENTION`); check-railway fails when it and `.railway/railway.ts`
disagree, so change both in one PR, with `LEGAL_LAST_UPDATED` (AGENTS.md §8).

**What this doesn't protect against:** the volume and the data live in the same Railway project
and account. Losing the project, the account, or the volume itself loses the backups too.
Until an [off-site copy](#optional-off-site-copy) is set up, a monthly download of the newest
dump to the owner's machine ([below](#download-a-dump)) is the only copy outside Railway.

Record here what is switched on, and update it when it changes:

- First successful run (production): _owner: date_
- First successful run (staging): _owner: date_
- `BACKUP_ALERT_WEBHOOK_URL`, `BACKUP_HEARTBEAT_URL`, backup tracker key set: _owner_
- Off-site copy: _none yet_
- Last restore drill: _date, environment, result_

## Backup settings

Literals in `.railway/railway.ts` (owner values; change them there): `BACKUP_CRON_SCHEDULE`,
`BACKUP_KEEP_DAILY`, `BACKUP_KEEP_WEEKLY`, `BACKUP_DELETED_RETENTION_DAYS`. Set on Railway by
hand (`preserve()`), per environment (paste the value, then Ctrl-D):

```sh
railway variable set BACKUP_ALERT_WEBHOOK_URL --stdin --service backup --environment production
```

| Variable | Default | What it does |
| --- | --- | --- |
| `ERRORS_INGEST_KEY` | unset (no tracker events) | The backup service's key for the error tracker; failed runs (and disk warnings) arrive as service `backup`. Generate one with `openssl rand -hex 32`, add `backup:<key>` to the tracker's `ERRORS_INGEST_KEYS` and set the same key here, both with `--stdin` ([DEPLOY.md](DEPLOY.md#error-tracker)). |
| `BACKUP_ALERT_WEBHOOK_URL` | unset (no alert) | On any failed run (and the 80% disk warning), POSTs `{"content": …, "text": …}` (Discord and Slack both read it) saying which steps failed. The message holds no URLs, secrets, bucket names or object keys. A secret: set it with `--stdin`. |
| `BACKUP_HEARTBEAT_URL` | unset | GET after every successful run, for a dead man's switch (a monitor that alerts when pings stop). The vendor is the owner's choice. A failed ping is logged, not a failed run. |
| `BACKUP_MAX_DELETE_PERCENT` | `5` | The most of `blobs/` (or the off-site copy) one run may move into `blobs-deleted/`, as a whole percent (0–100). See [the delete guard](#the-delete-guard). |
| `BACKUP_FORCE_SYNC` | unset | `1` skips the delete guard and its `--max-delete` backstop for that run. Set it for one run only, then remove it. Not in the file on purpose. |

Without the tracker key, the webhook or the heartbeat, a failed run shows only in the `backup`
service's logs, and a run that never starts (crond dead, service removed) isn't noticed at
all. Set at least one alert path and the heartbeat; until then, check
`cat /backups/.last-success` (or the logs) weekly and after each deploy.

### The first run

After the PR that adds the service merges, apply with
`node scripts/railway-apply.mjs --environment <env> --allow=backup-volume`: creating a volume is
refused unless named. The plan should show `backup` and `backup-volume` added, variable changes,
and nothing destroyed. The first run happens at the next 09:00 UTC; to run one at once:

```sh
railway ssh --service backup --environment production
traces-backup-now          # inside the container; prints the run's log
```

The log ends with `backup: done`; the line `backup volume: N% used; about M% after the blob
mirror` shows whether the 5000 MB volume is big enough. Then do the [restore
drill](#restore-drill-quarterly-and-after-any-backup-change) once.

### The delete guard

`rclone sync --backup-dir` moves every mirrored blob the bucket no longer has (or has with a
different size) into `blobs-deleted/<stamp>/`. Normally that is a handful of deleted traces. If
the app bucket is lost and re-created, it is everything. So before syncing, each run lists both
sides and:

- refuses when the bucket lists no objects, even with `BACKUP_FORCE_SYNC=1`;
- refuses when the sync would move more than `BACKUP_MAX_DELETE_PERCENT` (default 5) of the
  objects in `blobs/`, unless `BACKUP_FORCE_SYNC=1`;
- passes `--max-delete` (that percentage of `blobs/`, rounded down) to the sync, so objects
  deleted between the listing and the sync can't push it past the limit either.

The off-site sync (from `blobs/` to the off-site bucket) is guarded the same way. The log line
`source: N objects; the volume's blob mirror: M; the sync would move K …` shows the counts.
When a run is refused, find out why before anything else: compare the bucket with `blobs/`, and
check the bucket wasn't deleted or swapped ([DEPLOY.md, Troubleshooting](DEPLOY.md#troubleshooting)).
Only when the moves are intended (a large cleanup), set `BACKUP_FORCE_SYNC=1`, run once, and
remove it.

### The disk guard

Before mirroring, a run adds the size of the blobs it would copy to the volume's current use
(`df`). Above 90% it skips the mirror and fails the run (the dumps have already been written:
they come first); from 80% it sends a warning and carries on. To make room: lower the
retention (with the Privacy page), delete old `blobs-deleted/` folders by hand once you know
they aren't needed, or move to a bigger volume (Railway Pro). Railway's Hobby plan caps a
volume at 5000 MB, and check-railway enforces that cap until the plan changes.

### Blobs moved to `blobs-deleted/`

`blobs-deleted/<stamp>/` holds what each run moved out of `blobs/`. Usually that is blobs deleted
on purpose. But after an incident (the bucket lost, emptied or replaced) it may hold the
**only** copy of data that is still live. Pruning runs only after a successful mirror, and the
delete guard refuses the mass move an incident would cause, but if you suspect one, copy the
relevant folders aside (`cp -a /backups/blobs-deleted/<stamp> /backups/keep-<stamp>`; nothing
prunes other folders) before the next run.

## Optional off-site copy

The volume shares the Railway project with the data. To survive losing the project, add a
bucket outside Railway:

1. Create a bucket at an S3-compatible provider, with **versioning or object lock** and a
   lifecycle rule for the retention you chose (expire noncurrent versions, and `db/`,
   `errors-db/` and `blobs-deleted/` objects, after that long). Create a key scoped to it that
   can list, read, write and delete (`rclone sync --backup-dir` moves objects, which is a copy
   plus a delete). Versioning or object lock makes those deletes, or a leaked key, recoverable.
2. In one PR, fill in `OFFSITE_BACKUP_PROVIDER` and `OFFSITE_BACKUP_RETENTION` in
   `apps/web/src/app/privacy/page.tsx`, add the provider to the Privacy page as a recipient, and
   set `LEGAL_LAST_UPDATED` (AGENTS.md §8). Set the variables only after it ships.
3. Set `OFFSITE_BUCKET`, `OFFSITE_ENDPOINT`, `OFFSITE_ACCESS_KEY_ID` and
   `OFFSITE_SECRET_ACCESS_KEY` on `backup` with `--stdin` (optional: `OFFSITE_REGION`, default
   `auto`; `OFFSITE_PROVIDER`, rclone's S3 provider name, default `Other`;
   `OFFSITE_FORCE_PATH_STYLE`, default `false`). Railway redeploys the service with them.

Each run then copies `db/` and `errors-db/` (`rclone copy`: our pruning never deletes off-site
dumps; the bucket's lifecycle does) and syncs `blobs/` to the bucket's `blobs/`, moving
replaced or deleted objects to `blobs-deleted/<stamp>/` there.

## Restore the database

Pick the newest dump that predates the problem: `ls -l /backups/db` over `railway ssh`. Always
restore into a **new** database first, check it, and only then switch to it.

1. Stop writes: scale `worker` and `gateway` to zero replicas in the dashboard and put `web`
   behind a maintenance response, or accept that writes after the dump are lost.
2. Create the new database through the file, so the next apply doesn't delete it: add
   `postgres("Postgres-restored")` to the project's `resources` in `.railway/railway.ts` with
   nothing referencing it yet, merge, and apply with
   `node scripts/railway-apply.mjs --environment <env> --allow=Postgres-restored`. Copy its
   private `DATABASE_URL` from the dashboard.
3. Restore from inside the backup service (`read` keeps the URL out of shell history):

   ```sh
   railway ssh --service backup --environment production
   read -r TARGET_URL      # paste the new database's DATABASE_URL, then Enter
   pg_restore --no-owner --no-privileges --exit-on-error --dbname "$TARGET_URL" \
     /backups/db/<date>.dump
   psql "$TARGET_URL" -c 'select count(*) from users' -c 'select count(*) from traces'
   ```

4. Switch in one PR: point `db` in `.railway/railway.ts` at `Postgres-restored` and keep the
   old database declared under another variable until you are sure; update `EXPECTED_DATABASES`
   in `scripts/check-railway.ts` to match. Merge and apply. web's pre-deploy step runs the
   migrator, which applies only migrations newer than the dump.
5. Restore the replicas and check `/api/health`. Remove the old database from the file only
   after a few days, applying with `--allow=<its name>`.

The error tracker's database restores the same way from `/backups/errors-db/` into a new
`errors-postgres`-like database (its service's pre-deploy runs `apps/errors/scripts/migrate.ts`).

Accounts and traces deleted after the dump come back with it. Delete them again before reopening:
check the admin audit log and Clerk's deleted users for the gap.

## Restore blobs

`/backups/blobs/` mirrors the bucket's keys.

1. If the bucket was deleted, follow [DEPLOY.md, Troubleshooting](DEPLOY.md#troubleshooting):
   create a bucket under a **new** name and point `bucket(...)` in `railway.ts` at it. Never apply
   a plan that wants to re-create the old bucket; `scripts/railway-apply.mjs` refuses it.
2. Copy the blobs back from inside the backup service, with the new bucket's credentials
   (Railway → the bucket → Credentials; paste each, then Enter):

   ```sh
   railway ssh --service backup --environment production
   read -r KEY_ID; read -r SECRET; read -r ENDPOINT_URL; read -r NEW_BUCKET
   env RCLONE_CONFIG_NEW_TYPE=s3 RCLONE_CONFIG_NEW_PROVIDER=Other \
     RCLONE_CONFIG_NEW_ACCESS_KEY_ID="$KEY_ID" RCLONE_CONFIG_NEW_SECRET_ACCESS_KEY="$SECRET" \
     RCLONE_CONFIG_NEW_ENDPOINT="$ENDPOINT_URL" RCLONE_CONFIG_NEW_REGION=auto \
     rclone copy /backups/blobs "new:$NEW_BUCKET" --size-only --transfers 16
   ```

3. Check `/backups/blobs-deleted/<stamp>/` for the runs since the incident began. Blobs deleted
   on purpose sit there too and shouldn't come back, but if a run synced the lost or re-created
   bucket, live blobs were moved there and it may be their only copy. Copy back the keys the
   database still points at (`trace_revisions.blob_key`) that are missing from `blobs/`.
4. The backup service's own `BUCKET` reference now points at the new bucket. Its first run
   compares the new bucket with `blobs/`: if the copy in step 2 is complete it moves nothing;
   otherwise the delete guard refuses, which is the signal to finish steps 2 and 3 first.
5. Run the drill's blob check against the restored bucket, or open a few published traces.

## Download a dump

To keep a copy outside Railway, or for the drill. The dump crosses the SSH session as base64
text, checked by its SHA-256 at both ends:

```sh
D=<date>                                          # e.g. 2026-12-02
railway ssh --service backup --environment production -- "sha256sum /backups/db/$D.dump"
railway ssh --service backup --environment production -- "base64 /backups/db/$D.dump" \
  | tr -d '\r' | base64 -d >"traces-$D.dump"       # macOS: base64 -D
shasum -a 256 "traces-$D.dump"                    # must match the first line
```

A dump holds personal data: keep it on an encrypted disk and delete it when it is no longer
needed. A blob listing for the drill: `railway ssh --service backup --environment production --
"cd /backups/blobs && find . -type f" | tr -d '\r' >blobs.txt`.

## Restore drill (quarterly, and after any backup change)

Every run already restore-checks its dumps. The drill goes further: the app's migrator against
the restored data, row counts, and sampled blobs. On the owner's machine, never in CI, from a
checkout of the commit the environment runs (normally `origin/main`; the migrator step fails on
a dump older than the checkout's migrations). Needs Postgres 18 client tools, Node 24,
`pnpm install`, and a local Postgres with a new, empty database:

```sh
# download the newest dump and the blob listing first (Download a dump, above)
createdb traces_restore_drill
VERIFY_DATABASE_URL=postgres://localhost/traces_restore_drill \
  node ops/backup/verify.mjs --dump-file traces-<date>.dump --blob-list blobs.txt
dropdb traces_restore_drill
```

It restores the dump, runs the migrator (which must apply nothing), prints row counts (failing on
an empty `users` or `traces` unless `--allow-empty`), and checks 100 sampled revision blobs are in
the mirror. With an off-site copy, `--dump db/<date>.dump` and no `--blob-list` use the
off-site bucket instead (OFFSITE_* variables set). Record the date and result above. Delete the
local database and the dump afterwards: they hold personal data.

Once a year, restore into staging end to end instead (both database and blobs) and open the site.

## Rotate a secret

Set each with `railway variable set <NAME> --stdin --service <svc> --environment <env>`; setting a
variable redeploys the service. Keep the escrowed copy (Phase 0 of the plan) in step.

| Secret | Services | Effect of rotating | Steps |
| --- | --- | --- | --- |
| `SECRETS_ENCRYPTION_KEY` | web, worker, gateway (same value) | Sealed provider API keys and manual-redaction strings become unreadable; open anonymous-report forms need reloading, and new anonymous reports from a connection no longer match its earlier ones | Avoid unless leaked. Set the new value on all three; re-enter every provider key in `/admin` → Inference; manual redactions already applied to stored revisions stay applied, but later uploads of those traces skip them until re-made |
| `AGENT_TOKEN_SECRET` | web, gateway (same value) | Outstanding gateway tokens stop working; agents mint new ones on their next request | Set on both, gateway first |
| `CLERK_SECRET_KEY` | web | — | Roll it in the Clerk dashboard, set it, redeploy |
| `CLERK_WEBHOOK_SIGNING_SECRET` | web | Webhooks fail until it matches | Roll the endpoint secret in Clerk, set it straight away |
| `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` | web | Inlined at build time | Set it; the redeploy rebuilds |
| `GITHUB_TOKEN` | web, worker | — | Revoke at GitHub, create a new one, set it |
| Bucket credentials | web, worker, backup | — | Railway → bucket → Credentials → reset; the services read them by reference and pick them up on redeploy |
| `OFFSITE_ACCESS_KEY_ID`, `OFFSITE_SECRET_ACCESS_KEY` | backup | — | Create a new key at the provider, set both, revoke the old key |
| Postgres password | everything with `DATABASE_URL` | — | Railway → Postgres → reset password; references update, redeploy the services |
