/**
 * Response helpers. The gateway sets every response header itself: nothing from an upstream
 * response (hop-by-hop headers, request ids, rate-limit or server headers that would identify
 * the provider) reaches the client, and no CORS headers are ever sent.
 */
import { type GatewayErrorCode, gatewayError } from "@traces-host/agent-protocol";

const NO_STORE = "no-store";

export function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": NO_STORE },
  });
}

/** Raw JSON bytes (an Anthropic passthrough body) with gateway-owned headers. */
export function jsonBytes(status: number, body: Uint8Array): Response {
  return new Response(body as Uint8Array<ArrayBuffer>, {
    status,
    headers: { "content-type": "application/json", "cache-control": NO_STORE },
  });
}

export function sse(body: ReadableStream<Uint8Array>): Response {
  return new Response(body, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      // Proxies must not buffer the stream.
      "x-accel-buffering": "no",
    },
  });
}

export function errorResponse(
  code: GatewayErrorCode,
  message: string,
  extra: Parameters<typeof gatewayError>[2] = {},
  statusOverride?: number,
): Response {
  const e = gatewayError(code, message, extra);
  return json(statusOverride ?? e.status, e.body);
}

/** Bare 404 for every path the gateway doesn't serve: no body, no hints. */
export function notFound(): Response {
  return new Response(null, { status: 404 });
}
