import {
  type Message,
  mapTraceStrings,
  refreshDerived,
  type Subagent,
  type Trace,
} from "@traces-host/format";
import { overlapsAny, placeholderSpans } from "./detect/common.js";
import { PlaceholderAllocator } from "./placeholders.js";
import { REDACTOR_VERSION } from "./version.js";

const ESC_RE = /[.*+?^${}()|[\]\\/]/g;

/**
 * Replaces every exact occurrence of the given strings with `[REDACTED_MANUAL_n]` (one
 * number per distinct string, continuing after manual placeholders already present).
 * Used by the web review tool; also covers tool names and model names.
 */
export function applyManualRedactions(
  trace: Trace,
  strings: string[],
): { trace: Trace; count: number } {
  const targets = [
    ...new Set(strings.filter((s) => typeof s === "string" && s.trim().length > 0)),
  ].sort((a, b) => b.length - a.length);
  if (targets.length === 0) return { trace, count: 0 };
  const re = new RegExp(targets.map((t) => t.replace(ESC_RE, "\\$&")).join("|"), "g");
  const alloc = new PlaceholderAllocator();
  mapTraceStrings(trace, (v) => {
    alloc.seed(v);
    return v;
  });
  let count = 0;
  const replace = (value: string): string => {
    if (!value) return value;
    re.lastIndex = 0;
    if (!re.test(value)) return value;
    const spans = placeholderSpans(value);
    re.lastIndex = 0;
    return value.replace(re, (m: string, offset: number) => {
      if (overlapsAny(offset, offset + m.length, spans)) return m;
      count++;
      return alloc.placeholder("MANUAL", m);
    });
  };
  let out = mapTraceStrings(trace, (v) => replace(v));
  const mapMessages = (messages: Message[]): Message[] =>
    messages.map((m): Message => {
      if (m.role === "assistant")
        return {
          ...m,
          content: m.content.map((p) =>
            p.type === "tool_call" ? { ...p, name: replace(p.name) } : p,
          ),
        };
      if (m.role === "tool") return { ...m, name: replace(m.name) };
      return m;
    });
  const mapSubs = (subs: Subagent[]): Subagent[] =>
    subs.map((s) => ({
      ...s,
      models: s.models.map(replace),
      messages: mapMessages(s.messages),
      subagents: mapSubs(s.subagents),
    }));
  out = {
    ...out,
    messages: mapMessages(out.messages),
    subagents: mapSubs(out.subagents),
    models: out.models.map(replace),
  };
  if (count === 0) return { trace, count: 0 };
  const prior = out.redaction;
  out = refreshDerived({
    ...out,
    redaction: {
      redactor_version: prior?.redactor_version ?? REDACTOR_VERSION,
      counts: { ...(prior?.counts ?? {}), manual: (prior?.counts?.manual ?? 0) + count },
      passes: prior?.passes ?? [],
    },
  });
  return { trace: out, count };
}
