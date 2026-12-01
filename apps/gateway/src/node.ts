/**
 * Thin `node:http` adapter for the WHATWG handler: IncomingMessage → Request (body streamed,
 * not buffered) and Response → ServerResponse (streamed with backpressure). A client
 * disconnect aborts the request's signal and cancels the response body, which the gateway
 * turns into an upstream abort and an `aborted` usage row.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import type { Logger } from "@traces-host/core-server";
import type { RequestContext } from "./gateway.js";

export type WebHandler = (request: Request, ctx: RequestContext) => Promise<Response>;

/** Headers the Response API may carry that must not be copied onto a Node response. */
const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-connection",
  "transfer-encoding",
  "upgrade",
  "te",
  "trailer",
]);

export function toWebRequest(req: IncomingMessage, signal: AbortSignal): Request {
  // The handler only reads the path and query; a fixed origin keeps a hostile Host header out.
  const url = new URL(req.url ?? "/", "http://gateway.internal");
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) for (const v of value) headers.append(name, v);
    else headers.set(name, value);
  }
  const method = req.method ?? "GET";
  const hasBody = method !== "GET" && method !== "HEAD";
  return new Request(url, {
    method,
    headers,
    signal,
    ...(hasBody
      ? { body: Readable.toWeb(req) as unknown as ReadableStream<Uint8Array>, duplex: "half" }
      : {}),
  } as RequestInit);
}

/** Writes a Response to a ServerResponse; resolves when done or the client went away. */
export async function writeWebResponse(res: ServerResponse, response: Response): Promise<void> {
  const headers: Record<string, string> = {};
  response.headers.forEach((value, name) => {
    if (!HOP_BY_HOP.has(name)) headers[name] = value;
  });
  res.writeHead(response.status, headers);
  if (!response.body) {
    res.end();
    return;
  }
  const reader = response.body.getReader();
  const onClose = () => {
    reader.cancel().catch(() => {});
  };
  res.on("close", onClose);
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (res.destroyed) break;
      if (!res.write(value)) {
        await new Promise<void>((resolve) => {
          const go = () => {
            res.off("drain", go);
            res.off("close", go);
            resolve();
          };
          res.on("drain", go);
          res.on("close", go);
        });
      }
    }
  } catch {
    // The body errored or was cancelled because the client left; nothing more to send.
  } finally {
    res.off("close", onClose);
    if (!res.destroyed) res.end();
  }
}

export function createNodeListener(handler: WebHandler, logger: Logger) {
  return (req: IncomingMessage, res: ServerResponse): void => {
    const controller = new AbortController();
    // `close` before the response finished means the client disconnected.
    res.on("close", () => {
      if (!res.writableFinished) controller.abort();
    });
    void (async () => {
      try {
        const response = await handler(toWebRequest(req, controller.signal), {
          signal: controller.signal,
        });
        if (controller.signal.aborted || res.destroyed) {
          response.body?.cancel().catch(() => {});
          return;
        }
        await writeWebResponse(res, response);
      } catch (err) {
        logger.error({ err }, "unhandled gateway error");
        if (!res.headersSent) {
          res.writeHead(500, { "content-type": "application/json" });
          res.end('{"type":"error","error":{"type":"api_error","message":"Internal error"}}');
        } else {
          res.destroy();
        }
      }
    })();
  };
}
