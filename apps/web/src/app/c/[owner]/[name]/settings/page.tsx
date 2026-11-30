import { notFound } from "next/navigation";
import { CollectionSettings } from "@/components/collection/collection-settings";
import { loadCollectionByName } from "@/server/loaders";
import { orNotFound } from "@/server/pages";

type Props = { params: Promise<{ owner: string; name: string }> };

export default async function CollectionSettingsPage({ params }: Props) {
  const p = await params;
  const { detail } = await orNotFound(
    loadCollectionByName(decodeURIComponent(p.owner), decodeURIComponent(p.name)),
  );
  if (detail.role !== "owner") notFound();
  return <CollectionSettings key={detail.updatedAt} collection={detail} />;
}
