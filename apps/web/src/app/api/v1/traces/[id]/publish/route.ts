import { PublishRequest } from "@traces-host/api-contract";
import { badRequest, toTraceDetail } from "@traces-host/core-server";
import { requireUser } from "@/server/auth";
import { getServices } from "@/server/context";
import { json, parseBody, route } from "@/server/http";

export const POST = route<{ id: string }>(async (req, { params }) => {
  const { id } = await params;
  const { viewer } = await requireUser(req);
  let body: { acceptCc0: true; acknowledgeNerNotRun?: true };
  try {
    body = await parseBody(req, PublishRequest);
  } catch {
    throw badRequest("You must accept the CC0-1.0 dedication to publish (acceptCc0: true)");
  }
  const services = await getServices();
  return json(toTraceDetail(await services.traces.publish(id, viewer, body)));
});
