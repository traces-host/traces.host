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
import { OwnerActions, PublishButton } from "@/components/trace/trace-actions";
import { AgentBadge, StatusBadge } from "@/components/trace/trace-card";
import { Badge } from "@/components/ui/badge";
import { Spinner } from "@/components/ui/button";
import { formatRelative } from "@/lib/format";
import { getServices } from "@/server/context";
import { loadTrace } from "@/server/loaders";
import { orNotFound, requirePageUser } from "@/server/pages";

const INLINE_CONTENT_MAX_BYTES = 400_000;

export const metadata: Metadata = { title: "Review draft", robots: { index: false } };

type Props = { params: Promise<{ id: string }> };

function Notice({
  tone,
  title,
  children,
}: {
  tone: "warn" | "danger" | "info";
  title: string;
  children: React.ReactNode;
}) {
  const cls = {
    warn: "border-warn/40 bg-warn-subtle text-warn-text",
    danger: "border-danger/40 bg-danger-subtle text-danger-text",
    info: "border-info/30 bg-info-subtle text-info-text",
  }[tone];
  return (
    <div role="status" className={`rounded-xl border p-4 text-sm ${cls}`}>
      <p className="font-semibold">{title}</p>
      <div className="mt-1 flex flex-col gap-1">{children}</div>
    </div>
  );
}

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
    <div className="flex flex-col gap-6">
      {processing ? <AutoRefresh /> : null}
      <nav aria-label="Breadcrumb" className="text-sm text-fg-muted">
        <Link href="/drafts" className="hover:text-fg">
          Drafts
        </Link>{" "}
        / <span className="text-fg">{detail.title || "Untitled trace"}</span>
      </nav>

      <header className="flex flex-wrap items-start gap-4">
        <div className="flex min-w-0 flex-1 flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2 text-sm text-fg-muted">
            <AgentBadge agent={detail.agent} />
            <StatusBadge status={detail.status} />
            {detail.blocked ? <Badge tone="danger">blocked</Badge> : null}
            <span>uploaded {formatRelative(detail.createdAt)}</span>
            <span>· revision {detail.revision}</span>
          </div>
          <h1 className="text-2xl font-semibold tracking-tight text-balance">
            {detail.title || "Untitled trace"}
          </h1>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <OwnerActions traceId={detail.id} published={false} redirectTo="/drafts" />
          <PublishButton
            traceId={detail.id}
            disabled={Boolean(publishBlock)}
            disabledReason={publishBlock}
          />
        </div>
      </header>

      {processing ? (
        <Notice tone="info" title="Processing">
          <p className="flex items-center gap-2">
            <Spinner /> The server is verifying the upload, re-running the secret scan and indexing
            it. This page refreshes automatically.
          </p>
        </Notice>
      ) : null}
      {detail.status === "failed" ? (
        <Notice tone="danger" title="Processing failed">
          <p>{detail.lastError ?? "The upload could not be processed."}</p>
          <p>
            Re-upload the session with the latest CLI (it updates this trace in place), or delete
            it.
          </p>
        </Notice>
      ) : null}
      {detail.blocked ? (
        <Notice tone="danger" title="Blocked: server verification failed">
          <p>
            After its own redaction pass, the server still found unredacted high-severity items (for
            example API keys or private keys), so the trace was quarantined and cannot be published.
            Redact the flagged text below and a moderator can clear it, or delete this trace, fix
            your redaction settings and upload the session again.
          </p>
        </Notice>
      ) : null}
      {detail.status === "quarantined" && !detail.blocked ? (
        <Notice tone="warn" title="Quarantined pending review">
          <p>
            Someone reported a possible leak, so the trace is hidden from everyone but you and
            moderators. Redact anything sensitive now; a moderator will restore or remove it. You
            can also delete it at any time.
          </p>
        </Notice>
      ) : null}
      {editable && highRisk.length && !detail.blocked ? (
        <Notice
          tone="warn"
          title={`${highRisk.length} high-severity risk flag${highRisk.length === 1 ? "" : "s"}`}
        >
          <ul className="list-disc pl-5">
            {highRisk.map((f) => (
              <li key={`${f.code}-${f.message}`}>{f.message}</li>
            ))}
          </ul>
        </Notice>
      ) : null}

      <div className="grid gap-8 lg:grid-cols-[minmax(0,1fr)_20rem]">
        <section aria-label="Conversation" className="min-w-0">
          {view.trace.blobKey ? (
            <RedactableConversation trace={detail} initial={initial} editable={editable} />
          ) : (
            <p className="rounded-xl border border-dashed border-border-strong p-10 text-center text-fg-muted">
              {processing
                ? "The conversation appears here once processing finishes."
                : "No processed content is available."}
            </p>
          )}
        </section>
        <aside
          aria-label="Draft details"
          className="flex flex-col gap-6 lg:sticky lg:top-20 lg:max-h-[calc(100vh-6rem)] lg:self-start lg:overflow-y-auto"
        >
          <section aria-labelledby="details-h" className="rounded-xl border border-border p-4">
            <h2 id="details-h" className="mb-3 font-semibold">
              Details
            </h2>
            <DraftDetailsForm trace={detail} disabled={!editable} />
          </section>
          <MetadataSidebar trace={detail} />
        </aside>
      </div>
    </div>
  );
}
