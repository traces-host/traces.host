import { TraceContentQuery } from "@traces-host/api-contract";
import { getViewerOrNull } from "@/server/auth";
import { getServices } from "@/server/context";
import { json, parseQuery, route } from "@/server/http";

/**
 * Canonical traces.host/v1 JSON for the viewer (owners also get their drafts).
 * `?revision=pending` returns the pending revision instead (owner only; 404 when there is none).
 */
export const GET = route<{ id: string }>(async (req, { params }) => {
  const { id } = await params;
  const { revision } = parseQuery(new URL(req.url), TraceContentQuery);
  const services = await getServices();
  const viewer = await getViewerOrNull();
  if (revision === "pending") {
    const p = await services.traces.getPendingContent(id, viewer);
    const etag = `"p${p.revision}-${p.contentSha256.slice(0, 16)}"`;
    const headers = { etag, "cache-control": "private, no-cache" };
    if (req.headers.get("if-none-match") === etag)
      return new Response(null, { status: 304, headers });
    return json(p.content, { headers });
  }
  const view = await services.traces.get(id, viewer);
  const t = view.trace;
  const etag = `"r${t.revision}-${(t.contentSha256 ?? "none").slice(0, 16)}-${t.status}"`;
  const headers = { etag, "cache-control": "private, no-cache" };
  if (req.headers.get("if-none-match") === etag)
    return new Response(null, { status: 304, headers });
  return json(await services.traces.readCanonical(t), { headers });
});
