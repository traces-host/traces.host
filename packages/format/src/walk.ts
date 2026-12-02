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
  /**
   * For tool_args: the string is an object key (its own path is `argPath`), not a value.
   * The mapper's result becomes the key; collisions keep the first and suffix later ones.
   */
  argKey?: boolean;
  /**
   * For tool_args: the string is an integer argument rendered in decimal (see
   * `MIN_MAPPED_INTEGER_DIGITS`). Returning it unchanged keeps the number; anything else
   * replaces the number with the returned string.
   */
  numeric?: boolean;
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

/**
 * Integers with at least this many digits are passed to the mapper as decimal strings (card,
 * phone and account numbers can arrive as JSON numbers). Smaller ones (counts, line numbers,
 * ports, timeouts) are left alone. Integers beyond 2^53 are always passed.
 */
export const MIN_MAPPED_INTEGER_DIGITS = 7;

type ArgKind = "value" | "key" | "numeric";

/** Decimal digits of an integer argument worth mapping, or null. */
function integerText(v: number): string | null {
  if (!Number.isInteger(v)) return null;
  if (Number.isSafeInteger(v)) {
    const s = String(v);
    return s.replace(/^-/, "").length >= MIN_MAPPED_INTEGER_DIGITS ? s : null;
  }
  // Beyond 2^53 the value is already rounded; scan the digits it still carries.
  return BigInt(v).toString();
}

function mapUnknown(
  v: unknown,
  path: string,
  fn: (s: string, path: string, kind: ArgKind) => string,
): unknown {
  if (typeof v === "string") return fn(v, path, "value");
  if (typeof v === "number") {
    const s = integerText(v);
    if (s === null) return v;
    const mapped = fn(s, path, "numeric");
    return mapped === s ? v : mapped;
  }
  if (Array.isArray(v)) return v.map((x, i) => mapUnknown(x, `${path}[${i}]`, fn));
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) {
      const childPath = path ? `${path}.${k}` : k;
      let key = fn(k, childPath, "key");
      // Two keys can redact to the same text: the first keeps it, later ones get "#2", "#3"…
      if (Object.hasOwn(out, key)) {
        let n = 2;
        while (Object.hasOwn(out, `${key}#${n}`)) n++;
        key = `${key}#${n}`;
      }
      // defineProperty keeps a literal "__proto__" key as data instead of a prototype change.
      Object.defineProperty(out, key, {
        value: mapUnknown(x, childPath, fn),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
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
      const args = mapUnknown(part.arguments, "", (s, argPath, kind) =>
        fn(s, {
          field: "tool_args",
          argPath,
          toolCall: part,
          depth,
          ...(kind === "key" ? { argKey: true } : kind === "numeric" ? { numeric: true } : {}),
        }),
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
