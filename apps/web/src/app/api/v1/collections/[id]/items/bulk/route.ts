import { BulkAddItemsRequest, type BulkAddItemsResponse } from "@traces-host/api-contract";
import { toCollectionSummary } from "@traces-host/core-server";
import { requireUser } from "@/server/auth";
import { getServices } from "@/server/context";
import { json, parseBody, route } from "@/server/http";

type P = { id: string };

/** Adds up to 500 traces at once (owner or contributor). Ineligible ones are listed in `skipped`. */
export const POST = route<P>(async (req, { params }) => {
  const { id } = await params;
  const { viewer } = await requireUser(req);
  // Up to BULK_ADD_MAX (500) ids of up to 100 characters.
  const { traceIds } = await parseBody(req, BulkAddItemsRequest, { maxBytes: 256 * 1024 });
  const services = await getServices();
  const r = await services.collections.addItems(id, viewer, traceIds);
  const c = await services.collections.loadAccess(id, viewer);
  const body: BulkAddItemsResponse = {
    added: r.added,
    skipped: r.skipped,
    collection: toCollectionSummary(c.collection, c.owner, c),
  };
  return json(body);
});
