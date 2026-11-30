import type { TraceDetail } from "@traces-host/api-contract";
import type { ReactNode } from "react";
import { Badge } from "@/components/ui/badge";
import {
  formatBytes,
  formatCost,
  formatDate,
  formatDuration,
  formatEstimatedCost,
  formatInt,
  formatQuality,
  formatTokens,
} from "@/lib/format";
import { categoryTone } from "@/lib/placeholders";
import { AgentBadge } from "./trace-card";

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-3 py-1.5">
      <dt className="text-sm text-fg-muted">{label}</dt>
      <dd className="min-w-0 text-right text-sm font-medium tabular-nums">{children}</dd>
    </div>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="border-t border-border pt-3 first:border-t-0 first:pt-0">
      <h2 className="mb-1 text-xs font-semibold tracking-wide text-fg-subtle uppercase">{title}</h2>
      {children}
    </section>
  );
}

/** Trace facts: agent, models, tokens (incl. cache/reasoning), cost, tools, redactions, risk flags. */
export function MetadataSidebar({ trace }: { trace: TraceDetail }) {
  const redactions = Object.entries(trace.redactionCounts)
    .filter(([, n]) => (n ?? 0) > 0)
    .sort((a, b) => (b[1] ?? 0) - (a[1] ?? 0));
  const totalRedactions = redactions.reduce((s, [, n]) => s + (n ?? 0), 0);
  const toolKinds = Object.entries(trace.toolKinds).sort((a, b) => b[1] - a[1]);
  return (
    <div className="flex flex-col gap-4">
      <Section title="Session">
        <dl>
          <Row label="Agent">
            <span className="inline-flex items-center gap-1.5">
              <AgentBadge agent={trace.agent} />
              {trace.agentVersion ? (
                <span className="font-mono text-xs text-fg-subtle">v{trace.agentVersion}</span>
              ) : null}
            </span>
          </Row>
          <Row label="Models">
            <span className="flex flex-col items-end gap-0.5">
              {trace.models.length
                ? trace.models.map((m) => (
                    <span key={m} className="font-mono text-xs break-all">
                      {m}
                    </span>
                  ))
                : "—"}
            </span>
          </Row>
          <Row label="Duration">{formatDuration(trace.durationMs)}</Row>
          <Row label="Messages">{formatInt(trace.messageCount)}</Row>
          <Row label="Turns">{formatInt(trace.turnCount)}</Row>
          <Row label="Tool calls">{formatInt(trace.toolCallCount)}</Row>
          {trace.publishedAt ? <Row label="Published">{formatDate(trace.publishedAt)}</Row> : null}
          <Row label="Size">{formatBytes(trace.sizeBytes)}</Row>
        </dl>
      </Section>

      <Section title="Tokens">
        <dl>
          <Row label="Input (uncached)">{formatTokens(trace.inputTokens)}</Row>
          <Row label="Output">{formatTokens(trace.outputTokens)}</Row>
          <Row label="Cache read">{formatTokens(trace.cacheReadTokens)}</Row>
          <Row label="Cache write">{formatTokens(trace.cacheWriteTokens)}</Row>
          <Row label="Reasoning">{formatTokens(trace.reasoningTokens)}</Row>
          <Row label="Total">{formatTokens(trace.totalTokens)}</Row>
          {trace.costUsd !== null ? (
            <Row label="Cost (reported)">{formatCost(trace.costUsd)}</Row>
          ) : null}
          {trace.estimatedCostUsd !== null ? (
            <Row label="Cost (estimated)">{formatEstimatedCost(trace.estimatedCostUsd)}</Row>
          ) : null}
        </dl>
        {trace.estimatedCostUsd !== null ? (
          <p className="mt-1 text-xs text-fg-subtle">
            Estimated from token counts at API list prices; subscriptions, discounts and batch or
            priority tiers are not reflected.
          </p>
        ) : null}
        {trace.costUnpricedModels.length ? (
          <p className="mt-1 text-xs text-fg-subtle">
            {trace.estimatedCostUsd !== null ? "Estimate excludes" : "No price found for"}:{" "}
            <span className="font-mono break-all">{trace.costUnpricedModels.join(", ")}</span>
          </p>
        ) : null}
      </Section>

      {trace.status === "published" ? (
        <Section title="Community">
          <dl>
            <Row label="Votes">
              ▲ {trace.upvotes} · ▼ {trace.downvotes}
            </Row>
            <Row label="Quality">{formatQuality(trace.quality)}</Row>
            <Row label="Downloads">{formatInt(trace.downloadCount)}</Row>
          </dl>
        </Section>
      ) : null}

      {toolKinds.length || trace.languages.length ? (
        <Section title="Tools & languages">
          {toolKinds.length ? (
            <div className="mb-2 flex flex-wrap gap-1">
              {toolKinds.map(([k, n]) => (
                <Badge key={k} tone="info">
                  {k} <span className="tabular-nums opacity-70">{n}</span>
                </Badge>
              ))}
            </div>
          ) : null}
          {trace.languages.length ? (
            <div className="flex flex-wrap gap-1">
              {trace.languages.map((l) => (
                <Badge key={l} tone="outline">
                  {l}
                </Badge>
              ))}
            </div>
          ) : null}
        </Section>
      ) : null}

      <Section title={`Redactions (${formatInt(totalRedactions)})`}>
        {redactions.length ? (
          <div className="flex flex-wrap gap-1">
            {redactions.map(([cat, n]) => {
              const tone = categoryTone(cat.toUpperCase());
              return (
                <Badge key={cat} tone={tone === "neutral" ? "neutral" : tone}>
                  {cat.replace(/_/g, " ")} <span className="tabular-nums opacity-70">{n}</span>
                </Badge>
              );
            })}
          </div>
        ) : (
          <p className="text-sm text-fg-muted">None reported.</p>
        )}
        {trace.redactorVersions.length ? (
          <p className="mt-2 text-xs text-fg-subtle">Passes: {trace.redactorVersions.join(", ")}</p>
        ) : null}
      </Section>

      {trace.riskFlags.length ? (
        <Section title="Risk flags">
          <ul className="flex flex-col gap-1.5">
            {trace.riskFlags.map((f) => (
              <li key={`${f.code}-${f.message}`} className="flex items-start gap-2 text-sm">
                <Badge
                  tone={
                    f.severity === "high" ? "danger" : f.severity === "warn" ? "warn" : "neutral"
                  }
                >
                  {f.severity}
                </Badge>
                <span className="text-fg-muted">{f.message}</span>
              </li>
            ))}
          </ul>
        </Section>
      ) : null}

      <p className="text-xs text-fg-subtle">
        License:{" "}
        <a
          href="https://creativecommons.org/publicdomain/zero/1.0/"
          className="underline"
          rel="noopener noreferrer"
          target="_blank"
        >
          CC0-1.0
        </a>{" "}
        · revision {trace.revision}
      </p>
    </div>
  );
}
