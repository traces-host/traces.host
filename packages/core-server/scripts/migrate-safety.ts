/**
 * Safety checks for scripts/migrate.ts (docs/plans/BETA_READINESS_PLAN.md C6). Kept apart from the
 * script so tests can run them against PGlite. Node runs this file with type stripping, so it
 * imports only Node built-ins and uses erasable TypeScript only.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const MIGRATION_APPLICATION_NAME = "traces-host-migrate";
/** `MIGRATION_LOCK_TIMEOUT_MS` when unset. */
export const DEFAULT_MIGRATION_LOCK_TIMEOUT_MS = 5000;
/** Retries after the first attempt when a lock wait times out. */
export const LOCK_TIMEOUT_RETRIES = 5;
/** SQLSTATE `lock_not_available`, raised when `lock_timeout` expires. */
export const LOCK_NOT_AVAILABLE = "55P03";

/** Reads `MIGRATION_LOCK_TIMEOUT_MS` (ms; 0 waits forever). Throws on anything but an integer ≥ 0. */
export function migrationLockTimeoutMs(env: Record<string, string | undefined>): number {
  const raw = env.MIGRATION_LOCK_TIMEOUT_MS?.trim();
  if (!raw) return DEFAULT_MIGRATION_LOCK_TIMEOUT_MS;
  if (!/^\d+$/.test(raw) || Number(raw) > 2_147_483_647) {
    throw new Error(
      `MIGRATION_LOCK_TIMEOUT_MS must be an integer from 0 to 2147483647, got ${raw}`,
    );
  }
  return Number(raw);
}

/**
 * Startup parameters for the migration connection. A short lock wait keeps a blocked `ALTER TABLE`
 * from queueing every web request behind it; statements and idle transactions get no limit, and
 * setting them explicitly keeps a role- or database-level value from cutting a migration short.
 */
export function migrationConnection(lockTimeoutMs: number): {
  application_name: string;
  lock_timeout: number;
  statement_timeout: number;
  idle_in_transaction_session_timeout: number;
} {
  return {
    application_name: MIGRATION_APPLICATION_NAME,
    lock_timeout: lockTimeoutMs,
    statement_timeout: 0,
    idle_in_transaction_session_timeout: 0,
  };
}

/** True when `err` or any error in its cause chain carries SQLSTATE 55P03. */
export function isLockTimeout(err: unknown): boolean {
  let current: unknown = err;
  for (let depth = 0; depth < 6 && current instanceof Error; depth++) {
    if ((current as { code?: unknown }).code === LOCK_NOT_AVAILABLE) return true;
    current = current.cause;
  }
  return false;
}

/** Wait before retry `attempt` (1-based): 1 s, 2 s, 4 s, 8 s, 16 s. */
export function lockRetryDelayMs(attempt: number): number {
  return 1000 * 2 ** (attempt - 1);
}

export interface RetryOptions {
  retries?: number;
  delayMs?: (attempt: number) => number;
  sleep?: (ms: number) => Promise<void>;
  onRetry?: (attempt: number, delayMs: number) => void;
}

/**
 * Runs `fn`, retrying it when it fails with a lock timeout. Drizzle applies every pending
 * migration in one transaction, so a failed attempt has rolled back whole and is safe to rerun.
 */
export async function withLockRetry<T>(fn: () => Promise<T>, opts: RetryOptions = {}): Promise<T> {
  const retries = opts.retries ?? LOCK_TIMEOUT_RETRIES;
  const delayMs = opts.delayMs ?? lockRetryDelayMs;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (attempt >= retries || !isLockTimeout(err)) throw err;
      const wait = delayMs(attempt + 1);
      opts.onRetry?.(attempt + 1, wait);
      await sleep(wait);
    }
  }
}

export interface JournalMigration {
  idx: number;
  tag: string;
  when: number;
  /** sha256 of the file, as drizzle stores it in `drizzle.__drizzle_migrations.hash`. */
  hash: string;
}

/** The journal's entries with each file's hash, computed the way drizzle-orm 0.45's migrator does. */
export function readJournal(migrationsFolder: string): JournalMigration[] {
  const journal = JSON.parse(
    readFileSync(join(migrationsFolder, "meta/_journal.json"), "utf8"),
  ) as {
    entries: { idx: number; tag: string; when: number }[];
  };
  return journal.entries.map(({ idx, tag, when }) => {
    const sql = readFileSync(join(migrationsFolder, `${tag}.sql`), "utf8");
    return { idx, tag, when, hash: createHash("sha256").update(sql).digest("hex") };
  });
}

/** Journal entries whose hash isn't in `drizzle.__drizzle_migrations`. */
export function findUnapplied(
  journal: readonly JournalMigration[],
  appliedHashes: Iterable<string>,
): JournalMigration[] {
  const applied = new Set(appliedHashes);
  return journal.filter((m) => !applied.has(m.hash));
}

export class UnappliedMigrationsError extends Error {
  readonly missing: readonly JournalMigration[];
  constructor(missing: readonly JournalMigration[]) {
    super(
      `${missing.length} journal migration(s) not recorded in drizzle.__drizzle_migrations: ` +
        `${missing.map((m) => m.tag).join(", ")}. Drizzle skips an entry whose "when" is older ` +
        "than the last applied one (a migration merged out of order: regenerate it on top of " +
        "main), and an edited migration file no longer matches its recorded hash " +
        "(never edit a merged migration). See docs/MIGRATIONS.md.",
    );
    this.name = "UnappliedMigrationsError";
    this.missing = missing;
  }
}

export interface RunMigrationsDeps extends RetryOptions {
  /** Applies pending migrations (drizzle's `migrate`). */
  migrate: () => Promise<void>;
  /** Every `hash` in `drizzle.__drizzle_migrations`. */
  readAppliedHashes: () => Promise<string[]>;
  journal: readonly JournalMigration[];
}

/**
 * Migrates with lock-timeout retries, then checks that every journal entry is recorded.
 * Throws `UnappliedMigrationsError` when one isn't, so the deploy stops.
 */
export async function runMigrations(deps: RunMigrationsDeps): Promise<void> {
  await withLockRetry(deps.migrate, deps);
  const missing = findUnapplied(deps.journal, await deps.readAppliedHashes());
  if (missing.length > 0) throw new UnappliedMigrationsError(missing);
}
