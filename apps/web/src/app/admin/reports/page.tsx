import type { ReportDetail } from "@traces-host/core-server";
import type { Metadata } from "next";
import Link from "next/link";
import { ReportGroupActions } from "@/components/admin/admin-actions";
import {
  groupReportsByTrace,
  QUARANTINE_SOURCE_LABELS,
  reportReasonBadge,
  suggestedRemovalReason,
} from "@/components/admin/admin-labels";
import { AdminList, AdminUserChip, TimeAgo } from "@/components/admin/admin-ui";
import { AgentBadge, MetaLine, StatusBadge } from "@/components/trace/trace-card";
import { Badge } from "@/components/ui/badge";
import { EmptyState } from "@/components/ui/empty-state";
import { SegmentedNav } from "@/components/ui/segmented";
import { pluralize } from "@/lib/format";
import { getServices } from "@/server/context";
import { requirePageUser } from "@/server/pages";

export const metadata: Metadata = { title: "Reports · Admin", robots: { index: false } };

const LIMIT = 200;

type Props = { searchParams: Promise<{ view?: string | string[] }> };

function ReasonBadge({ reason }: { reason: string }) {
  const b = reportReasonBadge(reason);
  return <Badge tone={b.tone}>{b.label}</Badge>;
}

/**
 * Who filed a report that has no reporter account. Anonymous reports carry an IP hash until they
 * are resolved (cleanup then deletes it with the contact), so a resolved one can't be told apart
 * from a report whose author deleted their account.
 */
function anonymousLabel(r: ReportDetail["report"]): string {
  if (r.reporterIpHash) return "an anonymous visitor";
  return r.status === "open" || r.status === "auto_quarantined"
    ? "a deleted user"
    : "a deleted user or an anonymous visitor";
}

/** One reporter's report inside a trace group. */
function ReportLine({ d }: { d: ReportDetail }) {
  const r = d.report;
  return (
    <li className="flex flex-col gap-1.5 py-2.5 first:pt-0 last:pb-0">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-fg-subtle">
        <ReasonBadge reason={r.reason} />
        {r.status === "auto_quarantined" ? <Badge tone="info">Auto-quarantined</Badge> : null}
        <span>
          by{" "}
          {d.reporter ? (
            <AdminUserChip user={d.reporter} className="align-middle" />
          ) : (
            anonymousLabel(r)
          )}
        </span>
        <span aria-hidden="true" className="text-border-strong">
          ·
        </span>
        <TimeAgo date={r.createdAt} />
      </div>
      {r.details ? (
        <p className="border-l-2 border-border-strong pl-3 text-sm break-words whitespace-pre-line text-fg-muted">
          {r.details}
        </p>
      ) : null}
      {r.reporterContact ? (
        <p className="text-[13px] text-fg-subtle">
          Contact:{" "}
          <a href={`mailto:${r.reporterContact}`} className="break-all text-fg underline">
            {r.reporterContact}
          </a>{" "}
          (deleted once the report is resolved)
        </p>
      ) : null}
    </li>
  );
}

function PendingGroup({ items, viewerId }: { items: ReportDetail[]; viewerId: string }) {
  const { trace, author } = items[0]!;
  const reasons = [...new Set(items.map((d) => d.report.reason))];
  const reasonLabels = reasons.map((r) => reportReasonBadge(r).label);
  return (
    <li className="flex flex-col">
      <div className="flex flex-col gap-1 px-4 pt-3.5 pb-3">
        {trace ? (
          <>
            <div className="flex items-start gap-2">
              <h3 className="min-w-0 flex-1 text-[15px] leading-snug font-medium">
                <Link href={`/t/${trace.id}`} className="hover:underline">
                  {trace.title || "Untitled trace"}
                </Link>
              </h3>
              <StatusBadge status={trace.status} />
            </div>
            <MetaLine
              items={[
                author ? <AdminUserChip key="a" user={author} /> : null,
                <AgentBadge key="g" agent={trace.agent} />,
                trace.status === "published" ? (
                  <span key="v" className="tabular-nums">
                    {trace.upvotes} up · {trace.downvotes} down
                  </span>
                ) : null,
                trace.status === "quarantined" && trace.quarantineSource ? (
                  <span key="q">
                    {QUARANTINE_SOURCE_LABELS[trace.quarantineSource] ?? trace.quarantineSource}{" "}
                    <TimeAgo date={trace.quarantinedAt} />
                  </span>
                ) : null,
                <span key="n">{pluralize(items.length, "report")}</span>,
              ]}
            />
          </>
        ) : (
          <p className="text-[15px] font-medium text-fg-muted">Trace deleted</p>
        )}
      </div>
      <ul className="mx-4 mb-3.5 divide-y divide-border rounded-md border border-border bg-bg-subtle px-3.5 py-3">
        {items.map((d) => (
          <ReportLine key={d.report.id} d={d} />
        ))}
      </ul>
      <div className="border-t border-border bg-bg-subtle px-4 py-2.5">
        <ReportGroupActions
          reportIds={items.map((d) => d.report.id)}
          trace={
            trace
              ? {
                  id: trace.id,
                  title: trace.title,
                  status: trace.status,
                  restoresTo: trace.statusBeforeQuarantine === "published" ? "published" : "draft",
                }
              : null
          }
          author={author ? { username: author.username, banned: Boolean(author.bannedAt) } : null}
          canBanAuthor={author !== null && author.id !== viewerId}
          defaultQuarantineNote={`Reported: ${reasonLabels.join(", ")}`}
          defaultRemovalReason={suggestedRemovalReason(reasons)}
        />
      </div>
    </li>
  );
}

function ResolvedRow({ d }: { d: ReportDetail }) {
  const r = d.report;
  return (
    <li className="flex flex-col gap-1.5 px-4 py-3">
      <div className="flex flex-wrap items-center gap-2">
        <ReasonBadge reason={r.reason} />
        <span className="min-w-0 flex-1 truncate text-sm font-medium">
          {d.trace ? (
            <Link href={`/t/${d.trace.id}`} className="hover:underline">
              {d.trace.title || "Untitled trace"}
            </Link>
          ) : (
            <span className="text-fg-muted">Trace deleted</span>
          )}
        </span>
        <Badge tone={r.status === "actioned" ? "success" : "outline"}>
          {r.status === "actioned" ? "Actioned" : "Dismissed"}
        </Badge>
      </div>
      <MetaLine
        items={[
          <span key="r" className="inline-flex items-center gap-1">
            reported by{" "}
            {d.reporter ? <AdminUserChip user={d.reporter} showRep={false} /> : anonymousLabel(r)}
          </span>,
          <TimeAgo key="c" date={r.createdAt} />,
          <span key="v" className="inline-flex items-center gap-1">
            resolved{" "}
            {d.resolver ? (
              <>
                by <AdminUserChip user={d.resolver} showRep={false} />
              </>
            ) : null}{" "}
            <TimeAgo date={r.resolvedAt} />
          </span>,
        ]}
      />
      {r.resolutionNote ? <p className="text-sm text-fg-muted">{r.resolutionNote}</p> : null}
    </li>
  );
}

export default async function AdminReportsPage({ searchParams }: Props) {
  const { viewer } = await requirePageUser("/admin/reports", { admin: true });
  const sp = await searchParams;
  const view = sp.view === "resolved" ? "resolved" : "pending";
  const services = await getServices();
  const details = await services.moderation.listReportDetails(viewer, {
    status: view === "resolved" ? ["actioned", "dismissed"] : ["open", "auto_quarantined"],
    limit: LIMIT,
  });

  const nav = (
    <SegmentedNav
      label="Report status"
      className="self-start"
      items={[
        { key: "pending", href: "/admin/reports", label: "Pending", current: view === "pending" },
        {
          key: "resolved",
          href: "/admin/reports?view=resolved",
          label: "Resolved",
          current: view === "resolved",
        },
      ]}
    />
  );

  if (view === "resolved") {
    return (
      <div className="flex flex-col gap-4">
        {nav}
        {details.length ? (
          <AdminList>
            {details.map((d) => (
              <ResolvedRow key={d.report.id} d={d} />
            ))}
          </AdminList>
        ) : (
          <EmptyState title="No resolved reports yet" />
        )}
      </div>
    );
  }

  const groups = groupReportsByTrace(details);
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        {nav}
        {groups.length ? (
          <p className="text-sm text-fg-subtle">
            {pluralize(details.length, "report")} on {pluralize(groups.length, "trace")}
            {details.length >= LIMIT ? ` (showing the newest ${LIMIT})` : ""}
          </p>
        ) : null}
      </div>
      {groups.length ? (
        <AdminList className="[&>li:last-child>div:last-child]:rounded-b-lg">
          {groups.map((g) => (
            <PendingGroup key={g.key} items={g.items} viewerId={viewer.userId} />
          ))}
        </AdminList>
      ) : (
        <EmptyState title="All caught up">
          No pending reports. New reports from the trace page show up here.
        </EmptyState>
      )}
    </div>
  );
}
