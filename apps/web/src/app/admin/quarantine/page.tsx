import type { Metadata } from "next";
import Link from "next/link";
import { QuarantineActions } from "@/components/admin/admin-actions";
import { QUARANTINE_SOURCE_LABELS } from "@/components/admin/admin-labels";
import { AdminList, AdminUserChip, TimeAgo } from "@/components/admin/admin-ui";
import { AgentBadge, MetaLine } from "@/components/trace/trace-card";
import { Badge, type BadgeTone } from "@/components/ui/badge";
import { EmptyState } from "@/components/ui/empty-state";
import { pluralize } from "@/lib/format";
import { getServices } from "@/server/context";
import { requirePageUser } from "@/server/pages";

export const metadata: Metadata = { title: "Quarantine · Admin", robots: { index: false } };

const LIMIT = 200;

const SOURCE_TONE: Record<string, BadgeTone> = {
  verification: "danger",
  report: "warn",
  self_report: "info",
  admin: "neutral",
};

export default async function AdminQuarantinePage() {
  const { viewer } = await requirePageUser("/admin/quarantine", { admin: true });
  const services = await getServices();
  const items = await services.moderation.listQuarantinedDetails(viewer, LIMIT);

  if (!items.length)
    return (
      <EmptyState title="Nothing in quarantine">
        Traces that fail server verification, are reported for leaks or are quarantined by an admin
        wait here until they are restored or removed.
      </EmptyState>
    );

  return (
    <div className="flex flex-col gap-4">
      <p className="text-sm text-fg-subtle">
        {pluralize(items.length, "trace")} hidden from everyone except their authors and admins
        {items.length >= LIMIT ? ` (showing the newest ${LIMIT})` : ""}. Restoring returns a trace
        to its previous status.
      </p>
      <AdminList>
        {items.map(({ trace: t, author, pendingReports }) => {
          const source = t.quarantineSource ?? "admin";
          const restoresTo = t.statusBeforeQuarantine === "published" ? "published" : "draft";
          return (
            <li
              key={t.id}
              className="flex flex-col gap-3 px-4 py-3.5 sm:flex-row sm:items-start sm:gap-6"
            >
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="min-w-0 text-[15px] leading-snug font-medium">
                    <Link href={`/t/${t.id}`} className="hover:underline">
                      {t.title || "Untitled trace"}
                    </Link>
                  </h3>
                  <Badge tone={SOURCE_TONE[source] ?? "neutral"}>
                    {QUARANTINE_SOURCE_LABELS[source] ?? source}
                  </Badge>
                  {t.blocked ? <Badge tone="danger">Publishing blocked</Badge> : null}
                </div>
                {t.quarantineReason ? (
                  <p className="text-sm break-words text-fg-muted">{t.quarantineReason}</p>
                ) : null}
                <MetaLine
                  className="mt-1"
                  items={[
                    author ? <AdminUserChip key="a" user={author} /> : null,
                    <AgentBadge key="g" agent={t.agent} />,
                    <span key="w">was {restoresTo}</span>,
                    <TimeAgo key="t" date={t.quarantinedAt} />,
                    pendingReports > 0 ? (
                      <Link
                        key="r"
                        href="/admin/reports"
                        className="text-warn-text hover:underline"
                      >
                        {pluralize(pendingReports, "pending report")}
                      </Link>
                    ) : null,
                  ]}
                />
              </div>
              <QuarantineActions
                trace={{ id: t.id, title: t.title }}
                restoresTo={restoresTo}
                pendingReports={pendingReports}
                defaultRemovalReason={source === "verification" ? "pii" : "other"}
              />
            </li>
          );
        })}
      </AdminList>
    </div>
  );
}
