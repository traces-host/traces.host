import { toTraceDetail } from "@traces-host/core-server";
import { requireUser } from "@/server/auth";
import { getServices } from "@/server/context";
import { json, route } from "@/server/http";

/** Discards the pending revision (owner only); the live trace is unchanged. */
export const DELETE = route<{ id: string }>(async (req, { params }) => {
  const { id } = await params;
  const { viewer } = await requireUser(req);
  const services = await getServices();
  return json(toTraceDetail(await services.traces.discardPendingRevision(id, viewer)));
});
