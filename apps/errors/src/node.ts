/** Thin `node:http` adapter for the tracker's WHATWG handler. */
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import type { Logger } from "@traces-host/core-server/errors";
import type { ErrorsApp } from "./app.js";

/** IncomingMessage → Request (body streamed) and Response → ServerResponse. */
export function nodeListener(app: ErrorsApp, log: Logger) {
  return (req: IncomingMessage, res: ServerResponse): void => {
    void (async () => {
      try {
        // Only the path and query are read; a fixed origin keeps a hostile Host header out.
        const url = new URL(req.url ?? "/", "http://errors.internal");
        const headers = new Headers();
        for (const [name, value] of Object.entries(req.headers)) {
          if (value === undefined) continue;
          if (Array.isArray(value)) for (const v of value) headers.append(name, v);
          else headers.set(name, value);
        }
        const method = req.method ?? "GET";
        const hasBody = method !== "GET" && method !== "HEAD";
        const request = new Request(url, {
          method,
          headers,
          ...(hasBody
            ? { body: Readable.toWeb(req) as unknown as ReadableStream<Uint8Array>, duplex: "half" }
            : {}),
        } as RequestInit);
        const response = await app.handle(request);
        const out: Record<string, string | string[]> = {};
        response.headers.forEach((value, name) => {
          if (name !== "set-cookie") out[name] = value;
        });
        const cookies = response.headers.getSetCookie();
        if (cookies.length > 0) out["set-cookie"] = cookies;
        res.writeHead(response.status, out);
        res.end(response.body ? Buffer.from(await response.arrayBuffer()) : undefined);
      } catch (err) {
        log.error({ err }, "unhandled error");
        if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
        res.end('{"error":"internal_error"}');
      }
    })();
  };
}
