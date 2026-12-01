/**
 * Building and sending upstream requests. Only the headers listed here are ever sent upstream:
 * nothing from the client is forwarded except `anthropic-beta` (Anthropic upstreams only).
 */
import type { schema } from "@traces-host/core-server";
import { toAnthropicUpstreamBody, toChatRequest } from "./translate/request.js";
import type { AnthropicRequest } from "./translate/types.js";

export const ANTHROPIC_VERSION = "2023-06-01";

export interface UpstreamRequest {
  url: string;
  headers: Record<string, string>;
  body: string;
}

export function buildUpstreamRequest(args: {
  provider: schema.InferenceProviderRow;
  route: schema.InferenceModelRouteRow;
  model: schema.InferenceModelRow;
  apiKey: string;
  body: AnthropicRequest;
  anthropicBeta: string | null;
}): UpstreamRequest {
  const { provider, route, apiKey } = args;
  // Admin-defined extras first, so the gateway-managed headers below always win.
  const extra = provider.headers ?? {};
  if (provider.format === "anthropic") {
    const headers: Record<string, string> = {
      ...extra,
      "content-type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": ANTHROPIC_VERSION,
    };
    if (args.anthropicBeta) headers["anthropic-beta"] = args.anthropicBeta;
    return {
      url: `${provider.baseUrl}/messages`,
      headers,
      body: JSON.stringify(toAnthropicUpstreamBody(args.body, route.upstreamModel)),
    };
  }
  return {
    url: `${provider.baseUrl}/chat/completions`,
    headers: {
      ...extra,
      "content-type": "application/json",
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(
      toChatRequest(args.body, {
        upstreamModel: route.upstreamModel,
        reasoning: args.model.reasoning,
      }),
    ),
  };
}

export type CallResult =
  | {
      kind: "response";
      res: Response;
      /** Aborts the upstream request (body included). */
      abort: AbortController;
      /** Stops forwarding client aborts; call once the exchange is over. */
      detach: () => void;
    }
  | { kind: "aborted" }
  | { kind: "timeout" }
  | { kind: "network"; error: unknown };

/**
 * Sends one upstream request. A client disconnect aborts it (also later, while the body
 * streams, until `detach`); upstream headers must arrive within `headersTimeoutMs`.
 */
export async function callUpstream(
  fetchImpl: typeof fetch,
  req: UpstreamRequest,
  clientSignal: AbortSignal,
  headersTimeoutMs: number,
): Promise<CallResult> {
  if (clientSignal.aborted) return { kind: "aborted" };
  const abort = new AbortController();
  const onClientAbort = () => abort.abort();
  clientSignal.addEventListener("abort", onClientAbort, { once: true });
  const detach = () => clientSignal.removeEventListener("abort", onClientAbort);
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    abort.abort();
  }, headersTimeoutMs);
  try {
    const res = await fetchImpl(req.url, {
      method: "POST",
      headers: req.headers,
      body: req.body,
      signal: abort.signal,
      redirect: "error",
    });
    return { kind: "response", res, abort, detach };
  } catch (error) {
    detach();
    if (clientSignal.aborted) return { kind: "aborted" };
    if (timedOut) return { kind: "timeout" };
    return { kind: "network", error };
  } finally {
    clearTimeout(timer);
  }
}

/** `Retry-After` as milliseconds (delta-seconds or an HTTP date); null when absent or invalid. */
export function retryAfterMs(value: string | null, nowMs: number): number | null {
  if (!value) return null;
  const v = value.trim();
  if (/^\d+(\.\d+)?$/.test(v)) return Math.round(Number(v) * 1000);
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : Math.max(0, t - nowMs);
}

/**
 * The human-readable message of an upstream error body (Anthropic and OpenAI envelopes both put
 * it at `error.message`). Read with a size cap and never logged: it can quote the request.
 */
export async function upstreamErrorMessage(res: Response): Promise<string | null> {
  try {
    const text = await readCapped(res, 64 * 1024);
    const parsed = JSON.parse(text) as {
      error?: { message?: unknown } | string;
      message?: unknown;
    };
    const msg =
      typeof parsed.error === "object" && parsed.error !== null
        ? parsed.error.message
        : (parsed.error ?? parsed.message);
    return typeof msg === "string" && msg ? msg.slice(0, 2000) : null;
  } catch {
    return null;
  }
}

async function readCapped(res: Response, max: number): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < max) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.byteLength;
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  return new TextDecoder().decode(Buffer.concat(chunks).subarray(0, max));
}

/** Releases a response body we don't need (frees the connection). */
export function discard(res: Response): void {
  res.body?.cancel().catch(() => {});
}
