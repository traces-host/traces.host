import { toCollectionSummary } from "@traces-host/core-server";
import { CollectionCard } from "@/components/collection-card";
import { NewCollectionButton } from "@/components/dashboard/new-collection";
import { EmptyState } from "@/components/ui/empty-state";
import { getServices } from "@/server/context";
import { requirePageUser } from "@/server/pages";

export default async function DashboardCollectionsPage() {
  const { viewer } = await requirePageUser("/dashboard/collections");
  const services = await getServices();
  const collections = (await services.collections.listByOwner(viewer.userId, viewer)).map((c) =>
    toCollectionSummary(c.collection, c.owner),
  );
  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center justify-between gap-4">
        <p className="text-body-medium text-on-surface-variant">
          Curated sets of traces you can share or export as a dataset.
        </p>
        <NewCollectionButton />
      </div>
      {collections.length ? (
        <ul className="grid gap-3 sm:grid-cols-2">
          {collections.map((c) => (
            <li key={c.id}>
              <CollectionCard collection={c} />
            </li>
          ))}
        </ul>
      ) : (
        <EmptyState title="No collections yet">
          Create one here, or use “Add to collection” on any trace.
        </EmptyState>
      )}
    </div>
  );
}
