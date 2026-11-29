import { toCollectionSummary } from "@traces-host/core-server";
import { CollectionCard } from "@/components/collection-card";
import { NewCollectionForm } from "@/components/dashboard/new-collection";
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
      <NewCollectionForm />
      {collections.length ? (
        <ul className="grid gap-3 sm:grid-cols-2">
          {collections.map((c) => (
            <li key={c.id}>
              <CollectionCard collection={c} />
            </li>
          ))}
        </ul>
      ) : (
        <p className="rounded-xl border border-dashed border-border-strong p-8 text-center text-fg-muted">
          Collections group traces into curated datasets you can export as a zip.
        </p>
      )}
    </div>
  );
}
