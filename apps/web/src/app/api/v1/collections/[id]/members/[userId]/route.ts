import { requireUser } from "@/server/auth";
import { getServices } from "@/server/context";
import { noContent, route } from "@/server/http";

type P = { id: string; userId: string };

/** Owner removes a contributor, or a contributor leaves (their traces stay). */
export const DELETE = route<P>(async (req, { params }) => {
  const { id, userId } = await params;
  const { viewer } = await requireUser(req);
  const services = await getServices();
  await services.collections.removeMember(id, viewer, userId);
  return noContent();
});
