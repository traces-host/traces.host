import { PRICES_GENERATED_AT, PRICING_VERSION } from "@traces-host/pricing";
import type { Metadata } from "next";
import Link from "next/link";
import { AdminForm } from "@/components/admin/admin-form";
import { StatusBadge } from "@/components/trace/trace-card";
import { Badge } from "@/components/ui/badge";
import { Input, Select } from "@/components/ui/input";
import { formatRelative } from "@/lib/format";
import { getServices } from "@/server/context";
import { requirePageUser } from "@/server/pages";

export const metadata: Metadata = { title: "Admin", robots: { index: false } };

const REMOVAL_OPTIONS = [
  ["pii", "Personal data"],
  ["spam", "Spam"],
  ["malicious", "Malicious"],
  ["copyright", "Copyright"],
  ["other", "Other"],
] as const;

function RemoveForm({ traceId }: { traceId: string }) {
  return (
    <AdminForm
      op="remove"
      hidden={{ traceId }}
      submitLabel="Remove"
      variant="danger"
      confirm="Remove this trace permanently from public view?"
    >
      <Select name="reason" defaultValue="pii" aria-label="Removal reason" className="w-36">
        {REMOVAL_OPTIONS.map(([v, l]) => (
          <option key={v} value={v}>
            {l}
          </option>
        ))}
      </Select>
    </AdminForm>
  );
}

export default async function AdminPage() {
  const { viewer } = await requirePageUser("/admin", { admin: true });
  const services = await getServices();
  const [reports, quarantined] = await Promise.all([
    services.moderation.listReports(viewer, { limit: 100 }),
    services.moderation.listQuarantined(viewer, 100),
  ]);
  const traceIds = [
    ...new Set([
      ...reports.map((r) => r.traceId).filter((x): x is string => Boolean(x)),
      ...quarantined.map((t) => t.id),
    ]),
  ];
  const views = new Map(
    (
      await Promise.all(
        traceIds.map((id) =>
          services.traces
            .get(id, viewer)
            .then((v) => [id, v] as const)
            .catch(() => null),
        ),
      )
    ).filter((x): x is NonNullable<typeof x> => x !== null),
  );

  return (
    <div className="flex flex-col gap-10">
      <header className="flex flex-col gap-1">
        <h1 className="text-2xl font-semibold tracking-tight">Moderation</h1>
        <p className="text-sm text-fg-muted">Every action is written to the audit log.</p>
      </header>

      <section aria-labelledby="reports-h" className="flex flex-col gap-3">
        <h2 id="reports-h" className="text-lg font-semibold">
          Open reports ({reports.length})
        </h2>
        {reports.length ? (
          <ul className="flex flex-col gap-3">
            {reports.map((r) => {
              const v = r.traceId ? views.get(r.traceId) : undefined;
              return (
                <li key={r.id} className="flex flex-col gap-2 rounded-xl border border-border p-4">
                  <div className="flex flex-wrap items-center gap-2 text-sm">
                    <Badge tone={r.reason.endsWith("_leak") ? "danger" : "warn"}>{r.reason}</Badge>
                    {r.status === "auto_quarantined" ? (
                      <Badge tone="info">auto-quarantined</Badge>
                    ) : null}
                    <span className="text-fg-subtle">
                      {formatRelative(r.createdAt.toISOString())}
                    </span>
                    <span className="font-mono text-xs text-fg-subtle">{r.id}</span>
                  </div>
                  {v ? (
                    <p className="text-sm">
                      <Link href={`/t/${v.trace.id}`} className="font-medium hover:underline">
                        {v.trace.title || "Untitled trace"}
                      </Link>{" "}
                      <span className="text-fg-muted">by @{v.author.username}</span>{" "}
                      <StatusBadge status={v.trace.status} />
                    </p>
                  ) : (
                    <p className="text-sm text-fg-muted">Trace deleted.</p>
                  )}
                  {r.details ? (
                    <p className="text-sm whitespace-pre-line text-fg-muted">“{r.details}”</p>
                  ) : null}
                  <div className="flex flex-wrap gap-2">
                    <AdminForm
                      op="resolve"
                      hidden={{ reportId: r.id, resolution: "actioned" }}
                      submitLabel="Mark actioned"
                    />
                    <AdminForm
                      op="resolve"
                      hidden={{ reportId: r.id, resolution: "dismissed" }}
                      submitLabel="Dismiss"
                      variant="ghost"
                    />
                    {v && v.trace.status === "published" ? (
                      <AdminForm
                        op="quarantine"
                        hidden={{ traceId: v.trace.id, note: `report ${r.id}` }}
                        submitLabel="Quarantine"
                      />
                    ) : null}
                    {v && v.trace.status !== "removed" ? <RemoveForm traceId={v.trace.id} /> : null}
                  </div>
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="text-sm text-fg-muted">No open reports.</p>
        )}
      </section>

      <section aria-labelledby="q-h" className="flex flex-col gap-3">
        <h2 id="q-h" className="text-lg font-semibold">
          Quarantined traces ({quarantined.length})
        </h2>
        {quarantined.length ? (
          <ul className="flex flex-col gap-3">
            {quarantined.map((t) => {
              const v = views.get(t.id);
              return (
                <li key={t.id} className="flex flex-col gap-2 rounded-xl border border-border p-4">
                  <p className="text-sm">
                    <Link href={`/t/${t.id}`} className="font-medium hover:underline">
                      {t.title || "Untitled trace"}
                    </Link>{" "}
                    {v ? <span className="text-fg-muted">by @{v.author.username}</span> : null}{" "}
                    <span className="text-fg-subtle">
                      · {t.quarantinedAt ? formatRelative(t.quarantinedAt.toISOString()) : ""}
                    </span>
                  </p>
                  {t.quarantineReason ? (
                    <p className="text-sm text-fg-muted">Reason: {t.quarantineReason}</p>
                  ) : null}
                  <div className="flex flex-wrap gap-2">
                    <AdminForm op="restore" hidden={{ traceId: t.id }} submitLabel="Restore" />
                    <RemoveForm traceId={t.id} />
                  </div>
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="text-sm text-fg-muted">Nothing in quarantine.</p>
        )}
      </section>

      <section aria-labelledby="users-h" className="grid gap-4 md:grid-cols-2">
        <h2 id="users-h" className="text-lg font-semibold md:col-span-2">
          Users and votes
        </h2>
        <div className="flex flex-col gap-2 rounded-xl border border-border p-4">
          <h3 className="font-medium">Ban</h3>
          <AdminForm
            op="ban"
            submitLabel="Ban"
            variant="danger"
            confirm="Ban this user? Their traces disappear from search and their votes stop counting."
          >
            <Input
              name="username"
              placeholder="username"
              required
              aria-label="Username to ban"
              className="w-36"
            />
            <Input
              name="note"
              placeholder="reason"
              required
              aria-label="Ban reason"
              className="w-44"
            />
          </AdminForm>
          <AdminForm op="unban" submitLabel="Unban">
            <Input
              name="username"
              placeholder="username"
              required
              aria-label="Username to unban"
              className="w-36"
            />
          </AdminForm>
        </div>
        <div className="flex flex-col gap-2 rounded-xl border border-border p-4">
          <h3 className="font-medium">Void votes</h3>
          <AdminForm
            op="voidUserVotes"
            submitLabel="Void votes cast by user"
            confirm="Void every vote this user cast?"
          >
            <Input
              name="username"
              placeholder="username"
              required
              aria-label="Voter username"
              className="w-36"
            />
          </AdminForm>
          <AdminForm
            op="voidTraceVotes"
            submitLabel="Void votes on trace"
            confirm="Void every vote on this trace?"
          >
            <Input
              name="traceId"
              placeholder="trace id"
              required
              aria-label="Trace id"
              className="w-44"
            />
          </AdminForm>
        </div>
      </section>

      <section aria-labelledby="pricing-h" className="flex flex-col gap-3">
        <h2 id="pricing-h" className="text-lg font-semibold">
          Cost estimates
        </h2>
        <div className="flex flex-col gap-2 rounded-xl border border-border p-4">
          <p className="text-sm text-fg-muted">
            Price list from {PRICES_GENERATED_AT} (
            <span className="font-mono text-xs">{PRICING_VERSION}</span>). Traces estimated with an
            older price list are re-estimated daily; run it now after a deploy that refreshed
            prices.
          </p>
          <AdminForm
            op="recomputePricing"
            submitLabel="Recompute stale estimates"
            confirm="Re-estimate every trace priced with an older price list?"
          />
        </div>
      </section>
    </div>
  );
}
