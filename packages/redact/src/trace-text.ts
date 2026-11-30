import {
  type Message,
  mapTraceStrings,
  type StringContext,
  type Subagent,
  type Trace,
} from "@traces-host/format";

/**
 * Like `mapTraceStrings`, but also maps the structural strings that can carry redactions:
 * tool-call names, tool-result names, and the model lists of the trace and its subagents.
 * Visit order is stable (free text first, then names), so two walks see the same sequence.
 */
export function mapAllTraceText(
  trace: Trace,
  fn: (value: string, ctx: StringContext) => string,
): Trace {
  const out = mapTraceStrings(trace, fn);
  const mapMessages = (messages: Message[], depth: number): Message[] =>
    messages.map((m): Message => {
      if (m.role === "assistant")
        return {
          ...m,
          content: m.content.map((p) =>
            p.type === "tool_call" ? { ...p, name: fn(p.name, { field: "tool_name", depth }) } : p,
          ),
        };
      if (m.role === "tool") return { ...m, name: fn(m.name, { field: "tool_name", depth }) };
      return m;
    });
  const mapSubs = (subs: Subagent[], depth: number): Subagent[] =>
    subs.map((s) => ({
      ...s,
      models: s.models.map((x) => fn(x, { field: "model", depth })),
      messages: mapMessages(s.messages, depth),
      subagents: mapSubs(s.subagents, depth + 1),
    }));
  return {
    ...out,
    messages: mapMessages(out.messages, 0),
    subagents: mapSubs(out.subagents, 1),
    models: out.models.map((x) => fn(x, { field: "model", depth: 0 })),
  };
}

/** Visits every string `mapAllTraceText` would map. */
export function forEachAllTraceText(
  trace: Trace,
  fn: (value: string, ctx: StringContext) => void,
): void {
  mapAllTraceText(trace, (v, ctx) => {
    fn(v, ctx);
    return v;
  });
}

const NUMBERED_RE = /\[REDACTED_[A-Z0-9_]+_\d+\]/g;

/** Numbered placeholders (`[REDACTED_EMAIL_1]`, …) present anywhere in the trace. */
export function placeholdersIn(trace: Trace): Set<string> {
  const out = new Set<string>();
  forEachAllTraceText(trace, (v) => {
    if (!v.includes("[REDACTED_")) return;
    for (const m of v.matchAll(NUMBERED_RE)) out.add(m[0]);
  });
  return out;
}
