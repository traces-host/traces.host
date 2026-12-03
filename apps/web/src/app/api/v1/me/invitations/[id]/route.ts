import { toCollectionSummary } from "@traces-host/core-server";
import { requireUser } from "@/server/auth";
import { getServices } from "@/server/context";
import { json, noContent, route } from "@/server/http";

type P = { id: string };

/** Accepts the invitation to collection `id`: you become a contributor. Returns the collection. */
export const POST = route<P>(async (req, { params }) => {
  const { id } = await params;
  const { viewer } = await requireUser(req);
  const services = await getServices();
  const access = await services.collections.acceptInvitation(id, viewer);
  return json(toCollectionSummary(access.collection, access.owner, { role: access.role }));
});

/** Declines the invitation to collection `id` (a no-op when there is none). */
export const DELETE = route<P>(async (req, { params }) => {
  const { id } = await params;
  const { viewer } = await requireUser(req);
  const services = await getServices();
  await services.collections.declineInvitation(id, viewer);
  return noContent();
});
