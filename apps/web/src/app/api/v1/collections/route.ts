import { CreateCollectionRequest } from "@traces-host/api-contract";
import { notFound, toCollectionSummary } from "@traces-host/core-server";
import { z } from "zod";
import { getViewerOrNull, requireUser } from "@/server/auth";
import { getServices } from "@/server/context";
import { json, parseBody, parseQuery, route } from "@/server/http";

const ListQuery = z.object({ owner: z.string().max(100).optional() });

/** `?owner=<username>` lists that user's visible collections; otherwise your own (auth required). */
export const GET = route(async (req) => {
  const { owner } = parseQuery(new URL(req.url), ListQuery);
  const services = await getServices();
  let ownerId: string;
  let viewer = await getViewerOrNull();
  if (owner) {
    const u = await services.users.getByUsername(owner);
    if (!u) throw notFound("User");
    ownerId = u.id;
  } else {
    viewer = (await requireUser(req)).viewer;
    ownerId = viewer.userId;
  }
  const rows = await services.collections.listByOwner(ownerId, viewer);
  return json({ items: rows.map((r) => toCollectionSummary(r.collection, r.owner)) });
});

export const POST = route(async (req) => {
  const { viewer } = await requireUser(req);
  const body = await parseBody(req, CreateCollectionRequest);
  const services = await getServices();
  const r = await services.collections.create(viewer, body);
  return json(toCollectionSummary(r.collection, r.owner), { status: 201 });
});
