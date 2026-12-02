/**
 * Error reporter shared by web, the worker and the gateway (docs/plans/BETA_READINESS_PLAN.md
 * I3). It turns errors into tracker events (cause chain, stack frames, the same scrubbing as the
 * logs), batches them and posts them to the tracker's ingest endpoint.
 *
 * It never throws and never retries: a failed or slow post drops its batch, and a full queue
 * drops new events. Without `ERRORS_INGEST_URL` (or a key) it does nothing at all.
 */
import { type ErrorLogEntry, isValueField, safeError, scrubErrorMessage } from "../logger.js";
import { parseStack } from "./stack.js";
import {
  type EventContext,
  type ExceptionInfo,
  INGEST_LIMITS,
  type IngestEventInput,
  type LEVELS,
} from "./wire.js";

export type ReportLevel = (typeof LEVELS)[number];

/** What a caller knows about where an error happened. */
export interface ReportContext {
  level?: ReportLevel;
  /** Overrides the event message (defaults to the error's message). */
  message?: string;
  /** What failed (a log line's message): the event message becomes `label: error message`. */
  label?: string;
  reqId?: string | null;
  method?: string;
  /** Request path; a query string is cut off. */
  path?: string;
  status?: number;
  job?: string;
  tags?: Record<string, unknown>;
}

export interface ErrorReporterOptions {
  /** Full URL of the tracker's ingest endpoint (`…/api/ingest`). Unset → disabled. */
  url?: string;
  /** This service's ingest key. Unset → disabled. */
  key?: string;
  release?: string;
  environment?: string;
  fetch?: typeof fetch;
  /** Per post (default 5 s). */
  timeoutMs?: number;
  /** Events per post (default 20). */
  maxBatch?: number;
  /** How long an event waits for others before a post (default 2 s). */
  flushIntervalMs?: number;
  /** Events held while posts are slow or failing; more are dropped (default 200). */
  maxQueue?: number;
  /** Told about dropped events (log at `warn` or below: an `error` log would be reported). */
  onDrop?: (count: number, reason: "queue_full" | "post_failed") => void;
  now?: () => Date;
}

export interface ErrorReporter {
  readonly enabled: boolean;
  /** Queues a report of `err`. Never throws. */
  capture(err: unknown, ctx?: ReportContext): void;
  /** Queues an already-built event (the web app's forwarded browser errors). Never throws. */
  captureEvent(event: IngestEventInput): void;
  /** Hook for `createLogger({ onError })`: reports `error` and `fatal` lines. */
  captureLog(entry: ErrorLogEntry): void;
  /** Posts everything queued. Never rejects. */
  flush(): Promise<void>;
  /** Flushes and stops the timer. */
  close(): Promise<void>;
}

const DEFAULTS = { timeoutMs: 5_000, maxBatch: 20, flushIntervalMs: 2_000, maxQueue: 200 };

/** Log fields that become event context instead of tags. */
const CONTEXT_FIELDS = new Set(["reqId", "method", "path", "status", "job"]);
/** pino's own bindings, never useful as tags. */
const SKIPPED_FIELDS = new Set(["pid", "hostname", "name", "level", "time", "msg", "v"]);
/** Logged fields that may hold credentials or presigned URLs (pino redacts them in logs too). */
const SECRET_FIELD = /url|token|secret|password|key|authorization|cookie/i;

function truncate(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** Drops the query string and fragment, which can carry tokens. */
export function cleanPath(path: string): string {
  const i = path.search(/[?#]/);
  return truncate(i === -1 ? path : path.slice(0, i), 500);
}

/** Primitive tags only, truncated, without value-bearing or secret-looking keys. */
export function cleanTags(
  raw: Record<string, unknown> | undefined,
): Record<string, string | number | boolean> | undefined {
  if (!raw) return undefined;
  const out: Record<string, string | number | boolean> = {};
  let n = 0;
  for (const [key, value] of Object.entries(raw)) {
    if (n >= INGEST_LIMITS.tagCount) break;
    if (SKIPPED_FIELDS.has(key) || CONTEXT_FIELDS.has(key)) continue;
    if (isValueField(key) || SECRET_FIELD.test(key)) continue;
    const k = truncate(key, 64);
    if (typeof value === "string")
      out[k] = truncate(scrubErrorMessage(value), INGEST_LIMITS.tagChars);
    else if (typeof value === "number" && Number.isFinite(value)) out[k] = value;
    else if (typeof value === "boolean") out[k] = value;
    else continue;
    n++;
  }
  return n > 0 ? out : undefined;
}

interface Serialized {
  type?: unknown;
  message?: unknown;
  stack?: unknown;
  code?: unknown;
  cause?: unknown;
}

function toException(s: Serialized, depth: number): ExceptionInfo {
  const stack = typeof s.stack === "string" ? s.stack : undefined;
  const out: ExceptionInfo = {
    type: truncate(typeof s.type === "string" && s.type ? s.type : "Error", 200),
    message: truncate(typeof s.message === "string" ? s.message : "", INGEST_LIMITS.messageChars),
    frames: parseStack(stack),
  };
  if (typeof s.code === "string" || typeof s.code === "number") {
    out.code = truncate(String(s.code), 64);
  }
  if (stack) out.stack = truncate(stack, INGEST_LIMITS.stackChars);
  if (depth < INGEST_LIMITS.causeDepth && s.cause !== undefined) {
    if (s.cause !== null && typeof s.cause === "object") {
      out.cause = toException(s.cause as Serialized, depth + 1);
    } else if (typeof s.cause === "string") {
      out.cause = {
        type: "Cause",
        message: truncate(s.cause, INGEST_LIMITS.messageChars),
        frames: [],
      };
    }
  }
  return out;
}

/**
 * Builds an exception from any thrown value with `safeError`'s scrubbing (no SQL parameters,
 * no value fields, scrubbed cause chain). Non-errors become a `NonError` with their string form.
 */
export function exceptionFrom(err: unknown): ExceptionInfo {
  const s = safeError(err);
  if (s !== null && typeof s === "object" && "message" in s) return toException(s as Serialized, 0);
  let text: string;
  try {
    text = typeof err === "string" ? err : (JSON.stringify(err) ?? String(err));
  } catch {
    text = String(err);
  }
  return {
    type: "NonError",
    message: truncate(scrubErrorMessage(text), INGEST_LIMITS.messageChars),
    frames: [],
  };
}

function contextFrom(ctx: ReportContext): EventContext | undefined {
  const out: EventContext = {};
  if (ctx.reqId) out.reqId = truncate(ctx.reqId, 128);
  if (ctx.method) out.method = truncate(ctx.method, 16);
  if (ctx.path) out.path = cleanPath(ctx.path);
  if (typeof ctx.status === "number" && Number.isInteger(ctx.status)) out.status = ctx.status;
  if (ctx.job) out.job = truncate(ctx.job, 100);
  const tags = cleanTags(ctx.tags);
  if (tags) out.tags = tags;
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Turns a thrown value and its context into an ingest event. */
export function buildEvent(
  err: unknown,
  ctx: ReportContext = {},
  base: { release?: string; environment?: string; now?: Date } = {},
): IngestEventInput {
  const exception = err === undefined || err === null ? undefined : exceptionFrom(err);
  const own = ctx.message ?? exception?.message;
  const combined = ctx.label ? (own ? `${ctx.label}: ${own}` : ctx.label) : own;
  const message = truncate(
    scrubErrorMessage(combined ?? "Unknown error"),
    INGEST_LIMITS.messageChars,
  );
  const event: IngestEventInput = {
    timestamp: (base.now ?? new Date()).toISOString(),
    level: ctx.level ?? "error",
    message: message || "Unknown error",
  };
  if (base.release) event.release = truncate(base.release, 64);
  if (base.environment) event.environment = truncate(base.environment, 64);
  if (exception) event.exception = exception;
  const context = contextFrom(ctx);
  if (context) event.context = context;
  return event;
}

/** Maps a log line to a report: `err` becomes the exception, `reqId`/`job`/… the context. */
export function contextFromLog(entry: ErrorLogEntry): ReportContext {
  const f = entry.fields;
  const str = (v: unknown) => (typeof v === "string" ? v : undefined);
  const ctx: ReportContext = {
    level: entry.level,
    reqId: str(f.reqId),
    method: str(f.method),
    path: str(f.path),
    job: str(f.job),
    tags: f,
  };
  if (typeof f.status === "number") ctx.status = f.status;
  // The log message names what failed; the error's own (scrubbed) message says why.
  if (entry.msg) ctx.label = entry.msg;
  return ctx;
}

const DISABLED: ErrorReporter = {
  enabled: false,
  capture() {},
  captureEvent() {},
  captureLog() {},
  flush: async () => {},
  close: async () => {},
};

export function createErrorReporter(opts: ErrorReporterOptions): ErrorReporter {
  const url = opts.url?.trim();
  const key = opts.key?.trim();
  if (!url || !key) return DISABLED;
  const doFetch = opts.fetch ?? globalThis.fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULTS.timeoutMs;
  const maxBatch = Math.max(
    1,
    Math.min(opts.maxBatch ?? DEFAULTS.maxBatch, INGEST_LIMITS.eventsPerBatch),
  );
  const flushIntervalMs = opts.flushIntervalMs ?? DEFAULTS.flushIntervalMs;
  const maxQueue = opts.maxQueue ?? DEFAULTS.maxQueue;
  const now = opts.now ?? (() => new Date());

  const queue: IngestEventInput[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running: Promise<void> | null = null;
  let closed = false;

  function drop(count: number, reason: "queue_full" | "post_failed") {
    try {
      opts.onDrop?.(count, reason);
    } catch {
      // ignore
    }
  }

  function enqueue(event: IngestEventInput) {
    if (closed) return;
    if (queue.length >= maxQueue) {
      drop(1, "queue_full");
      return;
    }
    queue.push(event);
    if (queue.length >= maxBatch) void flush();
    else if (!timer) {
      timer = setTimeout(() => {
        timer = null;
        void flush();
      }, flushIntervalMs);
      timer.unref?.();
    }
  }

  async function post(batch: IngestEventInput[]): Promise<void> {
    try {
      const res = await doFetch(url as string, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
        body: JSON.stringify({ events: batch }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      // Drain the body so the connection is reused; the tracker's answer is not needed.
      await res.arrayBuffer().catch(() => {});
      if (!res.ok) drop(batch.length, "post_failed");
    } catch {
      drop(batch.length, "post_failed");
    }
  }

  function flush(): Promise<void> {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    // One post at a time; a flush during a post waits for it and then sends the rest.
    running ??= (async () => {
      try {
        while (queue.length > 0) await post(queue.splice(0, maxBatch));
      } finally {
        running = null;
      }
    })();
    return running;
  }

  const base = () => ({ release: opts.release, environment: opts.environment, now: now() });

  return {
    enabled: true,
    capture(err, ctx) {
      try {
        enqueue(buildEvent(err, ctx, base()));
      } catch {
        // Building an event must never break the caller.
      }
    },
    captureEvent(event) {
      try {
        enqueue({
          ...event,
          release: event.release ?? opts.release,
          environment: event.environment ?? opts.environment,
        });
      } catch {
        // ignore
      }
    },
    captureLog(entry) {
      try {
        enqueue(buildEvent(entry.err, contextFromLog(entry), base()));
      } catch {
        // ignore
      }
    },
    flush: () => flush().catch(() => {}),
    async close() {
      await flush().catch(() => {});
      closed = true;
    },
  };
}

/**
 * The reporter configured by the environment: `ERRORS_INGEST_URL`, the key in `keyVar`
 * (`ERRORS_INGEST_KEY` by default), and Railway's `RAILWAY_GIT_COMMIT_SHA` and
 * `RAILWAY_ENVIRONMENT_NAME` as release and environment.
 */
export function errorReporterFromEnv(
  env: Record<string, string | undefined> = process.env,
  opts: Omit<ErrorReporterOptions, "url" | "key" | "release" | "environment"> & {
    keyVar?: string;
  } = {},
): ErrorReporter {
  const { keyVar = "ERRORS_INGEST_KEY", ...rest } = opts;
  return createErrorReporter({
    ...rest,
    url: env.ERRORS_INGEST_URL,
    key: env[keyVar],
    release: env.RAILWAY_GIT_COMMIT_SHA?.slice(0, 12) || undefined,
    environment: env.RAILWAY_ENVIRONMENT_NAME || undefined,
  });
}
