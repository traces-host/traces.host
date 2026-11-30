import { TRACE_STATUSES, type TraceStatus } from "@traces-host/api-contract";
import { toTraceCard } from "@traces-host/core-server";
import Link from "next/link";
import { CopyCommand } from "@/components/copy-command";
import { TraceCardView, TraceList } from "@/components/trace/trace-card";
import { buttonClasses } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { ChevronLeftIcon, ChevronRightIcon } from "@/components/ui/icons";
import { SegmentedNav } from "@/components/ui/segmented";
import { getServices } from "@/server/context";
import { requirePageUser } from "@/server/pages";

const FILTERS: { key: string; label: string; statuses?: TraceStatus[] }[] = [
  { key: "all", label: "All" },
  { key: "published", label: "Published", statuses: ["published"] },
  { key: "draft", label: "Drafts", statuses: ["draft", "processing"] },
  { key: "attention", label: "Needs attention", statuses: ["quarantined", "failed"] },
];

type Props = { searchParams: Promise<{ status?: string | string[]; cursor?: string | string[] }> };

export default async function DashboardTracesPage({ searchParams }: Props) {
  const { viewer } = await requirePageUser("/dashboard/traces");
  const sp = await searchParams;
  const filterKey = typeof sp.status === "string" ? sp.status : "all";
  const filter = FILTERS.find((f) => f.key === filterKey) ?? FILTERS[0]!;
  const cursor = typeof sp.cursor === "string" && sp.cursor.length <= 200 ? sp.cursor : undefined;
  const services = await getServices();
  const opts = {
    limit: 25,
    status: filter.statuses?.filter((s) => (TRACE_STATUSES as readonly string[]).includes(s)),
  };
  let page: Awaited<ReturnType<typeof services.traces.listByOwner>>;
  try {
    page = await services.traces.listByOwner(viewer.userId, viewer, { ...opts, cursor });
  } catch {
    page = await services.traces.listByOwner(viewer.userId, viewer, opts);
  }
  const hrefFor = (patch: { status?: string; cursor?: string }) => {
    const qs = new URLSearchParams();
    const status = patch.status ?? filter.key;
    if (status !== "all") qs.set("status", status);
    if (patch.cursor) qs.set("cursor", patch.cursor);
    const s = qs.toString();
    return s ? `/dashboard/traces?${s}` : "/dashboard/traces";
  };

  return (
    <div className="flex flex-col gap-4">
      <SegmentedNav
        label="Filter by status"
        className="self-start"
        items={FILTERS.map((f) => ({
          key: f.key,
          href: hrefFor({ status: f.key }),
          label: f.label,
          current: f.key === filter.key,
        }))}
      />
      {page.items.length ? (
        <TraceList>
          {page.items.map((t) => (
            <li key={t.trace.id}>
              <TraceCardView trace={toTraceCard(t)} showStatus />
            </li>
          ))}
        </TraceList>
      ) : (
        <EmptyState
          title={filter.key === "all" ? "No traces yet" : "Nothing here"}
          action={
            filter.key === "all" ? (
              <CopyCommand command="npx @traces-host/cli" className="w-full max-w-xs" />
            ) : undefined
          }
        >
          {filter.key === "all"
            ? "Upload sessions with the CLI; they show up here as drafts."
            : "No traces match this filter."}
        </EmptyState>
      )}
      {cursor || page.nextCursor ? (
        <nav aria-label="Pagination" className="flex justify-between">
          {cursor ? (
            <Link href={hrefFor({})} className={buttonClasses({ variant: "ghost", size: "sm" })}>
              <ChevronLeftIcon />
              Newest
            </Link>
          ) : (
            <span />
          )}
          {page.nextCursor ? (
            <Link
              href={hrefFor({ cursor: page.nextCursor })}
              className={buttonClasses({ variant: "outline", size: "sm" })}
            >
              Older
              <ChevronRightIcon />
            </Link>
          ) : null}
        </nav>
      ) : null}
    </div>
  );
}
