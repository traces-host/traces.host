import { requireUser } from "@/server/auth";
import { getServices } from "@/server/context";
import { noContent, route } from "@/server/http";

export const DELETE = route<{ id: string; traceId: string }>(async (req, { params }) => {
  const { id, traceId } = await params;
  const { viewer } = await requireUser(req);
  const services = await getServices();
  await services.collections.removeItem(id, viewer, traceId);
  return noContent();
});
