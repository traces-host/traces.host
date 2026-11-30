import { AddTracesButton } from "@/components/collection/add-traces-dialog";
import { CollectionEditor } from "@/components/collection-editor";
import { TraceCardView, TraceList } from "@/components/trace/trace-card";
import { EmptyState } from "@/components/ui/empty-state";
import { pluralize } from "@/lib/format";
import { loadCollectionByName } from "@/server/loaders";
import { orNotFound } from "@/server/pages";

type Props = { params: Promise<{ owner: string; name: string }> };

export default async function CollectionTracesPage({ params }: Props) {
  const p = await params;
  const { detail, viewer } = await orNotFound(
    loadCollectionByName(decodeURIComponent(p.owner), decodeURIComponent(p.name)),
  );

  if (detail.role && viewer) {
    return (
      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-sm text-fg-muted">
            {pluralize(detail.items.length, "trace")} you can see
            {detail.role === "contributor"
              ? ". You can remove and annotate the ones you added."
              : "."}
          </p>
          <AddTracesButton
            collectionId={detail.id}
            existingIds={detail.items.map((i) => i.trace.id)}
          />
        </div>
        <CollectionEditor key={detail.updatedAt} collection={detail} viewerId={viewer.userId} />
      </div>
    );
  }

  return detail.items.length ? (
    <TraceList ordered>
      {detail.items.map((item) => (
        <li key={item.trace.id}>
          <TraceCardView trace={item.trace} note={item.note} />
        </li>
      ))}
    </TraceList>
  ) : (
    <EmptyState title="This collection is empty" />
  );
}
