import { PublishPendingRequest } from "@traces-host/api-contract";
import { toTraceDetail } from "@traces-host/core-server";
import { requireUser } from "@/server/auth";
import { getServices } from "@/server/context";
import { json, parseBody, route } from "@/server/http";

/**
 * Makes the pending revision live (owner only), replacing the current content. On a published
 * trace, an update redacted without name detection needs `acknowledgeNerNotRun: true`.
 */
export const POST = route<{ id: string }>(async (req, { params }) => {
  const { id } = await params;
  const { viewer } = await requireUser(req);
  const body = await parseBody(req, PublishPendingRequest);
  const services = await getServices();
  return json(toTraceDetail(await services.traces.publishPendingRevision(id, viewer, body)));
});
