import { collectionPath } from "@traces-host/api-contract";
import { looksLikeId } from "@traces-host/core-server";
import { permanentRedirect, redirect } from "next/navigation";
import { getViewerOrNull } from "@/server/auth";
import { getServices } from "@/server/context";
import { orNotFound } from "@/server/pages";

type Props = { params: Promise<{ owner: string }> };

/**
 * `/c/<id>` (the original collection URL) redirects to `/c/<owner>/<name>`;
 * `/c/<username>` goes to that user's profile.
 */
export default async function CollectionShortLink({ params }: Props) {
  const raw = decodeURIComponent((await params).owner);
  if (!looksLikeId("collection", raw)) redirect(`/u/${encodeURIComponent(raw)}`);
  const services = await getServices();
  const c = await orNotFound(services.collections.loadAccess(raw, await getViewerOrNull()));
  permanentRedirect(collectionPath(c.owner.username, c.collection.name));
}
