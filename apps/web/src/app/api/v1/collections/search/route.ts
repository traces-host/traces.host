import { CollectionSearchQuery, type CollectionSearchResponse } from "@traces-host/api-contract";
import { toCollectionSummary } from "@traces-host/core-server";
import { getServices } from "@/server/context";
import { json, limitByIpLocal, parseQuery, route } from "@/server/http";

/** Public collections for Explore: `?q=&tag=&owner=&sort=trending|likes|traces|updated&cursor=`. */
export const GET = route(async (req) => {
  limitByIpLocal(req, "collectionSearch");
  const query = parseQuery(new URL(req.url), CollectionSearchQuery);
  const services = await getServices();
  const r = await services.collections.search(query);
  const body: CollectionSearchResponse = {
    items: r.items.map((i) => toCollectionSummary(i.collection, i.owner, i)),
    nextCursor: r.nextCursor,
  };
  return json(body);
});
