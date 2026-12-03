import "server-only";
import { meetsMinimumVersion } from "@traces-host/agent-protocol";
import { CLIENT_HEADER, compareVersions } from "@traces-host/api-contract";
import {
  AppError,
  type BucketSpec,
  badRequest,
  parseClientHeader,
  rateLimited,
  type Services,
  toApiError,
} from "@traces-host/core-server";
import type { z } from "zod";
import { webEnv } from "./env";
import { type ErrorContext, reportError } from "./error-sink";
import { LocalTokenBuckets } from "./local-rate-limit";

export const NO_STORE = { "cache-control": "private, no-store" } as const;

export function json(data: unknown, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers);
  if (!headers.has("cache-control")) headers.set("cache-control", NO_STORE["cache-control"]);
  return Response.json(data, { ...init, headers });
}

export function noContent(): Response {
  return new Response(null, { status: 204, headers: NO_STORE });
}

/**
 * `{ error: { code, message, details? } }` with the right status (+ Retry-After for 429).
 * Unexpected errors (500s that aren't AppErrors) are logged and reported once, with `ctx`.
 */
export function errorResponse(err: unknown, ctx: ErrorContext = {}): Response {
  const { status, body } = toApiError(err);
  const headers = new Headers(NO_STORE);
  if (status === 429) {
    const ms = (body.error.details as { retryAfterMs?: number } | undefined)?.retryAfterMs;
    if (typeof ms === "number" && Number.isFinite(ms))
      headers.set("retry-after", String(Math.max(1, Math.ceil(ms / 1000))));
  }
  if (status >= 500 && !(err instanceof AppError)) {
    reportError(err, { label: "[api] unhandled error", ...ctx });
  }
  return Response.json(body, { status, headers });
}

/**
 * Rejects clients older than the configured minimums with 426: traces CLI builds below
 * MIN_CLI_VERSION, Traces Code builds below MIN_AGENT_VERSION, and either one's redactor below
 * MIN_REDACTOR_VERSION.
 */
export function checkClientVersion(req: Request): void {
  const header = req.headers.get(CLIENT_HEADER);
  if (!header) return; // browsers and third-party clients
  const env = webEnv();
  const info = parseClientHeader(header);
  const client = info.clientVersion ?? "";
  const agent = client.startsWith("traces-code/") ? client.slice("traces-code/".length) : null;
  const cli = client.startsWith("cli/") ? client.slice("cli/".length) : null;
  const redact = info.redactorVersion?.replace(/^redact@/, "");
  const outdated: string[] = [];
  if (cli && compareVersions(cli, env.MIN_CLI_VERSION) < 0)
    outdated.push(`CLI ${cli} < ${env.MIN_CLI_VERSION}`);
  // Same check as the gateway's, so an agent web accepts is never turned away there.
  if (agent && !meetsMinimumVersion(agent, env.MIN_AGENT_VERSION))
    outdated.push(`Traces Code ${agent} < ${env.MIN_AGENT_VERSION}`);
  if (redact && compareVersions(redact, env.MIN_REDACTOR_VERSION) < 0)
    outdated.push(`redactor ${redact} < ${env.MIN_REDACTOR_VERSION}`);
  if (outdated.length === 0) return;
  if (agent) {
    throw new AppError(
      "upgrade_required",
      `Please update Traces Code to the latest version: ${outdated.join(", ")}`,
      {
        details: {
          minAgentVersion: env.MIN_AGENT_VERSION,
          minRedactorVersion: env.MIN_REDACTOR_VERSION,
        },
      },
    );
  }
  throw new AppError(
    "upgrade_required",
    `Please upgrade the traces CLI (npm i -g @traces-host/cli@latest): ${outdated.join(", ")}`,
    {
      details: {
        minCliVersion: env.MIN_CLI_VERSION,
        minRedactorVersion: env.MIN_REDACTOR_VERSION,
      },
    },
  );
}

/**
 * Upload endpoints accept only the traces CLI (or a program built on its SDK), which redacts on the
 * user's machine and says so in `x-traces-client: cli/<ver> redact/<ver>`. Anything else gets 426
 * so a script calling the API directly can't skip the version gate by leaving the header out. The
 * header can still be forged; processing also checks the trace's own redactor version.
 */
export function requireClientHeader(req: Request): void {
  const info = parseClientHeader(req.headers.get(CLIENT_HEADER));
  if (info.clientVersion?.startsWith("cli/") && info.redactorVersion) return;
  throw new AppError(
    "upgrade_required",
    "Uploads must come from the traces CLI (npm i -g @traces-host/cli@latest), which redacts traces on your machine",
    { details: { reason: "client_required", header: CLIENT_HEADER } },
  );
}

type RouteContext<P> = { params: Promise<P> };
type Handler<P> = (req: Request, ctx: RouteContext<P>) => Promise<Response>;

/**
 * Wraps a route handler: client-version gate (426), AppError → JSON error, unknown → 500.
 * `skipVersionCheck` keeps bootstrap endpoints (cli/config) reachable by outdated clients;
 * `requireClient` answers 426 to requests without a traces CLI `x-traces-client` header.
 */
export function route<P = Record<string, never>>(
  fn: Handler<P>,
  opts: { skipVersionCheck?: boolean; requireClient?: boolean } = {},
): Handler<P> {
  return async (req, ctx) => {
    try {
      if (opts.requireClient) requireClientHeader(req);
      if (!opts.skipVersionCheck) checkClientVersion(req);
      return await fn(req, ctx);
    } catch (err) {
      return errorResponse(err, requestContext(req));
    }
  };
}

/** Method, path and request id (set by proxy.ts) for logs and error reports. */
export function requestContext(req: Request): ErrorContext {
  return {
    method: req.method,
    path: new URL(req.url).pathname,
    reqId: req.headers.get("x-request-id"),
  };
}

function zodDetails(error: z.ZodError) {
  return {
    issues: error.issues.slice(0, 20).map((i) => ({
      path: i.path.join("."),
      message: i.message,
    })),
  };
}

export async function parseBody<S extends z.ZodType>(
  req: Request,
  schema: S,
): Promise<z.output<S>> {
  let raw: unknown;
  try {
    const text = await req.text();
    raw = text.length === 0 ? {} : JSON.parse(text);
  } catch {
    throw badRequest("Request body must be valid JSON");
  }
  const r = schema.safeParse(raw);
  if (!r.success) throw badRequest("Invalid request body", zodDetails(r.error));
  return r.data;
}

/** Parses URL search params (repeated keys become comma lists, matching the csv() schemas). */
export function parseQuery<S extends z.ZodType>(
  input: URL | URLSearchParams,
  schema: S,
): z.output<S> {
  const params = input instanceof URL ? input.searchParams : input;
  const obj: Record<string, string> = {};
  for (const key of new Set(params.keys())) {
    const values = params.getAll(key).filter((v) => v !== "");
    if (values.length > 0) obj[key] = values.join(",");
  }
  const r = schema.safeParse(obj);
  if (!r.success) throw badRequest("Invalid query parameters", zodDetails(r.error));
  return r.data;
}

/** Client IP from X-Forwarded-For, counting TRUSTED_PROXY_HOPS entries from the right. */
export function clientIp(req: Request): string {
  const hops = webEnv().TRUSTED_PROXY_HOPS;
  const xff = req.headers.get("x-forwarded-for");
  if (xff && hops > 0) {
    const parts = xff
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const ip = parts[Math.max(0, parts.length - hops)];
    if (ip) return ip;
  }
  return req.headers.get("x-real-ip")?.trim() || "unknown";
}

/**
 * Per-IP buckets (per-user buckets live in core-server's services). Roughly 3× the user limits.
 * A `null` limit is not configured yet and doesn't limit anything; the owner sets the value
 * (docs/plans/BETA_READINESS_PLAN.md, "Values the owner sets").
 */
export const IP_RATE_LIMITS = {
  upload: { capacity: 180, refillPerSec: 180 / 3600 },
  vote: { capacity: 600, refillPerSec: 600 / 86_400 },
  report: { capacity: 60, refillPerSec: 60 / 86_400 },
  export: { capacity: 30, refillPerSec: 30 / 3600 },
  deviceStart: { capacity: 10, refillPerSec: 10 / 3600 },
  devicePoll: { capacity: 120, refillPerSec: 1 },
  deviceDecide: { capacity: 30, refillPerSec: 30 / 3600 },
  /** Download conversions that aren't cached yet (parsed in the web process), W1. */
  convert: null as BucketSpec | null,
  /**
   * Reports from visitors who aren't signed in, W8: checked in process first (limitByIpLocal),
   * then in Postgres (limitByIp), on top of `report`, which applies to every report. 10 per day
   * per IP (owner value, approved 2026-12-02).
   */
  reportAnon: { capacity: 10, refillPerSec: 10 / 86_400 } as BucketSpec | null,
  // In-process buckets (limitByIpLocal), W2.
  /** GET /traces (search). */
  search: null as BucketSpec | null,
  /** GET /collections/search. */
  collectionSearch: null as BucketSpec | null,
  /**
   * GET /traces/:id/content: a request needs 1 token. Sending a trace then also takes 1 token per
   * `bytesPerToken` of the stored (gzipped) blob, so large traces use up the allowance faster.
   */
  content: null as (BucketSpec & { bytesPerToken: number }) | null,
} as const satisfies Record<string, BucketSpec | null>;

export type IpAction = keyof typeof IP_RATE_LIMITS;

export async function limitByIp(services: Services, req: Request, action: IpAction): Promise<void> {
  const spec: BucketSpec | null = IP_RATE_LIMITS[action];
  if (!spec) return;
  await services.rateLimit.consumeOrThrow(`ip:${action}:${clientIp(req)}`, 1, spec);
}

/** Actions limited in process by `limitByIpLocal` instead of the Postgres limiter. */
export type LocalIpAction = "search" | "collectionSearch" | "content" | "reportAnon";

/** Process-wide buckets behind `limitByIpLocal` (tests clear them). */
export const localIpBuckets = new LocalTokenBuckets(10_000);

/**
 * Like `limitByIp`, for hot anonymous reads: an in-process LRU token bucket instead of a
 * Postgres write per request. Per replica (docs/plans/BETA_READINESS_PLAN.md W2).
 */
export function limitByIpLocal(req: Request, action: LocalIpAction, cost = 1): void {
  const spec: BucketSpec | null = IP_RATE_LIMITS[action];
  if (!spec || cost <= 0) return;
  const r = localIpBuckets.consume(`${action}:${clientIp(req)}`, cost, spec);
  if (!r.allowed) throw rateLimited(r.retryAfterMs);
}

/**
 * The size-weighted part of a local limit: deducts `cost` after the request was let through
 * (the bucket may go into debt, so the next requests wait). Never throws.
 */
export function chargeIpLocal(req: Request, action: LocalIpAction, cost: number): void {
  const spec: BucketSpec | null = IP_RATE_LIMITS[action];
  if (!spec) return;
  localIpBuckets.charge(`${action}:${clientIp(req)}`, cost, spec);
}

/** Wants JSON instead of a redirect (CLI and fetch clients). */
export function wantsJson(req: Request): boolean {
  return (req.headers.get("accept") ?? "").toLowerCase().includes("application/json");
}
