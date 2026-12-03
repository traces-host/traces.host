import {
  type AgentId,
  emptyUsage,
  type Message,
  SCHEMA_ID,
  type Stats,
  type Subagent,
  type ToolInfo,
  type ToolKind,
  type Trace,
  type Usage,
} from "./schema.js";

const USAGE_KEYS = [
  "input_tokens",
  "output_tokens",
  "cache_read_tokens",
  "cache_write_tokens",
  "reasoning_tokens",
  "cost_usd",
  "estimated_cost_usd",
] as const;

/** Adds two usage records. null + null = null; null + n = n. */
export function addUsage(a: Usage | null, b: Usage | null): Usage {
  const out = emptyUsage();
  for (const k of USAGE_KEYS) {
    const x = a?.[k] ?? null;
    const y = b?.[k] ?? null;
    out[k] = x === null && y === null ? null : (x ?? 0) + (y ?? 0);
  }
  if (out.cost_usd !== null) out.cost_usd = Math.round(out.cost_usd * 1e6) / 1e6;
  if (out.estimated_cost_usd !== null)
    out.estimated_cost_usd = Math.round(out.estimated_cost_usd * 1e6) / 1e6;
  return out;
}

export function sumUsage(messages: Message[], subagents: Subagent[] = []): Usage {
  let total = emptyUsage();
  for (const m of messages) if (m.role === "assistant") total = addUsage(total, m.usage);
  for (const s of subagents) total = addUsage(total, s.usage ?? sumUsage(s.messages, s.subagents));
  return total;
}

const EXT_LANG: Record<string, string> = {
  ts: "typescript",
  tsx: "typescript",
  mts: "typescript",
  cts: "typescript",
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  py: "python",
  rb: "ruby",
  go: "go",
  rs: "rust",
  java: "java",
  kt: "kotlin",
  kts: "kotlin",
  swift: "swift",
  m: "objective-c",
  mm: "objective-c",
  c: "c",
  h: "c",
  cc: "cpp",
  cpp: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  cs: "csharp",
  fs: "fsharp",
  php: "php",
  scala: "scala",
  clj: "clojure",
  ex: "elixir",
  exs: "elixir",
  erl: "erlang",
  hs: "haskell",
  ml: "ocaml",
  lua: "lua",
  r: "r",
  jl: "julia",
  dart: "dart",
  zig: "zig",
  nim: "nim",
  sql: "sql",
  sh: "shell",
  bash: "shell",
  zsh: "shell",
  fish: "shell",
  ps1: "powershell",
  html: "html",
  css: "css",
  scss: "css",
  sass: "css",
  vue: "vue",
  svelte: "svelte",
  astro: "astro",
  md: "markdown",
  mdx: "markdown",
  json: "json",
  yaml: "yaml",
  yml: "yaml",
  toml: "toml",
  tf: "terraform",
  proto: "protobuf",
  graphql: "graphql",
  gql: "graphql",
  sol: "solidity",
  dockerfile: "docker",
  nix: "nix",
};
const PATH_ARG_KEYS = [
  "path",
  "file_path",
  "filePath",
  "file",
  "filename",
  "target_file",
  "notebook_path",
];
const PATCH_FILE_RE = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm;

export function languageForPath(p: string): string | null {
  const base = p.split(/[\\/]/).pop() ?? p;
  if (base.toLowerCase() === "dockerfile") return "docker";
  const ext = base.includes(".") ? base.split(".").pop()!.toLowerCase() : "";
  return EXT_LANG[ext] ?? null;
}

function pathsFromArgs(args: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const k of PATH_ARG_KEYS) {
    const v = args[k];
    if (typeof v === "string") out.push(v);
  }
  const input = args.input ?? args.patch;
  if (typeof input === "string")
    for (const m of input.matchAll(PATCH_FILE_RE)) out.push(m[1]!.trim());
  return out;
}

function walkMessages(messages: Message[], subagents: Subagent[], fn: (m: Message) => void) {
  for (const m of messages) fn(m);
  for (const s of subagents) walkMessages(s.messages, s.subagents, fn);
}

export function computeStats(
  messages: Message[],
  subagents: Subagent[],
  durationMs: number | null,
): Stats {
  let toolCalls = 0;
  let turns = 0;
  let count = 0;
  const kinds: Record<string, number> = {};
  const langCounts = new Map<string, number>();
  walkMessages(messages, subagents, (m) => {
    count++;
    if (m.role === "assistant") {
      for (const p of m.content) {
        if (p.type !== "tool_call") continue;
        toolCalls++;
        kinds[p.kind] = (kinds[p.kind] ?? 0) + 1;
        for (const path of pathsFromArgs(p.arguments)) {
          const lang = languageForPath(path);
          if (lang) langCounts.set(lang, (langCounts.get(lang) ?? 0) + 1);
        }
      }
    }
  });
  // Turns = top-level user messages containing text (not subagent prompts).
  for (const m of messages)
    if (m.role === "user" && m.content.some((p) => p.type === "text" && p.text.trim())) turns++;
  const languages = [...langCounts.entries()].sort((a, b) => b[1] - a[1]).map(([l]) => l);
  return {
    messages: count,
    turns,
    tool_calls: toolCalls,
    duration_ms: durationMs,
    languages,
    tool_kinds: kinds,
  };
}

export function collectModels(messages: Message[], subagents: Subagent[]): string[] {
  const counts = new Map<string, number>();
  walkMessages(messages, subagents, (m) => {
    if (m.role === "assistant" && m.model) counts.set(m.model, (counts.get(m.model) ?? 0) + 1);
  });
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([k]) => k);
}

export function collectTools(messages: Message[], subagents: Subagent[]): ToolInfo[] {
  const seen = new Map<string, ToolKind>();
  walkMessages(messages, subagents, (m) => {
    if (m.role !== "assistant") return;
    for (const p of m.content)
      if (p.type === "tool_call" && !seen.has(p.name)) seen.set(p.name, p.kind);
  });
  return [...seen.entries()].map(([name, kind]) => ({ name, kind }));
}

/** Longest derived title (`deriveTitle`). */
export const DERIVED_TITLE_MAX = 120;
/** Longest title a trace can carry (schema limit). */
export const TITLE_MAX = 300;

const TOKEN_CHAR_RE = /[\p{L}\p{N}_+/=.@%:-]/u;

/**
 * Cuts `text` to at most `max` characters, ending in "…", at a word boundary: a token (a
 * secret, an email) is kept whole or dropped, never cut in half, so redaction sees every kept
 * token in full (docs/plans/PRODUCTION_READINESS_PLAN.md §R19). Only a token longer than half
 * of `max` is cut where it stands.
 */
export function truncateTitle(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = text.slice(0, max - 1);
  let cut = head.length;
  while (cut > 0 && TOKEN_CHAR_RE.test(head[cut - 1]!) && TOKEN_CHAR_RE.test(text[cut]!)) cut--;
  if (cut < max / 2) cut = head.length;
  return `${head.slice(0, cut).trimEnd()}…`;
}

/** First line of the first user text message, trimmed to a title. */
export function deriveTitle(messages: Message[], max = DERIVED_TITLE_MAX): string {
  for (const m of messages) {
    if (m.role !== "user") continue;
    for (const p of m.content) {
      if (p.type !== "text") continue;
      const line = p.text
        .split("\n")
        .map((l) => l.trim())
        .find((l) => l.length > 0);
      if (line) return truncateTitle(line, max);
    }
  }
  return "Untitled trace";
}

export interface BuildTraceInput {
  agent: AgentId;
  agentVersion: string | null;
  parserVersion: string;
  messages: Message[];
  subagents?: Subagent[];
  /** ISO timestamp or Date of session start; reduced to day precision. */
  startedAt?: string | Date | null;
  durationMs?: number | null;
  title?: string | null;
  /** Session-level usage when the agent reports totals that are more accurate than per-message sums. */
  usageOverride?: Usage | null;
}

/** Assembles a canonical trace, deriving models, tools, usage, stats and title. */
export function buildTrace(input: BuildTraceInput): Trace {
  const subagents = input.subagents ?? [];
  const started = input.startedAt ? new Date(input.startedAt) : null;
  const startedDay =
    started && !Number.isNaN(started.getTime()) ? started.toISOString().slice(0, 10) : null;
  return {
    schema: SCHEMA_ID,
    id: null,
    title: truncateTitle(input.title?.trim() || deriveTitle(input.messages), TITLE_MAX),
    source: {
      agent: input.agent,
      agent_version: input.agentVersion,
      parser_version: input.parserVersion,
    },
    models: collectModels(input.messages, subagents),
    usage: input.usageOverride ?? sumUsage(input.messages, subagents),
    stats: computeStats(input.messages, subagents, input.durationMs ?? null),
    started_at: startedDay,
    tools: collectTools(input.messages, subagents),
    messages: input.messages,
    subagents,
    redaction: null,
    license: "CC0-1.0",
  };
}

/** Recomputes derived fields after a transformation (e.g. redaction/truncation). */
export function refreshDerived(trace: Trace): Trace {
  return {
    ...trace,
    models: collectModels(trace.messages, trace.subagents),
    tools: collectTools(trace.messages, trace.subagents),
    stats: computeStats(trace.messages, trace.subagents, trace.stats.duration_ms),
  };
}
