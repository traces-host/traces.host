import { type ExtractTablesWithRelations, sql } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT, PgTransaction } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "./schema.js";

export type Schema = typeof schema;

/** Driver-agnostic database handle (postgres-js in production, PGlite in tests). */
export type Database = PgDatabase<PgQueryResultHKT, Schema>;
export type Transaction = PgTransaction<
  PgQueryResultHKT,
  Schema,
  ExtractTablesWithRelations<Schema>
>;
/** Anything queries can run on: the database or an open transaction. */
export type Executor = Database | Transaction;

export interface CreateDbOptions {
  /** Pool size (default 10). */
  max?: number;
  /** Close idle connections after N seconds (default 30). */
  idleTimeout?: number;
}

/** Creates a postgres-js backed Drizzle database. Call `close()` on shutdown. */
export function createDb(
  url: string,
  opts: CreateDbOptions = {},
): { db: Database; close: () => Promise<void> } {
  const client = postgres(url, {
    max: opts.max ?? 10,
    idle_timeout: opts.idleTimeout ?? 30,
    // Keep timestamps as Date and bigint as number via drizzle column modes.
    onnotice: () => {},
  });
  const db = drizzle(client, { schema });
  return { db: db as unknown as Database, close: () => client.end({ timeout: 5 }) };
}

/** `select 1`: readiness checks (docs/plans/BETA_READINESS_PLAN.md I3). */
export async function pingDb(db: Executor): Promise<void> {
  await db.execute(sql`select 1`);
}

export { schema };
