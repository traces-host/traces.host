"use client";

import type { TraceDetail } from "@traces-host/api-contract";
import { type ReactNode, useState } from "react";
import { cn } from "@/lib/cn";
import { formatCost, formatEstimatedCost, formatTokens } from "@/lib/format";

const TOKEN_PARTS = [
  { key: "inputTokens", label: "Input", color: "bg-fg/70" },
  { key: "outputTokens", label: "Output", color: "bg-accent" },
  { key: "cacheReadTokens", label: "Cache read", color: "bg-fg/20" },
  { key: "cacheWriteTokens", label: "Cache write", color: "bg-fg/40" },
] as const;

export type TokenPartKey = (typeof TOKEN_PARTS)[number]["key"];

export interface TokenBarSegment {
  key: TokenPartKey;
  color: string;
  /** Percentage of the bar, rescaled over the visible parts only (min 1 so tiny parts stay visible). */
  widthPct: number;
}

/** Bar segments for the parts not in `hidden`, sized relative to each other. */
export function tokenBarSegments(
  parts: readonly { key: TokenPartKey; color: string; value: number }[],
  hidden: ReadonlySet<TokenPartKey>,
): TokenBarSegment[] {
  const visible = parts.filter((p) => !hidden.has(p.key));
  const sum = visible.reduce((s, p) => s + p.value, 0);
  if (sum <= 0) return [];
  return visible.map((p) => ({
    key: p.key,
    color: p.color,
    widthPct: Math.max(1, (p.value / sum) * 100),
  }));
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-4 py-1">
      <dt className="shrink-0 text-fg-subtle">{label}</dt>
      <dd className="min-w-0 text-right text-fg tabular-nums">{children}</dd>
    </div>
  );
}

/** Token mix bar + legend; clicking a legend row hides/shows that part in the bar. */
export function TokenBreakdown({ trace }: { trace: TraceDetail }) {
  const [hidden, setHidden] = useState<ReadonlySet<TokenPartKey>>(() => new Set());
  const parts = TOKEN_PARTS.map((p) => ({ ...p, value: trace[p.key] })).filter(
    (p): p is typeof p & { value: number } => p.value !== null && p.value > 0,
  );
  const hasTokens = parts.length > 0;
  const segments = tokenBarSegments(parts, hidden);

  const toggle = (key: TokenPartKey) =>
    setHidden((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  return (
    <div className="flex flex-col gap-3">
      {hasTokens ? (
        <div
          className="flex h-1.5 gap-px overflow-hidden rounded-full bg-bg-muted"
          aria-hidden="true"
        >
          {segments.map((s) => (
            <span key={s.key} className={s.color} style={{ width: `${s.widthPct}%` }} />
          ))}
        </div>
      ) : null}
      <dl>
        {parts.map((p) => {
          const shown = !hidden.has(p.key);
          return (
            <div
              key={p.key}
              className={cn(
                "group relative flex items-center justify-between gap-4 py-1 transition-opacity",
                !shown && "opacity-50",
              )}
            >
              <dt>
                {/* The ::after overlay stretches the hit area across the whole row, value included. */}
                <button
                  type="button"
                  aria-pressed={shown}
                  title={shown ? `Hide ${p.label} in bar` : `Show ${p.label} in bar`}
                  onClick={() => toggle(p.key)}
                  className="flex cursor-pointer items-center gap-2 rounded-sm text-fg-subtle after:absolute after:inset-0 after:content-[''] group-hover:text-fg"
                >
                  <span
                    aria-hidden="true"
                    className={cn(
                      "h-2 w-2 rounded-[2px]",
                      shown ? p.color : "border border-fg-subtle bg-transparent",
                    )}
                  />
                  <span className={cn(!shown && "line-through")}>{p.label}</span>
                </button>
              </dt>
              <dd className="tabular-nums">{formatTokens(p.value)}</dd>
            </div>
          );
        })}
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
        <div className="flex flex-col gap-1 text-xs text-fg-subtle">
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
