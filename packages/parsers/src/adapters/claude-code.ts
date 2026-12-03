import { basename, dirname, join, resolve, sep } from "node:path";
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
import { absTime, finalizeTrace, image, makeUsage, text, totalTokens } from "../util/build.js";
import {
  isRecord,
  num,
  parseJsonl,
  parseJsonSafe,
  readDirSafe,
  readHead,
  readSessionText,
  readSessionTextSafe,
  SessionTooLargeError,
  statSafe,
  str,
  toMs,
} from "../util/fs.js";
import { type KindTable, toolArguments, toolKind } from "../util/tools.js";
import { Warnings } from "../util/warnings.js";
import { type AdapterImpl, addExtra, firstPromptLine, otherRoots } from "./common.js";

/** Claude Code tool name → normalized kind. */
export const CLAUDE_TOOL_KINDS: KindTable = {
  Bash: "shell",
  BashOutput: "shell",
  KillShell: "shell",
  KillBash: "shell",
  PowerShell: "shell",
  Read: "read",
  NotebookRead: "read",
  Write: "write",
  Edit: "edit",
  MultiEdit: "edit",
  NotebookEdit: "edit",
  Grep: "search",
  Glob: "search",
  LS: "search",
  ToolSearch: "search",
  WebFetch: "web",
  WebSearch: "web",
  web_search: "web",
  web_fetch: "web",
  Task: "subagent",
  Agent: "subagent",
  TodoWrite: "todo",
  TodoRead: "todo",
  TaskCreate: "todo",
  TaskUpdate: "todo",
  TaskList: "todo",
  TaskGet: "todo",
  AskUserQuestion: "ask_user",
};

/** Record types that are known and intentionally ignored (internal/UI state). */
const IGNORED_TYPES = new Set([
  "api-request",
  "api-request-blob",
  "api-request-shape",
  "data-flow-records",
  "file-history-snapshot",
  "file-history-delta",
  "atis-latch",
  "session-owner",
  "ai-title",
  "custom-title",
  "agent-name",
  "last-prompt",
  "cost-state",
  "mode",
  "permission-mode",
  "pr-link",
  "queue-operation",
  "tools-used",
  "derived-from",
  "summary",
  "progress",
  "tag",
  "data-flow-incomplete",
  "fork-context-ref",
]);
const CONVERSATION_TYPES = new Set(["user", "assistant", "system", "attachment"]);

/** Harness-injected wrappers in user text that are dropped. */
const DROP_TAGS = [
  "local-command-stdout",
  "local-command-stderr",
  "local-command-caveat",
  "system-reminder",
  "bash-stdout",
  "bash-stderr",
  "user-prompt-submit-hook",
  "command-message",
  "command-stdout",
];

type Rec = Record<string, unknown>;

function configDir(env: DiscoverEnv): string {
  return env.env.CLAUDE_CONFIG_DIR || join(env.home, ".claude");
}

function parentOf(r: Rec): string | null {
  return str(r.parentUuid) ?? str(r.logicalParentUuid);
}

/**
 * Selects the active branch: start at the last `last-prompt.leafUuid` (extended down to
 * its newest descendant leaf if more records were appended), else the newest leaf; then
 * walk parent links to the root. Compaction boundaries link back via logicalParentUuid.
 */
export function activeChain(recs: Rec[]): Rec[] {
  const byId = new Map<string, Rec>();
  const order: string[] = [];
  const hasChild = new Set<string>();
  let lastPrompt: string | null = null;
  for (const r of recs) {
    if (r.type === "last-prompt") lastPrompt = str(r.leafUuid) ?? lastPrompt;
    const id = str(r.uuid);
    if (!id || !CONVERSATION_TYPES.has(String(r.type))) continue;
    byId.set(id, r);
    order.push(id);
  }
  for (const id of order) {
    const p = parentOf(byId.get(id)!);
    if (p) hasChild.add(p);
  }
  const isDescendant = (leaf: string, ancestor: string): boolean => {
    const seen = new Set<string>();
    for (
      let cur: string | null = leaf;
      cur && !seen.has(cur);
      cur = parentOf(byId.get(cur) ?? {})
    ) {
      if (cur === ancestor) return true;
      seen.add(cur);
    }
    return false;
  };
  const leaves = order.filter((id) => !hasChild.has(id));
  let leaf: string | null = null;
  if (lastPrompt && byId.has(lastPrompt)) {
    if (!hasChild.has(lastPrompt)) leaf = lastPrompt;
    else
      for (let i = leaves.length - 1; i >= 0 && !leaf; i--)
        if (isDescendant(leaves[i]!, lastPrompt)) leaf = leaves[i]!;
  }
  leaf ??= leaves.at(-1) ?? null;
  const chain: Rec[] = [];
  const seen = new Set<string>();
  for (let cur = leaf; cur && !seen.has(cur); ) {
    const r = byId.get(cur);
    if (!r) break;
    seen.add(cur);
    chain.push(r);
    cur = parentOf(r);
  }
  chain.reverse();
  return spliceSiblingToolResults(chain, recs, seen);
}

function toolResultIds(r: Rec): string[] {
  const msg = isRecord(r.message) ? r.message : null;
  if (r.type !== "user" || !msg || !Array.isArray(msg.content)) return [];
  return msg.content
    .filter(isRecord)
    .filter((b) => b.type === "tool_result")
    .map((b) => str(b.tool_use_id) ?? "");
}

/**
 * Results of parallel tool calls are sometimes written as sibling branches off the active
 * path. Re-attach off-path tool_result records for on-path tool calls that have no result,
 * right after their on-path parent.
 */
function spliceSiblingToolResults(chain: Rec[], recs: Rec[], onChain: Set<string>): Rec[] {
  const calls = new Set<string>();
  const results = new Set<string>();
  for (const r of chain) {
    const msg = isRecord(r.message) ? r.message : null;
    if (r.type === "assistant" && msg && Array.isArray(msg.content)) {
      for (const b of msg.content)
        if (isRecord(b) && b.type === "tool_use" && typeof b.id === "string") calls.add(b.id);
    }
    for (const id of toolResultIds(r)) results.add(id);
  }
  // Parents precede children in file order, so one pass also catches result chains.
  const attached = new Set(onChain);
  const extras = new Map<string, Rec[]>();
  for (const r of recs) {
    const id = str(r.uuid);
    const parent = str(r.parentUuid);
    if (!id || attached.has(id) || !parent || !attached.has(parent)) continue;
    const ids = toolResultIds(r);
    if (!ids.length || !ids.every((x) => calls.has(x) && !results.has(x))) continue;
    for (const x of ids) results.add(x);
    attached.add(id);
    const list = extras.get(parent) ?? [];
    list.push(r);
    extras.set(parent, list);
  }
  if (!extras.size) return chain;
  const out: Rec[] = [];
  const emit = (r: Rec) => {
    out.push(r);
    for (const child of extras.get(str(r.uuid) ?? "") ?? []) emit(child);
  };
  for (const r of chain) emit(r);
  return out;
}

function claudeUsage(u: unknown): Usage | null {
  if (!isRecord(u)) return null;
  const details = isRecord(u.output_tokens_details) ? u.output_tokens_details : {};
  return makeUsage({
    input: num(u.input_tokens),
    output: num(u.output_tokens),
    cacheRead: num(u.cache_read_input_tokens),
    cacheWrite: num(u.cache_creation_input_tokens),
    reasoning: num(details.thinking_tokens),
  });
}

type Classified =
  | { kind: "user"; text: string }
  | { kind: "event"; event: EventMessage["event"]; text: string }
  | null;

/** Classifies a user text block: real prompt, harness event, or dropped wrapper. */
export function classifyClaudeUserText(raw: string): Classified {
  const t = raw.trim();
  if (!t) return null;
  if (/^\[Request interrupted by user/.test(t))
    return { kind: "event", event: "interrupted", text: "Request interrupted by user" };
  if (t.includes("<command-name>")) {
    const name = /<command-name>([\s\S]*?)<\/command-name>/.exec(t)?.[1]?.trim() ?? "";
    const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(t)?.[1]?.trim() ?? "";
    const cmd = [name, args].filter(Boolean).join(" ");
    return cmd ? { kind: "user", text: cmd } : null;
  }
  if (t.startsWith("<task-notification>")) return { kind: "event", event: "info", text: t };
  const bash = /^<bash-input>([\s\S]*?)<\/bash-input>/.exec(t);
  if (bash) return { kind: "user", text: `! ${bash[1]!.trim()}` };
  for (const tag of DROP_TAGS)
    if (t.startsWith(`<${tag}>`) || t.startsWith(`<${tag} `)) return null;
  return { kind: "user", text: raw };
}

interface ConvContext {
  warnings: Warnings;
  /** `<sessionId>/tool-results` directory; large outputs referenced from it are inlined. */
  toolResultsDir: string | null;
  label: string;
}

interface Conversation {
  messages: Message[];
  extraUsage: Usage | null;
  cwd: string | null;
  /** Every `cwd` in the transcript, active branch or not. */
  cwds: string[];
  version: string | null;
  customTitle: string | null;
}

const PERSISTED_RE = /Full output saved to:\s*(\S+)/;

async function inlinePersisted(textValue: string, ctx: ConvContext): Promise<string> {
  if (!ctx.toolResultsDir || !textValue.includes("<persisted-output>")) return textValue;
  const m = PERSISTED_RE.exec(textValue);
  if (!m) return textValue;
  const target = resolve(m[1]!);
  // Only follow references into this session's own tool-results directory.
  if (!target.startsWith(resolve(ctx.toolResultsDir) + sep)) return textValue;
  // Capped like the session itself (docs/plans/PRODUCTION_READINESS_PLAN.md §R21); an output
  // above the limit keeps the preview the transcript already holds.
  let full: string | null;
  try {
    full = await readSessionTextSafe(target);
  } catch (err) {
    if (!(err instanceof SessionTooLargeError)) throw err;
    ctx.warnings.add(
      "tool-result-file-too-large",
      "persisted tool output file is above the session size limit; kept its preview",
    );
    return textValue;
  }
  if (full === null) {
    ctx.warnings.add("missing-tool-result-file", "persisted tool output file not found");
    return textValue;
  }
  return full;
}

async function toolResultContent(
  content: unknown,
  ctx: ConvContext,
): Promise<(TextPart | ImagePart)[]> {
  if (typeof content === "string") return [text(await inlinePersisted(content, ctx))];
  const out: (TextPart | ImagePart)[] = [];
  if (!Array.isArray(content)) return out;
  for (const b of content) {
    if (!isRecord(b)) continue;
    if (b.type === "text" && typeof b.text === "string")
      out.push(text(await inlinePersisted(b.text, ctx)));
    else if (b.type === "image")
      out.push(image(isRecord(b.source) ? str(b.source.media_type) : null));
    else if (b.type === "tool_reference")
      out.push(text(`tool_reference: ${str(b.tool_name) ?? ""}`));
    else out.push(text(JSON.stringify(b)));
  }
  return out;
}

function sameBlock(a: AssistantMessage["content"][number], type: string, value: string): boolean {
  return (
    (a.type === "text" && type === "text" && a.text === value) ||
    (a.type === "reasoning" && type === "reasoning" && a.text === value)
  );
}

/** Converts the active chain of a Claude Code transcript into canonical messages. */
export async function buildConversation(recs: Rec[], ctx: ConvContext): Promise<Conversation> {
  const w = ctx.warnings;
  let customTitle: string | null = null;
  for (const r of recs) {
    const type = str(r.type);
    if (type === "custom-title") customTitle = str(r.customTitle) ?? customTitle;
    if (!type) w.add("unknown-record", `${ctx.label}: record without type`);
    else if (!IGNORED_TYPES.has(type) && !CONVERSATION_TYPES.has(type))
      w.add("unknown-record", `claude-code type '${type}'`);
  }
  const chain = activeChain(recs);
  const out: Message[] = [];
  const assistants = new Map<
    string,
    { msg: AssistantMessage; outTokens: number; usage: Usage | null }
  >();
  const toolNames = new Map<string, string>();
  let pendingCompaction: EventMessage | null = null;
  let cwd: string | null = null;
  let version: string | null = null;

  const pushUser = (parts: (TextPart | ImagePart)[], t: number | null) => {
    if (parts.length) out.push({ role: "user", content: parts, t });
  };

  for (const r of chain) {
    cwd ??= str(r.cwd);
    version = str(r.version) ?? version;
    const t = absTime(toMs(r.timestamp));
    const msg = isRecord(r.message) ? r.message : null;

    if (r.type === "assistant" && msg) {
      const model = str(msg.model);
      if (model === "<synthetic>") continue;
      const id = str(msg.id) ?? str(r.uuid) ?? "";
      let entry = assistants.get(id);
      if (!entry) {
        const am: AssistantMessage = { role: "assistant", model, usage: null, content: [], t };
        out.push(am);
        entry = { msg: am, outTokens: -1, usage: null };
        assistants.set(id, entry);
      }
      const content =
        typeof msg.content === "string"
          ? [{ type: "text", text: msg.content }]
          : Array.isArray(msg.content)
            ? msg.content
            : [];
      for (const b of content) {
        if (!isRecord(b)) continue;
        const parts = entry.msg.content;
        switch (b.type) {
          case "text": {
            const v = str(b.text) ?? "";
            if (v.trim() && !parts.some((p) => sameBlock(p, "text", v))) parts.push(text(v));
            break;
          }
          case "thinking": {
            // Claude Code stores summarized thinking; signature-only/empty blocks are dropped.
            const v = str(b.thinking) ?? "";
            if (v.trim() && !parts.some((p) => sameBlock(p, "reasoning", v)))
              parts.push({ type: "reasoning", form: "summary", text: v });
            break;
          }
          case "redacted_thinking":
            break;
          case "tool_use":
          case "server_tool_use": {
            const tid = str(b.id) ?? "";
            const name = str(b.name) ?? "unknown";
            if (parts.some((p) => p.type === "tool_call" && p.id === tid)) break;
            toolNames.set(tid, name);
            parts.push({
              type: "tool_call",
              id: tid,
              name,
              kind: toolKind(name, CLAUDE_TOOL_KINDS),
              arguments: toolArguments(b.input),
            });
            break;
          }
          case "image":
            parts.push(image(isRecord(b.source) ? str(b.source.media_type) : null));
            break;
          default:
            if (typeof b.type === "string" && b.type.endsWith("_tool_result")) {
              const tid = str(b.tool_use_id) ?? "";
              out.push({
                role: "tool",
                tool_call_id: tid,
                name: toolNames.get(tid) ?? "unknown",
                is_error: false,
                content: [
                  text(
                    typeof b.content === "string" ? b.content : JSON.stringify(b.content ?? null),
                  ),
                ],
                t,
              });
            } else {
              w.add("unknown-content", `claude-code assistant block '${String(b.type)}'`);
            }
        }
      }
      // Usage repeats on every streamed line of a message: count it once (final snapshot).
      const u = claudeUsage(msg.usage);
      const outTokens = u?.output_tokens ?? 0;
      if (u && outTokens >= entry.outTokens) {
        entry.outTokens = outTokens;
        entry.msg.usage = u;
      }
      continue;
    }

    if (r.type === "user" && msg) {
      if (r.isMeta === true || r.isVirtual === true) continue;
      if (r.isCompactSummary === true) {
        const summary =
          typeof msg.content === "string"
            ? msg.content
            : Array.isArray(msg.content)
              ? msg.content
                  .filter(isRecord)
                  .map((b) => str(b.text) ?? "")
                  .join("\n")
              : "";
        const part = pendingCompaction?.content[0];
        if (pendingCompaction && part?.type === "compaction" && !part.text) part.text = summary;
        else
          out.push({
            role: "event",
            event: "compaction",
            content: [{ type: "compaction", text: summary }],
            t,
          });
        pendingCompaction = null;
        continue;
      }
      const originKind = isRecord(r.origin) ? str(r.origin.kind) : null;
      const blocks =
        typeof msg.content === "string"
          ? [{ type: "text", text: msg.content }]
          : Array.isArray(msg.content)
            ? msg.content
            : [];
      let parts: (TextPart | ImagePart)[] = [];
      for (const b of blocks) {
        if (!isRecord(b)) continue;
        if (b.type === "tool_result") {
          pushUser(parts, t);
          parts = [];
          const tid = str(b.tool_use_id) ?? "";
          out.push({
            role: "tool",
            tool_call_id: tid,
            name: toolNames.get(tid) ?? "unknown",
            is_error: b.is_error === true,
            content: await toolResultContent(b.content, ctx),
            t,
          });
        } else if (b.type === "text") {
          const v = str(b.text) ?? "";
          if (originKind && originKind !== "human") {
            if (v.trim()) out.push({ role: "event", event: "info", content: [text(v)], t });
            continue;
          }
          const c = classifyClaudeUserText(v);
          if (c?.kind === "user") parts.push(text(c.text));
          else if (c?.kind === "event")
            out.push({ role: "event", event: c.event, content: [text(c.text)], t });
        } else if (b.type === "image") {
          parts.push(image(isRecord(b.source) ? str(b.source.media_type) : null));
        } else if (b.type === "document") {
          parts.push(
            text(
              `[attached document${isRecord(b.source) && str(b.source.media_type) ? `: ${str(b.source.media_type)}` : ""}]`,
            ),
          );
        } else {
          w.add("unknown-content", `claude-code user block '${String(b.type)}'`);
        }
      }
      pushUser(parts, t);
      continue;
    }

    if (r.type === "system") {
      if (r.subtype === "compact_boundary") {
        pendingCompaction = {
          role: "event",
          event: "compaction",
          content: [{ type: "compaction", text: "" }],
          t,
        };
        out.push(pendingCompaction);
      } else if (r.subtype === "model_refusal_no_fallback") {
        out.push({
          role: "event",
          event: "error",
          content: [text(str(r.content) ?? "Model refused the request")],
          t,
        });
      }
      // Other system subtypes (hook summaries, timings, retries, local commands) are UI-only.
      continue;
    }

    if (r.type === "attachment" && isRecord(r.attachment)) {
      // Only a queued prompt typed by the user is user-authored; other attachments are harness context.
      const a = r.attachment;
      const origin = isRecord(a.origin) ? str(a.origin.kind) : null;
      if (
        a.type === "queued_command" &&
        a.commandMode === "prompt" &&
        (!origin || origin === "human")
      ) {
        if (typeof a.prompt === "string" && a.prompt.trim()) pushUser([text(a.prompt)], t);
        else if (Array.isArray(a.prompt)) {
          const ps: (TextPart | ImagePart)[] = [];
          for (const b of a.prompt) {
            if (isRecord(b) && b.type === "text" && typeof b.text === "string")
              ps.push(text(b.text));
            else if (isRecord(b) && b.type === "image")
              ps.push(image(isRecord(b.source) ? str(b.source.media_type) : null));
          }
          pushUser(ps, t);
        }
      }
    }
  }

  // Drop assistant messages left empty (e.g. signature-only thinking); keep their usage.
  let extraUsage: Usage | null = null;
  const messages = out.filter((m) => {
    if (m.role === "assistant" && m.content.length === 0) {
      extraUsage = addExtra(extraUsage, m.usage);
      return false;
    }
    return true;
  });
  const cwds = [...new Set(recs.map((r) => str(r.cwd)).filter((c): c is string => c !== null))];
  return { messages, extraUsage, cwd, cwds, version, customTitle };
}

interface SubagentFile {
  agentId: string;
  path: string;
  meta: Record<string, unknown>;
}

/**
 * A subagent's `agent-<id>.meta.json`, capped like the session (docs/plans/
 * PRODUCTION_READINESS_PLAN.md §R21): above the limit it is skipped with a warning, since the
 * transcript parses without it.
 */
async function readSubagentMeta(path: string, w: Warnings): Promise<Record<string, unknown>> {
  let text: string | null;
  try {
    text = await readSessionTextSafe(path);
  } catch (err) {
    if (!(err instanceof SessionTooLargeError)) throw err;
    w.add(
      "subagent-meta-too-large",
      "subagent metadata file is above the session size limit; skipped",
    );
    return {};
  }
  const meta = parseJsonSafe(text);
  return isRecord(meta) ? meta : {};
}

async function listSubagents(sessionDir: string, w: Warnings): Promise<SubagentFile[]> {
  const dir = join(sessionDir, "subagents");
  const out: SubagentFile[] = [];
  for (const ent of await readDirSafe(dir)) {
    const m = /^agent-(.+)\.jsonl$/.exec(ent.name);
    if (!m || !ent.isFile()) continue;
    const meta = await readSubagentMeta(join(dir, `agent-${m[1]}.meta.json`), w);
    out.push({ agentId: m[1]!, path: join(dir, ent.name), meta });
  }
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

function toolCallIds(messages: Message[]): Set<string> {
  const ids = new Set<string>();
  for (const m of messages)
    if (m.role === "assistant")
      for (const p of m.content) if (p.type === "tool_call") ids.add(p.id);
  return ids;
}

/** Parses subagent transcripts and nests them under the tool call that spawned them. */
async function parseSubagents(
  sessionDir: string,
  topMessages: Message[],
  w: Warnings,
  cwds: string[] = [],
): Promise<Subagent[]> {
  const files = await listSubagents(sessionDir, w);
  if (!files.length) return [];
  const toolResultsDir = join(sessionDir, "tool-results");
  const subs: { sub: Subagent; callIds: Set<string> }[] = [];
  for (const f of files) {
    // Capped like the session itself (§R21): too large a subagent fails the parse clearly.
    const raw = await readSessionTextSafe(f.path);
    if (raw === null) continue;
    const recs = parseJsonl(raw, w, "subagent");
    const conv = await buildConversation(recs, { warnings: w, toolResultsDir, label: "subagent" });
    cwds.push(...conv.cwds);
    if (!conv.messages.length) continue;
    const models = collectModels(conv.messages, []);
    const metaModel = str(f.meta.model);
    const usage = addExtra(sumUsage(conv.messages), conv.extraUsage);
    subs.push({
      sub: {
        id: f.agentId,
        parent_tool_call_id: str(f.meta.toolUseId),
        agent_type: str(f.meta.agentType),
        models: models.length ? models : metaModel ? [metaModel] : [],
        usage,
        messages: conv.messages,
        subagents: [],
      },
      callIds: toolCallIds(conv.messages),
    });
  }
  // Nest by parent tool call: top-level conversation first, then other subagents.
  const topIds = toolCallIds(topMessages);
  const roots: Subagent[] = [];
  for (const s of subs) {
    const parent = s.sub.parent_tool_call_id;
    if (!parent || topIds.has(parent)) {
      roots.push(s.sub);
      continue;
    }
    const owner = subs.find((o) => o !== s && o.callIds.has(parent));
    if (owner) owner.sub.subagents.push(s.sub);
    // Otherwise the spawning call is on an abandoned branch: drop the subagent.
  }
  return roots;
}

export async function parseClaudeSession(ref: SessionRef): Promise<ParseResult> {
  const w = new Warnings();
  const raw = await readSessionText(ref.path);
  const recs = parseJsonl(raw, w, "session");
  const sessionDir =
    typeof ref.extra?.sessionDir === "string"
      ? ref.extra.sessionDir
      : join(dirname(ref.path), ref.sessionId);
  const conv = await buildConversation(recs, {
    warnings: w,
    toolResultsDir: join(sessionDir, "tool-results"),
    label: "session",
  });
  const subCwds: string[] = [];
  const subagents = await parseSubagents(sessionDir, conv.messages, w, subCwds);
  const trace = finalizeTrace({
    agent: "claude-code",
    agentVersion: conv.version,
    messages: conv.messages,
    subagents,
    title: conv.customTitle,
    extraUsage: conv.extraUsage,
  });
  const projectRoot = conv.cwd ?? ref.projectPath;
  return {
    trace,
    warnings: w.list(),
    sessionKey: `claude-code:${ref.sessionId}`,
    projectRoot,
    extraRoots: otherRoots([...conv.cwds, ...subCwds], projectRoot),
  };
}

/** Cheap: reads the head of the file for the first `cwd`. */
async function headCwd(path: string): Promise<string | null> {
  try {
    const head = (await readHead(path, 64 * 1024)).toString("utf8");
    const m = /"cwd"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(head);
    return m ? (JSON.parse(`"${m[1]}"`) as string) : null;
  } catch {
    return null;
  }
}

async function* discover(env: DiscoverEnv): AsyncIterable<SessionRef> {
  const root = join(configDir(env), "projects");
  for (const proj of await readDirSafe(root)) {
    if (!proj.isDirectory()) continue;
    const projDir = join(root, proj.name);
    for (const ent of await readDirSafe(projDir)) {
      // Legacy top-level `agent-*.jsonl` files are sidechains, not sessions.
      if (!ent.isFile() || !ent.name.endsWith(".jsonl") || ent.name.startsWith("agent-")) continue;
      const path = join(projDir, ent.name);
      const st = await statSafe(path);
      if (!st || st.size === 0) continue;
      const sessionId = basename(ent.name, ".jsonl");
      yield {
        agent: "claude-code",
        sessionId,
        path,
        projectPath: await headCwd(path),
        mtimeMs: st.mtimeMs,
        sizeBytes: st.size,
        extra: { sessionDir: join(projDir, sessionId) },
      };
    }
  }
}

async function summarize(ref: SessionRef): Promise<SessionSummary> {
  // Capped like parse (§R21): a session above TRACES_MAX_SESSION_MB throws SessionTooLargeError,
  // which `traces list` shows on that row instead of reading the whole file.
  const raw = (await readSessionTextSafe(ref.path)) ?? "";
  let title: string | null = null;
  let customTitle: string | null = null;
  let first: number | null = null;
  let last: number | null = null;
  let userCount = 0;
  const usageById = new Map<string, Usage>();
  const models = new Map<string, number>();
  for (const line of raw.split("\n")) {
    // Skip internal request blobs without parsing them.
    if (!line || line.startsWith('{"type":"api-request') || line.startsWith('{"type":"data-flow'))
      continue;
    let r: unknown;
    try {
      r = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(r) || r.isSidechain === true) continue;
    if (r.type === "custom-title") customTitle = str(r.customTitle) ?? customTitle;
    if (r.type !== "user" && r.type !== "assistant") continue;
    const ts = toMs(r.timestamp);
    if (ts !== null) {
      first ??= ts;
      last = ts;
    }
    const msg = isRecord(r.message) ? r.message : null;
    if (!msg) continue;
    if (r.type === "user" && r.isMeta !== true && r.isCompactSummary !== true) {
      const c = msg.content;
      const textValue =
        typeof c === "string"
          ? c
          : Array.isArray(c)
            ? c
                .filter(isRecord)
                .filter((b) => b.type === "text")
                .map((b) => str(b.text) ?? "")
                .join("\n")
            : "";
      const cl = textValue ? classifyClaudeUserText(textValue) : null;
      if (cl?.kind === "user") {
        userCount++;
        title ??= firstPromptLine(cl.text);
      }
    } else if (r.type === "assistant") {
      const model = str(msg.model);
      if (model === "<synthetic>") continue;
      if (model) models.set(model, (models.get(model) ?? 0) + 1);
      const u = claudeUsage(msg.usage);
      const id = str(msg.id) ?? str(r.uuid) ?? "";
      const prev = usageById.get(id);
      if (u && (!prev || (u.output_tokens ?? 0) >= (prev.output_tokens ?? 0))) usageById.set(id, u);
    }
  }
  let total: number | null = null;
  for (const u of usageById.values()) {
    const t = totalTokens(u);
    if (t !== null) total = (total ?? 0) + t;
  }
  const model = [...models.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  return {
    ref,
    title: customTitle ?? title ?? "Untitled session",
    startedAt: first !== null ? new Date(first).toISOString() : null,
    updatedAt: last !== null ? new Date(last).toISOString() : new Date(ref.mtimeMs).toISOString(),
    messageCount: userCount + usageById.size,
    model,
    totalTokens: total,
  };
}

export const claudeCodeAdapter: AdapterImpl = {
  agent: "claude-code",
  roots: (env) => [join(configDir(env), "projects")],
  discover,
  summarize,
  parse: parseClaudeSession,
};
