import { toExportJob } from "@traces-host/core-server";
import Link from "next/link";
import { ExportRow } from "@/components/dashboard/export-row";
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
        Exports are zips of JSONL shards with a dataset card, manifest and CC0 license. Links
        expire; build again for a fresh copy. Downloaded files cannot be recalled if a trace is
        later removed.
      </p>
      {jobs.length ? (
        <ul className="flex flex-col gap-3">
          {jobs.map((j) => (
            <ExportRow key={j.id} initial={j} />
          ))}
        </ul>
      ) : (
        <p className="rounded-xl border border-dashed border-border-strong p-8 text-center text-fg-muted">
          No exports yet. Export a{" "}
          <Link href="/dashboard/collections" className="text-accent-text underline">
            collection
          </Link>{" "}
          or{" "}
          <Link href="/explore" className="text-accent-text underline">
            search results
          </Link>
          .
        </p>
      )}
    </div>
  );
}
