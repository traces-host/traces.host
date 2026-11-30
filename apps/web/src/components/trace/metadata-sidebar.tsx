import type { TraceDetail } from "@traces-host/api-contract";
import type { ReactNode } from "react";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/cn";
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
    <div className="flex items-baseline justify-between gap-4 py-1">
      <dt className="shrink-0 text-on-surface-subtle">{label}</dt>
      <dd className="min-w-0 text-right text-on-surface tabular-nums">{children}</dd>
    </div>
  );
}

function Section({
  title,
  aside,
  children,
}: {
  title: string;
  aside?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="border-t border-outline-variant pt-4 first:border-t-0 first:pt-0">
      <div className="mb-2 flex items-baseline justify-between gap-2">
        <h2 className="text-title-small text-on-surface">{title}</h2>
        {aside ? (
          <span className="text-body-small text-on-surface-subtle tabular-nums">{aside}</span>
        ) : null}
      </div>
      {children}
    </section>
  );
}

const TOKEN_PARTS = [
  { key: "inputTokens", label: "Input", color: "bg-on-surface/70" },
  { key: "outputTokens", label: "Output", color: "bg-primary" },
  { key: "cacheReadTokens", label: "Cache read", color: "bg-on-surface/20" },
  { key: "cacheWriteTokens", label: "Cache write", color: "bg-on-surface/40" },
] as const;

function TokenBreakdown({ trace }: { trace: TraceDetail }) {
  const parts = TOKEN_PARTS.map((p) => ({ ...p, value: trace[p.key] })).filter(
    (p): p is typeof p & { value: number } => p.value !== null && p.value > 0,
  );
  const sum = parts.reduce((s, p) => s + p.value, 0);
  return (
    <div className="flex flex-col gap-3">
      {sum > 0 ? (
        <div
          className="flex h-1.5 gap-px overflow-hidden rounded-full bg-surface-container"
          aria-hidden="true"
        >
          {parts.map((p) => (
            <span
              key={p.key}
              className={p.color}
              style={{ width: `${Math.max(1, (p.value / sum) * 100)}%` }}
            />
          ))}
        </div>
      ) : null}
      <dl>
        {parts.map((p) => (
          <div key={p.key} className="flex items-center justify-between gap-4 py-1">
            <dt className="flex items-center gap-2 text-on-surface-subtle">
              <span aria-hidden="true" className={cn("h-2 w-2 rounded-[2px]", p.color)} />
              {p.label}
            </dt>
            <dd className="tabular-nums">{formatTokens(p.value)}</dd>
          </div>
        ))}
        {trace.reasoningTokens ? (
          <Row label="of which reasoning">{formatTokens(trace.reasoningTokens)}</Row>
        ) : null}
        {trace.costUsd !== null ? (
          <Row label="Cost (reported)">{formatCost(trace.costUsd)}</Row>
        ) : null}
        {trace.estimatedCostUsd !== null ? (
          <Row label="Cost (estimated)">{formatEstimatedCost(trace.estimatedCostUsd)}</Row>
        ) : null}
      </dl>
      {trace.estimatedCostUsd !== null || trace.costUnpricedModels.length ? (
        <div className="flex flex-col gap-1 text-body-small text-on-surface-subtle">
          {trace.estimatedCostUsd !== null ? (
            <p>
              Estimated from token counts at API list prices; subscriptions, discounts and batch or
              priority tiers are not reflected.
            </p>
          ) : null}
          {trace.costUnpricedModels.length ? (
            <p>
              {trace.estimatedCostUsd !== null ? "Estimate excludes" : "No price found for"}:{" "}
              <span className="font-mono break-all">{trace.costUnpricedModels.join(", ")}</span>
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

const TONE_DOT = {
  danger: "bg-error",
  warn: "bg-warning",
  info: "bg-info",
  neutral: "bg-on-surface-subtle",
} as const;

/** Trace facts: agent, models, tokens (incl. cache/reasoning), cost, tools, redactions, risk flags. */
export function MetadataSidebar({ trace }: { trace: TraceDetail }) {
  const redactions = Object.entries(trace.redactionCounts)
    .filter(([, n]) => (n ?? 0) > 0)
    .sort((a, b) => (b[1] ?? 0) - (a[1] ?? 0));
  const totalRedactions = redactions.reduce((s, [, n]) => s + (n ?? 0), 0);
  const toolKinds = Object.entries(trace.toolKinds).sort((a, b) => b[1] - a[1]);
  const maxTool = toolKinds[0]?.[1] ?? 0;
  const published = trace.status === "published";

  return (
    <div className="flex flex-col gap-5 text-body-medium">
      <Section title="Session">
        <dl>
          <Row label="Agent">
            <span className="inline-flex items-center gap-1.5">
              <AgentBadge agent={trace.agent} />
              {trace.agentVersion ? (
                <span className="font-mono text-body-small text-on-surface-subtle">
                  {trace.agentVersion}
                </span>
              ) : null}
            </span>
          </Row>
          {trace.models.length ? (
            <Row label={trace.models.length === 1 ? "Model" : "Models"}>
              <span className="flex flex-col items-end gap-0.5">
                {trace.models.map((m) => (
                  <span key={m} className="font-mono text-body-small break-all">
                    {m}
                  </span>
                ))}
              </span>
            </Row>
          ) : null}
          <Row label="Duration">{formatDuration(trace.durationMs)}</Row>
          <Row label="Turns">{formatInt(trace.turnCount)}</Row>
          <Row label="Tool calls">{formatInt(trace.toolCallCount)}</Row>
          {published ? <Row label="Quality">{formatQuality(trace.quality)}</Row> : null}
          {published ? <Row label="Downloads">{formatInt(trace.downloadCount)}</Row> : null}
          {trace.publishedAt ? <Row label="Published">{formatDate(trace.publishedAt)}</Row> : null}
          <Row label="Size">{formatBytes(trace.sizeBytes)}</Row>
        </dl>
      </Section>

      <Section title="Tokens" aside={formatTokens(trace.totalTokens)}>
        <TokenBreakdown trace={trace} />
      </Section>

      {toolKinds.length || trace.languages.length ? (
        <Section title="Tools">
          {toolKinds.length ? (
            <ul className="flex flex-col gap-1.5">
              {toolKinds.map(([k, n]) => (
                <li key={k} className="grid grid-cols-[5rem_1fr_auto] items-center gap-3">
                  <span className="truncate text-on-surface-subtle">{k}</span>
                  <span
                    className="h-1 overflow-hidden rounded-full bg-surface-container"
                    aria-hidden="true"
                  >
                    <span
                      className="block h-full rounded-full bg-on-surface/35"
                      style={{ width: `${maxTool ? (n / maxTool) * 100 : 0}%` }}
                    />
                  </span>
                  <span className="text-right tabular-nums">{formatInt(n)}</span>
                </li>
              ))}
            </ul>
          ) : null}
          {trace.languages.length ? (
            <div className="mt-3 flex flex-wrap gap-1">
              {trace.languages.map((l) => (
                <Badge key={l} tone="outline">
                  {l}
                </Badge>
              ))}
            </div>
          ) : null}
        </Section>
      ) : null}

      <Section title="Redactions" aside={formatInt(totalRedactions)}>
        {redactions.length ? (
          <ul className="flex flex-col">
            {redactions.map(([cat, n]) => (
              <li key={cat} className="flex items-center justify-between gap-3 py-1">
                <span className="flex min-w-0 items-center gap-2 text-on-surface-subtle">
                  <span
                    aria-hidden="true"
                    className={cn(
                      "h-1.5 w-1.5 shrink-0 rounded-full",
                      TONE_DOT[categoryTone(cat.toUpperCase())],
                    )}
                  />
                  <span className="truncate">{cat.replace(/_/g, " ")}</span>
                </span>
                <span className="tabular-nums">{formatInt(n ?? 0)}</span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-on-surface-subtle">None reported.</p>
        )}
        {trace.redactorVersions.length ? (
          <p className="mt-2 text-body-small text-on-surface-subtle">
            Passes: {trace.redactorVersions.join(", ")}
          </p>
        ) : null}
      </Section>

      {trace.riskFlags.length ? (
        <Section title="Risk flags" aside={trace.riskFlags.length}>
          <ul className="flex flex-col gap-2">
            {trace.riskFlags.map((f) => (
              <li key={`${f.code}-${f.message}`} className="flex items-start gap-2">
                <span
                  aria-hidden="true"
                  className={cn(
                    "mt-[7px] h-1.5 w-1.5 shrink-0 rounded-full",
                    f.severity === "high"
                      ? "bg-error"
                      : f.severity === "warn"
                        ? "bg-warning"
                        : "bg-on-surface-subtle",
                  )}
                />
                <span className="text-on-surface-variant">
                  <span className="sr-only">{f.severity}: </span>
                  {f.message}
                </span>
              </li>
            ))}
          </ul>
        </Section>
      ) : null}

      <p className="border-t border-outline-variant pt-4 text-body-small text-on-surface-subtle">
        <a
          href="https://creativecommons.org/publicdomain/zero/1.0/"
          className="underline decoration-outline hover:text-on-surface"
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
