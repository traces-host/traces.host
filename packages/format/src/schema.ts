import { z } from "zod";
import { ReplacementShapes, SurrogateInfo } from "./shapes.js";

/** Schema identifier embedded in every canonical trace. */
export const SCHEMA_ID = "traces.host/v1" as const;

/**
 * Every agent a trace can come from. `traces-code` is the traces.host coding agent; the traces CLI
 * reads its sessions from its local database like any other agent's (LOCAL_AGENT_IDS).
 */
export const AGENT_IDS = [
  "claude-code",
  "codex",
  "pi",
  "opencode",
  "gemini-cli",
  "traces-code",
] as const;
export const AgentId = z.enum(AGENT_IDS);
export type AgentId = z.infer<typeof AgentId>;

/** Agents whose local session files the traces CLI discovers and parses. */
export const LOCAL_AGENT_IDS = [
  "claude-code",
  "codex",
  "pi",
  "opencode",
  "gemini-cli",
  "traces-code",
] as const satisfies readonly AgentId[];
export type LocalAgentId = (typeof LOCAL_AGENT_IDS)[number];

export const AGENT_LABELS: Record<AgentId, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  pi: "Pi",
  opencode: "OpenCode",
  "gemini-cli": "Gemini CLI",
  "traces-code": "Traces Code",
};

/** Normalized tool categories so traces are comparable across agents. */
export const TOOL_KINDS = [
  "shell",
  "read",
  "write",
  "edit",
  "search",
  "web",
  "subagent",
  "todo",
  "ask_user",
  "mcp",
  "other",
] as const;
export const ToolKind = z.enum(TOOL_KINDS);
export type ToolKind = z.infer<typeof ToolKind>;

/**
 * Token usage. Semantics (normalized by every adapter):
 * - input_tokens: UNCACHED input tokens (Anthropic convention).
 * - cache_read_tokens / cache_write_tokens: separate from input_tokens.
 * - reasoning_tokens: a subset of output_tokens.
 * - null means "the agent did not report this", never 0.
 * - cost_usd is what the agent reported; estimated_cost_usd is computed by traces.host from the
 *   token counts and list prices (null when no token counts or no price were available).
 */
export const Usage = z.object({
  input_tokens: z.number().int().nonnegative().nullable(),
  output_tokens: z.number().int().nonnegative().nullable(),
  cache_read_tokens: z.number().int().nonnegative().nullable(),
  cache_write_tokens: z.number().int().nonnegative().nullable(),
  reasoning_tokens: z.number().int().nonnegative().nullable(),
  cost_usd: z.number().nonnegative().nullable(),
  /** Optional on input so traces produced before this field existed still validate. */
  estimated_cost_usd: z.number().nonnegative().nullable().default(null),
});
export type Usage = z.infer<typeof Usage>;

export const TextPart = z.object({ type: z.literal("text"), text: z.string() });
export const ReasoningPart = z.object({
  type: z.literal("reasoning"),
  /** "raw" = provider chain-of-thought text; "summary" = summarized thinking. */
  form: z.enum(["raw", "summary"]),
  text: z.string(),
});
export const ToolCallPart = z.object({
  type: z.literal("tool_call"),
  id: z.string(),
  name: z.string(),
  kind: ToolKind,
  /** Parsed JSON arguments when the tool takes JSON; otherwise { input: "<raw text>" }. */
  arguments: z.record(z.string(), z.unknown()),
});
export const ImagePart = z.object({
  type: z.literal("image"),
  omitted: z.literal(true),
  mime: z.string().nullable(),
});
export const CompactionPart = z.object({ type: z.literal("compaction"), text: z.string() });

export const ContentPart = z.discriminatedUnion("type", [
  TextPart,
  ReasoningPart,
  ToolCallPart,
  ImagePart,
  CompactionPart,
]);
export type TextPart = z.infer<typeof TextPart>;
export type ReasoningPart = z.infer<typeof ReasoningPart>;
export type ToolCallPart = z.infer<typeof ToolCallPart>;
export type ImagePart = z.infer<typeof ImagePart>;
export type CompactionPart = z.infer<typeof CompactionPart>;
export type ContentPart = z.infer<typeof ContentPart>;

/** Offset in milliseconds from trace.started_at (absolute per-message times are not kept). */
const OffsetMs = z.number().int().nonnegative().nullable().optional();

export const UserMessage = z.object({
  role: z.literal("user"),
  content: z.array(z.union([TextPart, ImagePart])),
  t: OffsetMs,
});
export const AssistantMessage = z.object({
  role: z.literal("assistant"),
  model: z.string().nullable(),
  usage: Usage.nullable(),
  content: z.array(z.union([TextPart, ReasoningPart, ToolCallPart, ImagePart])),
  t: OffsetMs,
});
export const ToolMessage = z.object({
  role: z.literal("tool"),
  tool_call_id: z.string(),
  name: z.string(),
  is_error: z.boolean(),
  content: z.array(z.union([TextPart, ImagePart])),
  t: OffsetMs,
});
export const EventKind = z.enum([
  "compaction",
  "model_change",
  "interrupted",
  "mode_change",
  "error",
  "info",
]);
export const EventMessage = z.object({
  role: z.literal("event"),
  event: EventKind,
  content: z.array(z.union([TextPart, CompactionPart])),
  t: OffsetMs,
});

export const Message = z.discriminatedUnion("role", [
  UserMessage,
  AssistantMessage,
  ToolMessage,
  EventMessage,
]);
export type UserMessage = z.infer<typeof UserMessage>;
export type AssistantMessage = z.infer<typeof AssistantMessage>;
export type ToolMessage = z.infer<typeof ToolMessage>;
export type EventMessage = z.infer<typeof EventMessage>;
export type EventKind = z.infer<typeof EventKind>;
export type Message = z.infer<typeof Message>;

export const ToolInfo = z.object({ name: z.string(), kind: ToolKind });
export type ToolInfo = z.infer<typeof ToolInfo>;

export const Stats = z.object({
  messages: z.number().int().nonnegative(),
  turns: z.number().int().nonnegative(),
  tool_calls: z.number().int().nonnegative(),
  duration_ms: z.number().int().nonnegative().nullable(),
  languages: z.array(z.string()),
  tool_kinds: z.record(z.string(), z.number().int().nonnegative()),
});
export type Stats = z.infer<typeof Stats>;

export type Subagent = {
  id: string;
  parent_tool_call_id: string | null;
  agent_type: string | null;
  models: string[];
  usage: Usage | null;
  messages: Message[];
  subagents: Subagent[];
};
export const Subagent: z.ZodType<Subagent> = z.lazy(() =>
  z.object({
    id: z.string(),
    parent_tool_call_id: z.string().nullable(),
    agent_type: z.string().nullable(),
    models: z.array(z.string()),
    usage: Usage.nullable(),
    messages: z.array(Message),
    subagents: z.array(Subagent),
  }),
);

export const REDACTION_CATEGORIES = [
  "secret",
  "file_content",
  "email",
  "phone",
  "ip",
  "mac",
  "credit_card",
  "ssn",
  "iban",
  "geo",
  "address",
  "person",
  "org",
  "location",
  "path",
  "username",
  "hostname",
  "git_remote",
  "git_sha",
  "url_secret",
  "identity",
  "custom",
  "high_entropy",
  "manual",
] as const;
export const RedactionCategory = z.enum(REDACTION_CATEGORIES);
export type RedactionCategory = z.infer<typeof RedactionCategory>;

/** A note from the redactor about what deserves a closer look (e.g. "read .env"). */
export const RedactionRiskFlag = z.object({
  code: z.string().min(1).max(64),
  severity: z.enum(["info", "warn", "high"]),
  message: z.string().max(500),
});
export type RedactionRiskFlag = z.infer<typeof RedactionRiskFlag>;

export const RedactionSummary = z.object({
  redactor_version: z.string(),
  counts: z.partialRecord(RedactionCategory, z.number().int().nonnegative()),
  /** Versions of every redaction pass applied, e.g. ["redact@1.0.0 (client)", "manual"]. */
  passes: z.array(z.string()),
  /** Risk flags from the client redaction pass (absent on traces redacted by older CLIs). */
  risk_flags: z.array(RedactionRiskFlag).max(100).optional(),
  /** Format-only descriptions of redacted values, keyed by placeholder (see shapes.ts). */
  shapes: ReplacementShapes.optional(),
  /** Set only on output where placeholders were replaced by synthetic values. */
  surrogates: SurrogateInfo.optional(),
});
export type RedactionSummary = z.infer<typeof RedactionSummary>;

export const TraceSource = z.object({
  agent: AgentId,
  agent_version: z.string().nullable(),
  parser_version: z.string(),
});

export const Trace = z.object({
  schema: z.literal(SCHEMA_ID),
  id: z.string().nullable(),
  title: z.string().max(300),
  source: TraceSource,
  models: z.array(z.string()),
  usage: Usage,
  stats: Stats,
  /** Day precision: YYYY-MM-DD. Time of day is intentionally dropped. */
  started_at: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .nullable(),
  tools: z.array(ToolInfo),
  messages: z.array(Message),
  subagents: z.array(Subagent),
  redaction: RedactionSummary.nullable(),
  license: z.literal("CC0-1.0"),
});
export type Trace = z.infer<typeof Trace>;
export type TraceSource = z.infer<typeof TraceSource>;

/**
 * Matches every placeholder emitted by @traces-host/redact, e.g. `[REDACTED_EMAIL_1]` and
 * `[REDACTED_FILE_CONTENT: .env]`. Kept here so browser code can highlight redactions.
 */
export const PLACEHOLDER_PATTERN = /\[REDACTED_[A-Z0-9_]+(?:: [^\]\n]{1,80})?\]/g;

export function emptyUsage(): Usage {
  return {
    input_tokens: null,
    output_tokens: null,
    cache_read_tokens: null,
    cache_write_tokens: null,
    reasoning_tokens: null,
    cost_usd: null,
    estimated_cost_usd: null,
  };
}
