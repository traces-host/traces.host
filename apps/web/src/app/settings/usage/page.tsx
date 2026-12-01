import type { UsageWindow } from "@traces-host/agent-protocol";
import { CREDIT_RULES, type CreditService } from "@traces-host/core-server";
import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { SettingsSection } from "@/components/settings/section";
import { Badge } from "@/components/ui/badge";
import { Callout } from "@/components/ui/callout";
import { cn } from "@/lib/cn";
import {
  creditEventAmount,
  creditEventLabel,
  goneTraceIds,
  LOT_STATUS_BADGES,
  lotSourceLabel,
} from "@/lib/credit";
import {
  formatDate,
  formatDuration,
  formatInt,
  formatMicros,
  formatTokens,
  formatUsd,
} from "@/lib/format";
import { spentShare } from "@/lib/usage";
import { getServices } from "@/server/context";
import { requirePageUser } from "@/server/pages";

export const metadata: Metadata = { title: "Usage · Settings", robots: { index: false } };

const WINDOW_LABELS: Record<UsageWindow["kind"], { title: string; span: string }> = {
  "5h": { title: "5-hour window", span: "5 hours" },
  week: { title: "Weekly window", span: "7 days" },
};

function WindowCard({ w, now }: { w: UsageWindow; now: Date }) {
  const label = WINDOW_LABELS[w.kind];
  const share = spentShare(w);
  const resetsIn = w.resetsAt ? new Date(w.resetsAt).getTime() - now.getTime() : null;
  const pct = share === null ? null : Math.round(share * 100);
  return (
    <div className="flex flex-col gap-3 rounded-lg border border-border p-4">
      <div className="flex items-baseline justify-between gap-3">
        <h3 className="text-sm font-medium">{label.title}</h3>
        <span className="text-sm tabular-nums text-fg-muted">
          <span className="font-medium text-fg">{formatUsd(w.spentUsd)}</span>
          {w.limitUsd === null ? " spent · no limit" : ` of ${formatUsd(w.limitUsd)}`}
        </span>
      </div>
      {pct !== null ? (
        <div
          role="progressbar"
          aria-label={`${label.title} spent`}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={pct}
          className="h-2 overflow-hidden rounded-full bg-bg-muted"
        >
          <div
            className={cn(
              "h-full rounded-full transition-[width]",
              pct >= 100 ? "bg-danger" : pct >= 80 ? "bg-warn" : "bg-accent",
            )}
            style={{ width: `${pct}%` }}
          />
        </div>
      ) : null}
      <p className="text-xs leading-5 text-fg-subtle">
        {resetsIn !== null && resetsIn > 0
          ? `Resets in ${formatDuration(resetsIn)}.`
          : `No active window. A new ${label.span} window starts with your next request.`}
        {pct !== null && pct >= 100 ? " Limit reached until then." : ""}
      </p>
    </div>
  );
}

type CreditSummary = Awaited<ReturnType<CreditService["summary"]>>;

const th = "px-3 py-2 font-medium";
const td = "px-3 py-2";

function DateCell({ date }: { date: Date }) {
  return (
    <td className={`${td} whitespace-nowrap`}>
      <time dateTime={date.toISOString()}>{formatDate(date)}</time>
    </td>
  );
}

function Stat({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-0.5 rounded-lg border border-border p-4">
      <dt className="text-xs text-fg-muted">{label}</dt>
      <dd className="text-lg font-medium tabular-nums">{children}</dd>
    </div>
  );
}

/** Link to one of the owner's traces, or a note when it's gone (credit rows outlive traces). */
function TraceLink({ traceId, gone }: { traceId: string | null; gone: Set<string> }) {
  if (!traceId) return <span className="text-fg-subtle">—</span>;
  if (gone.has(traceId)) return <span className="text-fg-subtle">Deleted trace</span>;
  return (
    <Link href={`/t/${encodeURIComponent(traceId)}`} className="text-fg-muted hover:text-fg">
      View trace
    </Link>
  );
}

/**
 * Balance, debt, lots and history. The automatic debt clearing rule is deliberately not shown
 * (docs/AGENT_PLAN.md §9.2).
 */
function CreditSection({ credit }: { credit: CreditSummary }) {
  const gone = goneTraceIds(credit.events);
  const empty = credit.lots.length === 0 && credit.events.length === 0;
  const R = CREDIT_RULES;
  return (
    <SettingsSection
      id="credit-h"
      title="Traces Code credit"
      description={`Publishing a Traces Code session earns credit, spent before your usage windows. Credit expires ${R.expiryDays} days after you get it. Unpublishing a session that earned credit takes back ${R.clawbackBps.unpublish / 100}% of it each time, deleting it ${R.clawbackBps.delete / 100}%.`}
    >
      <dl className="grid gap-3 sm:grid-cols-3">
        <Stat label="Balance">{formatMicros(credit.balanceMicros)}</Stat>
        <Stat label="Debt">{formatMicros(credit.debtMicros)}</Stat>
        <Stat label="Next expiry">
          {credit.nextExpiry ? (
            <>
              {formatMicros(credit.nextExpiry.micros)}{" "}
              <span className="text-sm font-normal text-fg-muted">
                on{" "}
                <time dateTime={credit.nextExpiry.at.toISOString()}>
                  {formatDate(credit.nextExpiry.at)}
                </time>
              </span>
            </>
          ) : (
            "—"
          )}
        </Stat>
      </dl>
      {credit.debtMicros > 0 ? (
        <p className="text-xs leading-5 text-fg-subtle">
          Debt is credit taken back after it was already spent. It is repaid from credit you earn
          later and never affects your usage windows.
        </p>
      ) : null}
      {empty ? (
        <p className="rounded-lg border border-dashed border-border-strong px-6 py-8 text-center text-sm text-fg-muted">
          No credit yet. Publish a Traces Code session to earn some.
        </p>
      ) : null}
      {credit.lots.length ? (
        <div className="overflow-x-auto rounded-lg border border-border">
          <table className="w-full text-sm">
            <caption className="sr-only">Credit lots</caption>
            <thead className="bg-bg-subtle text-left text-xs text-fg-muted">
              <tr>
                <th scope="col" className={th}>
                  Received
                </th>
                <th scope="col" className={th}>
                  From
                </th>
                <th scope="col" className={`${th} text-right`}>
                  Amount
                </th>
                <th scope="col" className={`${th} text-right`}>
                  Left
                </th>
                <th scope="col" className={th}>
                  Status
                </th>
                <th scope="col" className={th}>
                  Expires
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border tabular-nums">
              {credit.lots.map((l) => {
                const st = LOT_STATUS_BADGES[l.status];
                return (
                  <tr key={l.id}>
                    <DateCell date={l.createdAt} />
                    <td className={td}>
                      <span className="block">{lotSourceLabel(l.source)}</span>
                      {l.traceId ? (
                        <span className="block text-xs">
                          <TraceLink traceId={l.traceId} gone={gone} />
                        </span>
                      ) : null}
                    </td>
                    <td className={`${td} text-right`}>{formatMicros(l.amountMicros)}</td>
                    <td className={`${td} text-right`}>{formatMicros(l.remainingMicros)}</td>
                    <td className={td}>
                      <Badge tone={st.tone}>{st.label}</Badge>
                    </td>
                    <DateCell date={l.expiresAt} />
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : null}
      {credit.events.length ? (
        <div className="overflow-x-auto rounded-lg border border-border">
          <table className="w-full text-sm">
            <caption className="sr-only">Credit history</caption>
            <thead className="bg-bg-subtle text-left text-xs text-fg-muted">
              <tr>
                <th scope="col" className={th}>
                  Date
                </th>
                <th scope="col" className={th}>
                  Event
                </th>
                <th scope="col" className={`${th} text-right`}>
                  Amount
                </th>
                <th scope="col" className={th}>
                  Trace
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border tabular-nums">
              {credit.events.map((e) => (
                <tr key={e.id}>
                  <DateCell date={e.createdAt} />
                  <td className={td}>
                    <span className="block">{creditEventLabel(e.kind)}</span>
                    {e.kind === "earn" && e.tokens ? (
                      <span className="block text-xs text-fg-subtle">
                        {formatTokens(e.tokens)} tokens counted
                      </span>
                    ) : null}
                    {e.toDebtMicros > 0 ? (
                      <span className="block text-xs text-fg-subtle">
                        {formatMicros(e.fromCreditMicros)} from your balance,{" "}
                        {formatMicros(e.toDebtMicros)} added to debt
                      </span>
                    ) : null}
                  </td>
                  <td className={`${td} text-right whitespace-nowrap`}>
                    {creditEventAmount(e.kind, e.amountMicros)}
                  </td>
                  <td className={td}>
                    <TraceLink traceId={e.traceId} gone={gone} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </SettingsSection>
  );
}

export default async function UsagePage() {
  const { user, viewer } = await requirePageUser("/settings/usage");
  const services = await getServices();
  const [usage, byModel, snapshot, credit] = await Promise.all([
    services.inference.usageFor(user.id),
    services.inference.recentUsageByModel(user.id, 7),
    services.inference.loadSnapshot(),
    services.credit.summary(viewer),
  ]);
  const now = new Date();
  const modelName = (id: string) => snapshot.models.get(id)?.name ?? id;
  const totalMicros = byModel.reduce((n, r) => n + r.costMicros, 0);
  const totalCreditMicros = byModel.reduce((n, r) => n + r.creditMicros, 0);
  // Only worth a column once some of the spend was paid from credit.
  const showCredit = totalCreditMicros > 0;

  return (
    <div className="flex flex-col gap-8">
      <SettingsSection
        id="limits-h"
        title="Traces Code inference"
        description="Inference in Traces Code is free for you. These budgets keep it fair: each window starts with your first request and resets when it elapses."
      >
        {usage && !usage.enabled ? (
          <Callout tone="neutral" title="Inference is turned off">
            <p>Traces Code inference is currently disabled on traces.host.</p>
          </Callout>
        ) : null}
        {usage?.blocked ? (
          <Callout tone="warn" title="Inference is blocked for your account">
            <p>Traces Code can't run models for you right now.</p>
          </Callout>
        ) : null}
        <div className="grid gap-3 sm:grid-cols-2">
          {(usage?.windows ?? []).map((w) => (
            <WindowCard key={w.kind} w={w} now={now} />
          ))}
        </div>
        <p className="text-xs leading-5 text-fg-subtle">
          Only token counts and costs are stored for inference, never your prompts or responses.
        </p>
      </SettingsSection>

      <CreditSection credit={credit} />

      <SettingsSection
        id="models-h"
        title="Last 7 days"
        description="Requests and tokens by model, priced at the rates shown in Traces Code."
      >
        {byModel.length ? (
          <div className="overflow-x-auto rounded-lg border border-border">
            <table className="w-full text-sm">
              <thead className="bg-bg-subtle text-left text-xs text-fg-muted">
                <tr>
                  <th scope="col" className="px-3 py-2 font-medium">
                    Model
                  </th>
                  <th scope="col" className="px-3 py-2 text-right font-medium">
                    Requests
                  </th>
                  <th scope="col" className="px-3 py-2 text-right font-medium">
                    Input
                  </th>
                  <th scope="col" className="px-3 py-2 text-right font-medium">
                    Output
                  </th>
                  <th scope="col" className="px-3 py-2 text-right font-medium">
                    Cache
                  </th>
                  <th scope="col" className="px-3 py-2 text-right font-medium">
                    Cost
                  </th>
                  {showCredit ? (
                    <th scope="col" className="px-3 py-2 text-right font-medium">
                      Paid by credit
                    </th>
                  ) : null}
                </tr>
              </thead>
              <tbody className="divide-y divide-border tabular-nums">
                {byModel.map((r) => (
                  <tr key={r.modelId}>
                    <td className="px-3 py-2">
                      <span className="block truncate">{modelName(r.modelId)}</span>
                    </td>
                    <td className="px-3 py-2 text-right">{formatInt(r.requests)}</td>
                    <td className="px-3 py-2 text-right">{formatTokens(r.inputTokens)}</td>
                    <td className="px-3 py-2 text-right">{formatTokens(r.outputTokens)}</td>
                    <td
                      className="px-3 py-2 text-right"
                      title={`${formatInt(r.cacheReadTokens)} read, ${formatInt(r.cacheWriteTokens)} written`}
                    >
                      {formatTokens(r.cacheReadTokens + r.cacheWriteTokens)}
                    </td>
                    <td className="px-3 py-2 text-right">{formatMicros(r.costMicros)}</td>
                    {showCredit ? (
                      <td className="px-3 py-2 text-right">{formatMicros(r.creditMicros)}</td>
                    ) : null}
                  </tr>
                ))}
              </tbody>
              <tfoot className="border-t border-border bg-bg-subtle tabular-nums">
                <tr>
                  <th scope="row" colSpan={5} className="px-3 py-2 text-left font-medium">
                    Total
                  </th>
                  <td className="px-3 py-2 text-right font-medium">{formatMicros(totalMicros)}</td>
                  {showCredit ? (
                    <td className="px-3 py-2 text-right font-medium">
                      {formatMicros(totalCreditMicros)}
                    </td>
                  ) : null}
                </tr>
              </tfoot>
            </table>
          </div>
        ) : (
          <p className="rounded-lg border border-dashed border-border-strong px-6 py-8 text-center text-sm text-fg-muted">
            No Traces Code requests in the last 7 days.
          </p>
        )}
      </SettingsSection>
    </div>
  );
}
