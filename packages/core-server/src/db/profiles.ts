/**
 * Per-service database session settings (docs/plans/BETA_READINESS_PLAN.md C1).
 *
 * Web and the gateway answer people, so their statements and lock waits should stay short; the
 * worker runs long jobs and needs far longer statement timeouts; every service should bound
 * idle-in-transaction time and how long a query waits for a pool connection. The values are the
 * owner's to pick, so none is set in code: each comes from the service's own environment, and
 * unset means today's behaviour (no timeout).
 *
 *   DB_STATEMENT_TIMEOUT_MS      statement_timeout                    (ms, 0 = none)
 *   DB_LOCK_TIMEOUT_MS           lock_timeout                         (ms, 0 = none)
 *   DB_IDLE_IN_TX_TIMEOUT_MS     idle_in_transaction_session_timeout  (ms, 0 = none)
 *   DB_QUEUE_TIMEOUT_SEC         postgres-js queue_timeout            (s, 0 = wait forever)
 *
 * Web runs `scripts/migrate.ts` in its pre-deploy step with the same environment; the script
 * doesn't read these and sets its own session values.
 */
import type { CreateDbOptions, DbTimeouts } from "./client.js";

export type DbProfileName = "web" | "gateway" | "worker";

export interface DbProfile {
  /** `application_name`, so each service's sessions are told apart in `pg_stat_activity`. */
  applicationName: string;
  /**
   * Starting values used when the matching variable is unset. Empty today (no timeouts) until the
   * owner picks values; the environment always wins.
   */
  defaults: DbTimeouts;
}

export const DB_PROFILES: Readonly<Record<DbProfileName, DbProfile>> = {
  web: { applicationName: "traces-host-web", defaults: {} },
  gateway: { applicationName: "traces-host-gateway", defaults: {} },
  worker: { applicationName: "traces-host-worker", defaults: {} },
};

/** Environment variable for each timeout, shared by every service (each has its own env). */
export const DB_TIMEOUT_ENV = {
  statementTimeoutMs: "DB_STATEMENT_TIMEOUT_MS",
  lockTimeoutMs: "DB_LOCK_TIMEOUT_MS",
  idleInTxTimeoutMs: "DB_IDLE_IN_TX_TIMEOUT_MS",
  queueTimeoutSec: "DB_QUEUE_TIMEOUT_SEC",
} as const satisfies Record<keyof DbTimeouts, string>;

/**
 * `createDb` options for a service: its profile's application name and defaults, overridden by
 * any timeout set in `env`. Throws on a value that isn't a non-negative integer, so a typo fails
 * the deploy instead of silently running without the timeout.
 */
export function dbProfileOptions(
  name: DbProfileName,
  env: Record<string, string | undefined> = process.env,
): CreateDbOptions {
  const profile = DB_PROFILES[name];
  const opts: CreateDbOptions = { applicationName: profile.applicationName };
  for (const key of Object.keys(DB_TIMEOUT_ENV) as (keyof DbTimeouts)[]) {
    const fromEnv = parseNonNegativeInt(DB_TIMEOUT_ENV[key], env[DB_TIMEOUT_ENV[key]]);
    const value = fromEnv ?? profile.defaults[key];
    if (value !== undefined) opts[key] = value;
  }
  return opts;
}

const PG_INT_MAX = 2_147_483_647;

function parseNonNegativeInt(name: string, raw: string | undefined): number | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`${name} must be a non-negative integer, got ${JSON.stringify(raw)}`);
  }
  const n = Number(trimmed);
  // Postgres caps these settings at INT_MAX and refuses the connection above it.
  if (n > PG_INT_MAX) throw new Error(`${name} must be at most ${PG_INT_MAX}, got ${trimmed}`);
  return n;
}
