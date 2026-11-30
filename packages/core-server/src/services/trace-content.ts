/** Pure helpers that turn a canonical trace into database columns. */
import type { Message, RedactionSummary, Subagent, Trace } from "@traces-host/format";
import type { CostEstimateResult } from "@traces-host/pricing";
import { QUALITY_SCORER_VERSION, safeScoreTrace } from "@traces-host/quality";
import type { ContentSignalValue, RiskFlagValue } from "../db/schema.js";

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
 * Content-based quality estimate columns. Scoring never fails processing: on an error the
 * columns are cleared (the quality prior then ignores them) and the version is still stamped,
 * because scoring is deterministic and retrying the same content would fail the same way.
 */
export function contentEstimateColumns(trace: Trace, onError?: (err: unknown) => void) {
  const e = safeScoreTrace(trace, onError);
  return {
    contentScore: e?.score ?? null,
    contentConfidence: e?.confidence ?? null,
    contentSignals: (e?.signals ?? []) as ContentSignalValue[],
    contentScorerVersion: e?.version ?? QUALITY_SCORER_VERSION,
  };
}

/**
 * Column values extracted from a canonical trace (everything except ids/status/ranking).
 * `pricing` is the result of applyCostEstimates() on this trace.
 */
export function extractTraceColumns(
  trace: Trace,
  pricing: Pick<CostEstimateResult, "unpricedModels" | "pricingVersion">,
  opts: { onScoreError?: (err: unknown) => void } = {},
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
    ...contentEstimateColumns(trace, opts.onScoreError),
  };
}

/** Risk flags as stored on the trace row: exactly what the client redactor reported. */
export function clientRiskFlags(summary: RedactionSummary | null): RiskFlagValue[] {
  return (summary?.risk_flags ?? []).map((f) => ({
    code: f.code,
    severity: f.severity,
    message: f.message,
  }));
}
