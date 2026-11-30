import { MyTracesQuery, type MyTracesResponse } from "@traces-host/api-contract";
import { toTraceCard } from "@traces-host/core-server";
import { requireUser } from "@/server/auth";
import { getServices } from "@/server/context";
import { json, parseQuery, route } from "@/server/http";

/** Your own traces, newest first, drafts included (`?status=draft,published&cursor=`). */
export const GET = route(async (req) => {
  const q = parseQuery(new URL(req.url), MyTracesQuery);
  const { viewer } = await requireUser(req);
  const services = await getServices();
  const page = await services.traces.listByOwner(viewer.userId, viewer, {
    limit: q.limit,
    cursor: q.cursor,
    status: q.status,
  });
  const body: MyTracesResponse = {
    items: page.items.map(toTraceCard),
    nextCursor: page.nextCursor,
  };
  return json(body);
});
