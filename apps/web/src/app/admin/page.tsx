import { PRICES_GENERATED_AT, PRICING_VERSION } from "@traces-host/pricing";
import type { Metadata } from "next";
import Link from "next/link";
import { AdminForm } from "@/components/admin/admin-form";
import { StatusBadge } from "@/components/trace/trace-card";
import { Badge } from "@/components/ui/badge";
import { Card, cardClasses } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/empty-state";
import { Input, Select } from "@/components/ui/input";
import { PageHeader, SectionHeader } from "@/components/ui/page-header";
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
      <PageHeader title="Moderation" description="Every action is written to the audit log." />

      <section aria-labelledby="reports-h" className="flex flex-col gap-3">
        <SectionHeader id="reports-h" title={`Open reports (${reports.length})`} />
        {reports.length ? (
          <ul className={cardClasses({ className: "divide-y divide-outline-variant" })}>
            {reports.map((r) => {
              const v = r.traceId ? views.get(r.traceId) : undefined;
              return (
                <li key={r.id} className="flex flex-col gap-3 px-4 py-4">
                  <div className="flex flex-wrap items-center gap-2 text-body-medium">
                    <Badge tone={r.reason.endsWith("_leak") ? "danger" : "warn"}>{r.reason}</Badge>
                    {r.status === "auto_quarantined" ? (
                      <Badge tone="info">auto-quarantined</Badge>
                    ) : null}
                    <span className="text-on-surface-subtle">
                      {formatRelative(r.createdAt.toISOString())}
                    </span>
                    <span className="font-mono text-body-small text-on-surface-subtle">{r.id}</span>
                  </div>
                  {v ? (
                    <p className="text-body-large">
                      <Link href={`/t/${v.trace.id}`} className="font-medium hover:underline">
                        {v.trace.title || "Untitled trace"}
                      </Link>{" "}
                      <span className="text-on-surface-variant">by @{v.author.username}</span>{" "}
                      <StatusBadge status={v.trace.status} />
                    </p>
                  ) : (
                    <p className="text-body-medium text-on-surface-variant">Trace deleted.</p>
                  )}
                  {r.details ? (
                    <p className="border-l-4 border-outline-variant pl-3 text-body-medium whitespace-pre-line text-on-surface-variant">
                      {r.details}
                    </p>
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
          <EmptyState title="No open reports" className="py-8" />
        )}
      </section>

      <section aria-labelledby="q-h" className="flex flex-col gap-3">
        <SectionHeader id="q-h" title={`Quarantined traces (${quarantined.length})`} />
        {quarantined.length ? (
          <ul className={cardClasses({ className: "divide-y divide-outline-variant" })}>
            {quarantined.map((t) => {
              const v = views.get(t.id);
              return (
                <li key={t.id} className="flex flex-col gap-3 px-4 py-4">
                  <p className="text-body-large">
                    <Link href={`/t/${t.id}`} className="font-medium hover:underline">
                      {t.title || "Untitled trace"}
                    </Link>{" "}
                    {v ? (
                      <span className="text-on-surface-variant">by @{v.author.username}</span>
                    ) : null}{" "}
                    <span className="text-on-surface-subtle">
                      · {t.quarantinedAt ? formatRelative(t.quarantinedAt.toISOString()) : ""}
                    </span>
                  </p>
                  {t.quarantineReason ? (
                    <p className="text-body-medium text-on-surface-variant">
                      Reason: {t.quarantineReason}
                    </p>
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
          <EmptyState title="Nothing in quarantine" className="py-8" />
        )}
      </section>

      <section aria-labelledby="users-h" className="grid gap-4 md:grid-cols-2">
        <SectionHeader id="users-h" title="Users and votes" className="md:col-span-2" />
        <Card className="flex flex-col gap-3 p-4">
          <h3 className="text-title-medium">Ban</h3>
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
        </Card>
        <Card className="flex flex-col gap-3 p-4">
          <h3 className="text-title-medium">Void votes</h3>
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
        </Card>
      </section>

      <section aria-labelledby="pricing-h" className="flex flex-col gap-3">
        <SectionHeader id="pricing-h" title="Cost estimates" />
        <Card className="flex flex-col gap-3 p-4">
          <p className="text-body-medium text-on-surface-variant">
            Price list from {PRICES_GENERATED_AT} (
            <span className="font-mono text-body-small">{PRICING_VERSION}</span>). Traces estimated
            with an older price list are re-estimated daily; run it now after a deploy that
            refreshed prices.
          </p>
          <AdminForm
            op="recomputePricing"
            submitLabel="Recompute stale estimates"
            confirm="Re-estimate every trace priced with an older price list?"
          />
        </Card>
      </section>
    </div>
  );
}
