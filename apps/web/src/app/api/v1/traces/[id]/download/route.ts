import { DownloadQuery, type DownloadResponse } from "@traces-host/api-contract";
import { getViewerOrNull } from "@/server/auth";
import { getServices } from "@/server/context";
import { json, limitByIp, NO_STORE, parseQuery, route, wantsJson } from "@/server/http";

/**
 * 302 to a short-lived presigned URL, or the link as JSON with `Accept: application/json`.
 * A conversion that isn't cached yet is rate-limited per IP, and answers 409 for very large traces.
 */
export const GET = route<{ id: string }>(async (req, { params }) => {
  const { id } = await params;
  const q = parseQuery(new URL(req.url), DownloadQuery);
  const services = await getServices();
  const link = await services.traces.download(id, await getViewerOrNull(), q.format, {
    includeReasoning: q.includeReasoning,
    replacements: q.replacements,
    beforeConvert: () => limitByIp(services, req, "convert"),
  });
  if (wantsJson(req)) {
    const body: DownloadResponse = link;
    return json(body);
  }
  return new Response(null, { status: 302, headers: { ...NO_STORE, location: link.url } });
});
