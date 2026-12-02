import type { Trace } from "@traces-host/format";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { RedactableConversation } from "@/components/drafts/draft-review";
import { PendingUpdateBanner } from "@/components/trace/pending-update";
import { AgentBadge, MetaLine, StatusBadge } from "@/components/trace/trace-card";
import { Callout } from "@/components/ui/callout";
import { ChevronRightIcon } from "@/components/ui/icons";
import { formatInt, formatTokens } from "@/lib/format";
import { getServices } from "@/server/context";
import { reportError } from "@/server/error-sink";
import { loadTrace, ownerCreditEstimates } from "@/server/loaders";
import { orNotFound, requirePageUser } from "@/server/pages";

const INLINE_CONTENT_MAX_BYTES = 400_000;

export const metadata: Metadata = { title: "Review update", robots: { index: false } };

type Props = { params: Promise<{ id: string }> };

/**
 * Review of a pending revision: a re-upload of a published trace (or of one unpublished since)
 * that waits for the owner. Same review UI as drafts: redaction highlighting, prev/next
 * redaction navigation and manual redaction (applied to both versions).
 */
export default async function PendingUpdatePage({ params }: Props) {
  const { id } = await params;
  const { viewer } = await requirePageUser(`/drafts/${id}/pending`);
  const { detail } = await orNotFound(loadTrace(id), `/drafts/${id}/pending`);
  if (!detail.isOwner) notFound();
  const published = detail.status === "published";
  const ownerHref = published ? `/t/${detail.id}` : `/drafts/${detail.id}`;
  if (detail.pendingRevision === null) redirect(ownerHref);

  const services = await getServices();
  // Read once for the header and risk flags; embedded in the page only when small.
  let pendingTrace: Trace | null = null;
  let pendingBytes = Number.POSITIVE_INFINITY;
  try {
    const p = await services.traces.getPendingContent(detail.id, viewer);
    pendingTrace = p.content;
    pendingBytes = p.sizeBytes;
  } catch (err) {
    reportError(err, {
      label: "[pending page] reading the pending revision failed; client will fetch",
    });
  }
  const initial = pendingBytes <= INLINE_CONTENT_MAX_BYTES ? pendingTrace : null;

  const editable = detail.status === "published" || detail.status === "draft";
  const highRisk = (pendingTrace?.redaction?.risk_flags ?? []).filter((f) => f.severity === "high");
  const title = pendingTrace?.title || detail.title || "Untitled trace";
  // Publishing the update of a published Traces Code trace earns credit for its new tokens.
  const credit =
    published && pendingTrace
      ? await ownerCreditEstimates(detail, viewer, ["publish"], {
          inputTokens: pendingTrace.usage.input_tokens,
          outputTokens: pendingTrace.usage.output_tokens,
        })
      : null;

  return (
    <div className="flex flex-col gap-8">
      <header className="flex flex-col gap-4">
        <nav aria-label="Breadcrumb" className="flex items-center gap-1 text-sm text-fg-subtle">
          <Link href="/drafts" className="hover:text-fg">
            Drafts
          </Link>
          <ChevronRightIcon className="h-3.5 w-3.5" />
          <Link href={ownerHref} className="truncate hover:text-fg">
            {detail.title || "Untitled trace"}
          </Link>
          <ChevronRightIcon className="h-3.5 w-3.5" />
          <span className="text-fg-muted" aria-current="page">
            Update
          </span>
        </nav>
        <div className="flex min-w-0 flex-col gap-2">
          <h1 className="text-2xl leading-tight font-semibold tracking-tight">{title}</h1>
          <MetaLine
            className="text-sm"
            items={[
              <StatusBadge key="s" status={detail.status} />,
              <AgentBadge key="a" agent={detail.agent} />,
              <span key="r">
                revision {detail.pendingRevision} (current: {detail.revision})
              </span>,
              pendingTrace ? (
                <span key="m" className="tabular-nums">
                  {formatInt(pendingTrace.stats.messages)} messages
                </span>
              ) : null,
              pendingTrace ? (
                <span key="t" className="tabular-nums">
                  {formatTokens(
                    (pendingTrace.usage.input_tokens ?? 0) +
                      (pendingTrace.usage.output_tokens ?? 0) +
                      (pendingTrace.usage.cache_read_tokens ?? 0) +
                      (pendingTrace.usage.cache_write_tokens ?? 0),
                  )}{" "}
                  tokens
                </span>
              ) : null,
            ]}
          />
        </div>
      </header>

      <PendingUpdateBanner
        traceId={detail.id}
        published={published}
        reviewing
        credit={
          credit
            ? { micros: credit.publishMicros, repayMicros: credit.publishRepayMicros }
            : undefined
        }
      />
      {highRisk.length ? (
        <Callout
          tone="warn"
          title={`${highRisk.length} high-severity risk flag${highRisk.length === 1 ? "" : "s"} in this update`}
        >
          <p>
            Reported by the redaction that ran on your machine. Check the conversation before you
            publish the update; the server does not scan it again.
          </p>
          <ul className="list-disc pl-4">
            {highRisk.map((f) => (
              <li key={`${f.code}-${f.message}`}>{f.message}</li>
            ))}
          </ul>
        </Callout>
      ) : null}

      <section aria-label="Conversation (update)" className="min-w-0">
        <RedactableConversation
          trace={detail}
          initial={initial}
          editable={editable}
          reviewPending
          remembersRedactions={Boolean(services.ctx.config.secretBox)}
        />
      </section>
    </div>
  );
}
