import type { Metadata } from "next";
import { CollectionEditor, CollectionSettingsButton } from "@/components/collection-editor";
import { ExportButton } from "@/components/export-panel";
import { AuthorLink, MetaLine, TraceCardView, TraceList } from "@/components/trace/trace-card";
import { EmptyState } from "@/components/ui/empty-state";
import { ListIcon, LockIcon } from "@/components/ui/icons";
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
    <div className="mx-auto flex max-w-4xl flex-col gap-8">
      <header className="flex flex-col gap-3">
        <p className="flex items-center gap-1.5 text-label-large text-on-surface-variant">
          {detail.visibility === "private" ? (
            <LockIcon className="h-4 w-4" />
          ) : (
            <ListIcon className="h-4 w-4" />
          )}
          {detail.visibility === "private" ? "Private collection" : "Collection"}
        </p>
        <div className="flex flex-wrap items-start gap-x-6 gap-y-4">
          <div className="flex min-w-0 flex-1 basis-96 flex-col gap-3">
            <h1 className="text-headline-small sm:text-headline-medium">{detail.title}</h1>
            {detail.description ? (
              <p className="max-w-3xl text-body-large whitespace-pre-line text-on-surface-variant">
                {detail.description}
              </p>
            ) : null}
            <MetaLine
              className="text-body-medium"
              items={[
                <AuthorLink key="o" user={detail.owner} showRep size={20} />,
                <span key="n" className="tabular-nums">
                  {pluralize(detail.itemCount, "trace")}
                </span>,
                <span key="u">updated {formatRelative(detail.updatedAt)}</span>,
              ]}
            />
          </div>
          <div className="flex items-center gap-2">
            {detail.isOwner ? <CollectionSettingsButton collection={detail} /> : null}
            <ExportButton collectionId={detail.id} signedIn={Boolean(viewer)} />
          </div>
        </div>
      </header>

      {detail.isOwner ? (
        <CollectionEditor key={detail.updatedAt} collection={detail} />
      ) : detail.items.length ? (
        <TraceList ordered>
          {detail.items.map((item) => (
            <li key={item.trace.id}>
              <TraceCardView trace={item.trace} note={item.note} />
            </li>
          ))}
        </TraceList>
      ) : (
        <EmptyState title="This collection is empty" />
      )}
    </div>
  );
}
