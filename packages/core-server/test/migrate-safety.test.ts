import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PGlite } from "@electric-sql/pglite";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_MIGRATION_LOCK_TIMEOUT_MS,
  findUnapplied,
  isLockTimeout,
  LOCK_TIMEOUT_RETRIES,
  lockRetryDelayMs,
  migrationConnection,
  migrationLockTimeoutMs,
  readJournal,
  runMigrations,
  UnappliedMigrationsError,
  withLockRetry,
} from "../scripts/migrate-safety.js";
import { MIGRATIONS_FOLDER } from "../src/db/migrations.js";
import { createTestPglite } from "../src/testing.js";

function pgError(code: string, message = "boom"): Error {
  return Object.assign(new Error(message), { code });
}

/** Drizzle wraps driver errors (DrizzleQueryError) with the Postgres error as the cause. */
function wrapped(code: string): Error {
  return new Error("Failed query: ALTER TABLE ...", { cause: pgError(code) });
}

describe("migration session settings", () => {
  it("defaults the lock timeout to 5000 ms and reads MIGRATION_LOCK_TIMEOUT_MS", () => {
    expect(DEFAULT_MIGRATION_LOCK_TIMEOUT_MS).toBe(5000);
    expect(migrationLockTimeoutMs({})).toBe(5000);
    expect(migrationLockTimeoutMs({ MIGRATION_LOCK_TIMEOUT_MS: "" })).toBe(5000);
    expect(migrationLockTimeoutMs({ MIGRATION_LOCK_TIMEOUT_MS: "12000" })).toBe(12_000);
    expect(migrationLockTimeoutMs({ MIGRATION_LOCK_TIMEOUT_MS: "0" })).toBe(0);
    for (const bad of ["-1", "5s", "1.5", "2147483648"]) {
      expect(() => migrationLockTimeoutMs({ MIGRATION_LOCK_TIMEOUT_MS: bad })).toThrow();
    }
  });

  it("bounds lock waits and nothing else", () => {
    expect(migrationConnection(5000)).toEqual({
      application_name: "traces-host-migrate",
      lock_timeout: 5000,
      statement_timeout: 0,
      idle_in_transaction_session_timeout: 0,
    });
  });

  it("ignores the services' DB_* timeouts and profile defaults", () => {
    // Web runs the migration in its pre-deploy step with web's environment.
    const webEnv = {
      DB_STATEMENT_TIMEOUT_MS: "15000",
      DB_LOCK_TIMEOUT_MS: "1",
      DB_IDLE_IN_TX_TIMEOUT_MS: "30000",
      DB_QUEUE_TIMEOUT_SEC: "10",
    };
    expect(migrationConnection(migrationLockTimeoutMs(webEnv))).toEqual(
      migrationConnection(DEFAULT_MIGRATION_LOCK_TIMEOUT_MS),
    );
    // The script builds its own postgres-js client from migrationConnection, never from a profile.
    const script = readFileSync(new URL("../scripts/migrate.ts", import.meta.url), "utf8");
    expect(script).toContain("connection: safety.migrationConnection(lockTimeoutMs)");
    expect(script).not.toMatch(/dbProfileOptions|DB_PROFILES|createDb|DB_[A-Z_]+_TIMEOUT/);
  });
});

describe("lock timeout retries", () => {
  it("recognises 55P03 directly or in the cause chain", () => {
    expect(isLockTimeout(pgError("55P03"))).toBe(true);
    expect(isLockTimeout(wrapped("55P03"))).toBe(true);
    expect(isLockTimeout(wrapped("57014"))).toBe(false);
    expect(isLockTimeout(new Error("x"))).toBe(false);
    expect(isLockTimeout("55P03")).toBe(false);
  });

  it("backs off exponentially", () => {
    expect([1, 2, 3, 4, 5].map(lockRetryDelayMs)).toEqual([1000, 2000, 4000, 8000, 16_000]);
  });

  it("retries a lock timeout and returns the eventual result", async () => {
    const sleeps: number[] = [];
    let calls = 0;
    const result = await withLockRetry(
      async () => {
        calls++;
        if (calls < 3) throw wrapped("55P03");
        return "ok";
      },
      { sleep: async (ms) => void sleeps.push(ms) },
    );
    expect(result).toBe("ok");
    expect(calls).toBe(3);
    expect(sleeps).toEqual([1000, 2000]);
  });

  it(`gives up after ${LOCK_TIMEOUT_RETRIES} retries`, async () => {
    let calls = 0;
    const retries: number[] = [];
    const err = wrapped("55P03");
    await expect(
      withLockRetry(
        async () => {
          calls++;
          throw err;
        },
        { sleep: async () => {}, onRetry: (attempt) => retries.push(attempt) },
      ),
    ).rejects.toBe(err);
    expect(calls).toBe(LOCK_TIMEOUT_RETRIES + 1);
    expect(retries).toEqual([1, 2, 3, 4, 5]);
  });

  it("does not retry other errors", async () => {
    let calls = 0;
    await expect(
      withLockRetry(
        async () => {
          calls++;
          throw wrapped("42P01");
        },
        { sleep: async () => {} },
      ),
    ).rejects.toThrow("Failed query");
    expect(calls).toBe(1);
  });
});

describe("journal check", () => {
  let pg: PGlite | null = null;
  let folder: string | null = null;
  afterEach(async () => {
    await pg?.close();
    pg = null;
    if (folder) rmSync(folder, { recursive: true, force: true });
    folder = null;
  });

  it("hashes files exactly as drizzle's migrator does", () => {
    const ours = readJournal(MIGRATIONS_FOLDER);
    const drizzles = readMigrationFiles({ migrationsFolder: MIGRATIONS_FOLDER });
    expect(ours.map((m) => m.hash)).toEqual(drizzles.map((m) => m.hash));
    expect(ours.map((m) => m.when)).toEqual(drizzles.map((m) => m.folderMillis));
  });

  it("lists entries missing from the applied hashes", () => {
    const journal = readJournal(MIGRATIONS_FOLDER);
    expect(
      findUnapplied(
        journal,
        journal.map((m) => m.hash),
      ),
    ).toEqual([]);
    const [first, ...rest] = journal;
    expect(
      findUnapplied(
        journal,
        rest.map((m) => m.hash),
      ),
    ).toEqual([first]);
  });

  async function appliedHashes(db: PGlite): Promise<string[]> {
    const r = await db.query<{ hash: string }>("select hash from drizzle.__drizzle_migrations");
    return r.rows.map((x) => x.hash);
  }

  /** A copy of the real migrations with one extra entry, `when` set relative to the last one. */
  function folderWithExtraMigration(whenOffsetMs: number): string {
    const dir = mkdtempSync(join(tmpdir(), "traces-migrations-"));
    cpSync(MIGRATIONS_FOLDER, dir, { recursive: true });
    const journalPath = join(dir, "meta/_journal.json");
    const journal = JSON.parse(readFileSync(journalPath, "utf8")) as {
      entries: { idx: number; version: string; when: number; tag: string; breakpoints: boolean }[];
    };
    const last = journal.entries.at(-1);
    if (!last) throw new Error("empty journal");
    const tag = `${String(last.idx + 1).padStart(4, "0")}_probe`;
    journal.entries.push({ ...last, idx: last.idx + 1, tag, when: last.when + whenOffsetMs });
    writeFileSync(journalPath, JSON.stringify(journal, null, 2));
    writeFileSync(join(dir, `${tag}.sql`), "CREATE TABLE probe (id integer PRIMARY KEY);\n");
    return dir;
  }

  it("passes when every journal entry is applied", async () => {
    pg = await createTestPglite();
    const db = pg;
    folder = folderWithExtraMigration(1000);
    const dir = folder;
    await runMigrations({
      migrate: () => migrate(drizzle(db), { migrationsFolder: dir }),
      readAppliedHashes: () => appliedHashes(db),
      journal: readJournal(dir),
    });
    const r = await db.query("select to_regclass('public.probe') as t");
    expect(r.rows[0]).toEqual({ t: "probe" });
  });

  it("fails when drizzle silently skips an entry merged out of order", async () => {
    pg = await createTestPglite();
    const db = pg;
    // Older than the last applied migration: drizzle 0.45 skips it without an error.
    folder = folderWithExtraMigration(-1000);
    const dir = folder;
    const err = await runMigrations({
      migrate: () => migrate(drizzle(db), { migrationsFolder: dir }),
      readAppliedHashes: () => appliedHashes(db),
      journal: readJournal(dir),
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UnappliedMigrationsError);
    const probeTag = readJournal(dir).at(-1)?.tag;
    expect(probeTag).toMatch(/^\d{4}_probe$/);
    expect((err as UnappliedMigrationsError).missing.map((m) => m.tag)).toEqual([probeTag]);
    const r = await db.query("select to_regclass('public.probe') as t");
    expect(r.rows[0]).toEqual({ t: null });
  });

  it("retries the whole migration after a lock timeout", async () => {
    pg = await createTestPglite();
    const db = pg;
    folder = folderWithExtraMigration(1000);
    const dir = folder;
    let attempts = 0;
    await runMigrations({
      migrate: async () => {
        attempts++;
        if (attempts === 1) throw wrapped("55P03");
        await migrate(drizzle(db), { migrationsFolder: dir });
      },
      readAppliedHashes: () => appliedHashes(db),
      journal: readJournal(dir),
      sleep: async () => {},
    });
    expect(attempts).toBe(2);
  });
});
