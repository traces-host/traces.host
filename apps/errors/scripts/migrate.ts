/**
 * Applies the error tracker's SQL migrations (../drizzle) to its own DATABASE_URL.
 * Usage: DATABASE_URL=postgres://… node scripts/migrate.ts   (Node ≥ 24 strips types natively)
 */
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is required");
  process.exit(1);
}

const migrationsFolder = fileURLToPath(new URL("../drizzle", import.meta.url));
const client = postgres(url, { max: 1, onnotice: () => {} });
try {
  await migrate(drizzle(client), { migrationsFolder });
  console.log("migrations applied");
} catch (err) {
  console.error("migration failed:", describe(err));
  process.exitCode = 1;
} finally {
  await client.end({ timeout: 5 });
}

/**
 * Message, Postgres code and cause chain, without drizzle's `params:` suffix (a data migration's
 * parameters can be user content). Mirrors `safeError` in packages/core-server/src/logger.ts,
 * which this script can't import (Node runs it with type stripping, and src uses `.js`
 * import specifiers).
 */
function describe(err: unknown, depth = 0): string {
  if (!(err instanceof Error) || depth > 5) return String(err);
  const message = err.message.split("\nparams:")[0];
  const code = (err as { code?: unknown }).code;
  const own = `${err.name}: ${message}${typeof code === "string" ? ` (code ${code})` : ""}`;
  return err.cause === undefined ? own : `${own}\n  caused by ${describe(err.cause, depth + 1)}`;
}
