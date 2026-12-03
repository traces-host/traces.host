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
  // Up to 100 redacted strings of 2,000 characters each, at up to 6 bytes per JSON-escaped one.
  const body = await parseBody(req, UpdateTraceRequest, { maxBytes: 2 * 1024 * 1024 });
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
