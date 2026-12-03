import { toCollectionInvitation, toCollectionSummary } from "@traces-host/core-server";
import { CollectionCard } from "@/components/collection-card";
import { CollectionInvitations } from "@/components/dashboard/collection-invitations";
import { NewCollectionButton } from "@/components/dashboard/new-collection";
import { EmptyState } from "@/components/ui/empty-state";
import { getServices } from "@/server/context";
import { requirePageUser } from "@/server/pages";

export default async function DashboardCollectionsPage() {
  const { viewer, user } = await requirePageUser("/dashboard/collections");
  const services = await getServices();
  const [writable, pending] = await Promise.all([
    services.collections.listWritable(viewer),
    services.collections.listInvitations(viewer),
  ]);
  const collections = writable.map((c) => toCollectionSummary(c.collection, c.owner, c));
  const invitations = pending.map(toCollectionInvitation);
  return (
    <div className="flex flex-col gap-4">
      <CollectionInvitations invitations={invitations} />
      <div className="flex items-center justify-between gap-4">
        <p className="text-sm text-fg-muted">
          Collections you own or contribute to: curated sets of traces you can share or export as a
          dataset.
        </p>
        <NewCollectionButton username={user.username} />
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
          Create one here or with the + menu, then upload into it with{" "}
          <code className="font-mono text-[13px]">traces upload --collection</code>.
        </EmptyState>
      )}
    </div>
  );
}
