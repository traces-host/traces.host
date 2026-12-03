import { UpdateCollectionRequest } from "@traces-host/api-contract";
import { toCollectionDetail, toCollectionSummary } from "@traces-host/core-server";
import { getViewerOrNull, requireUser } from "@/server/auth";
import { getServices } from "@/server/context";
import { json, noContent, parseBody, route } from "@/server/http";

type P = { id: string };

export const GET = route<P>(async (_req, { params }) => {
  const { id } = await params;
  const services = await getServices();
  return json(toCollectionDetail(await services.collections.get(id, await getViewerOrNull())));
});

/** Owner-only update. A new `name` renames the collection; the old name keeps redirecting. */
export const PATCH = route<P>(async (req, { params }) => {
  const { id } = await params;
  const { viewer } = await requireUser(req);
  // The readme alone may be COLLECTION_README_MAX (50,000) characters.
  const body = await parseBody(req, UpdateCollectionRequest, { maxBytes: 512 * 1024 });
  const services = await getServices();
  const r = await services.collections.update(id, viewer, body);
  return json(toCollectionSummary(r.collection, r.owner, r));
});

export const DELETE = route<P>(async (req, { params }) => {
  const { id } = await params;
  const { viewer } = await requireUser(req);
  const services = await getServices();
  await services.collections.delete(id, viewer);
  return noContent();
});
