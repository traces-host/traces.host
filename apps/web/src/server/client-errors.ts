import "server-only";
import { buildEvent, type IngestEventInput, parseStack } from "@traces-host/core-server";
import { z } from "zod";
import { webEnv } from "./env";
import { clientErrorReporter } from "./error-sink";
import { clientIp } from "./http";

/**
 * `POST /api/errors/client` (docs/plans/BETA_READINESS_PLAN.md I3): browser errors from
 * `ErrorForwarder`, forwarded to the tracker as service `web-client`. Anonymous, so it is capped
 * three ways: body size, a per-IP limit kept in this process (no database work per report), and
 * the tracker's own per-key rate limit.
 */
export const MAX_CLIENT_REPORT_BYTES = 16 * 1024;

/**
 * Per-IP reports per minute. A technical guard for an anonymous endpoint, overridable with
 * ERRORS_CLIENT_REPORTS_PER_MIN; the page itself sends at most 5 per load.
 */
export const DEFAULT_CLIENT_REPORTS_PER_MIN = 10;
const MAX_TRACKED_IPS = 10_000;

const ClientReport = z.object({
  type: z.string().max(200).default("Error"),
  message: z.string().max(2_000),
  stack: z.string().max(8_000).optional(),
  path: z.string().max(500).optional(),
});

const buckets = new Map<string, { tokens: number; at: number }>();

export function clientReportsPerMin(env: Record<string, string | undefined> = process.env): number {
  const n = Number.parseInt(env.ERRORS_CLIENT_REPORTS_PER_MIN ?? "", 10);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_CLIENT_REPORTS_PER_MIN;
}

function takeToken(ip: string, perMin: number, nowMs: number): boolean {
  if (buckets.size > MAX_TRACKED_IPS) buckets.clear();
  const b = buckets.get(ip) ?? { tokens: perMin, at: nowMs };
  b.tokens = Math.min(perMin, b.tokens + ((nowMs - b.at) * perMin) / 60_000);
  b.at = nowMs;
  buckets.set(ip, b);
  if (b.tokens < 1) return false;
  b.tokens -= 1;
  return true;
}

/** Tests start each case with empty buckets. */
export function resetClientErrorLimitsForTesting(): void {
  buckets.clear();
}

function sameOrigin(req: Request): boolean {
  const site = req.headers.get("sec-fetch-site");
  if (site && site !== "same-origin") return false;
  const origin = req.headers.get("origin");
  if (!origin) return true;
  return origin === new URL(req.url).origin || origin === new URL(webEnv().APP_URL).origin;
}

/**
 * The body as text, or null once it passes `max` bytes. Reads the stream chunk by chunk and stops
 * at the cap, so a chunked body without Content-Length is never buffered whole.
 */
export async function readCapped(
  req: Request,
  max: number = MAX_CLIENT_REPORT_BYTES,
): Promise<string | null> {
  const declared = Number(req.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > max) return null;
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Builds the tracker event for a browser report (exported for tests). */
export function clientEvent(report: z.infer<typeof ClientReport>): IngestEventInput {
  const event = buildEvent(undefined, { message: report.message, path: report.path });
  event.exception = {
    type: report.type || "Error",
    message: report.message,
    frames: parseStack(report.stack),
    ...(report.stack ? { stack: report.stack } : {}),
  };
  return event;
}

const noContent = () =>
  new Response(null, { status: 204, headers: { "cache-control": "no-store" } });

export async function handleClientErrorReport(req: Request): Promise<Response> {
  const reporter = clientErrorReporter();
  if (!reporter.enabled) return noContent();
  if (!sameOrigin(req)) return new Response(null, { status: 403 });
  if (!takeToken(clientIp(req), clientReportsPerMin(), Date.now())) {
    return new Response(null, { status: 429, headers: { "retry-after": "60" } });
  }
  const text = await readCapped(req);
  if (text === null) return new Response(null, { status: 413 });
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return new Response(null, { status: 400 });
  }
  const parsed = ClientReport.safeParse(raw);
  if (!parsed.success) return new Response(null, { status: 400 });
  reporter.captureEvent(clientEvent(parsed.data));
  return noContent();
}
