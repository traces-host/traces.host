import { toTraceCard } from "@traces-host/core-server";
import type { Metadata } from "next";
import Link from "next/link";
import { CopyCommand } from "@/components/copy-command";
import { AutoRefresh } from "@/components/drafts/draft-review";
import { TraceCardView } from "@/components/trace/trace-card";
import { getServices } from "@/server/context";
import { requirePageUser } from "@/server/pages";

export const metadata: Metadata = { title: "Drafts", robots: { index: false } };

export default async function DraftsPage() {
  const { viewer, user } = await requirePageUser("/drafts");
  const services = await getServices();
  const { items } = await services.traces.listByOwner(viewer.userId, viewer, {
    status: ["processing", "draft", "quarantined", "failed"],
    limit: 100,
  });
  const cards = items.map(toTraceCard);
  const processing = cards.some((c) => c.status === "processing");

  return (
    <div className="mx-auto flex max-w-4xl flex-col gap-6">
      {processing ? <AutoRefresh intervalMs={4000} /> : null}
      <header className="flex flex-col gap-2">
        <h1 className="text-2xl font-semibold tracking-tight">Drafts</h1>
        <p className="text-fg-muted">
          Uploads from the CLI land here, private to you. Review the redactions and risk flags, then
          publish. Published traces live in{" "}
          <Link href="/dashboard/traces" className="text-accent-text underline">
            your dashboard
          </Link>
          .
        </p>
      </header>
      {!user.tosAcceptedAt ? (
        <p
          role="status"
          className="rounded-xl border border-warn/40 bg-warn-subtle p-4 text-sm text-warn-text"
        >
          Before publishing, please review and accept the{" "}
          <Link href="/settings/account" className="font-medium underline">
            Terms and Disclaimer
          </Link>
          .
        </p>
      ) : null}
      {cards.length ? (
        <ul className="flex flex-col gap-3">
          {cards.map((t) => (
            <li key={t.id}>
              <TraceCardView trace={t} showStatus href={`/drafts/${t.id}`} />
            </li>
          ))}
        </ul>
      ) : (
        <div className="flex flex-col items-center gap-4 rounded-xl border border-dashed border-border-strong p-10 text-center">
          <p className="text-fg-muted">No drafts. Upload sessions with the CLI:</p>
          <CopyCommand command="npx @traces-host/cli" className="w-full max-w-sm" />
        </div>
      )}
    </div>
  );
}
