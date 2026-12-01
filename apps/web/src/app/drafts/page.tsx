import { hasAcceptedTerms, toTraceCard } from "@traces-host/core-server";
import type { Metadata } from "next";
import Link from "next/link";
import { CopyCommand } from "@/components/copy-command";
import { AutoRefresh } from "@/components/drafts/draft-review";
import { TraceCardView, TraceList } from "@/components/trace/trace-card";
import { Callout } from "@/components/ui/callout";
import { EmptyState } from "@/components/ui/empty-state";
import { PageHeader } from "@/components/ui/page-header";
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
  // Published traces whose newer upload is held back for review (e.g. a Traces Code session
  // that kept going after it was published).
  const { items: withUpdates } = await services.traces.listByOwner(viewer.userId, viewer, {
    status: ["published"],
    pendingOnly: true,
    limit: 100,
  });
  const updates = withUpdates.map(toTraceCard);
  const processing = cards.some((c) => c.status === "processing");

  return (
    <div className="mx-auto flex max-w-4xl flex-col gap-8">
      {processing ? <AutoRefresh intervalMs={4000} /> : null}
      <PageHeader
        title="Drafts"
        description={
          <>
            Uploads from the CLI land here, visible only to you. Review the redactions, then
            publish. Published traces live in{" "}
            <Link href="/dashboard/traces" className="text-fg underline decoration-border-strong">
              your dashboard
            </Link>
            .
          </>
        }
      />
      {!hasAcceptedTerms(user) ? (
        <Callout tone="warn">
          <p>
            Before publishing, review and accept the current{" "}
            <Link href="/settings/account" className="font-medium underline">
              Terms and Disclaimer
            </Link>
            .
          </p>
        </Callout>
      ) : null}
      {updates.length ? (
        <section aria-labelledby="updates-h" className="flex flex-col gap-3">
          <div className="flex flex-col gap-1">
            <h2 id="updates-h" className="text-[15px] font-semibold">
              Updates waiting for review
            </h2>
            <p className="text-sm text-fg-muted">
              Newer uploads of published traces. The public versions stay as they are until you
              publish the update.
            </p>
          </div>
          <TraceList>
            {updates.map((t) => (
              <li key={t.id}>
                <TraceCardView trace={t} href={`/drafts/${t.id}/pending`} />
              </li>
            ))}
          </TraceList>
        </section>
      ) : null}
      {cards.length ? (
        <TraceList>
          {cards.map((t) => (
            <li key={t.id}>
              <TraceCardView trace={t} showStatus href={`/drafts/${t.id}`} />
            </li>
          ))}
        </TraceList>
      ) : (
        <EmptyState
          title="No drafts"
          action={<CopyCommand command="npx @traces-host/cli" className="w-full max-w-xs" />}
        >
          Pick local sessions to redact and upload with the CLI.
        </EmptyState>
      )}
    </div>
  );
}
