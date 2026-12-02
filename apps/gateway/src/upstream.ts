/**
 * Building and sending upstream requests. Only the headers listed here are ever sent upstream:
 * nothing from the client is forwarded except allowlisted `anthropic-beta` values (Anthropic
 * upstreams only).
 */
import type { schema } from "@traces-host/core-server";
import { toAnthropicUpstreamBody, toChatRequest } from "./translate/request.js";
import type { AnthropicRequest } from "./translate/types.js";

export const ANTHROPIC_VERSION = "2023-06-01";

/**
 * The `anthropic-beta` values Traces Code sends (docs/plans/BETA_READINESS_PLAN.md G1), from
 * `requiredBetaHeaders` in OpenCode's `packages/ai/src/protocols/anthropic-messages.ts` at the
 * pinned upstream commit (`apps/agent/upstream.json`):
 * - `interleaved-thinking-2025-05-14`: sent on every request.
 * - `mid-conversation-output-config-2026-07-01`: per-turn effort (Claude Opus 5+ and 5.1+ ids).
 * - `inline-tools-2026-09-15`: tools added or removed mid-conversation (Opus 4.8+, Claude 5+ ids).
 * - `thinking-binding-controls-2026-08-01`: `thinking.block_binding` (Claude 5.1+ ids).
 * Left out: `compact-2026-01-12` (needs `context_management`, which the gateway strips) and the
 * priced `fast-mode-2026-02-01` (needs `speed`, also stripped). Neither is set for this provider.
 */
export const ANTHROPIC_BETA_ALLOWLIST: readonly string[] = Object.freeze([
  "interleaved-thinking-2025-05-14",
  "mid-conversation-output-config-2026-07-01",
  "inline-tools-2026-09-15",
  "thinking-binding-controls-2026-08-01",
]);

/**
 * Keeps the allowlisted values of a client's comma-separated `anthropic-beta` header. Returns the
 * header to send (null when nothing is left) and what was dropped, for the log.
 */
export function filterAnthropicBeta(
  header: string | null,
  allowlist: readonly string[],
): { value: string | null; dropped: string[] } {
  if (!header) return { value: null, dropped: [] };
  const allowed = new Set(allowlist);
  const kept = new Set<string>();
  const dropped = new Set<string>();
  for (const raw of header.split(",")) {
    const v = raw.trim();
    if (!v) continue;
    (allowed.has(v) ? kept : dropped).add(v);
  }
  return { value: kept.size > 0 ? [...kept].join(",") : null, dropped: [...dropped] };
}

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
  /** The client's request after `sanitizeAnthropicRequest`. */
  body: AnthropicRequest;
  /** Already filtered by `filterAnthropicBeta`. */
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

const URL_RE = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>)]+/gi;
const HOST_RE =
  /\b(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:com|net|org|io|ai|dev|app|cloud|co|xyz|sh|run|tech|us|eu|uk|de|cn|so|me|gg|info|biz|site|online|host|services|internal|local)(?::\d+)?\b/gi;
const IPV4_RE = /\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b/g;
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const REQUEST_ID_RE = /\breq_[A-Za-z0-9]{6,}\b/g;
const LABELLED_ID_RE = /\b(request[ _-]?id\W{0,3})[A-Za-z0-9._-]{6,}/gi;
const ESCAPE_RE = /[.*+?^${}()|[\]\\]/g;
export const MAX_CLIENT_ERROR_CHARS = 500;

/**
 * An upstream error message made fit for the agent (docs/plans/BETA_READINESS_PLAN.md G6): the
 * route's upstream model name becomes the public model id, and URLs, hosts and request ids are
 * removed, so the message doesn't reveal which provider or model serves the request. Capped at
 * 500 characters.
 */
export function sanitizeUpstreamMessage(
  message: string,
  route: Pick<schema.InferenceModelRouteRow, "modelId" | "upstreamModel">,
  provider: Pick<schema.InferenceProviderRow, "baseUrl">,
): string {
  let out = message;
  if (route.upstreamModel && route.upstreamModel !== route.modelId) {
    out = out.replace(
      new RegExp(route.upstreamModel.replace(ESCAPE_RE, "\\$&"), "gi"),
      route.modelId,
    );
  }
  out = out.replace(URL_RE, "[url]");
  try {
    const host = new URL(provider.baseUrl).host;
    if (host) out = out.replace(new RegExp(host.replace(ESCAPE_RE, "\\$&"), "gi"), "[host]");
  } catch {
    // An admin-validated base URL always parses; nothing to strip otherwise.
  }
  out = out
    .replace(HOST_RE, "[host]")
    .replace(IPV4_RE, "[host]")
    .replace(UUID_RE, "[id]")
    .replace(REQUEST_ID_RE, "[id]")
    .replace(LABELLED_ID_RE, "$1[id]");
  return out.length > MAX_CLIENT_ERROR_CHARS ? `${out.slice(0, MAX_CLIENT_ERROR_CHARS - 1)}…` : out;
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
