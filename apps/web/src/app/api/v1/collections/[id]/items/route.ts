import { AddCollectionItemRequest, ReorderCollectionRequest } from "@traces-host/api-contract";
import { toCollectionSummary } from "@traces-host/core-server";
import { z } from "zod";
import { requireUser } from "@/server/auth";
import { getServices } from "@/server/context";
import { json, noContent, parseBody, route } from "@/server/http";

type P = { id: string };

/** Adds a trace (re-adding updates its note). */
export const POST = route<P>(async (req, { params }) => {
  const { id } = await params;
  const { viewer } = await requireUser(req);
  const body = await parseBody(req, AddCollectionItemRequest);
  const services = await getServices();
  await services.collections.addItem(id, viewer, body.traceId, body.note ?? null);
  const r = await services.collections.loadVisible(id, viewer);
  return json(toCollectionSummary(r.collection, r.owner, r), { status: 201 });
});

/** Reorders items: listed trace ids first, in order; the rest keep their relative order. */
export const PUT = route<P>(async (req, { params }) => {
  const { id } = await params;
  const { viewer } = await requireUser(req);
  // Up to 10,000 trace ids.
  const { traceIds } = await parseBody(req, ReorderCollectionRequest, { maxBytes: 1024 * 1024 });
  const services = await getServices();
  await services.collections.reorder(id, viewer, traceIds);
  return noContent();
});

/** Removes a trace given as JSON `{ traceId }` (same as DELETE /items/:traceId). */
export const DELETE = route<P>(async (req, { params }) => {
  const { id } = await params;
  const { viewer } = await requireUser(req);
  const { traceId } = await parseBody(req, z.object({ traceId: z.string().min(1) }));
  const services = await getServices();
  await services.collections.removeItem(id, viewer, traceId);
  return noContent();
});
