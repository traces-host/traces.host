import { CREDIT_AGENT } from "@traces-host/core-server";
import type { Trace } from "@traces-host/format";
import { AGENT_LABELS } from "@traces-host/format";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { AdminForm } from "@/components/admin/admin-form";
import { MetadataSidebar } from "@/components/trace/metadata-sidebar";
import { PendingUpdateBanner } from "@/components/trace/pending-update";
import { RemovedTraceNotice } from "@/components/trace/removed-trace-notice";
import { AddToCollection, DownloadMenu, TraceMoreMenu } from "@/components/trace/trace-actions";
import { AgentBadge, AuthorLink, MetaLine, StatusBadge } from "@/components/trace/trace-card";
import { TraceViewer } from "@/components/trace/trace-viewer";
import { VoteButtons } from "@/components/trace/vote-buttons";
import { Callout } from "@/components/ui/callout";
import { formatDate, formatTokens, pluralize } from "@/lib/format";
import { getServices } from "@/server/context";
import { reportError } from "@/server/error-sink";
import {
  loadRemovedForOwner,
  loadTrace,
  metaDescription,
  ownerCreditEstimates,
} from "@/server/loaders";
import { orNotFound } from "@/server/pages";

/**
 * Canonical traces up to this JSON size are embedded in the page; larger ones stream from
 * /content. The owner's pending update is parsed (for its credit estimate) only up to it too.
 */
const INLINE_CONTENT_MAX_BYTES = 400_000;

type Props = { params: Promise<{ id: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { id } = await params;
  try {
    const { detail } = await loadTrace(id);
    const title = detail.title || "Untitled trace";
    const description = metaDescription(
      detail.description,
      `${AGENT_LABELS[detail.agent]} session by @${detail.author.username}: ${formatTokens(detail.totalTokens)} tokens, ${detail.toolCallCount} tool calls.`,
    );
    const isPublic = detail.status === "published";
    return {
      title,
      description,
      alternates: { canonical: `/t/${detail.id}` },
      robots: isPublic ? undefined : { index: false, follow: false },
      openGraph: {
        type: "article",
        title,
        description,
        url: `/t/${detail.id}`,
        publishedTime: detail.publishedAt ?? undefined,
        authors: [`@${detail.author.username}`],
        tags: [...detail.languages, ...detail.tags],
      },
      twitter: { card: "summary", title, description },
    };
  } catch {
    return { title: "Trace not found", robots: { index: false } };
  }
}

export default async function TracePage({ params }: Props) {
  const { id } = await params;
  // Owners can't see a trace a moderator removed, only a notice about it.
  const removed = await loadRemovedForOwner(id);
  if (removed) {
    return (
      <RemovedTraceNotice
        id={removed.id}
        title={removed.title}
        reason={removed.reason}
        removedAt={removed.removedAt.toISOString()}
        purgeAfter={removed.purgeAfter.toISOString()}
        legalHold={removed.legalHold}
        contentPurgedAt={removed.contentPurgedAt?.toISOString() ?? null}
      />
    );
  }
  const { view, detail, viewer } = await orNotFound(loadTrace(id), `/t/${id}`);
  const isAdmin = viewer?.role === "admin";
  // Owners review unpublished (and quarantined) traces in the draft editor, where they can redact.
  if (detail.isOwner && detail.status !== "published") redirect(`/drafts/${detail.id}`);
  if (detail.status !== "published" && !detail.isOwner && !isAdmin) notFound();

  let initial: Trace | null = null;
  if (view.trace.blobKey && detail.sizeBytes <= INLINE_CONTENT_MAX_BYTES) {
    try {
      initial = await (await getServices()).traces.readCanonical(view.trace);
    } catch (err) {
      reportError(err, { label: "[trace page] inline content failed; client will fetch" });
    }
  }

  const signedIn = Boolean(viewer);
  const published = detail.status === "published";
  // Publishing a waiting update of a published Traces Code trace earns credit for its new tokens.
  // Only the update's content has its token counts, so it is read just for that owner, and only
  // when it is small enough to embed: a larger one isn't parsed on every render, and the banner
  // goes without the credit estimate (as when reading it fails).
  let pendingUsage: { inputTokens: number | null; outputTokens: number | null } | null = null;
  if (
    viewer &&
    detail.isOwner &&
    published &&
    detail.pendingRevision !== null &&
    detail.agent === CREDIT_AGENT
  ) {
    try {
      const services = await getServices();
      const pending = await services.traces.openPendingContent(detail.id, viewer);
      if (pending.sizeBytes <= INLINE_CONTENT_MAX_BYTES) {
        const { usage } = (await services.traces.getPendingContent(detail.id, viewer)).content;
        pendingUsage = { inputTokens: usage.input_tokens, outputTokens: usage.output_tokens };
      }
    } catch (err) {
      reportError(err, {
        label: "[trace page] reading the pending update for its credit estimate failed",
      });
    }
  }
  // What the owner's publish of that update would earn and unpublish / delete would take back
  // (Traces Code traces only).
  const credit = await ownerCreditEstimates(
    detail,
    viewer,
    published
      ? pendingUsage
        ? ["publish", "unpublish", "delete"]
        : ["unpublish", "delete"]
      : ["delete"],
    pendingUsage ?? undefined,
  );
  const voteBlock = !published
    ? "Only published traces can be voted on"
    : detail.isOwner
      ? "You can't vote on your own trace"
      : null;

  return (
    <article className="flex flex-col gap-8">
      {detail.isOwner && detail.pendingRevision !== null ? (
        <PendingUpdateBanner
          traceId={detail.id}
          published={published}
          credit={
            pendingUsage
              ? { micros: credit.publishMicros, repayMicros: credit.publishRepayMicros }
              : undefined
          }
        />
      ) : null}
      {detail.status === "quarantined" ? (
        <Callout tone="warn" title="Quarantined">
          <p>
            {detail.blocked ? "Server verification failed." : "Reported for a possible leak."}{" "}
            Hidden from everyone except the owner and moderators; downloads and votes are disabled.
            Use the moderation queue to restore or remove it.
          </p>
        </Callout>
      ) : null}
      {detail.status === "removed" ? (
        <Callout tone="danger" title="Removed by moderation">
          <p>
            Visible to admins only.{" "}
            {view.trace.contentPurgedAt
              ? `Content purged on ${formatDate(view.trace.contentPurgedAt.toISOString())}.`
              : view.trace.legalHoldAt
                ? `On legal hold since ${formatDate(view.trace.legalHoldAt.toISOString())}: the content is kept and the owner can't delete it.`
                : "The content is purged automatically after the retention period unless it is placed on legal hold."}
          </p>
          {isAdmin && !view.trace.contentPurgedAt ? (
            <AdminForm
              op="legalHold"
              hidden={{ traceId: detail.id, hold: view.trace.legalHoldAt ? "off" : "on" }}
              submitLabel={view.trace.legalHoldAt ? "Lift legal hold" : "Place legal hold"}
              className="mt-3"
            />
          ) : null}
        </Callout>
      ) : null}

      <header className="flex max-w-4xl flex-col gap-4">
        <MetaLine
          className="text-sm"
          items={[
            <AgentBadge key="a" agent={detail.agent} className="text-fg-muted" />,
            detail.primaryModel ? (
              <span key="m" className="font-mono text-xs">
                {detail.primaryModel}
              </span>
            ) : null,
            detail.publishedAt ? (
              <time key="d" dateTime={detail.publishedAt}>
                {formatDate(detail.publishedAt)}
              </time>
            ) : null,
            !published ? <StatusBadge key="s" status={detail.status} /> : null,
          ]}
        />
        <h1 className="text-2xl leading-tight font-semibold tracking-tight sm:text-[28px]">
          {detail.title || "Untitled trace"}
        </h1>
        {detail.description ? (
          <p className="max-w-3xl whitespace-pre-line text-fg-muted">{detail.description}</p>
        ) : null}
        <MetaLine
          className="text-sm"
          items={[
            <AuthorLink key="u" user={detail.author} showRep size={20} />,
            <span key="t" className="tabular-nums">
              {formatTokens(detail.totalTokens)} tokens
            </span>,
            <span key="m" className="tabular-nums">
              {pluralize(detail.messageCount, "message")}
            </span>,
            <span key="c" className="tabular-nums">
              {pluralize(detail.toolCallCount, "tool call")}
            </span>,
          ]}
        />
        {detail.tags.length ? (
          <ul className="flex flex-wrap gap-1.5" aria-label="Tags">
            {detail.tags.map((t) => (
              <li key={t}>
                <Link
                  href={`/explore?tag=${encodeURIComponent(t)}`}
                  className="inline-flex h-6 items-center rounded-full border border-border px-2.5 text-xs text-fg-muted transition-colors hover:border-border-strong hover:text-fg"
                >
                  {t}
                </Link>
              </li>
            ))}
          </ul>
        ) : null}
        <div className="flex flex-wrap items-center gap-2 pt-1">
          <VoteButtons
            traceId={detail.id}
            signedIn={signedIn}
            disabledReason={voteBlock}
            initial={{
              upvotes: detail.upvotes,
              downvotes: detail.downvotes,
              myVote: detail.myVote,
            }}
          />
          {published ? <DownloadMenu traceId={detail.id} /> : null}
          {published ? <AddToCollection traceId={detail.id} signedIn={signedIn} /> : null}
          <TraceMoreMenu
            traceId={detail.id}
            signedIn={signedIn}
            isOwner={detail.isOwner}
            published={published}
            credit={
              detail.isOwner
                ? { unpublishMicros: credit.unpublishMicros, deleteMicros: credit.deleteMicros }
                : undefined
            }
          />
        </div>
      </header>

      <div className="grid gap-10 border-t border-border pt-6 lg:grid-cols-[minmax(0,1fr)_17rem]">
        <section aria-label="Conversation" className="min-w-0">
          <TraceViewer traceId={detail.id} initial={initial} revision={detail.revision} />
        </section>
        <aside
          aria-label="Trace details"
          className="lg:sticky lg:top-20 lg:max-h-[calc(100vh-6rem)] lg:self-start lg:overflow-y-auto"
        >
          <MetadataSidebar trace={detail} />
        </aside>
      </div>
    </article>
  );
}
