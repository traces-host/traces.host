import { getViewerOrNull } from "@/server/auth";
import { getServices } from "@/server/context";
import { json, route } from "@/server/http";

/** Canonical traces.host/v1 JSON for the viewer (owners also get their drafts). */
export const GET = route<{ id: string }>(async (req, { params }) => {
  const { id } = await params;
  const services = await getServices();
  const view = await services.traces.get(id, await getViewerOrNull());
  const t = view.trace;
  const etag = `"r${t.revision}-${(t.contentSha256 ?? "none").slice(0, 16)}-${t.status}"`;
  const headers = { etag, "cache-control": "private, no-cache" };
  if (req.headers.get("if-none-match") === etag)
    return new Response(null, { status: 304, headers });
  return json(await services.traces.readCanonical(t), { headers });
});
