import type { ContentPart, Message, Subagent, ToolCallPart, Trace } from "./schema.js";

export type StringField =
  | "title"
  | "user_text"
  | "assistant_text"
  | "reasoning"
  | "tool_args"
  | "tool_result"
  | "event_text"
  | "compaction"
  | "agent_version"
  | "model"
  | "tool_name";

export interface StringContext {
  field: StringField;
  /** For tool_args: the dotted key path inside the arguments object. */
  argPath?: string;
  /** For tool_args/tool_result: the tool call these belong to. */
  toolCall?: ToolCallPart;
  /** Subagent nesting depth (0 = top-level). */
  depth: number;
}

export type StringMapper = (value: string, ctx: StringContext) => string;

function indexToolCalls(messages: Message[], into = new Map<string, ToolCallPart>()) {
  for (const m of messages) {
    if (m.role !== "assistant") continue;
    for (const p of m.content) if (p.type === "tool_call") into.set(p.id, p);
  }
  return into;
}

function mapUnknown(v: unknown, path: string, fn: (s: string, path: string) => string): unknown {
  if (typeof v === "string") return fn(v, path);
  if (Array.isArray(v)) return v.map((x, i) => mapUnknown(x, `${path}[${i}]`, fn));
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) out[k] = mapUnknown(x, path ? `${path}.${k}` : k, fn);
    return out;
  }
  return v;
}

function mapPart<T extends ContentPart>(
  part: T,
  field: StringField,
  fn: StringMapper,
  depth: number,
  toolCall?: ToolCallPart,
): T {
  switch (part.type) {
    case "text":
      return { ...part, text: fn(part.text, { field, depth, toolCall }) };
    case "reasoning":
      return { ...part, text: fn(part.text, { field: "reasoning", depth }) };
    case "compaction":
      return { ...part, text: fn(part.text, { field: "compaction", depth }) };
    case "tool_call": {
      const args = mapUnknown(part.arguments, "", (s, argPath) =>
        fn(s, { field: "tool_args", argPath, toolCall: part, depth }),
      ) as Record<string, unknown>;
      return { ...part, arguments: args };
    }
    default:
      return part;
  }
}

export function mapMessages(messages: Message[], fn: StringMapper, depth = 0): Message[] {
  const calls = indexToolCalls(messages);
  return messages.map((m): Message => {
    switch (m.role) {
      case "user":
        return { ...m, content: m.content.map((p) => mapPart(p, "user_text", fn, depth)) };
      case "assistant":
        return {
          ...m,
          model: m.model === null ? null : fn(m.model, { field: "model", depth }),
          content: m.content.map((p) => mapPart(p, "assistant_text", fn, depth)),
        };
      case "tool": {
        const call = calls.get(m.tool_call_id);
        return { ...m, content: m.content.map((p) => mapPart(p, "tool_result", fn, depth, call)) };
      }
      case "event":
        return { ...m, content: m.content.map((p) => mapPart(p, "event_text", fn, depth)) };
      default:
        return m;
    }
  });
}

function mapSubagents(subs: Subagent[], fn: StringMapper, depth: number): Subagent[] {
  return subs.map((s) => ({
    ...s,
    agent_type: s.agent_type === null ? null : fn(s.agent_type, { field: "event_text", depth }),
    messages: mapMessages(s.messages, fn, depth),
    subagents: mapSubagents(s.subagents, fn, depth + 1),
  }));
}

/**
 * Returns a copy of the trace with every free-text string passed through `fn`.
 * Structural identifiers (tool call ids, roles, enum values) are not mapped.
 */
export function mapTraceStrings(trace: Trace, fn: StringMapper): Trace {
  return {
    ...trace,
    title: fn(trace.title, { field: "title", depth: 0 }),
    source: {
      ...trace.source,
      agent_version:
        trace.source.agent_version === null
          ? null
          : fn(trace.source.agent_version, { field: "agent_version", depth: 0 }),
    },
    messages: mapMessages(trace.messages, fn, 0),
    subagents: mapSubagents(trace.subagents, fn, 1),
  };
}

/** Visits every string without modifying the trace. */
export function forEachTraceString(
  trace: Trace,
  fn: (value: string, ctx: StringContext) => void,
): void {
  mapTraceStrings(trace, (v, ctx) => {
    fn(v, ctx);
    return v;
  });
}

export const DEFAULT_MAX_TOOL_RESULT_BYTES = 64 * 1024;

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8");

export function utf8Length(text: string): number {
  return encoder.encode(text).length;
}

const TRUNCATION_MARKER_RE = /\n…\[truncated [\d,]+ bytes\]$/;

function truncateText(text: string, maxBytes: number): string {
  if (text.length <= maxBytes / 4) return text; // fast path: cannot exceed maxBytes
  const encoded = encoder.encode(text);
  if (encoded.length <= maxBytes) return text;
  // Idempotent: an already-truncated value (head ≤ maxBytes + marker) is left as is.
  const marker = TRUNCATION_MARKER_RE.exec(text);
  if (marker && utf8Length(text.slice(0, marker.index)) <= maxBytes) return text;
  // Drop a possibly broken trailing multi-byte character.
  const head = decoder.decode(encoded.subarray(0, maxBytes)).replace(/�$/, "");
  const dropped = encoded.length - utf8Length(head);
  return `${head}\n…[truncated ${dropped.toLocaleString("en-US")} bytes]`;
}

/** Truncates oversized tool results (keeps traces trainable and shrinks leak surface). */
export function truncateToolResults(trace: Trace, maxBytes = DEFAULT_MAX_TOOL_RESULT_BYTES): Trace {
  return mapTraceStrings(trace, (v, ctx) =>
    ctx.field === "tool_result" ? truncateText(v, maxBytes) : v,
  );
}

export interface SearchText {
  prompts: string[];
  assistant: string[];
}

/** Natural-language text used for full-text search (tool output excluded). */
export function collectSearchText(trace: Trace): SearchText {
  const out: SearchText = { prompts: [], assistant: [] };
  forEachTraceString(trace, (v, ctx) => {
    if (ctx.field === "user_text") out.prompts.push(v);
    else if (ctx.field === "assistant_text" || ctx.field === "reasoning") out.assistant.push(v);
  });
  return out;
}
