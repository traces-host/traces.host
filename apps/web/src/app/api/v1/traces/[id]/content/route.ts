import { TraceContentQuery } from "@traces-host/api-contract";
import type { StoredBlob } from "@traces-host/core-server";
import { getViewerOrNull } from "@/server/auth";
import { contentResponse } from "@/server/content";
import { getServices } from "@/server/context";
import { chargeIpLocal, IP_RATE_LIMITS, limitByIpLocal, parseQuery, route } from "@/server/http";

/**
 * Canonical traces.host/v1 JSON for the viewer (owners also get their drafts).
 * `?revision=pending` returns the pending revision instead (owner only; 404 when there is none).
 * The stored blob is streamed, never parsed (see `contentResponse`). Rate-limited per IP in
 * process, weighted by the size sent.
 */
export const GET = route<{ id: string }>(async (req, { params }) => {
  const { id } = await params;
  limitByIpLocal(req, "content");
  const { revision } = parseQuery(new URL(req.url), TraceContentQuery);
  const services = await getServices();
  const viewer = await getViewerOrNull();
  let etag: string;
  let open: () => Promise<StoredBlob>;
  if (revision === "pending") {
    const p = await services.traces.openPendingContent(id, viewer);
    etag = `"p${p.revision}-${(p.contentSha256 ?? "none").slice(0, 16)}"`;
    open = p.open;
  } else {
    const c = await services.traces.openContent(id, viewer);
    const t = c.trace;
    etag = `"r${t.revision}-${(t.contentSha256 ?? "none").slice(0, 16)}-${t.status}"`;
    open = c.open;
  }
  const headers = new Headers({
    etag,
    "cache-control": "private, no-cache",
    vary: "accept-encoding",
  });
  if (req.headers.get("if-none-match") === etag)
    return new Response(null, { status: 304, headers });
  const blob = await open();
  const bytesPerToken = IP_RATE_LIMITS.content?.bytesPerToken;
  if (bytesPerToken)
    chargeIpLocal(req, "content", Math.floor(blob.compressedBytes / bytesPerToken));
  return contentResponse(req, blob, headers);
});
