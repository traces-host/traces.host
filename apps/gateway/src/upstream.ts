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
 * Keeps the allowlisted values of a client's comma-separated `anthropic-beta` header (the
 * allowlist is the admin setting `anthropic_beta_allowlist`, seeded with
 * `schema.DEFAULT_ANTHROPIC_BETA_ALLOWLIST`; docs/plans/BETA_READINESS_PLAN.md G1). Returns the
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
  | {
      kind: "aborted";
      /**
       * The request had been handed to `fetch` (the prompt may have reached the provider) before
       * the client left; false when it never left the gateway.
       */
      dispatched: boolean;
    }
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
  if (clientSignal.aborted) return { kind: "aborted", dispatched: false };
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
    if (clientSignal.aborted) return { kind: "aborted", dispatched: true };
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

export interface UpstreamError {
  /** `error.type` (Anthropic and OpenAI envelopes). */
  type: string | null;
  /** `error.code` (OpenAI envelopes, e.g. `model_not_found`, `invalid_api_key`). */
  code: string | null;
  message: string | null;
}

/**
 * The parts of an upstream error body the gateway acts on. Anthropic and OpenAI envelopes both
 * put them under `error`. Read with a size cap and never logged: the message can quote the
 * request.
 */
export async function readUpstreamError(res: Response): Promise<UpstreamError> {
  try {
    const parsed = JSON.parse(await readCapped(res, 64 * 1024)) as {
      error?: { message?: unknown; type?: unknown; code?: unknown } | string;
      message?: unknown;
    };
    const e = typeof parsed.error === "object" && parsed.error !== null ? parsed.error : null;
    const msg = e ? e.message : (parsed.error ?? parsed.message);
    const text = (v: unknown) => (typeof v === "string" && v ? v.slice(0, 200) : null);
    return {
      type: text(e?.type),
      code: text(e?.code),
      message: typeof msg === "string" && msg ? msg.slice(0, 2000) : null,
    };
  } catch {
    return { type: null, code: null, message: null };
  }
}

/** The human-readable message of an upstream error body (see `readUpstreamError`). */
export async function upstreamErrorMessage(res: Response): Promise<string | null> {
  return (await readUpstreamError(res)).message;
}

/** Error types and codes that mean the key itself was refused, not the request (G15). */
const AUTH_ERRORS = new Set(["authentication_error", "permission_error", "invalid_api_key"]);

/** A 403 that is about the key (marks it invalid) rather than the request (G15). */
export function isAuthError(e: UpstreamError | null): boolean {
  return !!e && (AUTH_ERRORS.has(e.type ?? "") || AUTH_ERRORS.has(e.code ?? ""));
}

const UNKNOWN_MODEL_RE =
  /\b(?:unknown|invalid|unsupported|no such)\s+model\b|\bmodel\b[^.]{0,80}\b(?:not found|does not exist|doesn't exist|is not available|not supported|unknown)\b|^model:\s/i;

/**
 * A 404 that says the upstream doesn't know the route's model (benches the route for everyone,
 * G15): an OpenAI-style `model_not_found` code or type, or a message that says a model is unknown
 * or missing. A message that merely names the model (a missing file or batch "for claude-…") is
 * about the request, like any other 404: one user's request must not bench a route.
 */
export function isUnknownModel(e: UpstreamError | null): boolean {
  if (!e) return false;
  if (e.code === "model_not_found" || e.type === "model_not_found") return true;
  return UNKNOWN_MODEL_RE.test(e.message ?? "");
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
