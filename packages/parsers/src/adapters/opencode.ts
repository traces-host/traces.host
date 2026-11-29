import { basename, dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  type AssistantMessage,
  collectModels,
  type EventMessage,
  type ImagePart,
  type Message,
  type Subagent,
  sumUsage,
  type TextPart,
  type ToolMessage,
  type Usage,
} from "@traces-host/format";
import type { DiscoverEnv, ParseResult, SessionRef, SessionSummary } from "../types.js";
import { absTime, finalizeTrace, image, makeUsage, text } from "../util/build.js";
import {
  isRecord,
  num,
  parseJsonSafe,
  readDirSafe,
  readTextSafe,
  statSafe,
  str,
  toMs,
} from "../util/fs.js";
import { type KindTable, toolArguments, toolKind } from "../util/tools.js";
import { Warnings } from "../util/warnings.js";
import { type AdapterImpl, addExtra, firstPromptLine } from "./common.js";

/** OpenCode tool name → normalized kind. */
export const OPENCODE_TOOL_KINDS: KindTable = {
  bash: "shell",
  read: "read",
  write: "write",
  edit: "edit",
  multiedit: "edit",
  patch: "edit",
  apply_patch: "edit",
  grep: "search",
  glob: "search",
  list: "search",
  codesearch: "search",
  webfetch: "web",
  websearch: "web",
  task: "subagent",
  todowrite: "todo",
  todoread: "todo",
  question: "ask_user",
};

const KNOWN_PARTS = new Set([
  "text",
  "reasoning",
  "tool",
  "step-start",
  "step-finish",
  "patch",
  "file",
  "compaction",
  "snapshot",
  "agent",
  "subtask",
  "retry",
]);

type Rec = Record<string, unknown>;
type SqliteModule = typeof import("node:sqlite");

let sqlite: SqliteModule | null | undefined;

/** Loads node:sqlite lazily, silencing its ExperimentalWarning on Node versions that emit it. */
async function loadSqlite(): Promise<SqliteModule | null> {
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

function dataDir(env: DiscoverEnv): string {
  return join(env.env.XDG_DATA_HOME || join(env.home, ".local", "share"), "opencode");
}

async function dbPaths(env: DiscoverEnv): Promise<string[]> {
  if (env.env.OPENCODE_DB) return [env.env.OPENCODE_DB];
  const dir = dataDir(env);
  const out: string[] = [];
  for (const ent of await readDirSafe(dir)) {
    if (ent.isFile() && /^opencode(-[\w.-]+)?\.db$/.test(ent.name)) out.push(join(dir, ent.name));
  }
  return out.sort();
}

function openDb(mod: SqliteModule, path: string): DatabaseSync {
  return new mod.DatabaseSync(path, { readOnly: true });
}

type Schema = "current" | "v2" | "unknown";

function detectSchema(db: DatabaseSync, w: Warnings | null): Schema {
  const tables = new Set(
    (
      db.prepare("select name from sqlite_master where type = 'table'").all() as { name: string }[]
    ).map((r) => r.name),
  );
  const hasV2 =
    tables.has("session_v2") ||
    tables.has("session_part") ||
    (tables.has("session_message") && count(db, "session_message") > 0);
  if (tables.has("session") && tables.has("message") && tables.has("part")) {
    if (hasV2)
      w?.add(
        "opencode-schema-v2",
        "v2 tables present alongside current schema; only current tables are read",
      );
    return "current";
  }
  if (hasV2) {
    w?.add("opencode-schema-v2", "only v2 tables found; best-effort parse");
    return "v2";
  }
  return "unknown";
}

function count(db: DatabaseSync, table: string): number {
  try {
    return Number((db.prepare(`select count(*) as c from ${table}`).get() as { c: number }).c);
  } catch {
    return 0;
  }
}

/** Normalizes OpenCode tokens: `input` already excludes cache; `output` excludes reasoning. */
export function opencodeUsage(tokens: unknown, cost: unknown): Usage | null {
  if (!isRecord(tokens)) return null;
  const cache = isRecord(tokens.cache) ? tokens.cache : {};
  const output = num(tokens.output);
  const reasoning = num(tokens.reasoning);
  return makeUsage({
    input: num(tokens.input),
    output: output === null && reasoning === null ? null : (output ?? 0) + (reasoning ?? 0),
    cacheRead: num(cache.read),
    cacheWrite: num(cache.write),
    reasoning,
    cost: num(cost),
  });
}

export interface OcMessage {
  id: string;
  info: Rec;
  parts: { id: string; data: Rec }[];
}

export interface OcSession {
  id: string;
  directory: string | null;
  version: string | null;
  revert: Rec | null;
  timeCreated: number | null;
  /** Generated session title, or null while it still has OpenCode's placeholder. */
  title: string | null;
}

/** OpenCode names sessions "New session - <iso>" / "Child session - <iso>" until a title is generated. */
function sessionTitle(raw: unknown): string | null {
  const t = str(raw)?.trim();
  if (!t || /^(New|Child) session - /.test(t)) return null;
  return t;
}

interface OcConverted {
  messages: Message[];
  extraUsage: Usage | null;
  /** callID → child session id, from task tool metadata. */
  taskCalls: { callId: string; sessionId: string | null; subagentType: string | null }[];
}

function toolResultParts(state: Rec): (TextPart | ImagePart)[] {
  const parts: (TextPart | ImagePart)[] = [];
  const out = state.status === "error" ? str(state.error) : str(state.output);
  if (out !== null) parts.push(text(out));
  for (const a of Array.isArray(state.attachments) ? state.attachments.filter(isRecord) : []) {
    const mime = str(a.mime);
    parts.push(
      mime?.startsWith("image/")
        ? image(mime)
        : text(`[attachment${a.filename ? `: ${String(a.filename)}` : ""}]`),
    );
  }
  return parts;
}

/** Converts OpenCode messages (+parts) into canonical messages. */
export function convertOpenCode(session: OcSession, msgs: OcMessage[], w: Warnings): OcConverted {
  // A pending revert hides everything from the reverted message (or part) onward.
  const revertMsg = session.revert ? str(session.revert.messageID) : null;
  const revertPart = session.revert ? str(session.revert.partID) : null;
  const out: Message[] = [];
  const taskCalls: OcConverted["taskCalls"] = [];
  let extraUsage: Usage | null = null;
  let pendingCompaction: EventMessage | null = null;

  for (const msg of msgs) {
    if (revertMsg && msg.id > revertMsg) break;
    if (revertMsg && msg.id === revertMsg && !revertPart) break;
    const info = msg.info;
    const role = str(info.role);
    const time = isRecord(info.time) ? info.time : {};
    const t = absTime(num(time.created));
    const parts = msg.parts.filter(
      (p) => !(revertMsg && msg.id === revertMsg && revertPart && p.id >= revertPart),
    );
    for (const p of parts) {
      const type = str(p.data.type);
      if (!type || !KNOWN_PARTS.has(type))
        w.add("unknown-content", `opencode part '${type ?? "(none)"}'`);
    }

    if (role === "user") {
      const content: (TextPart | ImagePart)[] = [];
      for (const { data: p } of parts) {
        if (
          p.type === "text" &&
          typeof p.text === "string" &&
          p.synthetic !== true &&
          p.ignored !== true &&
          p.text.trim()
        )
          content.push(text(p.text));
        else if (p.type === "file") {
          const mime = str(p.mime);
          content.push(
            mime?.startsWith("image/")
              ? image(mime)
              : text(`[attached file: ${str(p.filename) ?? "file"}]`),
          );
        } else if (p.type === "compaction") {
          pendingCompaction = {
            role: "event",
            event: "compaction",
            content: [{ type: "compaction", text: "" }],
            t,
          };
        }
      }
      if (content.length) out.push({ role: "user", content, t });
      if (pendingCompaction && !out.includes(pendingCompaction)) out.push(pendingCompaction);
      continue;
    }
    if (role !== "assistant") {
      w.add("unknown-record", `opencode message role '${role ?? "(none)"}'`);
      continue;
    }

    const model = str(info.modelID) ?? (isRecord(info.model) ? str(info.model.modelID) : null);
    if (info.summary === true) {
      // The compaction summary is produced as an assistant message.
      const summary = parts
        .filter((p) => p.data.type === "text")
        .map((p) => str(p.data.text) ?? "")
        .join("\n");
      const part = pendingCompaction?.content[0];
      if (pendingCompaction && part?.type === "compaction") part.text = summary;
      else
        out.push({
          role: "event",
          event: "compaction",
          content: [{ type: "compaction", text: summary }],
          t,
        });
      pendingCompaction = null;
      extraUsage = addExtra(extraUsage, opencodeUsage(info.tokens, info.cost));
      continue;
    }

    // One OpenCode message may span several LLM steps; split at step boundaries so tool
    // results follow the step that requested them.
    interface Segment {
      msg: AssistantMessage;
      tools: ToolMessage[];
      stepUsage: Usage | null;
      closed: boolean;
    }
    const segments: Segment[] = [];
    const current = (): Segment => {
      let seg = segments.at(-1);
      if (!seg || seg.closed) {
        // A later step starts once the previous step's tools have finished.
        let segT: number | null | undefined = t;
        for (const x of seg?.tools ?? [])
          if (typeof x.t === "number" && (typeof segT !== "number" || x.t > segT)) segT = x.t;
        seg = {
          msg: { role: "assistant", model, usage: null, content: [], t: segT },
          tools: [],
          stepUsage: null,
          closed: false,
        };
        segments.push(seg);
      }
      return seg;
    };
    for (const { data: p } of parts) {
      switch (p.type) {
        case "text":
          if (typeof p.text === "string" && p.text.trim() && p.synthetic !== true)
            current().msg.content.push(text(p.text));
          break;
        case "reasoning":
          // Raw provider reasoning text.
          if (typeof p.text === "string" && p.text.trim())
            current().msg.content.push({ type: "reasoning", form: "raw", text: p.text });
          break;
        case "tool": {
          const name = str(p.tool) ?? "unknown";
          const callId = str(p.callID) ?? str(p.id) ?? "";
          const state = isRecord(p.state) ? p.state : {};
          const seg = current();
          seg.msg.content.push({
            type: "tool_call",
            id: callId,
            name,
            kind: toolKind(name, OPENCODE_TOOL_KINDS),
            arguments: toolArguments(state.input),
          });
          if (state.status === "completed" || state.status === "error") {
            const st = isRecord(state.time) ? state.time : {};
            seg.tools.push({
              role: "tool",
              tool_call_id: callId,
              name,
              is_error: state.status === "error",
              content: toolResultParts(state),
              t: absTime(num(st.end)) ?? t,
            });
          }
          if (name === "task") {
            const md = isRecord(state.metadata) ? state.metadata : {};
            const input = isRecord(state.input) ? state.input : {};
            taskCalls.push({
              callId,
              sessionId: str(md.sessionId),
              subagentType: str(input.subagent_type),
            });
          }
          break;
        }
        case "file": {
          const mime = str(p.mime);
          if (mime?.startsWith("image/")) current().msg.content.push(image(mime));
          break;
        }
        case "step-finish": {
          const seg = segments.at(-1);
          if (seg && !seg.closed) {
            seg.stepUsage = opencodeUsage(p.tokens, p.cost);
            seg.closed = true;
          } else extraUsage = addExtra(extraUsage, opencodeUsage(p.tokens, p.cost));
          break;
        }
        default:
          // step-start, patch, snapshot, retry, agent, subtask: not conversation content.
          break;
      }
    }
    const nonEmpty = segments.filter((s) => s.msg.content.length > 0);
    const msgUsage = opencodeUsage(info.tokens, info.cost);
    if (nonEmpty.length <= 1) {
      // Message-level tokens are the authoritative total for a single step.
      const seg = nonEmpty[0];
      const usage = msgUsage ?? seg?.stepUsage ?? null;
      if (seg) {
        seg.msg.usage = usage;
        out.push(seg.msg, ...seg.tools);
      } else extraUsage = addExtra(extraUsage, usage);
    } else {
      for (const s of segments) {
        if (!s.msg.content.length) {
          extraUsage = addExtra(extraUsage, s.stepUsage);
          continue;
        }
        s.msg.usage = s.stepUsage;
        out.push(s.msg, ...s.tools);
      }
    }
    if (isRecord(info.error)) {
      const data = isRecord(info.error.data) ? info.error.data : {};
      const message = str(data.message) ?? str(info.error.name) ?? "error";
      out.push({
        role: "event",
        event: info.error.name === "MessageAbortedError" ? "interrupted" : "error",
        content: [text(message)],
        t,
      });
    }
  }
  return { messages: out, extraUsage, taskCalls };
}

// ---------- SQLite source ----------

function rowSession(r: Rec): OcSession {
  const revert = parseJsonSafe(str(r.revert));
  return {
    id: String(r.id),
    directory: str(r.directory),
    version: str(r.version),
    revert: isRecord(revert) ? revert : null,
    timeCreated: num(r.time_created),
    title: sessionTitle(r.title),
  };
}

function loadSqliteMessages(
  db: DatabaseSync,
  schema: Schema,
  sessionId: string,
  w: Warnings,
): OcMessage[] {
  if (schema === "v2") {
    // Best effort: v2 rows carry the message JSON in `data`; parts may be embedded.
    const rows = db
      .prepare("select id, data from session_message where session_id = ? order by seq")
      .all(sessionId) as Rec[];
    return rows.map((r) => {
      const info = parseJsonSafe(str(r.data));
      const rec = isRecord(info) ? info : {};
      const parts = Array.isArray(rec.parts)
        ? rec.parts
            .filter(isRecord)
            .map((p, i) => ({ id: str(p.id) ?? String(i).padStart(6, "0"), data: p }))
        : [];
      return { id: String(r.id), info: rec, parts };
    });
  }
  const msgs = db
    .prepare("select id, data from message where session_id = ? order by time_created, id")
    .all(sessionId) as Rec[];
  const parts = db
    .prepare("select id, message_id, data from part where session_id = ? order by message_id, id")
    .all(sessionId) as Rec[];
  const byMsg = new Map<string, { id: string; data: Rec }[]>();
  for (const p of parts) {
    const data = parseJsonSafe(str(p.data));
    if (!isRecord(data)) {
      w.add("malformed-line", "opencode part with invalid JSON skipped");
      continue;
    }
    const key = String(p.message_id);
    const list = byMsg.get(key) ?? [];
    list.push({ id: String(p.id), data });
    byMsg.set(key, list);
  }
  const out: OcMessage[] = [];
  for (const m of msgs) {
    const info = parseJsonSafe(str(m.data));
    if (!isRecord(info)) {
      w.add("malformed-line", "opencode message with invalid JSON skipped");
      continue;
    }
    out.push({ id: String(m.id), info, parts: byMsg.get(String(m.id)) ?? [] });
  }
  return out;
}

function sessionTable(schema: Schema): string {
  return schema === "v2" ? "session_v2" : "session";
}

function hasTable(db: DatabaseSync, name: string): boolean {
  return !!db
    .prepare("select 1 as x from sqlite_master where type = 'table' and name = ?")
    .get(name);
}

interface LoadedSession {
  conv: OcConverted;
  session: OcSession;
}

type Loader = {
  session(id: string): Promise<OcSession | null>;
  messages(id: string): Promise<OcMessage[]>;
  children(id: string): Promise<{ id: string; agent: string | null }[]>;
};

function sqliteLoader(db: DatabaseSync, schema: Schema, w: Warnings): Loader {
  const table = schema === "v2" && !hasTable(db, "session_v2") ? "session" : sessionTable(schema);
  return {
    session: async (id) => {
      const r = db.prepare(`select * from ${table} where id = ?`).get(id) as Rec | undefined;
      return r ? rowSession(r) : null;
    },
    messages: async (id) => loadSqliteMessages(db, schema, id, w),
    children: async (id) =>
      (
        db
          .prepare(`select * from ${table} where parent_id = ? order by time_created`)
          .all(id) as Rec[]
      ).map((r) => ({
        id: String(r.id),
        agent: str(r.agent),
      })),
  };
}

async function loadSession(
  loader: Loader,
  id: string,
  w: Warnings,
  depth: number,
  seen: Set<string>,
): Promise<{ loaded: LoadedSession; subagents: Subagent[] } | null> {
  const session = await loader.session(id);
  if (!session || seen.has(id)) return null;
  seen.add(id);
  const conv = convertOpenCode(session, await loader.messages(id), w);
  const subagents: Subagent[] = [];
  if (depth < 8) {
    for (const child of await loader.children(id)) {
      const sub = await loadSession(loader, child.id, w, depth + 1, seen);
      if (!sub) continue;
      const call = conv.taskCalls.find((c) => c.sessionId === child.id);
      const msgs = sub.loaded.conv.messages;
      subagents.push({
        id: child.id,
        parent_tool_call_id: call?.callId ?? null,
        agent_type: call?.subagentType ?? child.agent,
        models: collectModels(msgs, sub.subagents),
        usage: addExtra(sumUsage(msgs, sub.subagents), sub.loaded.conv.extraUsage),
        messages: msgs,
        subagents: sub.subagents,
      });
    }
  }
  return { loaded: { conv, session }, subagents };
}

// ---------- Legacy JSON storage ----------

async function readJson(path: string): Promise<Rec | null> {
  const v = parseJsonSafe(await readTextSafe(path));
  return isRecord(v) ? v : null;
}

async function legacySessionInfos(storage: string): Promise<Map<string, Rec>> {
  const out = new Map<string, Rec>();
  const root = join(storage, "session");
  for (const proj of await readDirSafe(root)) {
    if (!proj.isDirectory()) continue;
    for (const ent of await readDirSafe(join(root, proj.name))) {
      if (!ent.isFile() || !ent.name.endsWith(".json")) continue;
      const info = await readJson(join(root, proj.name, ent.name));
      if (info && typeof info.id === "string")
        out.set(info.id, { ...info, __path: join(root, proj.name, ent.name) });
    }
  }
  return out;
}

async function legacyLoader(storage: string): Promise<Loader> {
  const infos = await legacySessionInfos(storage);
  const loadMsgs = async (sessionId: string): Promise<OcMessage[]> => {
    const dir = join(storage, "message", sessionId);
    const msgs: OcMessage[] = [];
    for (const ent of await readDirSafe(dir)) {
      if (!ent.name.endsWith(".json")) continue;
      const info = await readJson(join(dir, ent.name));
      if (!info) continue;
      const id = str(info.id) ?? basename(ent.name, ".json");
      const parts: { id: string; data: Rec }[] = [];
      for (const pe of await readDirSafe(join(storage, "part", id))) {
        if (!pe.name.endsWith(".json")) continue;
        const data = await readJson(join(storage, "part", id, pe.name));
        if (data) parts.push({ id: str(data.id) ?? basename(pe.name, ".json"), data });
      }
      parts.sort((a, b) => a.id.localeCompare(b.id));
      msgs.push({ id, info, parts });
    }
    msgs.sort((a, b) => {
      const ta = num(isRecord(a.info.time) ? a.info.time.created : null) ?? 0;
      const tb = num(isRecord(b.info.time) ? b.info.time.created : null) ?? 0;
      return ta - tb || a.id.localeCompare(b.id);
    });
    return msgs;
  };
  const toSession = (r: Rec): OcSession => {
    const time = isRecord(r.time) ? r.time : {};
    return {
      id: String(r.id),
      directory: str(r.directory),
      version: str(r.version),
      revert: isRecord(r.revert) ? r.revert : null,
      timeCreated: num(time.created),
      title: sessionTitle(r.title),
    };
  };
  return {
    session: async (id) => {
      const r = infos.get(id);
      return r ? toSession(r) : null;
    },
    messages: loadMsgs,
    children: async (id) =>
      [...infos.values()]
        .filter((r) => r.parentID === id)
        .map((r) => ({ id: String(r.id), agent: null })),
  };
}

// ---------- Adapter ----------

async function* discover(env: DiscoverEnv): AsyncIterable<SessionRef> {
  const seen = new Set<string>();
  const mod = await loadSqlite();
  if (mod) {
    for (const path of await dbPaths(env)) {
      const st = await statSafe(path);
      if (!st?.isFile()) continue;
      let db: DatabaseSync | null = null;
      try {
        db = openDb(mod, path);
        const schema = detectSchema(db, null);
        if (schema === "unknown") continue;
        const table =
          schema === "v2" && !hasTable(db, "session_v2") ? "session" : sessionTable(schema);
        const rows = db.prepare(`select * from ${table}`).all() as Rec[];
        const ids = new Set(rows.map((r) => String(r.id)));
        const sizes = new Map<string, number>();
        if (schema === "current") {
          for (const r of db
            .prepare(
              "select session_id as s, sum(length(data)) as n from message group by session_id",
            )
            .all() as Rec[])
            sizes.set(String(r.s), Number(r.n) || 0);
        }
        for (const r of rows) {
          const id = String(r.id);
          seen.add(id);
          // Child sessions (subagents) are nested into their parent unless it is missing.
          if (typeof r.parent_id === "string" && ids.has(r.parent_id)) continue;
          yield {
            agent: "opencode",
            sessionId: id,
            path,
            projectPath: str(r.directory),
            mtimeMs: num(r.time_updated) ?? st.mtimeMs,
            sizeBytes: sizes.get(id) ?? 0,
            extra: { source: "sqlite", db: path },
          };
        }
      } catch {
        // Unreadable or locked database: skip.
      } finally {
        db?.close();
      }
    }
  }
  const storage = join(dataDir(env), "storage");
  const infos = await legacySessionInfos(storage);
  for (const [id, info] of infos) {
    if (seen.has(id)) continue; // already migrated into SQLite
    if (typeof info.parentID === "string" && infos.has(info.parentID)) continue;
    const path = String(info.__path);
    const st = await statSafe(path);
    const time = isRecord(info.time) ? info.time : {};
    yield {
      agent: "opencode",
      sessionId: id,
      path,
      projectPath: str(info.directory),
      mtimeMs: num(time.updated) ?? st?.mtimeMs ?? 0,
      sizeBytes: st?.size ?? 0,
      extra: { source: "legacy", storage },
    };
  }
}

function storageFromPath(path: string): string {
  // <storage>/session/<projectId>/<sessionId>.json
  return dirname(dirname(dirname(path)));
}

async function withLoader<T>(
  ref: SessionRef,
  w: Warnings,
  fn: (loader: Loader) => Promise<T>,
): Promise<T> {
  const legacy = ref.extra?.source === "legacy" || ref.path.endsWith(".json");
  if (legacy) {
    const storage =
      typeof ref.extra?.storage === "string" ? ref.extra.storage : storageFromPath(ref.path);
    return fn(await legacyLoader(storage));
  }
  const mod = await loadSqlite();
  if (!mod) throw new Error("opencode: node:sqlite is unavailable on this Node version");
  const db = openDb(mod, typeof ref.extra?.db === "string" ? ref.extra.db : ref.path);
  try {
    const schema = detectSchema(db, w);
    if (schema === "unknown") throw new Error("opencode: unrecognized database schema");
    return await fn(sqliteLoader(db, schema, w));
  } finally {
    db.close();
  }
}

async function parse(ref: SessionRef): Promise<ParseResult> {
  const w = new Warnings();
  const result = await withLoader(ref, w, (loader) =>
    loadSession(loader, ref.sessionId, w, 0, new Set()),
  );
  if (!result) throw new Error(`opencode: session ${ref.sessionId} not found`);
  const { loaded, subagents } = result;
  const trace = finalizeTrace({
    agent: "opencode",
    agentVersion: loaded.session.version,
    messages: loaded.conv.messages,
    subagents,
    extraUsage: loaded.conv.extraUsage,
    startedAtMs: loaded.session.timeCreated,
    title: loaded.session.title,
  });
  return {
    trace,
    warnings: w.list(),
    sessionKey: `opencode:${ref.sessionId}`,
    projectRoot: loaded.session.directory ?? ref.projectPath,
  };
}

async function summarize(ref: SessionRef): Promise<SessionSummary> {
  const w = new Warnings();
  return withLoader(ref, w, async (loader) => {
    const session = await loader.session(ref.sessionId);
    const msgs = await loader.messages(ref.sessionId);
    let title: string | null = session?.title ?? null;
    let model: string | null = null;
    let total: number | null = null;
    let last: number | null = null;
    for (const m of msgs) {
      last = toMs(isRecord(m.info.time) ? m.info.time.created : null) ?? last;
      if (m.info.role === "user" && !title) {
        const p = m.parts.find(
          (x) =>
            x.data.type === "text" && x.data.synthetic !== true && typeof x.data.text === "string",
        );
        if (p) title = firstPromptLine(String(p.data.text));
      } else if (m.info.role === "assistant") {
        model = str(m.info.modelID) ?? model;
        const u = opencodeUsage(m.info.tokens, null);
        if (u) {
          const tt =
            (u.input_tokens ?? 0) +
            (u.output_tokens ?? 0) +
            (u.cache_read_tokens ?? 0) +
            (u.cache_write_tokens ?? 0);
          total = (total ?? 0) + tt;
        }
      }
    }
    return {
      ref,
      title: title ?? "Untitled session",
      startedAt: session?.timeCreated ? new Date(session.timeCreated).toISOString() : null,
      updatedAt: last !== null ? new Date(last).toISOString() : new Date(ref.mtimeMs).toISOString(),
      messageCount: msgs.length,
      model,
      totalTokens: total,
    };
  });
}

export const opencodeAdapter: AdapterImpl = {
  agent: "opencode",
  roots: (env) =>
    env.env.OPENCODE_DB
      ? [env.env.OPENCODE_DB]
      : [join(dataDir(env), "opencode.db"), join(dataDir(env), "storage")],
  discover,
  summarize,
  parse,
};
