import type { UsageWindow } from "@traces-host/agent-protocol";
import type { Metadata } from "next";
import { SettingsSection } from "@/components/settings/section";
import { Callout } from "@/components/ui/callout";
import { cn } from "@/lib/cn";
import { formatDuration, formatInt, formatMicros, formatTokens, formatUsd } from "@/lib/format";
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

export default async function UsagePage() {
  const { user } = await requirePageUser("/settings/usage");
  const services = await getServices();
  const [usage, byModel, snapshot] = await Promise.all([
    services.inference.usageFor(user.id),
    services.inference.recentUsageByModel(user.id, 7),
    services.inference.loadSnapshot(),
  ]);
  const now = new Date();
  const modelName = (id: string) => snapshot.models.get(id)?.name ?? id;
  const totalMicros = byModel.reduce((n, r) => n + r.costMicros, 0);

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
                  </tr>
                ))}
              </tbody>
              <tfoot className="border-t border-border bg-bg-subtle tabular-nums">
                <tr>
                  <th scope="row" colSpan={5} className="px-3 py-2 text-left font-medium">
                    Total
                  </th>
                  <td className="px-3 py-2 text-right font-medium">{formatMicros(totalMicros)}</td>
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
