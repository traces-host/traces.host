import type { Trace } from "@traces-host/format";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import {
  AutoRefresh,
  DraftDetailsForm,
  RedactableConversation,
} from "@/components/drafts/draft-review";
import { MetadataSidebar } from "@/components/trace/metadata-sidebar";
import { DeleteTraceButton, PublishButton } from "@/components/trace/trace-actions";
import { AgentBadge, MetaLine, StatusBadge } from "@/components/trace/trace-card";
import { Badge } from "@/components/ui/badge";
import { Spinner } from "@/components/ui/button";
import { Callout } from "@/components/ui/callout";
import { Card } from "@/components/ui/card";
import { ChevronRightIcon } from "@/components/ui/icons";
import { formatRelative } from "@/lib/format";
import { getServices } from "@/server/context";
import { loadTrace } from "@/server/loaders";
import { orNotFound, requirePageUser } from "@/server/pages";

const INLINE_CONTENT_MAX_BYTES = 400_000;

export const metadata: Metadata = { title: "Review draft", robots: { index: false } };

type Props = { params: Promise<{ id: string }> };

export default async function DraftPage({ params }: Props) {
  const { id } = await params;
  await requirePageUser(`/drafts/${id}`);
  const { view, detail } = await orNotFound(loadTrace(id), `/drafts/${id}`);
  if (!detail.isOwner) notFound();
  if (detail.status === "published") redirect(`/t/${detail.id}`);

  let initial: Trace | null = null;
  if (view.trace.blobKey && detail.sizeBytes <= INLINE_CONTENT_MAX_BYTES) {
    try {
      initial = await (await getServices()).traces.readCanonical(view.trace);
    } catch (err) {
      console.error("[draft page] inline content failed; client will fetch", err);
    }
  }

  const processing = detail.status === "processing" || detail.status === "uploading";
  const editable = detail.status === "draft" || detail.status === "quarantined";
  const highRisk = detail.riskFlags.filter((f) => f.severity === "high");
  const publishBlock =
    detail.status !== "draft"
      ? `Only drafts can be published (this one is ${detail.status})`
      : detail.blocked
        ? "Server verification failed; this trace cannot be published"
        : undefined;

  return (
    <div className="flex flex-col gap-8">
      {processing ? <AutoRefresh /> : null}
      <header className="flex flex-col gap-4">
        <nav
          aria-label="Breadcrumb"
          className="flex items-center gap-1 text-label-large text-on-surface-variant"
        >
          <Link href="/drafts" className="hover:text-on-surface hover:underline">
            Drafts
          </Link>
          <ChevronRightIcon className="h-4 w-4 text-on-surface-subtle" />
          <span className="truncate text-on-surface" aria-current="page">
            {detail.title || "Untitled trace"}
          </span>
        </nav>
        <div className="flex flex-wrap items-start gap-x-6 gap-y-4">
          <div className="flex min-w-0 flex-1 basis-96 flex-col gap-2">
            <h1 className="text-headline-medium">{detail.title || "Untitled trace"}</h1>
            <MetaLine
              className="text-body-medium"
              items={[
                <StatusBadge key="s" status={detail.status} />,
                detail.blocked ? (
                  <Badge key="b" tone="danger">
                    Blocked
                  </Badge>
                ) : null,
                <AgentBadge key="a" agent={detail.agent} />,
                <span key="u">uploaded {formatRelative(detail.createdAt)}</span>,
                <span key="r">revision {detail.revision}</span>,
              ]}
            />
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <DeleteTraceButton traceId={detail.id} redirectTo="/drafts" />
            <PublishButton
              traceId={detail.id}
              disabled={Boolean(publishBlock)}
              disabledReason={publishBlock}
            />
          </div>
        </div>
      </header>

      {processing ? (
        <Callout tone="info" title="Processing" icon={<Spinner />}>
          <p>
            The server is verifying the upload, re-running the secret scan and indexing it. This
            page refreshes automatically.
          </p>
        </Callout>
      ) : null}
      {detail.status === "failed" ? (
        <Callout tone="danger" title="Processing failed">
          <p>{detail.lastError ?? "The upload could not be processed."}</p>
          <p>
            Re-upload the session with the latest CLI (it updates this trace in place), or delete
            it.
          </p>
        </Callout>
      ) : null}
      {detail.blocked ? (
        <Callout tone="danger" title="Blocked: server verification failed">
          <p>
            After its own redaction pass, the server still found unredacted high-severity items (for
            example API keys or private keys), so the trace was quarantined and cannot be published.
            Redact the flagged text below and a moderator can clear it, or delete this trace, fix
            your redaction settings and upload the session again.
          </p>
        </Callout>
      ) : null}
      {detail.status === "quarantined" && !detail.blocked ? (
        <Callout tone="warn" title="Quarantined pending review">
          <p>
            Someone reported a possible leak, so the trace is hidden from everyone but you and
            moderators. Redact anything sensitive now; a moderator will restore or remove it. You
            can also delete it at any time.
          </p>
        </Callout>
      ) : null}
      {editable && highRisk.length && !detail.blocked ? (
        <Callout
          tone="warn"
          title={`${highRisk.length} high-severity risk flag${highRisk.length === 1 ? "" : "s"}`}
        >
          <ul className="list-disc pl-4">
            {highRisk.map((f) => (
              <li key={`${f.code}-${f.message}`}>{f.message}</li>
            ))}
          </ul>
        </Callout>
      ) : null}

      <div className="grid gap-10 lg:grid-cols-[minmax(0,1fr)_19rem]">
        <section aria-label="Conversation" className="min-w-0">
          {view.trace.blobKey ? (
            <RedactableConversation trace={detail} initial={initial} editable={editable} />
          ) : (
            <p className="rounded-lg bg-surface-container-low px-6 py-12 text-center text-body-medium text-on-surface-variant">
              {processing
                ? "The conversation appears here once processing finishes."
                : "No processed content is available."}
            </p>
          )}
        </section>
        <aside
          aria-label="Draft details"
          className="flex flex-col gap-8 lg:sticky lg:top-20 lg:max-h-[calc(100vh-6rem)] lg:self-start lg:overflow-y-auto lg:pr-1"
        >
          <Card>
            <section aria-labelledby="details-h" className="p-4">
              <h2 id="details-h" className="mb-4 text-title-medium">
                Details
              </h2>
              <DraftDetailsForm trace={detail} disabled={!editable} />
            </section>
          </Card>
          <MetadataSidebar trace={detail} />
        </aside>
      </div>
    </div>
  );
}
