import { type DestinationStream, type LogFn, type Logger, pino } from "pino";

export type { Logger };

/** An `error` or `fatal` log line, handed to `CreateLoggerOptions.onError`. */
export interface ErrorLogEntry {
  level: "error" | "fatal";
  /** The line's message, if any. */
  msg: string | undefined;
  /** The `err` (or `error`) field, unserialized. Absent when the line carries no error. */
  err: unknown;
  /** Every other field of the line and of the logger's bindings (`child({ reqId })`). */
  fields: Record<string, unknown>;
}

export interface CreateLoggerOptions {
  level?: string;
  name?: string;
  /** Where lines go (stdout by default). Tests pass a collector. */
  destination?: DestinationStream;
  /**
   * Called for every `error` and `fatal` line that passes the level filter, before it is
   * written; services pass their error reporter here. Must not log at `error` itself (that
   * would loop). Anything it throws is swallowed.
   */
  onError?: (entry: ErrorLogEntry) => void;
}

const PINO_ERROR = 50;
const PINO_FATAL = 60;

export function createLogger(opts: CreateLoggerOptions = {}): Logger {
  const onError = opts.onError;
  const options = {
    name: opts.name ?? "traces-host",
    level: opts.level ?? "info",
    // Never log presigned URLs or credentials by accident.
    redact: {
      paths: ["*.url", "*.putUrl", "*.downloadUrl", "*.secretAccessKey", "*.password"],
      censor: "[redacted]",
    },
    // SQL parameters carry trace text (drafts included): errors are scrubbed before logging.
    serializers: { err: safeError, error: safeError, cause: safeError },
    ...(onError
      ? {
          hooks: {
            logMethod(this: Logger, args: unknown[], method: LogFn, level: number) {
              if (level >= PINO_ERROR) {
                try {
                  onError(errorLogEntry(this, args, level >= PINO_FATAL ? "fatal" : "error"));
                } catch {
                  // Reporting must never break logging.
                }
              }
              (method as (...a: unknown[]) => void).apply(this, args);
            },
          },
        }
      : {}),
  };
  return opts.destination ? pino(options, opts.destination) : pino(options);
}

/** Splits pino's call arguments (`(obj, msg)`, `(err, msg)` or `(msg)`) into an entry. */
function errorLogEntry(logger: Logger, args: unknown[], level: "error" | "fatal"): ErrorLogEntry {
  const [first, second] = args;
  const fields: Record<string, unknown> = {};
  try {
    Object.assign(fields, logger.bindings());
  } catch {
    // bindings() is always there on a pino logger; stay safe anyway.
  }
  let err: unknown;
  let msg: string | undefined;
  if (typeof first === "string") {
    msg = first;
  } else if (isErrorLike(first)) {
    err = first;
    msg = typeof second === "string" ? second : undefined;
  } else if (first !== null && typeof first === "object") {
    const obj = first as Record<string, unknown>;
    for (const [key, value] of Object.entries(obj)) {
      if ((key === "err" || key === "error") && err === undefined) err = value;
      else fields[key] = value;
    }
    msg = typeof second === "string" ? second : undefined;
  }
  return { level, msg, err, fields };
}

/** Logger that drops everything (default for tests). */
export const silentLogger: Logger = pino({ level: "silent" });

const PARAMS_MARKER = "\nparams:";
const PARAMS_REDACTED = "\nparams: [redacted]";
const MAX_QUERY_CHARS = 2048;
const MAX_CAUSE_DEPTH = 5;
/**
 * Error properties that can hold query values: drizzle's `params`, postgres-js's
 * `parameters`/`args`, and Postgres's `detail`/`where` (e.g. "Key (slug)=(…) already exists").
 */
const DROPPED_KEYS = new Set(["params", "parameters", "args", "detail", "where"]);

/** Cuts drizzle's `\nparams: …` suffix off an error message. */
export function scrubErrorMessage(message: string): string {
  const i = message.indexOf(PARAMS_MARKER);
  return i === -1 ? message : message.slice(0, i) + PARAMS_REDACTED;
}

/**
 * Both message rules `safeError` applies: the `params:` cut, and blanked quoted values when
 * `code` is a Postgres data exception. Used again by the error tracker on ingest.
 */
export function scrubErrorText(message: string, code?: unknown): string {
  return scrubDriverMessage(scrubErrorMessage(message), code);
}

/** Error fields `safeError` never keeps, because they can hold query values. */
export function isValueField(key: string): boolean {
  return DROPPED_KEYS.has(key);
}

/** The stack's first lines repeat the message (parameters included); keep only the frames. */
function stackFrames(stack: string): string {
  const i = stack.indexOf("\n    at ");
  return i === -1 ? "" : stack.slice(i);
}

/**
 * Postgres data exceptions (SQLSTATE class 22, e.g. `invalid input syntax for type integer:
 * "…"`) quote the offending value in the message.
 */
function scrubDriverMessage(message: string, code: unknown): string {
  if (typeof code !== "string" || !code.startsWith("22")) return message;
  return message.replace(/"(?:[^"\\]|\\.)*"/g, '"[redacted]"');
}

function truncate(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max)}… [${s.length - max} more chars]` : s;
}

function isErrorLike(v: unknown): v is Error {
  return (
    v instanceof Error || (typeof v === "object" && v !== null && "message" in v && "stack" in v)
  );
}

function serialize(err: Error, depth: number): Record<string, unknown> {
  const code = (err as { code?: unknown }).code;
  const message = scrubDriverMessage(scrubErrorMessage(String(err.message ?? "")), code);
  const out: Record<string, unknown> = {
    type:
      err.constructor?.name && err.constructor.name.length > 1 ? err.constructor.name : err.name,
    message,
  };
  if (typeof err.stack === "string") out.stack = `${err.name}: ${message}${stackFrames(err.stack)}`;
  for (const [key, value] of Object.entries(err)) {
    if (key === "message" || key === "stack" || key === "cause") continue;
    if (DROPPED_KEYS.has(key)) continue;
    if (key === "query" && typeof value === "string") {
      out.query = truncate(value, MAX_QUERY_CHARS);
    } else if (isErrorLike(value)) {
      out[key] = depth < MAX_CAUSE_DEPTH ? serialize(value, depth + 1) : "[error]";
    } else if (value === null || ["string", "number", "boolean"].includes(typeof value)) {
      out[key] = typeof value === "string" ? truncate(value, MAX_QUERY_CHARS) : value;
    }
    // Objects and arrays are left out: they are where values hide.
  }
  const cause = (err as { cause?: unknown }).cause;
  if (cause !== undefined) {
    if (isErrorLike(cause)) {
      out.cause = depth < MAX_CAUSE_DEPTH ? serialize(cause, depth + 1) : "[error]";
    } else if (typeof cause === "string") {
      out.cause = truncate(scrubErrorMessage(cause), MAX_QUERY_CHARS);
    }
  }
  return out;
}

/**
 * Serializes an error for logs and error reports without SQL parameters: drops `params` and
 * similar fields, cuts `params:` out of the message, rebuilds the stack header from the scrubbed
 * message, blanks quoted values in Postgres data-exception messages, truncates `query`, and walks
 * the `cause` chain (keeping each cause's Postgres `code`). Non-errors pass through unchanged.
 */
export function safeError(err: unknown): unknown {
  return isErrorLike(err) ? serialize(err, 0) : err;
}
