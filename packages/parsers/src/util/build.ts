import {
  type AgentId,
  buildTrace,
  cleanAgentVersion,
  cleanImageMime,
  emptyUsage,
  type ImagePart,
  type Message,
  type Subagent,
  type TextPart,
  type Trace,
  truncateToolResults,
  type Usage,
} from "@traces-host/format";
import { PARSER_VERSION } from "../version.js";

/**
 * While an adapter assembles messages, `t` temporarily holds the ABSOLUTE epoch ms of
 * the message (or null). `finalizeTrace` rebases every `t` to an offset from session start.
 */
export function absTime(ms: number | null | undefined): number | null {
  return typeof ms === "number" && Number.isFinite(ms) ? Math.round(ms) : null;
}

function visitTimes(messages: Message[], subagents: Subagent[], fn: (m: Message) => void) {
  for (const m of messages) fn(m);
  for (const s of subagents) visitTimes(s.messages, s.subagents, fn);
}

export interface UsageInput {
  input?: number | null;
  output?: number | null;
  cacheRead?: number | null;
  cacheWrite?: number | null;
  reasoning?: number | null;
  cost?: number | null;
}

const nn = (v: number | null | undefined): number | null =>
  typeof v === "number" && Number.isFinite(v) ? Math.max(0, Math.round(v)) : null;

/** Builds a canonical Usage; unreported fields stay null (never 0). */
export function makeUsage(u: UsageInput): Usage {
  const out = emptyUsage();
  out.input_tokens = nn(u.input);
  out.output_tokens = nn(u.output);
  out.cache_read_tokens = nn(u.cacheRead);
  out.cache_write_tokens = nn(u.cacheWrite);
  out.reasoning_tokens = nn(u.reasoning);
  out.cost_usd =
    typeof u.cost === "number" && Number.isFinite(u.cost) && u.cost >= 0
      ? Math.round(u.cost * 1e6) / 1e6
      : null;
  return out;
}

export function usageIsEmpty(u: Usage | null): boolean {
  return !u || Object.values(u).every((v) => v === null);
}

/** Sum of all token fields (used for TUI summaries). */
export function totalTokens(u: Usage | null): number | null {
  if (!u) return null;
  const parts = [u.input_tokens, u.output_tokens, u.cache_read_tokens, u.cache_write_tokens];
  if (parts.every((p) => p === null)) return null;
  return parts.reduce<number>((a, b) => a + (b ?? 0), 0);
}

export const text = (t: string): TextPart => ({ type: "text", text: t });
export const image = (mime: string | null): ImagePart => ({
  type: "image",
  omitted: true,
  mime: cleanImageMime(mime),
});

/** Extracts a mime type from a `data:` URL. */
export function mimeFromDataUrl(url: unknown): string | null {
  if (typeof url !== "string") return null;
  const m = /^data:([^;,]+)[;,]/.exec(url);
  return m ? m[1]! : null;
}

export interface FinalizeInput {
  agent: AgentId;
  agentVersion: string | null;
  messages: Message[];
  subagents?: Subagent[];
  title?: string | null;
  /** Session start when known from metadata; otherwise derived from message times. */
  startedAtMs?: number | null;
  /** Extra usage (side calls, summaries) added to the per-message totals. */
  extraUsage?: Usage | null;
}

/**
 * Rebases message times, assembles the trace with buildTrace(), and truncates oversized
 * tool results (PLAN §4: 64 KB).
 */
export function finalizeTrace(input: FinalizeInput): Trace {
  const subagents = input.subagents ?? [];
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  visitTimes(input.messages, subagents, (m) => {
    if (typeof m.t === "number") {
      min = Math.min(min, m.t);
      max = Math.max(max, m.t);
    }
  });
  const hasTimes = Number.isFinite(min);
  const start = input.startedAtMs ?? (hasTimes ? min : null);
  visitTimes(input.messages, subagents, (m) => {
    m.t = typeof m.t === "number" && start !== null ? Math.max(0, Math.round(m.t - start)) : null;
  });
  const durationMs = hasTimes ? Math.round(max - min) : null;

  let trace = buildTrace({
    agent: input.agent,
    // A free string from the session file: kept only when it looks like a version.
    agentVersion: cleanAgentVersion(input.agentVersion),
    parserVersion: PARSER_VERSION,
    messages: input.messages,
    subagents,
    startedAt: start !== null ? new Date(start) : null,
    durationMs,
    title: input.title ?? null,
  });
  if (input.extraUsage && !usageIsEmpty(input.extraUsage)) {
    const u = { ...trace.usage };
    for (const k of Object.keys(u) as (keyof Usage)[]) {
      const add = input.extraUsage[k];
      if (add !== null) u[k] = (u[k] ?? 0) + add;
    }
    if (u.cost_usd !== null) u.cost_usd = Math.round(u.cost_usd * 1e6) / 1e6;
    if (u.estimated_cost_usd !== null)
      u.estimated_cost_usd = Math.round(u.estimated_cost_usd * 1e6) / 1e6;
    trace = { ...trace, usage: u };
  }
  return truncateToolResults(trace);
}
