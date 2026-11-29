import type { Trace } from "@traces-host/format";
import { AGENT_LABELS } from "@traces-host/format";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { MetadataSidebar } from "@/components/trace/metadata-sidebar";
import {
  AddToCollection,
  DownloadMenu,
  OwnerActions,
  ReportButton,
} from "@/components/trace/trace-actions";
import { AgentBadge, AuthorLink, StatusBadge } from "@/components/trace/trace-card";
import { TraceViewer } from "@/components/trace/trace-viewer";
import { VoteButtons } from "@/components/trace/vote-buttons";
import { Badge } from "@/components/ui/badge";
import { formatDate, formatTokens } from "@/lib/format";
import { getServices } from "@/server/context";
import { loadTrace, metaDescription } from "@/server/loaders";
import { orNotFound } from "@/server/pages";

/** Canonical traces up to this JSON size are embedded in the page; larger ones stream from /content. */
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
      console.error("[trace page] inline content failed; client will fetch", err);
    }
  }

  const signedIn = Boolean(viewer);
  const published = detail.status === "published";
  const voteBlock = !published
    ? "Only published traces can be voted on"
    : detail.isOwner
      ? "You can't vote on your own trace"
      : null;

  return (
    <article className="flex flex-col gap-6">
      {detail.status === "quarantined" ? (
        <div
          role="status"
          className="rounded-xl border border-warn/40 bg-warn-subtle p-4 text-sm text-warn-text"
        >
          <strong>Quarantined</strong>
          {detail.blocked ? " (server verification failed)" : " (reported for a possible leak)"}.
          Hidden from everyone except the owner and moderators; downloads and votes are disabled.
          Use the moderation queue to restore or remove it.
        </div>
      ) : null}
      {detail.status === "removed" ? (
        <div
          role="status"
          className="rounded-xl border border-danger/40 bg-danger-subtle p-4 text-sm text-danger-text"
        >
          Removed by moderation (visible to admins only).
        </div>
      ) : null}

      <header className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center gap-2 text-sm text-fg-muted">
          <AgentBadge agent={detail.agent} />
          {detail.primaryModel ? (
            <span className="font-mono text-xs">{detail.primaryModel}</span>
          ) : null}
          {!published ? <StatusBadge status={detail.status} /> : null}
          {detail.publishedAt ? <span>· {formatDate(detail.publishedAt)}</span> : null}
        </div>
        <h1 className="text-2xl leading-tight font-semibold tracking-tight text-balance sm:text-3xl">
          {detail.title || "Untitled trace"}
        </h1>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
          <AuthorLink user={detail.author} />
          <span className="text-fg-subtle">
            {formatTokens(detail.totalTokens)} tokens · {detail.messageCount} messages ·{" "}
            {detail.toolCallCount} tool calls
          </span>
          {detail.tags.length ? (
            <span className="flex flex-wrap gap-1">
              {detail.tags.map((t) => (
                <Link key={t} href={`/explore?tag=${encodeURIComponent(t)}`}>
                  <Badge tone="outline">#{t}</Badge>
                </Link>
              ))}
            </span>
          ) : null}
        </div>
        {detail.description ? (
          <p className="max-w-3xl whitespace-pre-line text-fg-muted">{detail.description}</p>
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
          {published ? (
            <ReportButton traceId={detail.id} signedIn={signedIn} isOwner={detail.isOwner} />
          ) : null}
          {detail.isOwner ? (
            <div className="ml-auto">
              <OwnerActions traceId={detail.id} published={published} />
            </div>
          ) : null}
        </div>
      </header>

      <div className="grid gap-8 lg:grid-cols-[minmax(0,1fr)_18rem]">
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
