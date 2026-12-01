import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { SessionTransferJson } from "../src/adapters/traces-code-convert.js";
import { FIXTURES } from "./helpers.js";

type Rec = Record<string, unknown>;
type Value = string | number | null;

/** Upstream's session tables as pinned by apps/agent/scripts/session-schema.mjs. */
export const SCHEMA = readFileSync(join(FIXTURES, "traces-code", "schema.sql"), "utf8");

/**
 * Opens a database like a Traces Code install's (WAL mode, as upstream sets it), creating the
 * session tables when it is new.
 */
export async function openTracesCodeDb(path: string): Promise<DatabaseSync> {
  const { DatabaseSync } = await import("node:sqlite");
  // Only the session tables exist, so `session_v2.project_id` references a missing `project`.
  const db = new DatabaseSync(path, { enableForeignKeyConstraints: false });
  db.exec("PRAGMA journal_mode = WAL");
  if (!db.prepare("select 1 from sqlite_master where name = 'session_v2'").get()) db.exec(SCHEMA);
  return db;
}

function insert(db: DatabaseSync, table: string, row: Record<string, Value>): void {
  const cols = Object.keys(row);
  db.prepare(
    `insert into ${table} (${cols.join(",")}) values (${cols.map(() => "?").join(",")})`,
  ).run(...cols.map((c) => row[c] ?? null));
}

const json = (v: unknown): string | null =>
  v === undefined || v === null ? null : JSON.stringify(v);
const rec = (v: unknown): Rec =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Rec) : {};
const time = (v: unknown): number => (typeof v === "number" ? v : 0);

export interface WriteOptions {
  version?: string;
  /** Session directory; defaults to the export's `location.directory`. */
  directory?: string;
  /** Subpath of the directory within its project (`session_v2.path`). */
  subpath?: string | null;
  /**
   * How each assistant message stores its content: `parts` (the default; session_part rows and
   * an empty inline array), `inline` (a legacy row) or `split` (the first part in a row, the rest
   * still inline, as an interrupted migration leaves it).
   */
  content?: (message: Rec, index: number) => "parts" | "inline" | "split";
}

/**
 * Writes an exported session (`SessionTransfer.Data`) as upstream's projector stores it: one
 * `session_v2` row, `session_message` rows without `id`/`type` in `data`, and assistant content
 * in `session_part` rows (inserted last-first, so readers must order by `ordinal`).
 */
export function writeSession(
  db: DatabaseSync,
  session: SessionTransferJson,
  opts: WriteOptions = {},
): void {
  const info = session.info;
  const tokens = rec(info.tokens);
  const cache = rec(tokens.cache);
  const times = rec(info.time);
  const location = rec(info.location);
  insert(db, "session_v2", {
    id: String(info.id),
    project_id: String(info.projectID ?? "prj_test"),
    parent_id: (info.parentID as string | undefined) ?? null,
    slug: String(info.id).slice(-6),
    directory: opts.directory ?? String(location.directory),
    path: opts.subpath ?? null,
    title: (info.title as string | undefined) ?? null,
    version: opts.version ?? "0.1.0",
    cost: Number(info.cost ?? 0),
    tokens_input: Number(tokens.input ?? 0),
    tokens_output: Number(tokens.output ?? 0),
    tokens_reasoning: Number(tokens.reasoning ?? 0),
    tokens_cache_read: Number(cache.read ?? 0),
    tokens_cache_write: Number(cache.write ?? 0),
    revert: json(info.revert),
    agent: (info.agent as string | undefined) ?? null,
    model: json(info.model),
    time_created: time(times.created),
    time_updated: time(times.updated ?? times.created),
  });
  session.messages.forEach((message, index) => {
    const { id, type, ...data } = message;
    const created = time(rec(message.time).created);
    const content = Array.isArray(data.content) ? (data.content as Rec[]) : [];
    const mode = type === "assistant" ? (opts.content?.(message, index) ?? "parts") : "inline";
    const rowParts = mode === "parts" ? content : mode === "split" ? content.slice(0, 1) : [];
    const inline = mode === "parts" ? [] : mode === "split" ? content.slice(1) : content;
    insert(db, "session_message", {
      id: String(id),
      session_id: String(info.id),
      type: String(type),
      seq: index + 1,
      time_created: created,
      time_updated: created,
      data: JSON.stringify(type === "assistant" ? { ...data, content: inline } : data),
    });
    for (let ordinal = rowParts.length - 1; ordinal >= 0; ordinal--) {
      const part = rowParts[ordinal]!;
      insert(db, "session_part", {
        message_id: String(id),
        session_id: String(info.id),
        ordinal,
        type: String(part.type),
        call_id: part.type === "tool" ? String(part.id) : null,
        time_created: created,
        time_updated: created,
        data: JSON.stringify(part),
      });
    }
  });
}
