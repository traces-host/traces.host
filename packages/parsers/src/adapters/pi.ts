import { basename, join } from "node:path";
import type { AssistantMessage, ImagePart, Message, TextPart, Usage } from "@traces-host/format";
import type { DiscoverEnv, ParseResult, SessionRef, SessionSummary } from "../types.js";
import { absTime, finalizeTrace, image, makeUsage, text, totalTokens } from "../util/build.js";
import {
  isRecord,
  num,
  parseJsonl,
  readDirSafe,
  readHead,
  readSessionText,
  readSessionTextSafe,
  statSafe,
  str,
  toMs,
} from "../util/fs.js";
import { type KindTable, toolArguments, toolKind } from "../util/tools.js";
import { Warnings } from "../util/warnings.js";
import { type AdapterImpl, addExtra, firstPromptLine, otherRoots } from "./common.js";

/** Pi tool name → normalized kind. */
export const PI_TOOL_KINDS: KindTable = {
  bash: "shell",
  exec: "shell",
  read: "read",
  write: "write",
  edit: "edit",
  multi_edit: "edit",
  apply_patch: "edit",
  grep: "search",
  find: "search",
  ls: "search",
  glob: "search",
  web_search: "web",
  web_fetch: "web",
  fetch: "web",
  task: "subagent",
  subagent: "subagent",
  todo: "todo",
  todo_edit: "todo",
  todowrite: "todo",
  plan: "todo",
  ask_questions: "ask_user",
  ask_user: "ask_user",
  question: "ask_user",
  mcp: "mcp",
};

const KNOWN_TYPES = new Set([
  "session",
  "message",
  "model_change",
  "thinking_level_change",
  "usage",
  "compaction",
  "context_edit",
  "branch_summary",
  "custom",
  "custom_message",
  "label",
  "session_info",
]);

type Rec = Record<string, unknown>;

function piDir(env: DiscoverEnv): string {
  return env.env.PI_CODING_AGENT_DIR || join(env.home, ".pi", "agent");
}

/** Pi usage: `input` excludes cache reads/writes; `reasoning` is a subset of `output`. */
function piUsage(u: unknown): Usage | null {
  if (!isRecord(u)) return null;
  const cost = isRecord(u.cost) ? num(u.cost.total) : null;
  return makeUsage({
    input: num(u.input),
    output: num(u.output),
    cacheRead: num(u.cacheRead),
    cacheWrite: num(u.cacheWrite),
    reasoning: num(u.reasoning),
    cost,
  });
}

/** Walks from the last appended entry to the root (v2+ tree). v1 files are linear. */
export function piActivePath(recs: Rec[]): Rec[] {
  const entries = recs.filter((r) => r.type !== "session");
  const withIds = entries.filter((r) => typeof r.id === "string");
  if (withIds.length === 0) return entries;
  const byId = new Map<string, Rec>();
  for (const r of withIds) byId.set(r.id as string, r);
  const path: Rec[] = [];
  const seen = new Set<string>();
  for (let cur: Rec | undefined = withIds.at(-1); cur && !seen.has(cur.id as string); ) {
    seen.add(cur.id as string);
    path.push(cur);
    const p = str(cur.parentId);
    cur = p ? byId.get(p) : undefined;
  }
  return path.reverse();
}

function userParts(content: unknown): (TextPart | ImagePart)[] {
  if (typeof content === "string") return content.trim() ? [text(content)] : [];
  const out: (TextPart | ImagePart)[] = [];
  if (!Array.isArray(content)) return out;
  for (const b of content) {
    if (!isRecord(b)) continue;
    if (b.type === "text" && typeof b.text === "string" && b.text.trim()) out.push(text(b.text));
    else if (b.type === "image") out.push(image(str(b.mimeType)));
  }
  return out;
}

interface PiConversation {
  messages: Message[];
  extraUsage: Usage | null;
  title: string | null;
}

export function convertPi(recs: Rec[], w: Warnings): PiConversation {
  for (const r of recs) {
    const type = str(r.type);
    if (!type || !KNOWN_TYPES.has(type)) w.add("unknown-record", `pi type '${type ?? "(none)"}'`);
  }
  // Side-call usage entries count toward totals regardless of branch.
  let extraUsage: Usage | null = null;
  for (const r of recs) if (r.type === "usage") extraUsage = addExtra(extraUsage, piUsage(r.usage));

  const path = piActivePath(recs);
  // Latest context_edit per target on the active branch wins.
  const edits = new Map<string, unknown>();
  for (const r of path)
    if (r.type === "context_edit" && typeof r.targetId === "string")
      edits.set(r.targetId, r.replacement ?? null);

  const out: Message[] = [];
  let title: string | null = null;
  // Pi records the initial model selection as a model_change; only real switches become events.
  let currentModel: string | null = null;
  for (const r of path) {
    const t = absTime(toMs(r.timestamp));
    switch (r.type) {
      case "message": {
        if (!isRecord(r.message)) break;
        let m = r.message;
        if (typeof r.id === "string" && edits.has(r.id)) {
          const rep = edits.get(r.id);
          if (rep === null) break; // omitted from context
          m = {
            ...m,
            content:
              typeof rep === "string" && m.role !== "user" ? [{ type: "text", text: rep }] : rep,
          };
        }
        const mt = absTime(toMs(m.timestamp)) ?? t;
        const role = str(m.role);
        if (role === "user") {
          const parts = userParts(m.content);
          if (parts.length) out.push({ role: "user", content: parts, t: mt });
        } else if (role === "assistant") {
          const am: AssistantMessage = {
            role: "assistant",
            model: str(m.model),
            usage: piUsage(m.usage),
            content: [],
            t: mt,
          };
          if (am.model) currentModel = [str(m.provider), am.model].filter(Boolean).join("/");
          for (const b of Array.isArray(m.content) ? m.content : []) {
            if (!isRecord(b)) continue;
            if (b.type === "text") {
              if (typeof b.text === "string" && b.text.trim()) am.content.push(text(b.text));
            } else if (b.type === "thinking") {
              // Pi keeps raw provider thinking; redacted (encrypted) blocks are dropped.
              const v = str(b.thinking) ?? "";
              if (b.redacted !== true && v.trim())
                am.content.push({ type: "reasoning", form: "raw", text: v });
            } else if (b.type === "toolCall") {
              const name = str(b.name) ?? "unknown";
              am.content.push({
                type: "tool_call",
                id: str(b.id) ?? "",
                name,
                kind: toolKind(name, PI_TOOL_KINDS),
                arguments: toolArguments(b.arguments),
              });
            } else if (b.type === "image") am.content.push(image(str(b.mimeType)));
            else w.add("unknown-content", `pi assistant block '${String(b.type)}'`);
          }
          if (am.content.length) out.push(am);
          else extraUsage = addExtra(extraUsage, am.usage);
          if (m.stopReason === "error" && typeof m.errorMessage === "string")
            out.push({ role: "event", event: "error", content: [text(m.errorMessage)], t: mt });
          else if (m.stopReason === "aborted")
            out.push({ role: "event", event: "interrupted", content: [text("Aborted")], t: mt });
        } else if (role === "toolResult") {
          const content = typeof m.content === "string" ? [text(m.content)] : userParts(m.content);
          out.push({
            role: "tool",
            tool_call_id: str(m.toolCallId) ?? "",
            name: str(m.toolName) ?? "unknown",
            is_error: m.isError === true,
            content,
            t: mt,
          });
          extraUsage = addExtra(extraUsage, piUsage(m.usage));
        } else if (role === "bashExecution") {
          // User-run shell command (`!cmd`), sent to the model as user text unless excluded.
          if (m.excludeFromContext !== true)
            out.push({
              role: "user",
              content: [text(`! ${str(m.command) ?? ""}\n${str(m.output) ?? ""}`.trimEnd())],
              t: mt,
            });
        } else if (role === "compactionSummary") {
          out.push({
            role: "event",
            event: "compaction",
            content: [{ type: "compaction", text: str(m.summary) ?? "" }],
            t: mt,
          });
        } else if (role === "branchSummary") {
          out.push({ role: "event", event: "info", content: [text(str(m.summary) ?? "")], t: mt });
        } else if (role !== "system" && role !== "custom") {
          w.add("unknown-content", `pi message role '${role ?? "(none)"}'`);
        }
        break;
      }
      case "compaction":
        out.push({
          role: "event",
          event: "compaction",
          content: [{ type: "compaction", text: str(r.summary) ?? "" }],
          t,
        });
        extraUsage = addExtra(extraUsage, piUsage(r.usage));
        break;
      case "branch_summary":
        out.push({
          role: "event",
          event: "info",
          content: [text(`Branch summary: ${str(r.summary) ?? ""}`)],
          t,
        });
        extraUsage = addExtra(extraUsage, piUsage(r.usage));
        break;
      case "model_change": {
        const id = [str(r.provider), str(r.modelId)].filter(Boolean).join("/");
        if (id && currentModel && id !== currentModel)
          out.push({ role: "event", event: "model_change", content: [text(id)], t });
        if (id) currentModel = id;
        break;
      }
      case "thinking_level_change":
        if (typeof r.thinkingLevel === "string")
          out.push({
            role: "event",
            event: "mode_change",
            content: [text(`thinking level: ${r.thinkingLevel}`)],
            t,
          });
        break;
      case "session_info":
        title = str(r.name) ?? title;
        break;
      default:
        // custom, custom_message (extension context), label, context_edit, usage: not messages.
        break;
    }
  }
  return { messages: out, extraUsage, title };
}

async function parse(ref: SessionRef): Promise<ParseResult> {
  const w = new Warnings();
  const recs = parseJsonl(await readSessionText(ref.path), w, "session");
  const header = recs.find((r) => r.type === "session") ?? null;
  if (!header) w.add("missing-header", "pi session header not found");
  const conv = convertPi(recs, w);
  const trace = finalizeTrace({
    agent: "pi",
    // Pi records the session format version, not the CLI version.
    agentVersion: null,
    messages: conv.messages,
    title: conv.title,
    extraUsage: conv.extraUsage,
  });
  const projectRoot = str(header?.cwd) ?? ref.projectPath;
  return {
    trace,
    warnings: w.list(),
    sessionKey: `pi:${ref.sessionId}`,
    projectRoot,
    extraRoots: otherRoots(
      recs.map((r) => str(r.cwd)),
      projectRoot,
    ),
  };
}

async function* discover(env: DiscoverEnv): AsyncIterable<SessionRef> {
  const root = join(piDir(env), "sessions");
  for (const dir of await readDirSafe(root)) {
    if (!dir.isDirectory()) continue;
    for (const ent of await readDirSafe(join(root, dir.name))) {
      if (!ent.isFile() || !ent.name.endsWith(".jsonl")) continue;
      const path = join(root, dir.name, ent.name);
      const st = await statSafe(path);
      if (!st || st.size === 0) continue;
      let header: Rec | null = null;
      try {
        const head = (await readHead(path, 16 * 1024)).toString("utf8");
        const line = head.split("\n")[0] ?? "";
        const v: unknown = JSON.parse(line);
        header = isRecord(v) && v.type === "session" ? v : null;
      } catch {
        header = null;
      }
      const fromName = /_([^_]+)\.jsonl$/.exec(ent.name)?.[1] ?? basename(ent.name, ".jsonl");
      yield {
        agent: "pi",
        sessionId: str(header?.id) ?? fromName,
        path,
        projectPath: str(header?.cwd),
        mtimeMs: st.mtimeMs,
        sizeBytes: st.size,
      };
    }
  }
}

async function summarize(ref: SessionRef): Promise<SessionSummary> {
  const w = new Warnings();
  // Capped like parse (§R21): above TRACES_MAX_SESSION_MB this throws SessionTooLargeError.
  const recs = parseJsonl((await readSessionTextSafe(ref.path)) ?? "", w, "session");
  const header = recs.find((r) => r.type === "session");
  let title: string | null = null;
  let model: string | null = null;
  let count = 0;
  let total: number | null = null;
  let last: number | null = null;
  for (const r of recs) {
    last = toMs(r.timestamp) ?? last;
    if (r.type === "session_info") title = str(r.name) ?? title;
    if (r.type !== "message" || !isRecord(r.message)) continue;
    const m = r.message;
    if (m.role === "user") {
      const t = userParts(m.content).find((p): p is TextPart => p.type === "text");
      count++;
      if (t && !title) title = firstPromptLine(t.text);
    } else if (m.role === "assistant") {
      count++;
      model = str(m.model) ?? model;
      const tt = totalTokens(piUsage(m.usage));
      if (tt !== null) total = (total ?? 0) + tt;
    }
  }
  const started = toMs(header?.timestamp);
  return {
    ref,
    title: title ?? "Untitled session",
    startedAt: started !== null ? new Date(started).toISOString() : null,
    updatedAt: last !== null ? new Date(last).toISOString() : new Date(ref.mtimeMs).toISOString(),
    messageCount: count,
    model,
    totalTokens: total,
  };
}

export const piAdapter: AdapterImpl = {
  agent: "pi",
  roots: (env) => [join(piDir(env), "sessions")],
  discover,
  summarize,
  parse,
};
