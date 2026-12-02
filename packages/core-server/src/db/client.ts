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

/**
 * Session timeouts sent as startup parameters on every pooled connection
 * (docs/plans/BETA_READINESS_PLAN.md C1). Undefined leaves the parameter unsent, so the server
 * default applies (no timeout); 0 disables it explicitly. Never set these with `ALTER ROLE`:
 * `scripts/migrate.ts` connects as the same role and must not inherit them.
 */
export interface DbTimeouts {
  /** `statement_timeout`: cancel a statement after N ms (SQLSTATE 57014). */
  statementTimeoutMs?: number;
  /** `lock_timeout`: give up waiting for a lock after N ms (SQLSTATE 55P03). */
  lockTimeoutMs?: number;
  /** `idle_in_transaction_session_timeout`: end a session idle inside a transaction after N ms. */
  idleInTxTimeoutMs?: number;
  /** postgres-js `queue_timeout`: seconds a query may wait for a pool connection (QUEUE_TIMEOUT). */
  queueTimeoutSec?: number;
}

export interface CreateDbOptions extends DbTimeouts {
  /** Pool size (default 10). */
  max?: number;
  /** Close idle connections after N seconds (default 30). */
  idleTimeout?: number;
  /** `application_name`, shown in `pg_stat_activity` (default postgres-js's `postgres.js`). */
  applicationName?: string;
}

/** The postgres-js options `createDb` uses (exported for tests). */
export function postgresOptions(opts: CreateDbOptions = {}): postgres.Options {
  const connection: Partial<postgres.ConnectionParameters> = {};
  if (opts.applicationName !== undefined) connection.application_name = opts.applicationName;
  if (opts.statementTimeoutMs !== undefined) connection.statement_timeout = opts.statementTimeoutMs;
  if (opts.lockTimeoutMs !== undefined) connection.lock_timeout = opts.lockTimeoutMs;
  if (opts.idleInTxTimeoutMs !== undefined) {
    connection.idle_in_transaction_session_timeout = opts.idleInTxTimeoutMs;
  }
  return {
    max: opts.max ?? 10,
    idle_timeout: opts.idleTimeout ?? 30,
    ...(opts.queueTimeoutSec !== undefined ? { queue_timeout: opts.queueTimeoutSec } : {}),
    ...(Object.keys(connection).length > 0 ? { connection } : {}),
    // Keep timestamps as Date and bigint as number via drizzle column modes.
    onnotice: () => {},
  };
}

/** Creates a postgres-js backed Drizzle database. Call `close()` on shutdown. */
export function createDb(
  url: string,
  opts: CreateDbOptions = {},
): { db: Database; close: () => Promise<void> } {
  const client = postgres(url, postgresOptions(opts));
  const db = drizzle(client, { schema });
  return { db: db as unknown as Database, close: () => client.end({ timeout: 5 }) };
}

/** `select 1`: readiness checks (docs/plans/BETA_READINESS_PLAN.md I3). */
export async function pingDb(db: Executor): Promise<void> {
  await db.execute(sql`select 1`);
}

export { schema };
