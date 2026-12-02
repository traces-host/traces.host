import "server-only";
import { Readable } from "node:stream";
import { gunzipLimited, type StoredBlob } from "@traces-host/core-server";

/**
 * Streams a stored canonical blob without parsing it (docs/plans/BETA_READINESS_PLAN.md W1): as
 * is with `content-encoding: gzip` when the client accepts it (browsers decode it transparently),
 * and gunzipped on the fly otherwise. `headers` gets the content headers added.
 */
export function contentResponse(req: Request, blob: StoredBlob, headers: Headers): Response {
  headers.set("content-type", "application/json");
  if (acceptsGzip(req.headers.get("accept-encoding"))) {
    // Next's compression leaves responses that already set content-encoding alone.
    headers.set("content-encoding", "gzip");
    headers.set("content-length", String(blob.compressedBytes));
    return new Response(toWeb(blob.stream), { status: 200, headers });
  }
  return new Response(toWeb(gunzipLimited(blob.stream, blob.maxDecompressedBytes)), {
    status: 200,
    headers,
  });
}

function toWeb(stream: Readable): ReadableStream<Uint8Array> {
  return Readable.toWeb(stream) as ReadableStream<Uint8Array>;
}

/** True when `accept-encoding` lists gzip (or `*`) without `q=0`. */
export function acceptsGzip(header: string | null): boolean {
  if (!header) return false;
  let gzip: boolean | null = null;
  let star = false;
  for (const part of header.split(",")) {
    const [name = "", ...params] = part.split(";").map((s) => s.trim().toLowerCase());
    const q = params.find((p) => p.startsWith("q="));
    const ok = q === undefined || Number.parseFloat(q.slice(2)) > 0;
    if (name === "gzip" || name === "x-gzip") gzip = ok;
    else if (name === "*") star = ok;
  }
  return gzip ?? star;
}
