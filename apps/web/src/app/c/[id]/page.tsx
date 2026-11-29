import type { Metadata } from "next";
import { CollectionEditor } from "@/components/collection-editor";
import { ExportButton } from "@/components/export-panel";
import { AuthorLink, TraceCardView } from "@/components/trace/trace-card";
import { Badge } from "@/components/ui/badge";
import { formatRelative, pluralize } from "@/lib/format";
import { loadCollection, metaDescription } from "@/server/loaders";
import { orNotFound } from "@/server/pages";

type Props = { params: Promise<{ id: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { id } = await params;
  try {
    const { detail } = await loadCollection(id);
    const description = metaDescription(
      detail.description,
      `A collection of ${pluralize(detail.itemCount, "coding-agent trace")} curated by @${detail.owner.username}.`,
    );
    const isPublic = detail.visibility === "public";
    return {
      title: detail.title,
      description,
      alternates: { canonical: `/c/${detail.id}` },
      robots: isPublic ? undefined : { index: false, follow: false },
      openGraph: { type: "website", title: detail.title, description, url: `/c/${detail.id}` },
      twitter: { card: "summary", title: detail.title, description },
    };
  } catch {
    return { title: "Collection not found", robots: { index: false } };
  }
}

export default async function CollectionPage({ params }: Props) {
  const { id } = await params;
  const { detail, viewer } = await orNotFound(loadCollection(id), `/c/${id}`);

  return (
    <div className="mx-auto flex max-w-4xl flex-col gap-6">
      <header className="flex flex-col gap-3">
        <p className="text-xs font-semibold tracking-wide text-fg-subtle uppercase">Collection</p>
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="text-2xl font-semibold tracking-tight text-balance sm:text-3xl">
            {detail.title}
          </h1>
          {detail.visibility === "private" ? <Badge tone="outline">private</Badge> : null}
        </div>
        {detail.description ? (
          <p className="max-w-3xl whitespace-pre-line text-fg-muted">{detail.description}</p>
        ) : null}
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm text-fg-subtle">
          <AuthorLink user={detail.owner} />
          <span>{pluralize(detail.itemCount, "trace")}</span>
          <span>updated {formatRelative(detail.updatedAt)}</span>
          <span className="ml-auto">
            <ExportButton collectionId={detail.id} signedIn={Boolean(viewer)} />
          </span>
        </div>
      </header>

      {detail.isOwner ? (
        <CollectionEditor key={detail.updatedAt} collection={detail} />
      ) : detail.items.length ? (
        <ol className="flex flex-col gap-3">
          {detail.items.map((item) => (
            <li key={item.trace.id}>
              <TraceCardView trace={item.trace} note={item.note} />
            </li>
          ))}
        </ol>
      ) : (
        <p className="rounded-xl border border-dashed border-border-strong p-8 text-center text-fg-muted">
          This collection is empty.
        </p>
      )}
    </div>
  );
}
