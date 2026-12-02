import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "./schema.js";

export type Schema = typeof schema;
/** postgres-js in production, PGlite in tests. */
export type Database = PgDatabase<PgQueryResultHKT, Schema>;

/** apps/errors/drizzle, for tests (the deployed service migrates with scripts/migrate.ts). */
export const MIGRATIONS_FOLDER = join(dirname(fileURLToPath(import.meta.url)), "../../drizzle");

export function createDb(url: string, max = 5): { db: Database; close: () => Promise<void> } {
  const client = postgres(url, { max, idle_timeout: 30, onnotice: () => {} });
  const db = drizzle(client, { schema });
  return { db: db as unknown as Database, close: () => client.end({ timeout: 5 }) };
}

export { schema };
