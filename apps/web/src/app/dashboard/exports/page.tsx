import { toExportJob } from "@traces-host/core-server";
import Link from "next/link";
import { ExportRow } from "@/components/dashboard/export-row";
import { EmptyState } from "@/components/ui/empty-state";
import { getServices } from "@/server/context";
import { requirePageUser } from "@/server/pages";

export default async function DashboardExportsPage() {
  const { viewer } = await requirePageUser("/dashboard/exports");
  const services = await getServices();
  const rows = await services.exports.listMine(viewer, 50);
  const jobs = rows.map((r) => toExportJob(r, null));
  return (
    <div className="flex flex-col gap-4">
      <p className="text-sm text-fg-muted">
        Zips of JSONL shards with a dataset card, manifest and CC0 license. Links expire; build
        again for a fresh copy. Downloaded files can&apos;t be recalled if a trace is later removed.
      </p>
      {jobs.length ? (
        <ul className="divide-y divide-border rounded-lg border border-border">
          {jobs.map((j) => (
            <ExportRow key={j.id} initial={j} />
          ))}
        </ul>
      ) : (
        <EmptyState title="No exports yet">
          Export a{" "}
          <Link
            href="/dashboard/collections"
            className="text-fg underline decoration-border-strong"
          >
            collection
          </Link>{" "}
          or a set of{" "}
          <Link href="/explore" className="text-fg underline decoration-border-strong">
            search results
          </Link>{" "}
          as a dataset.
        </EmptyState>
      )}
    </div>
  );
}
