import { basename, dirname, join } from "node:path";
import {
  type AssistantMessage,
  collectModels,
  type ImagePart,
  type Message,
  type Subagent,
  sumUsage,
  type TextPart,
  type ToolMessage,
  type Usage,
} from "@traces-host/format";
import type { DiscoverEnv, ParseResult, SessionRef, SessionSummary } from "../types.js";
import { absTime, finalizeTrace, image, makeUsage, text, totalTokens } from "../util/build.js";
import {
  isRecord,
  num,
  parseJsonl,
  parseJsonSafe,
  readCappedTextOrNull,
  readDirSafe,
  readHead,
  readSessionText,
  statSafe,
  str,
  toMs,
} from "../util/fs.js";
import { type KindTable, toolArguments, toolKind } from "../util/tools.js";
import { Warnings } from "../util/warnings.js";
import { type AdapterImpl, addExtra, firstPromptLine, otherRoots } from "./common.js";

/** Gemini CLI tool name → normalized kind. */
export const GEMINI_TOOL_KINDS: KindTable = {
  run_shell_command: "shell",
  read_file: "read",
  read_many_files: "read",
  write_file: "write",
  replace: "edit",
  edit: "edit",
  smart_edit: "edit",
  search_file_content: "search",
  grep_search: "search",
  glob: "search",
  list_directory: "search",
  google_web_search: "web",
  web_fetch: "web",
  write_todos: "todo",
  ask_user: "ask_user",
  delegate_to_agent: "subagent",
  codebase_investigator: "subagent",
};

type Rec = Record<string, unknown>;

function roots(env: DiscoverEnv): string[] {
  const home = env.env.GEMINI_CLI_HOME || env.home;
  // ~/.cache/.gemini is the sandbox (container) home used by `gemini --sandbox`.
  return [join(home, ".gemini"), join(env.home, ".cache", ".gemini")];
}

export interface GeminiConversation {
  metadata: Rec;
  messages: Rec[];
}

/**
 * Replays a Gemini CLI JSONL session (mirrors chatRecordingService):
 * message records upsert by id (replacing in place), `$set` merges metadata (a `messages`
 * array resets history), `$patch` updates content/tool results, removes and reorders ids,
 * and `$rewindTo` drops the named message and everything after it.
 */
export function replayGemini(recs: Rec[], w: Warnings): GeminiConversation {
  let metadata: Rec = {};
  let map = new Map<string, Rec>();
  const setAll = (msgs: unknown) => {
    map = new Map();
    for (const m of Array.isArray(msgs) ? msgs : [])
      if (isRecord(m) && typeof m.id === "string") map.set(m.id, m);
  };
  const applyPatch = (patch: Rec) => {
    const existing = typeof patch.id === "string" ? map.get(patch.id) : undefined;
    if (!existing) return;
    if (patch.content !== undefined) existing.content = patch.content;
    if (Array.isArray(patch.toolCalls) && Array.isArray(existing.toolCalls)) {
      for (const tp of patch.toolCalls) {
        if (!isRecord(tp)) continue;
        const tc = existing.toolCalls.find((x: unknown) => isRecord(x) && x.id === tp.id);
        if (isRecord(tc) && "result" in tp) tc.result = tp.result;
      }
    }
  };
  for (const r of recs) {
    if (typeof r.$rewindTo === "string") {
      const ids = [...map.keys()];
      const idx = ids.indexOf(r.$rewindTo);
      if (idx === -1) map.clear();
      else for (const id of ids.slice(idx)) map.delete(id);
    } else if (isRecord(r.$patch)) {
      const p = r.$patch;
      applyPatch(p);
      for (const u of Array.isArray(p.updates) ? p.updates : []) if (isRecord(u)) applyPatch(u);
      for (const id of Array.isArray(p.removeIds) ? p.removeIds : [])
        if (typeof id === "string") map.delete(id);
      if (Array.isArray(p.orderIds)) {
        // Listed ids move to the end in the given order; others keep their relative order.
        const listed = p.orderIds.filter(
          (id): id is string => typeof id === "string" && map.has(id),
        );
        const listedSet = new Set(listed);
        const next = new Map<string, Rec>();
        for (const [id, m] of map) if (!listedSet.has(id)) next.set(id, m);
        for (const id of listed) next.set(id, map.get(id)!);
        map = next;
      }
    } else if (typeof r.id === "string") {
      map.set(r.id, r);
    } else if (isRecord(r.$set)) {
      if (Array.isArray(r.$set.messages)) setAll(r.$set.messages);
      const { messages: _m, ...rest } = r.$set;
      metadata = { ...metadata, ...rest };
    } else if (typeof r.sessionId === "string" && typeof r.projectHash === "string") {
      const { messages, ...rest } = r;
      metadata = { ...metadata, ...rest };
      if (Array.isArray(messages)) setAll(messages);
    } else {
      w.add("unknown-record", "gemini-cli record shape not recognized");
    }
  }
  return { metadata, messages: [...map.values()] };
}

/** Loads a session file: JSONL (replayed) or legacy single JSON ConversationRecord. */
export async function loadGeminiFile(path: string, w: Warnings): Promise<GeminiConversation> {
  const raw = await readSessionText(path);
  if (path.endsWith(".json")) {
    const v = parseJsonSafe(raw);
    if (!isRecord(v)) {
      w.add("malformed-line", "gemini-cli legacy JSON session is invalid");
      return { metadata: {}, messages: [] };
    }
    const { messages, ...metadata } = v;
    return { metadata, messages: Array.isArray(messages) ? messages.filter(isRecord) : [] };
  }
  return replayGemini(parseJsonl(raw, w, "session"), w);
}

function partsOf(content: unknown, w: Warnings): (TextPart | ImagePart)[] {
  if (typeof content === "string") return content.trim() ? [text(content)] : [];
  const list = Array.isArray(content) ? content : isRecord(content) ? [content] : [];
  const out: (TextPart | ImagePart)[] = [];
  for (const p of list) {
    if (typeof p === "string") {
      if (p.trim()) out.push(text(p));
    } else if (isRecord(p)) {
      if (typeof p.text === "string") {
        if (p.thought === true) continue;
        if (p.text.trim()) out.push(text(p.text));
      } else if (isRecord(p.inlineData) || isRecord(p.fileData)) {
        const d = (isRecord(p.inlineData) ? p.inlineData : p.fileData) as Rec;
        const mime = str(d.mimeType);
        out.push(
          mime?.startsWith("image/")
            ? image(mime)
            : text(`[attached file${mime ? `: ${mime}` : ""}]`),
        );
      } else if (!isRecord(p.functionCall) && !isRecord(p.functionResponse)) {
        w.add("unknown-content", "gemini-cli content part");
      }
    }
  }
  return out;
}

/** Extracts tool output text from a Gemini `functionResponse` result. */
function resultParts(result: unknown, display: unknown): (TextPart | ImagePart)[] {
  const list = Array.isArray(result)
    ? result
    : result !== null && result !== undefined
      ? [result]
      : [];
  const out: (TextPart | ImagePart)[] = [];
  for (const p of list) {
    if (typeof p === "string") out.push(text(p));
    else if (isRecord(p) && isRecord(p.functionResponse)) {
      const resp = p.functionResponse.response;
      if (isRecord(resp) && typeof resp.output === "string") out.push(text(resp.output));
      else if (isRecord(resp) && typeof resp.error === "string") out.push(text(resp.error));
      else if (resp !== undefined) out.push(text(JSON.stringify(resp)));
    } else if (isRecord(p) && typeof p.text === "string") out.push(text(p.text));
    else if (isRecord(p) && isRecord(p.inlineData)) out.push(image(str(p.inlineData.mimeType)));
  }
  if (!out.length && typeof display === "string") out.push(text(display));
  return out;
}

/**
 * Gemini usage: promptTokenCount (`input`) includes cached content tokens, so cached is
 * subtracted; tool-use prompt tokens are added to input; thoughts are billed as output
 * but reported separately, so they are added to output and kept as reasoning.
 */
export function geminiUsage(t: unknown): Usage | null {
  if (!isRecord(t)) return null;
  const input = num(t.input);
  const cached = num(t.cached);
  const output = num(t.output);
  const thoughts = num(t.thoughts);
  const tool = num(t.tool);
  return makeUsage({
    input: input === null ? null : Math.max(0, input - (cached ?? 0)) + (tool ?? 0),
    output: output === null && thoughts === null ? null : (output ?? 0) + (thoughts ?? 0),
    cacheRead: cached,
    cacheWrite: null,
    reasoning: thoughts,
  });
}

interface GeminiConverted {
  messages: Message[];
  agentCalls: { callId: string; agentId: string | null; name: string }[];
}

export function convertGemini(conv: GeminiConversation, w: Warnings): GeminiConverted {
  const out: Message[] = [];
  const agentCalls: GeminiConverted["agentCalls"] = [];
  for (const m of conv.messages) {
    const t = absTime(toMs(m.timestamp));
    switch (m.type) {
      case "user": {
        // displayContent is what the user typed; content may include expanded @file contents.
        const parts = partsOf(m.displayContent ?? m.content, w);
        if (parts.length) out.push({ role: "user", content: parts, t });
        break;
      }
      case "gemini": {
        const am: AssistantMessage = {
          role: "assistant",
          model: str(m.model),
          usage: geminiUsage(m.tokens),
          content: [],
          t,
        };
        for (const th of Array.isArray(m.thoughts) ? m.thoughts.filter(isRecord) : []) {
          const v = [str(th.subject), str(th.description)].filter((x) => x?.trim()).join("\n");
          if (v.trim()) am.content.push({ type: "reasoning", form: "summary", text: v });
        }
        for (const p of partsOf(m.content, w)) am.content.push(p);
        const tools: ToolMessage[] = [];
        for (const tc of Array.isArray(m.toolCalls) ? m.toolCalls.filter(isRecord) : []) {
          const id = str(tc.id) ?? "";
          const name = str(tc.name) ?? "unknown";
          am.content.push({
            type: "tool_call",
            id,
            name,
            kind: toolKind(name, GEMINI_TOOL_KINDS),
            arguments: toolArguments(tc.args),
          });
          if (typeof tc.agentId === "string" || toolKind(name, GEMINI_TOOL_KINDS) === "subagent")
            agentCalls.push({ callId: id, agentId: str(tc.agentId), name });
          if (tc.result !== undefined || typeof tc.resultDisplay === "string") {
            tools.push({
              role: "tool",
              tool_call_id: id,
              name,
              is_error: tc.status === "error" || tc.status === "cancelled",
              content: resultParts(tc.result, tc.resultDisplay),
              t: absTime(toMs(tc.timestamp)) ?? t,
            });
          }
        }
        if (am.content.length) out.push(am, ...tools);
        break;
      }
      case "info":
      case "warning":
      case "error": {
        const v =
          typeof m.content === "string"
            ? m.content
            : partsOf(m.content, w)
                .map((p) => (p.type === "text" ? p.text : ""))
                .join("\n");
        if (v.trim())
          out.push({
            role: "event",
            event: m.type === "error" ? "error" : "info",
            content: [text(v)],
            t,
          });
        break;
      }
      default:
        w.add("unknown-record", `gemini-cli message type '${String(m.type)}'`);
    }
  }
  return { messages: out, agentCalls };
}

const SESSION_FILE_RE = /^session-.*\.jsonl?$/;

async function headSessionId(
  path: string,
): Promise<{ sessionId: string | null; kind: string | null }> {
  try {
    const head = (await readHead(path, 8 * 1024)).toString("utf8");
    return {
      sessionId: /"sessionId"\s*:\s*"([^"]+)"/.exec(head)?.[1] ?? null,
      kind: /"kind"\s*:\s*"([^"]+)"/.exec(head)?.[1] ?? null,
    };
  } catch {
    return { sessionId: null, kind: null };
  }
}

async function* discover(env: DiscoverEnv): AsyncIterable<SessionRef> {
  const best = new Map<string, SessionRef>();
  for (const root of roots(env)) {
    const tmp = join(root, "tmp");
    for (const proj of await readDirSafe(tmp)) {
      if (!proj.isDirectory()) continue;
      const projDir = join(tmp, proj.name);
      const chats = join(projDir, "chats");
      // Capped (§R21): an oversized or unreadable file just leaves the project root unknown.
      const projectRoot =
        (await readCappedTextOrNull(join(projDir, ".project_root")))?.trim() || null;
      for (const ent of await readDirSafe(chats)) {
        if (!ent.isFile() || !SESSION_FILE_RE.test(ent.name)) continue;
        const path = join(chats, ent.name);
        const st = await statSafe(path);
        if (!st || st.size === 0) continue;
        const head = await headSessionId(path);
        if (head.kind === "subagent") continue;
        const sessionId = head.sessionId ?? basename(ent.name).replace(/\.jsonl?$/, "");
        const ref: SessionRef = {
          agent: "gemini-cli",
          sessionId,
          path,
          projectPath: projectRoot,
          mtimeMs: st.mtimeMs,
          sizeBytes: st.size,
        };
        const prev = best.get(sessionId);
        // Prefer the JSONL file over a legacy JSON copy of the same session.
        if (
          !prev ||
          (prev.path.endsWith(".json") && path.endsWith(".jsonl")) ||
          (prev.path.endsWith(".jsonl") === path.endsWith(".jsonl") && st.mtimeMs > prev.mtimeMs)
        )
          best.set(sessionId, ref);
      }
    }
  }
  yield* best.values();
}

async function loadSubagents(
  chatsDir: string,
  sessionId: string,
  calls: GeminiConverted["agentCalls"],
  w: Warnings,
  depth = 0,
): Promise<Subagent[]> {
  if (depth > 6) return [];
  const dir = join(chatsDir, sessionId.replace(/[^a-zA-Z0-9_-]/g, "_"));
  const out: Subagent[] = [];
  const used = new Set<string>();
  const files = (await readDirSafe(dir))
    .filter((e) => e.isFile() && /\.jsonl?$/.test(e.name))
    .map((e) => join(dir, e.name))
    .sort();
  for (const f of files) {
    const conv = await loadGeminiFile(f, w);
    const childId = str(conv.metadata.sessionId) ?? basename(f).replace(/\.jsonl?$/, "");
    const converted = convertGemini(conv, w);
    if (!converted.messages.length) continue;
    const call = calls.find((c) => c.agentId === childId && !used.has(c.callId));
    if (call) used.add(call.callId);
    const nested = await loadSubagents(dir, childId, converted.agentCalls, w, depth + 1);
    out.push({
      id: childId,
      parent_tool_call_id: call?.callId ?? null,
      agent_type: call?.name ?? null,
      models: collectModels(converted.messages, nested),
      usage: addExtra(sumUsage(converted.messages, nested), null),
      messages: converted.messages,
      subagents: nested,
    });
  }
  return out;
}

async function parse(ref: SessionRef): Promise<ParseResult> {
  const w = new Warnings();
  const conv = await loadGeminiFile(ref.path, w);
  const converted = convertGemini(conv, w);
  const sessionId = str(conv.metadata.sessionId) ?? ref.sessionId;
  const subagents = await loadSubagents(dirname(ref.path), sessionId, converted.agentCalls, w);
  const trace = finalizeTrace({
    agent: "gemini-cli",
    agentVersion: null,
    messages: converted.messages,
    subagents,
    startedAtMs: toMs(conv.metadata.startTime),
  });
  const dirs = Array.isArray(conv.metadata.directories)
    ? conv.metadata.directories.filter((d): d is string => typeof d === "string")
    : [];
  const projectRoot = ref.projectPath ?? dirs[0] ?? null;
  return {
    trace,
    warnings: w.list(),
    sessionKey: `gemini-cli:${ref.sessionId}`,
    projectRoot,
    // Directories added to the workspace (`/directory add`, `--include-directories`) are the
    // user's too (docs/plans/PRODUCTION_READINESS_PLAN.md §R21).
    extraRoots: otherRoots(dirs, projectRoot),
  };
}

async function summarize(ref: SessionRef): Promise<SessionSummary> {
  const w = new Warnings();
  const conv = await loadGeminiFile(ref.path, w);
  let title: string | null = null;
  let model: string | null = null;
  let total: number | null = null;
  let count = 0;
  for (const m of conv.messages) {
    if (m.type === "user") {
      count++;
      const p = partsOf(m.displayContent ?? m.content, w).find(
        (x): x is TextPart => x.type === "text",
      );
      if (p && !title) title = firstPromptLine(p.text);
    } else if (m.type === "gemini") {
      count++;
      model = str(m.model) ?? model;
      const tt = totalTokens(geminiUsage(m.tokens));
      if (tt !== null) total = (total ?? 0) + tt;
    }
  }
  const started = toMs(conv.metadata.startTime);
  const updated = toMs(conv.metadata.lastUpdated);
  return {
    ref,
    title: title ?? "Untitled session",
    startedAt: started !== null ? new Date(started).toISOString() : null,
    updatedAt:
      updated !== null ? new Date(updated).toISOString() : new Date(ref.mtimeMs).toISOString(),
    messageCount: count,
    model,
    totalTokens: total,
  };
}

export const geminiCliAdapter: AdapterImpl = {
  agent: "gemini-cli",
  roots: (env) => roots(env).map((r) => join(r, "tmp")),
  discover,
  summarize,
  parse,
};
