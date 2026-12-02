import { basename, dirname, join } from "node:path";
import {
  type AssistantMessage,
  collectModels,
  type EventMessage,
  type ImagePart,
  type Message,
  type Subagent,
  sumUsage,
  type TextPart,
  type Usage,
} from "@traces-host/format";
import type { DiscoverEnv, ParseResult, SessionRef, SessionSummary } from "../types.js";
import {
  absTime,
  finalizeTrace,
  image,
  makeUsage,
  mimeFromDataUrl,
  text,
  totalTokens,
} from "../util/build.js";
import { isRecord, num, parseJsonl, statSafe, str, toMs, walkFiles } from "../util/fs.js";
import { type KindTable, toolArguments, toolKind } from "../util/tools.js";
import { Warnings } from "../util/warnings.js";
import { readFirstLine, readMaybeZstd } from "../util/zstd.js";
import { type AdapterImpl, addExtra, firstPromptLine, otherRoots } from "./common.js";

/** Codex tool name (bare or `namespace.name`) → normalized kind. */
export const CODEX_TOOL_KINDS: KindTable = {
  exec: "shell",
  exec_command: "shell",
  write_stdin: "shell",
  shell: "shell",
  local_shell: "shell",
  "container.exec": "shell",
  unified_exec: "shell",
  read_file: "read",
  view_image: "read",
  list_dir: "search",
  grep_files: "search",
  apply_patch: "edit",
  web_search: "web",
  "web.run": "web",
  update_plan: "todo",
  spawn_agent: "subagent",
  request_user_input: "ask_user",
  request_user_input_async: "ask_user",
};

const KNOWN_TOP = new Set([
  "session_meta",
  "turn_context",
  "response_item",
  "event_msg",
  "compacted",
  "token_usage_record",
  "world_state",
  "retained_context",
  "inter_agent_communication_metadata",
  "realtime_item",
]);
const IGNORED_ITEMS = new Set(["additional_tools", "ghost_snapshot", "image_generation_call"]);
const OUTPUT_ITEMS = new Set([
  "function_call_output",
  "custom_tool_call_output",
  "tool_search_output",
  "local_shell_call_output",
]);
/** XML-wrapped user messages that are user-authored and therefore kept. */
const KEEP_TAGS = new Set(["user_shell_command", "send_user_message_question_reply"]);
/** Delegation wrappers whose `<input>` carries the user's (voice or forwarded) request. */
const UNWRAP_INPUT_TAGS = new Set(["realtime_delegation", "codex_delegation"]);

const ROLLOUT_RE =
  /^rollout-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2})-([0-9a-f-]{36})(?:_([0-9a-f-]{36}))?\.jsonl(?:\.zst)?$/i;

type Rec = Record<string, unknown>;

function codexHome(env: DiscoverEnv): string {
  return env.env.CODEX_HOME || join(env.home, ".codex");
}

/** One rollout file. A thread may span several files ("segments") that chain via history_base. */
export interface RolloutFile {
  path: string;
  ts: string;
  threadId: string;
  /** Id other segments use to reference this file in `history_base.thread_id`. */
  segmentId: string;
}

export function parseRolloutName(path: string): RolloutFile | null {
  const m = ROLLOUT_RE.exec(basename(path));
  if (!m) return null;
  return {
    path,
    ts: m[1]!,
    threadId: m[2]!.toLowerCase(),
    segmentId: (m[3] ?? m[2]!).toLowerCase(),
  };
}

async function listRollouts(home: string): Promise<RolloutFile[]> {
  const out: RolloutFile[] = [];
  for (const sub of ["sessions", "archived_sessions"]) {
    for (const p of await walkFiles(
      join(home, sub),
      (n) => n.startsWith("rollout-") && (n.endsWith(".jsonl") || n.endsWith(".jsonl.zst")),
      5,
    )) {
      const f = parseRolloutName(p);
      if (f) out.push(f);
    }
  }
  return out;
}

/** Orders a thread's files: by timestamp, the unsuffixed (first) file before segments. */
function sortSegments(files: RolloutFile[]): RolloutFile[] {
  return [...files].sort(
    (a, b) =>
      a.ts.localeCompare(b.ts) ||
      (a.segmentId === a.threadId ? -1 : 1) - (b.segmentId === b.threadId ? -1 : 1),
  );
}

function groupThreads(files: RolloutFile[]): Map<string, RolloutFile[]> {
  const threads = new Map<string, RolloutFile[]>();
  for (const f of files) {
    const list = threads.get(f.threadId) ?? [];
    list.push(f);
    threads.set(f.threadId, list);
  }
  for (const [k, v] of threads) threads.set(k, sortSegments(v));
  return threads;
}

interface MetaInfo {
  cwd: string | null;
  parentThreadId: string | null;
}

function metaInfo(line: string | null): MetaInfo {
  let p: unknown = null;
  try {
    const r: unknown = line ? JSON.parse(line) : null;
    p = isRecord(r) && r.type === "session_meta" ? r.payload : null;
  } catch {
    p = null;
  }
  if (!isRecord(p)) return { cwd: null, parentThreadId: null };
  const src = isRecord(p.source) ? p.source : null;
  const sub = src && isRecord(src.subagent) ? src.subagent : null;
  const spawn = sub && isRecord(sub.thread_spawn) ? sub.thread_spawn : null;
  const parent = sub
    ? (str(p.parent_thread_id) ?? (spawn ? str(spawn.parent_thread_id) : null))
    : null;
  return { cwd: str(p.cwd), parentThreadId: parent?.toLowerCase() ?? null };
}

/** Child thread tree serialized into SessionRef.extra so parse needn't rescan headers. */
export interface CodexChild {
  threadId: string;
  children: CodexChild[];
}

interface ThreadIndex {
  threads: Map<string, RolloutFile[]>;
  bySegment: Map<string, string>;
  meta: Map<string, MetaInfo>;
}

async function buildIndex(home: string, readMeta: boolean): Promise<ThreadIndex> {
  const files = await listRollouts(home);
  const threads = groupThreads(files);
  const bySegment = new Map<string, string>();
  for (const f of files) bySegment.set(f.segmentId, f.path);
  const meta = new Map<string, MetaInfo>();
  if (readMeta) {
    await Promise.all(
      [...threads].map(async ([id, list]) => {
        let line: string | null = null;
        try {
          line = await readFirstLine(list[0]!.path);
        } catch {
          line = null;
        }
        meta.set(id, metaInfo(line));
      }),
    );
  }
  return { threads, bySegment, meta };
}

function childTree(index: ThreadIndex, parent: string, depth = 0): CodexChild[] {
  if (depth > 8) return [];
  const out: CodexChild[] = [];
  for (const [id, m] of index.meta) {
    if (m.parentThreadId === parent && id !== parent)
      out.push({ threadId: id, children: childTree(index, id, depth + 1) });
  }
  return out.sort((a, b) =>
    (index.threads.get(a.threadId)?.[0]?.ts ?? "").localeCompare(
      index.threads.get(b.threadId)?.[0]?.ts ?? "",
    ),
  );
}

async function* discover(env: DiscoverEnv): AsyncIterable<SessionRef> {
  const home = codexHome(env);
  const index = await buildIndex(home, true);
  for (const [threadId, files] of index.threads) {
    const m = index.meta.get(threadId);
    // Subagent rollouts are nested into their parent unless the parent is missing.
    if (m?.parentThreadId && index.threads.has(m.parentThreadId)) continue;
    let mtimeMs = 0;
    let sizeBytes = 0;
    for (const f of files) {
      const st = await statSafe(f.path);
      if (!st) continue;
      mtimeMs = Math.max(mtimeMs, st.mtimeMs);
      sizeBytes += st.size;
    }
    if (!sizeBytes) continue;
    yield {
      agent: "codex",
      sessionId: threadId,
      path: files.at(-1)!.path,
      projectPath: m?.cwd ?? null,
      mtimeMs,
      sizeBytes,
      extra: { codexHome: home, children: childTree(index, threadId) },
    };
  }
}

/** Finds CODEX_HOME from a rollout path (`<home>/{sessions,archived_sessions}/...`). */
function homeFromPath(path: string): string {
  let dir = dirname(path);
  for (let i = 0; i < 6; i++) {
    const b = basename(dir);
    if (b === "sessions" || b === "archived_sessions") return dirname(dir);
    dir = dirname(dir);
  }
  return dirname(path);
}

async function readRecords(path: string, w: Warnings): Promise<Rec[]> {
  const { text: raw, complete, truncated } = await readMaybeZstd(path);
  if (truncated)
    w.add(
      "partial-file",
      "codex rollout is larger than the session size limit (TRACES_MAX_SESSION_MB); only its beginning was read",
    );
  else if (!complete) w.add("partial-file", "codex rollout is truncated (still being written?)");
  return parseJsonl(raw, w, "rollout");
}

/**
 * Loads a segment's records, prepending the referenced base history
 * (`history_base`: records of the base file with ordinal < end_ordinal_exclusive).
 */
async function loadSegment(
  path: string,
  index: ThreadIndex,
  w: Warnings,
  depth = 0,
): Promise<{ own: Rec[]; all: Rec[] }> {
  const own = await readRecords(path, w);
  const metaRec = own.find((r) => r.type === "session_meta");
  const meta = metaRec && isRecord(metaRec.payload) ? metaRec.payload : null;
  const hb = meta && isRecord(meta.history_base) ? meta.history_base : null;
  if (!hb || depth > 8) return { own, all: own };
  const baseId = str(hb.thread_id)?.toLowerCase();
  const end = num(hb.end_ordinal_exclusive);
  const basePath = baseId ? index.bySegment.get(baseId) : undefined;
  if (!basePath || basePath === path) {
    w.add("missing-history-base", "codex base rollout for history_base not found");
    return { own, all: own };
  }
  const base = await loadSegment(basePath, index, w, depth + 1);
  const kept = base.all.filter(
    (r) => end === null || typeof r.ordinal !== "number" || r.ordinal < end,
  );
  return { own, all: [...kept, ...own] };
}

function qualifiedName(p: Rec): string {
  const name = str(p.name) ?? "unknown";
  const ns = str(p.namespace);
  if (!ns) return name;
  return ns.startsWith("mcp__") ? `${ns}__${name}` : `${ns}.${name}`;
}

function codexKind(name: string): ReturnType<typeof toolKind> {
  const full = toolKind(name, CODEX_TOOL_KINDS);
  if (full !== "other") return full;
  const bare = name.includes(".") ? name.slice(name.lastIndexOf(".") + 1) : name;
  return toolKind(bare, CODEX_TOOL_KINDS);
}

/** Normalizes Codex token usage: input_tokens includes cached tokens, so subtract them. */
export function codexUsage(u: unknown): Usage | null {
  if (!isRecord(u)) return null;
  const input = num(u.input_tokens);
  const cached = num(u.cached_input_tokens);
  return makeUsage({
    input: input === null ? null : Math.max(0, input - (cached ?? 0)),
    output: num(u.output_tokens),
    cacheRead: cached,
    cacheWrite: num(u.cache_write_input_tokens),
    reasoning: num(u.reasoning_output_tokens),
  });
}

/** Classifies a Codex user text part; returns null for harness-injected context. */
export function classifyCodexUserText(raw: string): string | null {
  const s = raw.trim();
  if (!s) return null;
  if (/^# AGENTS\.md instructions/i.test(s)) return null;
  if (/^<\/?image\b[^>]*>$/i.test(s)) return null;
  const m = /^<([A-Za-z_][\w-]*)(?:\s[^>]*)?>/.exec(s);
  if (m) {
    if (KEEP_TAGS.has(m[1]!)) return raw;
    if (UNWRAP_INPUT_TAGS.has(m[1]!))
      return /<input>([\s\S]*?)<\/input>/.exec(s)?.[1]?.trim() || null;
    // XML-wrapped context injected by the harness (environment, instructions, skills, ...).
    if (s.endsWith(`</${m[1]}>`)) return null;
  }
  return raw;
}

function outputContent(output: unknown): (TextPart | ImagePart)[] {
  if (typeof output === "string") return [text(output)];
  if (Array.isArray(output)) {
    const parts: (TextPart | ImagePart)[] = [];
    for (const o of output) {
      if (!isRecord(o)) continue;
      if (typeof o.text === "string") parts.push(text(o.text));
      else if (o.type === "input_image") parts.push(image(mimeFromDataUrl(o.image_url)));
    }
    return parts;
  }
  if (output === undefined || output === null) return [];
  return [text(JSON.stringify(output))];
}

interface SpawnCall {
  callId: string;
  taskName: string | null;
}

interface Converted {
  messages: Message[];
  extraUsage: Usage | null;
  meta: Rec | null;
  spawns: SpawnCall[];
  /** Every `cwd` in session_meta and turn_context records. */
  cwds: string[];
}

/** Converts rollout records (response_item based) into canonical messages. */
export function convertCodex(
  recs: Rec[],
  ownMeta: Rec | null,
  isSubagent: boolean,
  w: Warnings,
): Converted {
  const out: Message[] = [];
  const calls = new Map<string, string>();
  const spawns: SpawnCall[] = [];
  const useUsageRecords = recs.some((r) => r.type === "token_usage_record");
  let extraUsage: Usage | null = null;
  let pending: AssistantMessage | null = null;
  let lastAssistant: AssistantMessage | null = null;
  let lastCompaction: EventMessage | null = null;
  let model: string | null = null;
  let prevTotal: number | null = null;
  let prevTotalUsage: Rec | null = null;
  let syntheticIds = 0;

  const flush = () => {
    pending = null;
  };
  const assistant = (t: number | null): AssistantMessage => {
    if (!pending) {
      pending = { role: "assistant", model, usage: null, content: [], t };
      out.push(pending);
      lastAssistant = pending;
      lastCompaction = null;
    }
    return pending;
  };
  const push = (m: Message) => {
    flush();
    out.push(m);
    if (m.role !== "event") lastCompaction = null;
  };
  const attachUsage = (u: Usage | null) => {
    if (!u) return;
    const target: AssistantMessage | null =
      pending ?? (lastAssistant && !lastAssistant.usage ? lastAssistant : null);
    if (target) target.usage = addExtra(target.usage, u);
    else extraUsage = addExtra(extraUsage, u);
    flush();
  };
  const compaction = (summary: string, t: number | null) => {
    const part = lastCompaction?.content[0];
    if (part?.type === "compaction") {
      if (!part.text && summary) part.text = summary;
      return;
    }
    const ev: EventMessage = {
      role: "event",
      event: "compaction",
      content: [{ type: "compaction", text: summary }],
      t,
    };
    push(ev);
    lastCompaction = ev;
  };

  let sawMeta = false;
  const cwds = new Set<string>();
  for (const r of recs) {
    const type = str(r.type);
    const p = isRecord(r.payload) ? r.payload : {};
    if (type === "session_meta" || type === "turn_context") {
      const cwd = str(p.cwd);
      if (cwd) cwds.add(cwd);
    }
    const md = isRecord(r.metadata) ? r.metadata : {};
    const t = absTime(toMs(r.timestamp));
    if (!type || !KNOWN_TOP.has(type)) {
      w.add("unknown-record", `codex type '${type ?? "(none)"}'`);
      continue;
    }
    switch (type) {
      case "session_meta":
        sawMeta = true;
        break;
      case "turn_context": {
        const next = str(p.model);
        if (next && model && next !== model)
          push({ role: "event", event: "model_change", content: [text(next)], t });
        if (next) model = next;
        break;
      }
      case "token_usage_record":
        attachUsage(codexUsage(p.usage));
        break;
      case "compacted":
        compaction(str(p.message) ?? "", t);
        break;
      case "event_msg": {
        if (p.type === "turn_aborted") {
          const last = out.at(-1);
          if (!(last?.role === "event" && last.event === "interrupted"))
            push({ role: "event", event: "interrupted", content: [text("Turn aborted")], t });
        } else if (p.type === "token_count" && !useUsageRecords && isRecord(p.info)) {
          const total = isRecord(p.info.total_token_usage) ? p.info.total_token_usage : null;
          const totalTokensNow = total ? num(total.total_tokens) : null;
          // token_count is often emitted twice per response; skip unchanged totals.
          if (totalTokensNow !== null && totalTokensNow === prevTotal) break;
          if (isRecord(p.info.last_token_usage)) attachUsage(codexUsage(p.info.last_token_usage));
          else if (total) {
            const diff: Rec = {};
            for (const k of [
              "input_tokens",
              "cached_input_tokens",
              "output_tokens",
              "reasoning_output_tokens",
            ]) {
              const a = num(total[k]);
              if (a !== null) diff[k] = a - (num(prevTotalUsage?.[k]) ?? 0);
            }
            attachUsage(codexUsage(diff));
          }
          prevTotal = totalTokensNow;
          prevTotalUsage = total;
        }
        break;
      }
      case "response_item": {
        const it = str(p.type) ?? "";
        if (IGNORED_ITEMS.has(it)) break;
        if (it === "message") {
          const role = str(p.role);
          const content = Array.isArray(p.content) ? p.content.filter(isRecord) : [];
          if (role === "assistant") {
            const txt = content
              .filter((c) => typeof c.text === "string")
              .map((c) => c.text as string)
              .join("\n");
            if (md.compaction_output === true) {
              compaction(txt, t);
              break;
            }
            const am = assistant(t);
            for (const c of content) {
              if (typeof c.text === "string" && c.text.trim()) am.content.push(text(c.text));
              else if (c.type === "input_image" || c.type === "output_image")
                am.content.push(image(mimeFromDataUrl(c.image_url)));
            }
          } else if (role === "user") {
            const parts: (TextPart | ImagePart)[] = [];
            for (const c of content) {
              if (c.type === "input_image") parts.push(image(mimeFromDataUrl(c.image_url)));
              else if (typeof c.text === "string") {
                const kept = classifyCodexUserText(c.text);
                if (kept !== null) parts.push(text(kept));
              }
            }
            if (parts.length) push({ role: "user", content: parts, t });
          }
          // developer/system messages are harness instructions: dropped.
        } else if (it === "agent_message") {
          const txt = (Array.isArray(p.content) ? p.content.filter(isRecord) : [])
            .filter((c) => typeof c.text === "string")
            .map((c) => c.text as string)
            .join("\n");
          if (!txt.trim()) break;
          // Inter-agent messages: the task prompt for a subagent, informational at top level.
          push(
            isSubagent
              ? { role: "user", content: [text(txt)], t }
              : { role: "event", event: "info", content: [text(txt)], t },
          );
        } else if (it === "reasoning") {
          if (md.compaction_output === true) break;
          const summary = (Array.isArray(p.summary) ? p.summary.filter(isRecord) : [])
            .map((s) => str(s.text) ?? "")
            .filter((s) => s.trim())
            .join("\n\n");
          // Only the summary is exported; encrypted_content and raw content are dropped.
          if (summary)
            assistant(t).content.push({ type: "reasoning", form: "summary", text: summary });
        } else if (
          it === "function_call" ||
          it === "custom_tool_call" ||
          it === "tool_search_call" ||
          it === "local_shell_call" ||
          it === "web_search_call"
        ) {
          const callId = str(p.call_id) ?? str(p.id) ?? `call_${++syntheticIds}`;
          let name: string;
          let args: Record<string, unknown>;
          if (it === "function_call") {
            name = qualifiedName(p);
            args = toolArguments(p.arguments);
          } else if (it === "custom_tool_call") {
            name = qualifiedName(p);
            args = {
              input: typeof p.input === "string" ? p.input : JSON.stringify(p.input ?? null),
            };
          } else if (it === "tool_search_call") {
            name = "tool_search";
            args = toolArguments(p.arguments);
          } else if (it === "local_shell_call") {
            name = "local_shell";
            args = toolArguments(p.action);
          } else {
            name = "web_search";
            args = toolArguments(p.action);
          }
          calls.set(callId, name);
          if (name.endsWith("spawn_agent")) spawns.push({ callId, taskName: str(args.task_name) });
          assistant(t).content.push({
            type: "tool_call",
            id: callId,
            name,
            kind: codexKind(name),
            arguments: args,
          });
        } else if (OUTPUT_ITEMS.has(it)) {
          const callId = str(p.call_id) ?? "";
          const name = calls.get(callId);
          if (!name) w.add("orphan-tool-output", "codex output without matching call");
          const content =
            it === "tool_search_output"
              ? [
                  text(
                    JSON.stringify(
                      (Array.isArray(p.tools) ? p.tools.filter(isRecord) : []).map((x) =>
                        str(x.name),
                      ),
                    ),
                  ),
                ]
              : outputContent(p.output);
          push({
            role: "tool",
            tool_call_id: callId,
            name: name ?? "unknown",
            is_error: false,
            content,
            t,
          });
        } else if (it === "compaction" || it === "compaction_summary") {
          compaction("", t);
        } else {
          w.add("unknown-record", `codex response_item '${it}'`);
        }
        break;
      }
      default:
        // world_state, retained_context, realtime_item, inter-agent metadata: internal.
        break;
    }
  }
  if (!sawMeta) w.add("missing-meta", "codex rollout has no session_meta");
  const messages = out.filter((m) => {
    if (m.role === "assistant" && m.content.length === 0) {
      extraUsage = addExtra(extraUsage, m.usage);
      return false;
    }
    return true;
  });
  return { messages, extraUsage, meta: ownMeta, spawns, cwds: [...cwds] };
}

interface LoadedThread {
  conv: Converted;
  meta: Rec | null;
}

async function loadThread(
  threadId: string,
  index: ThreadIndex,
  isSubagent: boolean,
  w: Warnings,
): Promise<LoadedThread | null> {
  const files = index.threads.get(threadId);
  if (!files?.length) return null;
  // The newest segment carries the active history (earlier tails were rolled back).
  const { own, all } = await loadSegment(files.at(-1)!.path, index, w);
  const metaRec = own.find((r) => r.type === "session_meta");
  const meta = metaRec && isRecord(metaRec.payload) ? metaRec.payload : null;
  return { conv: convertCodex(all, meta, isSubagent, w), meta };
}

function spawnInfo(meta: Rec | null): { agentType: string | null; taskName: string | null } {
  const src = meta && isRecord(meta.source) ? meta.source : null;
  const sub = src && isRecord(src.subagent) ? src.subagent : null;
  const spawn = sub && isRecord(sub.thread_spawn) ? sub.thread_spawn : null;
  const agentPath = str(meta?.agent_path) ?? (spawn ? str(spawn.agent_path) : null);
  return {
    agentType: (spawn ? str(spawn.agent_role) : null) ?? (sub ? str(sub.other) : null),
    taskName: agentPath ? (agentPath.split("/").filter(Boolean).at(-1) ?? null) : null,
  };
}

async function loadSubagents(
  children: CodexChild[],
  spawns: SpawnCall[],
  index: ThreadIndex,
  w: Warnings,
  cwds: string[] = [],
): Promise<Subagent[]> {
  const out: Subagent[] = [];
  const used = new Set<string>();
  for (const child of children) {
    const loaded = await loadThread(child.threadId, index, true, w);
    if (!loaded) continue;
    cwds.push(...loaded.conv.cwds);
    const { agentType, taskName } = spawnInfo(loaded.meta);
    // Link to the spawn_agent call by task name; fall back to spawn order.
    let call = spawns.find(
      (s) => !used.has(s.callId) && taskName !== null && s.taskName === taskName,
    );
    const isSpawned =
      loaded.meta &&
      isRecord(loaded.meta.source) &&
      isRecord(loaded.meta.source.subagent) &&
      isRecord(loaded.meta.source.subagent.thread_spawn);
    if (!call && isSpawned) call = spawns.find((s) => !used.has(s.callId));
    if (call) used.add(call.callId);
    const nested = await loadSubagents(child.children, loaded.conv.spawns, index, w, cwds);
    const messages = loaded.conv.messages;
    out.push({
      id: child.threadId,
      parent_tool_call_id: call?.callId ?? null,
      agent_type: agentType,
      models: collectModels(messages, nested),
      usage: addExtra(sumUsage(messages, nested), loaded.conv.extraUsage),
      messages,
      subagents: nested,
    });
  }
  return out;
}

function isChildTree(v: unknown): v is CodexChild[] {
  return (
    Array.isArray(v) &&
    v.every((c) => isRecord(c) && typeof c.threadId === "string" && isChildTree(c.children))
  );
}

async function parse(ref: SessionRef): Promise<ParseResult> {
  const w = new Warnings();
  const home =
    typeof ref.extra?.codexHome === "string" ? ref.extra.codexHome : homeFromPath(ref.path);
  const knownChildren = isChildTree(ref.extra?.children) ? ref.extra.children : null;
  const index = await buildIndex(home, knownChildren === null);
  const threadId = ref.sessionId.toLowerCase();
  if (!index.threads.has(threadId)) {
    // Ref outside a standard CODEX_HOME layout: treat the file as a standalone thread.
    const f = parseRolloutName(ref.path) ?? {
      path: ref.path,
      ts: "",
      threadId,
      segmentId: threadId,
    };
    index.threads.set(threadId, [f]);
    index.bySegment.set(f.segmentId, f.path);
  }
  const loaded = await loadThread(threadId, index, false, w);
  if (!loaded) throw new Error(`codex: no rollout found for ${ref.sessionId}`);
  const children = knownChildren ?? childTree(index, threadId);
  const subCwds: string[] = [];
  const subagents = await loadSubagents(children, loaded.conv.spawns, index, w, subCwds);
  const meta = loaded.meta;
  const trace = finalizeTrace({
    agent: "codex",
    agentVersion: str(meta?.cli_version),
    messages: loaded.conv.messages,
    subagents,
    extraUsage: loaded.conv.extraUsage,
  });
  const projectRoot = str(meta?.cwd) ?? ref.projectPath;
  return {
    trace,
    warnings: w.list(),
    sessionKey: `codex:${ref.sessionId}`,
    projectRoot,
    extraRoots: otherRoots([...loaded.conv.cwds, ...subCwds], projectRoot),
  };
}

async function summarize(ref: SessionRef): Promise<SessionSummary> {
  const { text: raw } = await readMaybeZstd(ref.path);
  let title: string | null = null;
  let model: string | null = null;
  let first: number | null = null;
  let last: number | null = null;
  let count = 0;
  let recordTotal: number | null = null;
  let lastCount: Usage | null = null;
  for (const line of raw.split("\n")) {
    if (!line) continue;
    let r: unknown;
    try {
      r = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(r)) continue;
    const p = isRecord(r.payload) ? r.payload : {};
    const ts = toMs(r.timestamp);
    if (ts !== null) {
      first ??= ts;
      last = ts;
    }
    if (r.type === "turn_context") model = str(p.model) ?? model;
    else if (r.type === "token_usage_record") {
      const tt = totalTokens(codexUsage(p.usage));
      if (tt !== null) recordTotal = (recordTotal ?? 0) + tt;
    } else if (r.type === "event_msg" && p.type === "token_count" && isRecord(p.info)) {
      lastCount = codexUsage(p.info.total_token_usage) ?? lastCount;
    } else if (r.type === "response_item" && p.type === "message") {
      if (p.role === "assistant") count++;
      else if (p.role === "user") {
        const texts = (Array.isArray(p.content) ? p.content.filter(isRecord) : [])
          .map((c) => (typeof c.text === "string" ? classifyCodexUserText(c.text) : null))
          .filter((x): x is string => !!x);
        if (texts.length) {
          count++;
          title ??= firstPromptLine(texts.join("\n"));
        }
      }
    }
  }
  return {
    ref,
    title: title ?? "Untitled session",
    startedAt: first !== null ? new Date(first).toISOString() : null,
    updatedAt: last !== null ? new Date(last).toISOString() : new Date(ref.mtimeMs).toISOString(),
    messageCount: count,
    model,
    totalTokens: recordTotal ?? totalTokens(lastCount),
  };
}

export const codexAdapter: AdapterImpl = {
  agent: "codex",
  roots: (env) => [join(codexHome(env), "sessions"), join(codexHome(env), "archived_sessions")],
  discover,
  summarize,
  parse,
};
