import { AUDIT_CATEGORIES, type AuditCategory, type AuditEntry } from "@traces-host/core-server";
import type { Metadata } from "next";
import Link from "next/link";
import { auditFacts, auditVerb } from "@/components/admin/admin-labels";
import { AdminList, AdminUserChip, hrefWith, Pager, TimeAgo } from "@/components/admin/admin-ui";
import { StatusBadge } from "@/components/trace/trace-card";
import { EmptyState } from "@/components/ui/empty-state";
import { SegmentedNav } from "@/components/ui/segmented";
import { getServices } from "@/server/context";
import { requirePageUser } from "@/server/pages";

export const metadata: Metadata = { title: "Audit log · Admin", robots: { index: false } };

const CATEGORY_LABELS: Record<AuditCategory, string> = {
  trace: "Traces",
  report: "Reports",
  user: "Users",
  votes: "Votes",
  pricing: "Pricing",
  collection: "Collections",
};

type Props = {
  searchParams: Promise<{ category?: string | string[]; before?: string | string[] }>;
};

function Target({ item }: { item: AuditEntry }) {
  const { entry, targetTrace, targetUser } = item;
  if (targetTrace)
    return (
      <span className="inline-flex min-w-0 items-center gap-1.5">
        <Link href={`/t/${targetTrace.id}`} className="truncate font-medium hover:underline">
          {targetTrace.title || "Untitled trace"}
        </Link>
        <StatusBadge status={targetTrace.status} />
      </span>
    );
  if (targetUser) return <AdminUserChip user={targetUser} showRep={false} />;
  if (entry.targetType === "system") return null;
  if (entry.targetType === "collection")
    return (
      <Link href={`/c/${entry.targetId}`} className="font-medium hover:underline">
        collection <code className="font-mono text-xs text-fg-subtle">{entry.targetId}</code>
      </Link>
    );
  return (
    <span className="text-fg-muted">
      {entry.targetType === "trace"
        ? "a deleted trace"
        : entry.targetType === "user"
          ? "a deleted user"
          : entry.targetType}{" "}
      <code className="font-mono text-xs text-fg-subtle">{entry.targetId}</code>
    </span>
  );
}

export default async function AdminAuditPage({ searchParams }: Props) {
  const { viewer } = await requirePageUser("/admin/audit", { admin: true });
  const sp = await searchParams;
  const category = AUDIT_CATEGORIES.find((c) => c === sp.category);
  const beforeRaw = typeof sp.before === "string" ? Number.parseInt(sp.before, 10) : Number.NaN;
  const before = Number.isSafeInteger(beforeRaw) && beforeRaw > 0 ? beforeRaw : undefined;
  const services = await getServices();
  const page = await services.moderation.auditLogPage(viewer, { category, before, limit: 50 });

  return (
    <div className="flex flex-col gap-4">
      <SegmentedNav
        label="Filter by category"
        className="self-start"
        items={[
          { key: "all", href: "/admin/audit", label: "All", current: !category },
          ...AUDIT_CATEGORIES.map((c) => ({
            key: c,
            href: hrefWith("/admin/audit", { category: c }),
            label: CATEGORY_LABELS[c],
            current: c === category,
          })),
        ]}
      />
      {page.items.length ? (
        <AdminList>
          {page.items.map((item) => {
            const { entry, actor } = item;
            const facts = auditFacts(entry.action, entry.details);
            return (
              <li
                key={entry.id}
                className="flex flex-col gap-1 px-4 py-3 sm:flex-row sm:items-baseline sm:gap-4"
              >
                <TimeAgo
                  date={entry.createdAt}
                  className="w-20 shrink-0 text-[13px] text-fg-subtle tabular-nums"
                />
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <p className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-sm">
                    {actor ? (
                      <AdminUserChip user={actor} showRep={false} />
                    ) : (
                      <span className="text-fg-muted">A deleted admin</span>
                    )}
                    <span>{auditVerb(entry.action, entry.targetType)}</span>
                    <Target item={item} />
                  </p>
                  {facts.length ? (
                    <p className="text-[13px] break-words text-fg-subtle">{facts.join(" · ")}</p>
                  ) : null}
                </div>
              </li>
            );
          })}
        </AdminList>
      ) : (
        <EmptyState title={before ? "No older entries" : "Nothing logged yet"}>
          {before ? undefined : "Moderation actions appear here as admins take them."}
        </EmptyState>
      )}
      <Pager
        newerHref={before ? hrefWith("/admin/audit", { category }) : null}
        olderHref={
          page.nextBefore ? hrefWith("/admin/audit", { category, before: page.nextBefore }) : null
        }
        newerLabel="Newest"
      />
    </div>
  );
}
