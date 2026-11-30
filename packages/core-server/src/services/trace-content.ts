/** Pure helpers that turn a canonical trace into database columns. */
import type { Message, RedactionSummary, Subagent, Trace } from "@traces-host/format";
import type { CostEstimateResult } from "@traces-host/pricing";
import type { RedactionReport } from "@traces-host/redact";
import type { RiskFlagValue } from "../db/schema.js";
import { HIGH_SEVERITY_CATEGORIES } from "../limits.js";

function walk(messages: Message[], subagents: Subagent[], fn: (m: Message) => void): void {
  for (const m of messages) fn(m);
  for (const s of subagents) walk(s.messages, s.subagents, fn);
}

function countSubagents(subs: Subagent[]): number {
  return subs.reduce((n, s) => n + 1 + countSubagents(s.subagents), 0);
}

export function reasoningPresence(trace: Trace): { raw: boolean; summary: boolean } {
  let raw = false;
  let summary = false;
  walk(trace.messages, trace.subagents, (m) => {
    if (m.role !== "assistant") return;
    for (const p of m.content) {
      if (p.type !== "reasoning" || !p.text.trim()) continue;
      if (p.form === "raw") raw = true;
      else summary = true;
    }
  });
  return { raw, summary };
}

/** Minimum content gate (PLAN §11): at least one user and one assistant message with content. */
export function hasMinimumContent(trace: Trace): boolean {
  let user = false;
  let assistant = false;
  for (const m of trace.messages) {
    if (m.role === "user" && m.content.some((p) => p.type === "text" && p.text.trim())) user = true;
    if (m.role === "assistant" && m.content.length > 0) assistant = true;
  }
  return user && assistant;
}

function sumNullable(...vals: (number | null)[]): number | null {
  const present = vals.filter((v): v is number => v !== null);
  return present.length === 0 ? null : present.reduce((a, b) => a + b, 0);
}

/**
 * Column values extracted from a canonical trace (everything except ids/status/ranking).
 * `pricing` is the result of applyCostEstimates() on this trace.
 */
export function extractTraceColumns(
  trace: Trace,
  pricing: Pick<CostEstimateResult, "unpricedModels" | "pricingVersion">,
) {
  const u = trace.usage;
  const reasoning = reasoningPresence(trace);
  return {
    agent: trace.source.agent,
    agentVersion: trace.source.agent_version,
    parserVersion: trace.source.parser_version,
    primaryModel: trace.models[0] ?? null,
    models: trace.models,
    inputTokens: u.input_tokens,
    outputTokens: u.output_tokens,
    cacheReadTokens: u.cache_read_tokens,
    cacheWriteTokens: u.cache_write_tokens,
    reasoningTokens: u.reasoning_tokens,
    totalTokens: sumNullable(
      u.input_tokens,
      u.output_tokens,
      u.cache_read_tokens,
      u.cache_write_tokens,
    ),
    costUsd: u.cost_usd,
    estimatedCostUsd: u.estimated_cost_usd,
    costUnpricedModels: pricing.unpricedModels,
    pricingVersion: pricing.pricingVersion,
    messageCount: trace.stats.messages,
    turnCount: trace.stats.turns,
    toolCallCount: trace.stats.tool_calls,
    subagentCount: countSubagents(trace.subagents),
    durationMs: trace.stats.duration_ms,
    startedOn: trace.started_at,
    languages: trace.stats.languages.map((l) => l.toLowerCase()),
    toolKinds: trace.stats.tool_kinds,
    toolNames: trace.tools.map((t) => t.name),
    hasRawReasoning: reasoning.raw,
    hasSummaryReasoning: reasoning.summary,
    schemaVersion: trace.schema,
  };
}

/** Combines the client's redaction summary with the server pass report. */
export function mergeRedaction(
  client: RedactionSummary | null,
  report: RedactionReport,
): RedactionSummary {
  const counts: Record<string, number> = { ...(client?.counts ?? {}) };
  for (const [k, v] of Object.entries(report.counts)) counts[k] = (counts[k] ?? 0) + (v ?? 0);
  const serverPass = `${report.redactorVersion} (server)`;
  const passes = [...(client?.passes ?? []).filter((p) => p !== serverPass), serverPass];
  // The server pass already merged the client's (schema-validated) shapes and pruned them to
  // placeholders present in its output; older engines report none, so keep the client's.
  const shapes = report.shapes ?? client?.shapes;
  return {
    redactor_version: report.redactorVersion,
    counts,
    passes,
    ...(shapes ? { shapes } : {}),
  };
}

/** True when the server pass found something the client missed that is serious enough to hold publication. */
export function hasHighSeverityFindings(report: RedactionReport): boolean {
  if (report.riskFlags.some((f) => f.severity === "high")) return true;
  return HIGH_SEVERITY_CATEGORIES.some((c) => (report.counts[c] ?? 0) > 0);
}

export function riskFlagsFor(
  report: RedactionReport,
  extra: { blocked: boolean; clientRedacted: boolean },
): RiskFlagValue[] {
  const flags: RiskFlagValue[] = report.riskFlags.map((f) => ({
    code: f.code,
    severity: f.severity,
    message: f.message,
  }));
  const serverFound = Object.values(report.counts).reduce<number>((n, v) => n + (v ?? 0), 0);
  if (serverFound > 0) {
    flags.push({
      code: "server_redactions",
      severity: hasHighSeverityFindings(report) ? "high" : "warn",
      message: `The server redaction pass found ${serverFound} item(s) the CLI missed`,
    });
  }
  if (extra.blocked) {
    flags.push({
      code: "verification_failed",
      severity: "high",
      message: `Server verification found ${report.verification.findings.length} unredacted item(s); the trace is quarantined`,
    });
  }
  if (!extra.clientRedacted) {
    flags.push({
      code: "no_client_redaction",
      severity: "warn",
      message: "The upload carried no client redaction summary",
    });
  }
  return flags;
}
