import { toPublicUser } from "@traces-host/core-server";
import { notFound } from "next/navigation";
import { CollectionSettings } from "@/components/collection/collection-settings";
import { getServices } from "@/server/context";
import { loadCollectionByName } from "@/server/loaders";
import { orNotFound } from "@/server/pages";

type Props = { params: Promise<{ owner: string; name: string }> };

export default async function CollectionSettingsPage({ params }: Props) {
  const p = await params;
  const { detail, viewer } = await orNotFound(
    loadCollectionByName(decodeURIComponent(p.owner), decodeURIComponent(p.name)),
  );
  if (detail.role !== "owner") notFound();
  // The owner also sees invitations that haven't been accepted yet.
  const members = await (await getServices()).collections.listMembers(detail.id, viewer);
  const invited = members.filter((m) => m.status === "invited").map((m) => toPublicUser(m.user));
  return <CollectionSettings key={detail.updatedAt} collection={detail} invited={invited} />;
}
