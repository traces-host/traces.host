import { CreateCollectionRequest } from "@traces-host/api-contract";
import { notFound, RATE_LIMITS, toCollectionSummary } from "@traces-host/core-server";
import { z } from "zod";
import { getViewerOrNull, requireUser } from "@/server/auth";
import { getServices } from "@/server/context";
import { json, parseBody, parseQuery, route } from "@/server/http";

const ListQuery = z.object({ owner: z.string().max(100).optional() });

/**
 * `?owner=<username>` lists that user's visible collections; otherwise the collections you can
 * add traces to (your own, then those you contribute to; auth required). Each item has `role`.
 */
export const GET = route(async (req) => {
  const { owner } = parseQuery(new URL(req.url), ListQuery);
  const services = await getServices();
  if (owner) {
    const viewer = await getViewerOrNull();
    const u = await services.users.getByUsername(owner);
    if (!u || u.bannedAt) throw notFound("User");
    const rows = await services.collections.listByOwner(u.id, viewer);
    return json({ items: rows.map((r) => toCollectionSummary(r.collection, r.owner, r)) });
  }
  const { viewer } = await requireUser(req);
  const rows = await services.collections.listWritable(viewer);
  return json({ items: rows.map((r) => toCollectionSummary(r.collection, r.owner, r)) });
});

export const POST = route(async (req) => {
  const { viewer } = await requireUser(req);
  // The readme alone may be COLLECTION_README_MAX (50,000) characters.
  const body = await parseBody(req, CreateCollectionRequest, { maxBytes: 512 * 1024 });
  const services = await getServices();
  await services.rateLimit.consumeOrThrow(
    `collection:${viewer.userId}`,
    1,
    RATE_LIMITS.collectionCreate,
  );
  const r = await services.collections.create(viewer, body);
  return json(toCollectionSummary(r.collection, r.owner, r), { status: 201 });
});
