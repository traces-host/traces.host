import { SearchQuery } from "@traces-host/api-contract";
import { toSearchResponse } from "@traces-host/core-server";
import { getViewerOrNull } from "@/server/auth";
import { getServices } from "@/server/context";
import { json, limitByIpLocal, parseQuery, route } from "@/server/http";

export const GET = route(async (req) => {
  limitByIpLocal(req, "search");
  const query = parseQuery(new URL(req.url), SearchQuery);
  const viewer = await getViewerOrNull();
  const services = await getServices();
  return json(toSearchResponse(await services.search.search(query, viewer)));
});
