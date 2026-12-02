# Database migrations

How schema changes ship without breaking the version that is still serving. Background:
[docs/plans/BETA_READINESS_PLAN.md](plans/BETA_READINESS_PLAN.md) (C6, I2).

## How they run

- Migrations are SQL files in [`packages/core-server/drizzle`](../packages/core-server/drizzle),
  listed in `meta/_journal.json`. Generate them with
  `pnpm --filter @traces-host/core-server db:generate`. Never edit one that has been merged.
- `web`'s pre-deploy step runs
  [`scripts/migrate.ts`](../packages/core-server/scripts/migrate.ts) **while the previous version
  is still serving traffic**. If it fails, the deploy stops and the previous version keeps
  serving.
- Drizzle applies every pending migration in **one transaction**: they all land or none do.
- The migration session waits at most `MIGRATION_LOCK_TIMEOUT_MS` (default 5000) for a lock, so an
  `ALTER TABLE` stuck behind a long query doesn't queue every web request behind it. A lock
  timeout (`55P03`) rolls the whole transaction back; the script retries it up to 5 times
  (waiting 1, 2, 4, 8 and 16 s), then fails the deploy. Statements and idle transactions have no
  limit in this session, whatever the services' `DB_*_TIMEOUT_*` variables say.
- After migrating, the script checks that every journal entry's hash is recorded in
  `drizzle.__drizzle_migrations` and exits 1 if one isn't. Drizzle skips, without an error, any
  entry whose `when` is older than the last applied one, which happens when two branches each add
  a migration and merge out of order. The schema test in
  `packages/core-server/test/pipeline.test.ts` catches that in CI first: journal `when` values
  must strictly increase. If `main` gains a migration before yours merges, rebase and regenerate
  yours.

## Rollback

Rolling back means **redeploying the previous deployment** in Railway. Migrations are not
reversed, so that only works if the current schema still serves the previous code. Every
migration must therefore be safe to run under the old code, and leave a schema the old code can
use.

Restoring from a backup is the last resort: it loses every write since the backup.

## Expand, then contract

Split every change that removes or reshapes something into two releases.

1. **Expand** (any release). Only add things: new tables, new nullable or defaulted columns, new
   indexes, new constraints that existing rows already satisfy. Old code ignores them.
2. Ship code that stops reading and writing the old shape. Backfill in that release if needed.
3. **Contract** (a later release, once the previous deployment no longer uses the old shape).
   Drop, rename, change a type, `SET NOT NULL`, `TRUNCATE`. Put this line in the migration file:

   ```sql
   -- contract: <what is removed, and the release since which no code uses it>
   ```

A rename is "add the new column, write both, backfill, read the new one" across releases, then
drop the old column in a contract migration. `SET NOT NULL` goes in once every writer fills the
column and old rows are backfilled.

The schema test fails a migration after `0009` that contains `DROP COLUMN`, `DROP TABLE`,
`RENAME`, `ALTER COLUMN … TYPE`, `SET NOT NULL` or `TRUNCATE` without that marker. `0000`–`0009`
predate the rule (`0005` and `0009` drop columns), so redeploying a version from before `0009` is
not a safe rollback.

## Writing a migration

- Keep it short: everything runs in one transaction that holds its locks until the end, while web
  serves traffic.
- Avoid statements that rewrite a large table or scan it under an exclusive lock (adding a column
  with a volatile default, changing a type, validating a big constraint in the same statement).
  Add constraints `NOT VALID` and validate them in a later migration.
- `CREATE INDEX CONCURRENTLY` can't run inside the transaction. Plain `CREATE INDEX` blocks
  writes to the table while it builds; that is acceptable while tables are small (the plan revisits
  this at about a million rows).
- Data migrations: never log their parameters (they can be user content). The script already
  strips them from errors.
