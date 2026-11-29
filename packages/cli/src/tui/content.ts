import type { Message, Subagent, Trace } from "@traces-host/format";
import { PLACEHOLDER_RE } from "@traces-host/redact";

export interface Line {
  /** Stable row id (position in the rendered document). */
  id: number;
  text: string;
  kind: "header" | "body" | "meta";
}

function wrap(text: string, width: number): string[] {
  const out: string[] = [];
  for (const raw of text.split("\n")) {
    const chars = Array.from(raw.replace(/\t/g, "  "));
    if (chars.length === 0) {
      out.push("");
      continue;
    }
    for (let i = 0; i < chars.length; i += width) out.push(chars.slice(i, i + width).join(""));
  }
  return out;
}

type RawLine = Omit<Line, "id">;

function messageLines(m: Message, width: number, indent: string): RawLine[] {
  const lines: RawLine[] = [];
  const w = Math.max(10, width - indent.length);
  const push = (text: string, kind: RawLine["kind"] = "body") => {
    for (const l of wrap(text, w)) lines.push({ text: indent + l, kind });
  };
  switch (m.role) {
    case "user":
      lines.push({ text: `${indent}── user ──`, kind: "header" });
      break;
    case "assistant":
      lines.push({
        text: `${indent}── assistant${m.model ? ` (${m.model})` : ""} ──`,
        kind: "header",
      });
      break;
    case "tool":
      lines.push({
        text: `${indent}── tool result: ${m.name}${m.is_error ? " (error)" : ""} ──`,
        kind: "header",
      });
      break;
    case "event":
      lines.push({ text: `${indent}── event: ${m.event} ──`, kind: "header" });
      break;
  }
  for (const p of m.content) {
    switch (p.type) {
      case "text":
        push(p.text);
        break;
      case "reasoning":
        push(`[reasoning, ${p.form}] ${p.text}`, "meta");
        break;
      case "tool_call":
        push(`→ ${p.name}(${JSON.stringify(p.arguments, null, 1).replace(/\n\s*/g, " ")})`, "meta");
        break;
      case "image":
        push(`[image omitted${p.mime ? `: ${p.mime}` : ""}]`, "meta");
        break;
      case "compaction":
        push(`[compaction] ${p.text}`, "meta");
        break;
    }
  }
  return lines;
}

function subagentLines(s: Subagent, width: number, depth: number): RawLine[] {
  const indent = "  ".repeat(depth);
  const lines: RawLine[] = [
    { text: `${indent}▼ subagent ${s.agent_type ?? s.id}`, kind: "header" },
  ];
  for (const m of s.messages) lines.push(...messageLines(m, width, `${indent}  `));
  for (const sub of s.subagents) lines.push(...subagentLines(sub, width, depth + 1));
  return lines;
}

/** Renders a redacted trace as wrapped lines for the pager. */
export function traceToLines(trace: Trace, width: number): Line[] {
  const lines: RawLine[] = [
    { text: `title: ${trace.title}`, kind: "meta" },
    {
      text: `agent: ${trace.source.agent}  models: ${trace.models.join(", ") || "–"}  started: ${trace.started_at ?? "–"}`,
      kind: "meta",
    },
    { text: "", kind: "body" },
  ];
  for (const m of trace.messages) lines.push(...messageLines(m, width, ""));
  for (const s of trace.subagents) lines.push(...subagentLines(s, width, 0));
  return lines.map((l, i) => ({ ...l, id: i }));
}

/** Splits text into plain and placeholder segments (for highlighting). */
export function splitPlaceholders(
  text: string,
): { text: string; placeholder: boolean; start: number }[] {
  const out: { text: string; placeholder: boolean; start: number }[] = [];
  const re = new RegExp(PLACEHOLDER_RE.source, "g");
  let pos = 0;
  for (const m of text.matchAll(re)) {
    const i = m.index ?? 0;
    if (i > pos) out.push({ text: text.slice(pos, i), placeholder: false, start: pos });
    out.push({ text: m[0], placeholder: true, start: i });
    pos = i + m[0].length;
  }
  if (pos < text.length) out.push({ text: text.slice(pos), placeholder: false, start: pos });
  return out;
}
