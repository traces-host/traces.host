import type { DatabaseSync } from "node:sqlite";
import { isRecord, str } from "./fs.js";

export type SqliteModule = typeof import("node:sqlite");

let sqlite: SqliteModule | null | undefined;

/** Loads node:sqlite lazily, silencing its ExperimentalWarning on Node versions that emit it. */
export async function loadSqlite(): Promise<SqliteModule | null> {
  if (sqlite !== undefined) return sqlite;
  const original = process.emitWarning;
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
    const type =
      typeof rest[0] === "string" ? rest[0] : isRecord(rest[0]) ? str(rest[0].type) : null;
    const name = warning instanceof Error ? warning.name : type;
    if (
      name === "ExperimentalWarning" &&
      /sqlite/i.test(String(warning instanceof Error ? warning.message : warning))
    )
      return;
    return (original as (...a: unknown[]) => void).call(process, warning, ...rest);
  }) as typeof process.emitWarning;
  try {
    sqlite = await import("node:sqlite");
  } catch {
    sqlite = null;
  } finally {
    process.emitWarning = original;
  }
  return sqlite;
}

/**
 * Opens an agent's database read-only. A database in WAL mode that the agent has open is read
 * as of its last commit; nothing is ever written to it.
 */
export function openDb(mod: SqliteModule, path: string): DatabaseSync {
  return new mod.DatabaseSync(path, { readOnly: true });
}

/** The names of a database's tables. */
export function tableNames(db: DatabaseSync): Set<string> {
  return new Set(
    (
      db.prepare("select name from sqlite_master where type = 'table'").all() as { name: string }[]
    ).map((r) => r.name),
  );
}
