import { UpdateTraceRequest } from "@traces-host/api-contract";
import { toTraceDetail } from "@traces-host/core-server";
import { getViewerOrNull, requireUser } from "@/server/auth";
import { getServices } from "@/server/context";
import { json, noContent, parseBody, route } from "@/server/http";

type P = { id: string };

export const GET = route<P>(async (_req, { params }) => {
  const { id } = await params;
  const services = await getServices();
  return json(await services.traces.getDetail(id, await getViewerOrNull()));
});

export const PATCH = route<P>(async (req, { params }) => {
  const { id } = await params;
  const { viewer } = await requireUser(req);
  const body = await parseBody(req, UpdateTraceRequest);
  const services = await getServices();
  return json(toTraceDetail(await services.traces.update(id, viewer, body)));
});

export const DELETE = route<P>(async (req, { params }) => {
  const { id } = await params;
  const { viewer } = await requireUser(req);
  const services = await getServices();
  await services.traces.delete(id, viewer);
  return noContent();
});
