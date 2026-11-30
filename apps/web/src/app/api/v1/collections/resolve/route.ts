import { parseCollectionRef, ResolveCollectionQuery } from "@traces-host/api-contract";
import { badRequest, toCollectionSummary } from "@traces-host/core-server";
import { getViewerOrNull } from "@/server/auth";
import { getServices } from "@/server/context";
import { json, parseQuery, route } from "@/server/http";

/**
 * Resolves `?owner=&name=` or `?ref=` (`owner/name`, a /c/ URL or an id) to a CollectionSummary,
 * following rename redirects. Used by `traces upload --collection`.
 */
export const GET = route(async (req) => {
  const q = parseQuery(new URL(req.url), ResolveCollectionQuery);
  const ref =
    q.owner && q.name
      ? { owner: q.owner, name: q.name.toLowerCase() }
      : q.ref
        ? parseCollectionRef(q.ref)
        : null;
  if (!ref) throw badRequest("Pass owner and name, or ref (owner/name, a collection URL or id)");
  const services = await getServices();
  const viewer = await getViewerOrNull();
  const r = await services.collections.resolveRef(ref, viewer);
  return json(toCollectionSummary(r.collection, r.owner, r));
});
