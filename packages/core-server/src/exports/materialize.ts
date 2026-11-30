import type { ReplacementMode } from "@traces-host/api-contract";
import {
  type ExportFormat,
  type Message,
  type OpenAIChatRecord,
  type Subagent,
  type Trace,
  toOpenAIChat,
} from "@traces-host/format";
import { applySurrogates } from "@traces-host/redact/surrogates";

/**
 * Turns a stored canonical trace into what a download or export ships: placeholders replaced
 * by synthetic values (seeded by the trace id, so output is reproducible), reasoning stripped
 * on request, and converted to the requested format.
 */
export interface MaterializeOptions {
  /** Surrogate seed; the trace id. */
  seed: string;
  format: ExportFormat;
  includeReasoning: boolean;
  replacements: ReplacementMode;
}

function stripReasoningMessages(messages: Message[]): Message[] {
  return messages.map((m) =>
    m.role === "assistant" ? { ...m, content: m.content.filter((p) => p.type !== "reasoning") } : m,
  );
}
function stripReasoningSubagents(subs: Subagent[]): Subagent[] {
  return subs.map((s) => ({
    ...s,
    messages: stripReasoningMessages(s.messages),
    subagents: stripReasoningSubagents(s.subagents),
  }));
}
export function stripReasoning(trace: Trace): Trace {
  return {
    ...trace,
    messages: stripReasoningMessages(trace.messages),
    subagents: stripReasoningSubagents(trace.subagents),
  };
}

export function materializeTrace(trace: Trace, opts: MaterializeOptions): Trace | OpenAIChatRecord {
  const t =
    opts.replacements === "surrogates" ? applySurrogates(trace, { seed: opts.seed }).trace : trace;
  if (opts.format === "openai-chat")
    return toOpenAIChat(t, { includeReasoning: opts.includeReasoning });
  return opts.includeReasoning ? t : stripReasoning(t);
}

/** True when the stored blob can be shipped byte-for-byte (no transformation requested). */
export function isPassthrough(opts: Omit<MaterializeOptions, "seed">): boolean {
  return (
    opts.format === "canonical" && opts.includeReasoning && opts.replacements === "placeholders"
  );
}
