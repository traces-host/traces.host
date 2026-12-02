/**
 * Applies SQL migrations from ../drizzle to DATABASE_URL.
 * Usage: DATABASE_URL=postgres://… node scripts/migrate.ts   (Node ≥ 24 strips types natively)
 *
 * Safety (docs/plans/BETA_READINESS_PLAN.md C6, docs/MIGRATIONS.md): the session waits at most
 * MIGRATION_LOCK_TIMEOUT_MS (default 5000) for a lock, a lock timeout (55P03) is retried up to 5
 * times with backoff, and afterwards every journal entry must be recorded in
 * drizzle.__drizzle_migrations, or the script exits 1 and the deploy stops.
 */
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import type * as SafetyModule from "./migrate-safety.js";

// Node's type stripping needs the real `.ts` file name, which tsc refuses in a static import
// (allowImportingTsExtensions is off); the type-only import above gives the module its types.
const safety = (await import(
  new URL("./migrate-safety.ts", import.meta.url).href
)) as typeof SafetyModule;

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is required");
  process.exit(1);
}

let lockTimeoutMs: number;
try {
  lockTimeoutMs = safety.migrationLockTimeoutMs(process.env);
} catch (err) {
  console.error(describe(err));
  process.exit(1);
}

const migrationsFolder = fileURLToPath(new URL("../drizzle", import.meta.url));
const client = postgres(url, {
  max: 1,
  onnotice: () => {},
  connection: safety.migrationConnection(lockTimeoutMs),
});
try {
  await safety.runMigrations({
    migrate: () => migrate(drizzle(client), { migrationsFolder }),
    readAppliedHashes: async () =>
      (await client<{ hash: string }[]>`select hash from drizzle.__drizzle_migrations`).map(
        (r) => r.hash,
      ),
    journal: safety.readJournal(migrationsFolder),
    onRetry: (attempt, delayMs) =>
      console.warn(
        `migration lock wait exceeded ${lockTimeoutMs} ms (55P03); retry ${attempt} of ` +
          `${safety.LOCK_TIMEOUT_RETRIES} in ${delayMs / 1000} s`,
      ),
  });
  console.log("migrations applied");
} catch (err) {
  console.error("migration failed:", describe(err));
  process.exitCode = 1;
} finally {
  await client.end({ timeout: 5 });
}

/**
 * Message, Postgres code and cause chain, without drizzle's `params:` suffix (a data migration's
 * parameters can be user content). Mirrors `safeError` in src/logger.ts, which this script can't
 * import (Node runs it with type stripping, and src uses `.js` import specifiers).
 */
function describe(err: unknown, depth = 0): string {
  if (!(err instanceof Error) || depth > 5) return String(err);
  const message = err.message.split("\nparams:")[0];
  const code = (err as { code?: unknown }).code;
  const own = `${err.name}: ${message}${typeof code === "string" ? ` (code ${code})` : ""}`;
  return err.cause === undefined ? own : `${own}\n  caused by ${describe(err.cause, depth + 1)}`;
}
