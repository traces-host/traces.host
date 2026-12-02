import "server-only";
import {
  type ErrorLogEntry,
  type ErrorReporter,
  errorReporterFromEnv,
  isAppError,
} from "@traces-host/core-server";
import { webLogger } from "./logger";

/**
 * Error reporting for web (docs/plans/BETA_READINESS_PLAN.md I3). Two reporters, each with its
 * own ingest key: `web` for server errors and `web-client` for forwarded browser errors, so a
 * flood from browsers can't use up the server's share of the tracker's rate limit. Both do
 * nothing while ERRORS_INGEST_URL is unset.
 */
let server: ErrorReporter | null = null;
let client: ErrorReporter | null = null;
let overrides: { server: ErrorReporter; client: ErrorReporter } | null = null;

function onDrop(count: number, reason: string) {
  // warn, not error: an error log would be reported again.
  webLogger().warn({ count, reason }, "error reports dropped");
}

export function errorReporter(): ErrorReporter {
  if (overrides) return overrides.server;
  server ??= errorReporterFromEnv(process.env, { onDrop });
  return server;
}

export function clientErrorReporter(): ErrorReporter {
  if (overrides) return overrides.client;
  client ??= errorReporterFromEnv(process.env, { keyVar: "ERRORS_CLIENT_INGEST_KEY", onDrop });
  return client;
}

/** `createLogger({ onError })` hook for webLogger(). */
export function captureLogEntry(entry: ErrorLogEntry): void {
  errorReporter().captureLog(entry);
}

/** Where an error happened, for the log line and the report. */
export interface ErrorContext {
  reqId?: string | null;
  method?: string;
  path?: string;
  /** e.g. `[trace page] inline content failed` */
  label?: string;
  tags?: Record<string, string | number | boolean>;
}

/**
 * Logs an unexpected error with pino and reports it (through the logger's hook, so once).
 * Expected failures (`AppError`) are logged at warn and not reported.
 */
export function reportError(err: unknown, ctx: ErrorContext = {}): void {
  try {
    const { label, reqId, ...fields } = ctx;
    const log = reqId ? webLogger().child({ reqId }) : webLogger();
    const line = { err, ...fields.tags, method: fields.method, path: fields.path };
    if (isAppError(err)) log.warn(line, label ?? "request failed");
    else log.error(line, label ?? "unhandled error");
  } catch {
    // Reporting must never turn into a second failure.
  }
}

/** Tests inject recording reporters. Pass null to reset. */
export function setErrorReportersForTesting(
  r: { server: ErrorReporter; client: ErrorReporter } | null,
): void {
  overrides = r;
}
