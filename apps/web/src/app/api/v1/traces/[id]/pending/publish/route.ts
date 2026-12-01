import { toTraceDetail } from "@traces-host/core-server";
import { requireUser } from "@/server/auth";
import { getServices } from "@/server/context";
import { json, route } from "@/server/http";

/** Makes the pending revision live (owner only), replacing the current content. */
export const POST = route<{ id: string }>(async (req, { params }) => {
  const { id } = await params;
  const { viewer } = await requireUser(req);
  const services = await getServices();
  return json(toTraceDetail(await services.traces.publishPendingRevision(id, viewer)));
});
