/**
 * Traces Code, the traces.host coding agent (an OpenCode V2 fork, apps/agent). Its sessions live
 * in V2's SQLite tables, read here as V2's session export would read them:
 * - `session_v2`: one row per session; subagents are child sessions (`parent_id`).
 * - `session_message`: a session's messages in `seq` order; `data` is the encoded
 *   `SessionMessage.Info` without its `id` and `type`.
 * - `session_part`: an assistant message's content parts in `ordinal` order; any content still
 *   inline in the message's `data` follows them (`withParts` in session/history.ts upstream).
 * Unsettled messages (a step still streaming, a running shell command or compaction) are skipped
 * like the export skips them, so a session that is still running reads as of its last settled
 * message. The schema these queries rely on is pinned in fixtures/traces-code/schema.sql and
 * checked against upstream by apps/agent/scripts/check.mjs.
 *
 * One root session and all its subagents form one trace, keyed by the root's id: the same key
 * the agent signs inference requests with (`sessionKey` in @traces-host/agent-protocol).
 */
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { DiscoverEnv, ParseResult, SessionRef, SessionSummary } from "../types.js";
import { isRecord, num, parseJsonSafe, readDirSafe, statSafe, str } from "../util/fs.js";
import { loadSqlite, openDb, type SqliteModule, tableNames } from "../util/sqlite.js";
import { Warnings } from "../util/warnings.js";
import { type AdapterImpl, firstPromptLine } from "./common.js";
import {
  convertSession,
  isPlaceholderTitle,
  type SessionTransferJson,
} from "./traces-code-convert.js";

type Rec = Record<string, unknown>;

/** The tables a Traces Code session is read from. */
export const TRACES_CODE_SESSION_TABLES = [
  "session_v2",
  "session_message",
  "session_part",
] as const;

/**
 * Traces Code's data directory: `<XDG data>/traces-code` on every platform, like upstream's
 * global roots (packages/util/src/global-roots.ts) under the fork's app name.
 */
function dataDir(env: DiscoverEnv): string {
  return join(env.env.XDG_DATA_HOME || join(env.home, ".local", "share"), "traces-code");
}

/**
 * Its databases: `opencode.db` for released builds, `opencode-<channel>.db` for other channels
 * (packages/cli/src/database-path.ts upstream). `OPENCODE_DB` is not followed: OpenCode reads
 * the same variable, and the OpenCode adapter already reads the database it names.
 */
async function dbPaths(env: DiscoverEnv): Promise<string[]> {
  const dir = dataDir(env);
  const out: string[] = [];
  for (const ent of await readDirSafe(dir)) {
    if (ent.isFile() && /^opencode(-[\w.-]+)?\.db$/.test(ent.name)) out.push(join(dir, ent.name));
  }
  return out.sort();
}

function hasSessionTables(db: DatabaseSync): boolean {
  const tables = tableNames(db);
  return TRACES_CODE_SESSION_TABLES.every((t) => tables.has(t));
}

async function withDb<T>(path: string, fn: (db: DatabaseSync) => T): Promise<T> {
  const mod = await loadSqlite();
  if (!mod) throw new Error("traces-code: node:sqlite is unavailable on this Node version");
  return useDb(mod, path, (db) => {
    if (!hasSessionTables(db)) throw new Error("traces-code: unrecognized database schema");
    return fn(db);
  });
}

function useDb<T>(mod: SqliteModule, path: string, fn: (db: DatabaseSync) => T): T {
  const db = openDb(mod, path);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

const dbOf = (ref: SessionRef) => (typeof ref.extra?.db === "string" ? ref.extra.db : ref.path);

/**
 * Paths are stored with forward slashes on every platform (database/path.ts upstream); Windows
 * paths get their separators back.
 */
function platformPath(path: string | null, platform: NodeJS.Platform): string | null {
  if (!path || platform !== "win32" || !/^([A-Za-z]:\/|\/\/)/.test(path)) return path;
  return path.replaceAll("/", "\\");
}

/** The project root: the session's directory without its stored subpath within the project. */
function projectRoot(directory: string | null, subpath: string | null): string | null {
  if (!directory || !subpath) return directory;
  const suffix = `/${subpath.replace(/^\/+|\/+$/g, "")}`;
  return suffix !== "/" && directory.endsWith(suffix)
    ? directory.slice(0, -suffix.length) || "/"
    : directory;
}

/** A session and every session below it, at any depth (cycles end where they repeat). */
const TREE = `with recursive tree(id) as (
  select ?
  union select s.id from session_v2 s join tree t on s.parent_id = t.id
)`;

// ---------- Messages ----------

/** A message export would include: a step that finished, a shell command or compaction that ended. */
function isSettled(m: Rec): boolean {
  if (m.type === "assistant") return isRecord(m.time) && m.time.completed != null;
  if (m.type === "shell" || m.type === "compaction") return m.status !== "running";
  return true;
}

function loadMessages(db: DatabaseSync, sessionId: string, w: Warnings): Rec[] {
  const parts = new Map<string, Rec[]>();
  for (const p of db
    .prepare(
      "select message_id, type, data from session_part where session_id = ? order by message_id, ordinal",
    )
    .all(sessionId) as Rec[]) {
    const data = parseJsonSafe(str(p.data));
    if (!isRecord(data)) {
      w.add("malformed-line", "traces-code message part with invalid JSON skipped");
      continue;
    }
    const key = String(p.message_id);
    const list = parts.get(key) ?? [];
    list.push({ ...data, type: p.type });
    parts.set(key, list);
  }
  const out: Rec[] = [];
  for (const r of db
    .prepare("select id, type, data from session_message where session_id = ? order by seq")
    .all(sessionId) as Rec[]) {
    const data = parseJsonSafe(str(r.data));
    if (!isRecord(data)) {
      w.add("malformed-line", "traces-code message with invalid JSON skipped");
      continue;
    }
    const message: Rec = { ...data, id: r.id, type: r.type };
    const content = message.type === "assistant" ? parts.get(String(r.id)) : undefined;
    if (content)
      message.content = Array.isArray(data.content) ? [...content, ...data.content] : content;
    if (isSettled(message)) out.push(message);
  }
  return out;
}

/** A `session_v2` row as the `Session.Info` fields the converter reads. */
function sessionInfo(r: Rec): Rec {
  const revert = parseJsonSafe(str(r.revert));
  return {
    id: String(r.id),
    parentID: str(r.parent_id),
    title: str(r.title),
    agent: str(r.agent),
    revert: isRecord(revert) ? revert : null,
    time: { created: num(r.time_created) },
    location: { directory: platformPath(str(r.directory), process.platform) },
  };
}

// ---------- Adapter ----------

interface Totals {
  mtimeMs: number;
  sizeBytes: number;
  messages: number;
}

async function* discover(env: DiscoverEnv): AsyncIterable<SessionRef> {
  const mod = await loadSqlite();
  if (!mod) return;
  for (const path of await dbPaths(env)) {
    const st = await statSafe(path);
    if (!st?.isFile()) continue;
    let refs: SessionRef[] = [];
    try {
      refs = useDb(mod, path, (db) => (hasSessionTables(db) ? listRoots(db, path, env) : []));
    } catch {
      // Unreadable or locked database: skip.
    }
    yield* refs;
  }
}

/** The database's root sessions, each with its subagents' changes and size rolled in. */
function listRoots(db: DatabaseSync, path: string, env: DiscoverEnv): SessionRef[] {
  const sessions = db
    .prepare("select id, parent_id, directory, time_updated from session_v2")
    .all() as Rec[];
  const parentOf = new Map(sessions.map((s) => [String(s.id), str(s.parent_id)]));
  const rootOf = (id: string) => {
    const seen = new Set([id]);
    let current = id;
    for (;;) {
      const parent = parentOf.get(current);
      // A child whose parent is gone is listed as a root of its own, as the OpenCode adapter does.
      if (!parent || !parentOf.has(parent) || seen.has(parent)) return current;
      seen.add(parent);
      current = parent;
    }
  };
  const totals = new Map<string, Totals>();
  const add = (sessionId: string, mtimeMs: unknown, sizeBytes: unknown, messages: number) => {
    const root = rootOf(sessionId);
    const t = totals.get(root) ?? { mtimeMs: 0, sizeBytes: 0, messages: 0 };
    t.mtimeMs = Math.max(t.mtimeMs, num(mtimeMs) ?? 0);
    t.sizeBytes += num(sizeBytes) ?? 0;
    t.messages += messages;
    totals.set(root, t);
  };
  for (const s of sessions) add(String(s.id), s.time_updated, 0, 0);
  for (const r of db
    .prepare(
      "select session_id, max(time_updated) as t, sum(length(data)) as n, count(*) as c from session_message group by session_id",
    )
    .all() as Rec[])
    if (parentOf.has(String(r.session_id))) add(String(r.session_id), r.t, r.n, num(r.c) ?? 0);
  for (const r of db
    .prepare(
      "select session_id, max(time_updated) as t, sum(length(data)) as n from session_part group by session_id",
    )
    .all() as Rec[])
    if (parentOf.has(String(r.session_id))) add(String(r.session_id), r.t, r.n, 0);

  const refs: SessionRef[] = [];
  for (const s of sessions) {
    const id = String(s.id);
    const t = totals.get(id);
    // Children roll into their root, and a session without a message has nothing to upload.
    if (rootOf(id) !== id || !t?.messages) continue;
    refs.push({
      agent: "traces-code",
      sessionId: id,
      path,
      projectPath: platformPath(str(s.directory), env.platform),
      mtimeMs: t.mtimeMs,
      sizeBytes: t.sizeBytes,
      extra: { db: path },
    });
  }
  return refs;
}

async function parse(ref: SessionRef): Promise<ParseResult> {
  const w = new Warnings();
  const bundle = await withDb(dbOf(ref), (db) => {
    const rows = db
      .prepare(`${TREE} select * from session_v2 where id in (select id from tree)`)
      .all(ref.sessionId) as Rec[];
    const root = rows.find((r) => r.id === ref.sessionId);
    if (!root) throw new Error(`traces-code: session ${ref.sessionId} not found`);
    const load = (r: Rec): SessionTransferJson => ({
      info: sessionInfo(r),
      messages: loadMessages(db, String(r.id), w),
    });
    return {
      root: load(root),
      descendants: rows.filter((r) => r !== root).map(load),
      agentVersion: str(root.version),
      projectRoot: platformPath(projectRoot(str(root.directory), str(root.path)), process.platform),
    };
  });
  const result = convertSession(bundle);
  return {
    trace: result.trace,
    warnings: w.list(),
    sessionKey: `traces-code:${ref.sessionId}`,
    projectRoot: result.projectRoot ?? ref.projectPath,
  };
}

async function summarize(ref: SessionRef): Promise<SessionSummary> {
  return withDb(dbOf(ref), (db) => {
    const root = db
      .prepare("select title, model, time_created from session_v2 where id = ?")
      .get(ref.sessionId) as Rec | undefined;
    if (!root) throw new Error(`traces-code: session ${ref.sessionId} not found`);
    let title = str(root.title);
    if (isPlaceholderTitle(title)) {
      const first = db
        .prepare(
          "select data from session_message where session_id = ? and type = 'user' order by seq limit 1",
        )
        .get(ref.sessionId) as Rec | undefined;
      const data = parseJsonSafe(str(first?.data) ?? null);
      title = isRecord(data) && typeof data.text === "string" ? firstPromptLine(data.text) : null;
    }
    const model = parseJsonSafe(str(root.model));
    // Prompts and finished steps, as parse() reads them.
    const count = db
      .prepare(
        "select count(*) as c from session_message where session_id = ? and (type = 'user' or (type = 'assistant' and json_extract(data, '$.time.completed') is not null))",
      )
      .get(ref.sessionId) as Rec;
    // Session token totals include compactions; V2 reports reasoning separately from output.
    const tokens = db
      .prepare(
        `${TREE} select sum(tokens_input + tokens_output + tokens_reasoning + tokens_cache_read + tokens_cache_write) as n from session_v2 where id in (select id from tree)`,
      )
      .get(ref.sessionId) as Rec;
    const created = num(root.time_created);
    return {
      ref,
      title: title ?? "Untitled session",
      startedAt: created !== null ? new Date(created).toISOString() : null,
      updatedAt: new Date(ref.mtimeMs).toISOString(),
      messageCount: num(count.c) ?? 0,
      model: isRecord(model) ? str(model.id) : null,
      totalTokens: num(tokens.n) || null,
    };
  });
}

export const tracesCodeAdapter: AdapterImpl = {
  agent: "traces-code",
  roots: (env) => [join(dataDir(env), "opencode.db"), dataDir(env)],
  discover,
  summarize,
  parse,
};
