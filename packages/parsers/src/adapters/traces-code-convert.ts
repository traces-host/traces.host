/**
 * Traces Code (OpenCode V2) sessions → traces.host/v1, unredacted. The input is the shape of V2's
 * `SessionTransfer.Data` (encoded JSON), which the traces-code adapter assembles from the agent's
 * database.
 *
 * Mirrors the OpenCode adapter (./opencode.ts) on V2's message union
 * (packages/schema/src/session-message.ts upstream):
 * - `user` → user text (+ omitted images / `[attached file: …]`); `shell` (a `!command` the user
 *   ran) → user text `! <command>`, like the Claude Code adapter's bash mode.
 * - `assistant` is one LLM step: text, raw reasoning and tool calls in order, then one tool
 *   message per settled tool (`completed` / `error`); `streaming` / `running` tools keep only
 *   the call. Usage per message (V2 `input` excludes cache, `output` excludes reasoning).
 * - `compaction` → compaction event (its own usage is added to the session total);
 *   `idle` / assistant `error` → interrupted or error events; agent/model switches → events.
 * - `synthetic`, `system` and `skill` are harness content (background results, system updates,
 *   skill bodies) and are dropped, like vendor prompts in the other adapters.
 * - Child sessions nest under `subagents[]`, linked to the parent's `subagent` tool call through
 *   its `state.metadata.sessionID` (or `state.input.sessionID` for follow-ups).
 * - A staged revert (`info.revert.messageID`) hides that message and everything after it.
 */
import {
  collectModels,
  type ImagePart,
  type Message,
  type Subagent,
  sumUsage,
  type TextPart,
  type ToolMessage,
  type Trace,
  type Usage,
} from "@traces-host/format";
import { finalizeTrace, image, makeUsage, text } from "../util/build.js";
import { isRecord, num, str } from "../util/fs.js";
import { type KindTable, toolArguments, toolKind } from "../util/tools.js";
import { addExtra } from "./common.js";

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec => (isRecord(v) ? v : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** One session as V2 exports it: its `Session.Info` and its settled messages, oldest first. */
export interface SessionTransferJson {
  info: Rec;
  messages: Rec[];
}

/** A root session with its subagent sessions. */
export interface SessionBundle {
  root: SessionTransferJson;
  /** Every descendant session (subagents) at any depth; each `info.parentID` names its parent. */
  descendants: SessionTransferJson[];
  /** Traces Code version that recorded the session. */
  agentVersion: string | null;
  /** Project root, for identity hints and `/workspace/project` path generalization. */
  projectRoot: string | null;
}

/** V2 built-in tool names (packages/core/src/tool/plugin/*.ts upstream) → normalized kind. */
export const TRACES_CODE_TOOL_KINDS: KindTable = {
  shell: "shell",
  read: "read",
  write: "write",
  edit: "edit",
  patch: "edit",
  grep: "search",
  glob: "search",
  webfetch: "web",
  websearch: "web",
  subagent: "subagent",
  todowrite: "todo",
  question: "ask_user",
  opencode_session_search: "search",
  opencode_session_read: "read",
  opencode_list_mcp_resources: "mcp",
  opencode_read_mcp_resource: "mcp",
  opencode_list_mcp_events: "mcp",
  // V1 names that sessions migrated from OpenCode V1 still carry.
  bash: "shell",
  multiedit: "edit",
  apply_patch: "edit",
  list: "search",
  codesearch: "search",
  task: "subagent",
  todoread: "todo",
};

const kind = (name: string) => toolKind(name, TRACES_CODE_TOOL_KINDS);

/**
 * Tool input as arguments. A call V2 is still streaming has its raw (possibly partial) JSON text;
 * one that hasn't streamed any input yet has an empty string, which means no arguments.
 */
export function v2ToolArguments(raw: unknown): Record<string, unknown> {
  if (typeof raw === "string" && !raw.trim()) return {};
  return toolArguments(raw);
}

/** OpenCode V2 names untitled sessions with no title or `New/Child session - <iso>`. */
export function isPlaceholderTitle(title: string | null | undefined): boolean {
  const t = title?.trim();
  if (!t) return true;
  return /^(New|Child) session( - \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z)?$/.test(t);
}

/** The subagent tool prefixes a new child's first prompt with this line (subagent.ts upstream). */
const SUBAGENT_PROMPT_PREFIX = "You are a subagent spawned by another session.\n";

/** Encoded `DateTimeUtcFromMillis` is epoch milliseconds; ISO strings are tolerated. */
function ms(v: unknown): number | null {
  const n = num(v);
  if (n !== null) return Math.round(n);
  if (typeof v === "string") {
    const t = Date.parse(v);
    return Number.isNaN(t) ? null : t;
  }
  if (v instanceof Date && !Number.isNaN(v.getTime())) return v.getTime();
  return null;
}

/**
 * V2 `TokenUsage.Info` (+ `Money.USD` cost) → canonical usage. V2 `input` is non-cached input
 * and `output` is visible output only, so reasoning is added back into `output_tokens`.
 */
export function v2Usage(tokens: unknown, cost: unknown): Usage | null {
  if (!isRecord(tokens)) {
    const usage = makeUsage({ cost: num(cost) });
    return usage.cost_usd === null ? null : usage;
  }
  const cache = rec(tokens.cache);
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

function fileParts(files: unknown): (TextPart | ImagePart)[] {
  const out: (TextPart | ImagePart)[] = [];
  for (const f of arr(files)) {
    if (!isRecord(f)) continue;
    const mime = str(f.mime);
    out.push(
      mime?.startsWith("image/") ? image(mime) : text(`[attached file: ${str(f.name) ?? "file"}]`),
    );
  }
  return out;
}

function toolResultParts(state: Rec): (TextPart | ImagePart)[] {
  const parts: (TextPart | ImagePart)[] = [];
  for (const item of arr(state.content)) {
    if (!isRecord(item)) continue;
    if (item.type === "text" && typeof item.text === "string") parts.push(text(item.text));
    else if (item.type === "file") {
      const mime = str(item.mime);
      parts.push(
        mime?.startsWith("image/")
          ? image(mime)
          : text(`[file${str(item.name) ? `: ${str(item.name)}` : ""}]`),
      );
    }
  }
  if (state.status === "error") {
    const message = str(rec(state.error).message);
    if (message && !parts.some((p) => p.type === "text")) parts.push(text(message));
  }
  return parts;
}

interface SubagentCall {
  callId: string;
  sessionId: string | null;
  agent: string | null;
}

interface Converted {
  messages: Message[];
  /** Usage not attached to a canonical assistant message (compactions, empty steps). */
  extraUsage: Usage | null;
  subagentCalls: SubagentCall[];
}

/** Converts one session's messages. Message `t` holds ABSOLUTE epoch ms until finalize. */
export function convertMessages(
  session: SessionTransferJson,
  opts: { child?: boolean } = {},
): Converted {
  const info = rec(session.info);
  let raw = session.messages.filter(isRecord);
  const revertId = str(rec(info.revert).messageID);
  if (revertId) {
    const at = raw.findIndex((m) => m.id === revertId);
    if (at >= 0) raw = raw.slice(0, at);
  }

  const out: Message[] = [];
  const calls: SubagentCall[] = [];
  let extraUsage: Usage | null = null;
  let firstUser = true;
  const lastEvent = (kind: string) => {
    const last = out.at(-1);
    return last?.role === "event" && last.event === kind;
  };

  for (const m of raw) {
    const time = rec(m.time);
    const t = ms(time.created);
    switch (m.type) {
      case "user": {
        let body = str(m.text) ?? "";
        if (opts.child && firstUser && body.startsWith(SUBAGENT_PROMPT_PREFIX))
          body = body.slice(SUBAGENT_PROMPT_PREFIX.length);
        firstUser = false;
        const content: (TextPart | ImagePart)[] = [];
        if (body.trim()) content.push(text(body));
        content.push(...fileParts(m.files));
        if (content.length) out.push({ role: "user", content, t });
        break;
      }
      case "shell": {
        const command = str(m.command)?.trim();
        if (command) out.push({ role: "user", content: [text(`! ${command}`)], t });
        break;
      }
      case "assistant": {
        const model = str(rec(m.model).id);
        const usage = v2Usage(m.tokens, m.cost);
        const content: Extract<Message, { role: "assistant" }>["content"] = [];
        const tools: ToolMessage[] = [];
        for (const c of arr(m.content)) {
          if (!isRecord(c)) continue;
          if (c.type === "text") {
            const v = str(c.text);
            if (v?.trim()) content.push(text(v));
          } else if (c.type === "reasoning") {
            const v = str(c.text);
            if (v?.trim()) content.push({ type: "reasoning", form: "raw", text: v });
          } else if (c.type === "tool") {
            const name = str(c.name) ?? "unknown";
            const callId = str(c.id) ?? "";
            const state = rec(c.state);
            content.push({
              type: "tool_call",
              id: callId,
              name,
              kind: kind(name),
              arguments: v2ToolArguments(state.input),
            });
            if (state.status === "completed" || state.status === "error") {
              const tt = rec(c.time);
              tools.push({
                role: "tool",
                tool_call_id: callId,
                name,
                is_error: state.status === "error",
                content: toolResultParts(state),
                t: ms(tt.completed) ?? ms(tt.ran) ?? t,
              });
            }
            if (kind(name) === "subagent") {
              const md = rec(state.metadata);
              const input = rec(state.input);
              calls.push({
                callId,
                sessionId: str(md.sessionID) ?? str(md.sessionId) ?? str(input.sessionID) ?? null,
                agent: str(input.agent) ?? str(input.subagent_type),
              });
            }
          }
        }
        if (content.length) out.push({ role: "assistant", model, usage, content, t }, ...tools);
        else extraUsage = addExtra(extraUsage, usage);
        const error = isRecord(m.error) ? m.error : null;
        if (error) {
          const event = error.type === "aborted" ? "interrupted" : "error";
          out.push({
            role: "event",
            event,
            content: [text(str(error.message) ?? (event === "error" ? "Error" : "Interrupted"))],
            t: ms(time.completed) ?? t,
          });
        }
        break;
      }
      case "compaction": {
        if (m.status === "completed") {
          out.push({
            role: "event",
            event: "compaction",
            content: [{ type: "compaction", text: str(m.summary) ?? "" }],
            t,
          });
        } else if (m.status === "failed") {
          const message = str(rec(m.error).message);
          out.push({
            role: "event",
            event: "error",
            content: [text(`Compaction failed${message ? `: ${message}` : ""}`)],
            t,
          });
        }
        if (m.status !== "running") extraUsage = addExtra(extraUsage, v2Usage(m.tokens, m.cost));
        break;
      }
      case "idle": {
        if (m.outcome === "interrupted" && !lastEvent("interrupted"))
          out.push({ role: "event", event: "interrupted", content: [text("Interrupted")], t });
        else if (m.outcome === "failed" && !lastEvent("error"))
          out.push({
            role: "event",
            event: "error",
            content: [text(str(rec(m.error).message) ?? "The turn failed")],
            t,
          });
        break;
      }
      case "agent-switched": {
        const agent = str(m.agent);
        const previous = str(m.previous);
        if (agent && previous && agent !== previous)
          out.push({
            role: "event",
            event: "mode_change",
            content: [text(`Switched agent from ${previous} to ${agent}`)],
            t,
          });
        break;
      }
      case "model-switched": {
        const model = str(rec(m.model).id);
        const previous = str(rec(m.previous).id);
        if (model && isRecord(m.previous) && model !== previous)
          out.push({
            role: "event",
            event: "model_change",
            content: [text(`Switched model to ${model}`)],
            t,
          });
        break;
      }
      default:
        // synthetic, system, skill (harness content), location-switched, unknown future types.
        break;
    }
  }
  return { messages: out, extraUsage, subagentCalls: calls };
}

const MAX_SUBAGENT_DEPTH = 8;

function createdAt(s: SessionTransferJson): number {
  return ms(rec(rec(s.info).time).created) ?? 0;
}

function sessionId(s: SessionTransferJson): string {
  return str(rec(s.info).id) ?? "";
}

function buildSubagents(
  parentId: string,
  parent: Converted,
  children: Map<string, SessionTransferJson[]>,
  depth: number,
  seen: Set<string>,
): Subagent[] {
  if (depth >= MAX_SUBAGENT_DEPTH) return [];
  const out: Subagent[] = [];
  for (const child of children.get(parentId) ?? []) {
    const id = sessionId(child);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const conv = convertMessages(child, { child: true });
    const subs = buildSubagents(id, conv, children, depth + 1, seen);
    const call = parent.subagentCalls.find((c) => c.sessionId === id);
    out.push({
      id,
      parent_tool_call_id: call?.callId ?? null,
      agent_type: call?.agent ?? str(rec(child.info).agent),
      models: collectModels(conv.messages, subs),
      usage: addExtra(sumUsage(conv.messages, subs), conv.extraUsage),
      messages: conv.messages,
      subagents: subs,
    });
  }
  return out;
}

export interface ConvertResult {
  /** Unredacted canonical trace. Must go through @traces-host/redact before it leaves the machine. */
  trace: Trace;
  /** Project root for identity hints and path generalization. */
  projectRoot: string | null;
}

/** Converts a root session and its descendants into one canonical trace. */
export function convertSession(bundle: SessionBundle): ConvertResult {
  const rootInfo = rec(bundle.root.info);
  const rootId = sessionId(bundle.root);
  const children = new Map<string, SessionTransferJson[]>();
  for (const d of bundle.descendants) {
    const parent = str(rec(d.info).parentID);
    if (!parent) continue;
    const list = children.get(parent) ?? [];
    list.push(d);
    children.set(parent, list);
  }
  for (const list of children.values())
    list.sort((a, b) => createdAt(a) - createdAt(b) || sessionId(a).localeCompare(sessionId(b)));

  const root = convertMessages(bundle.root);
  const subagents = buildSubagents(rootId, root, children, 0, new Set([rootId]));
  const title = str(rootInfo.title);
  const trace = finalizeTrace({
    agent: "traces-code",
    agentVersion: bundle.agentVersion || null,
    messages: root.messages,
    subagents,
    extraUsage: root.extraUsage,
    startedAtMs: ms(rec(rootInfo.time).created),
    title: isPlaceholderTitle(title) ? null : title,
  });
  const projectRoot = bundle.projectRoot ?? str(rec(rootInfo.location).directory);
  return { trace, projectRoot };
}
