/**
 * Process-level error handling for the Node services (worker, gateway): what happens when an
 * error escapes every handler, and how a deliberate fatal exit waits for its error report.
 *
 * Without these, Node prints an uncaught error raw (a DrizzleQueryError's message and `params`
 * carry SQL parameters) and exits before the reporter's next batch, so the crash is neither
 * scrubbed nor reported.
 */
import type { Logger } from "../logger.js";
import type { ErrorReporter } from "./reporter.js";

/**
 * How long a crashing process waits for its error report before exiting: one ingest post (the
 * reporter's per-post timeout, 5 s). A technical bound, not a business value.
 */
export const EXIT_FLUSH_TIMEOUT_MS = 5_000;

/** Waits for `reporter.flush()`, at most `timeoutMs`. Never rejects. */
export async function flushWithin(
  reporter: Pick<ErrorReporter, "flush">,
  timeoutMs: number = EXIT_FLUSH_TIMEOUT_MS,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.resolve()
        .then(() => reporter.flush())
        .catch(() => {}),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export interface ExitOptions {
  /** `process.exit` by default; tests pass a recorder. */
  exit?: (code: number) => void;
  /** Bound on the flush (default `EXIT_FLUSH_TIMEOUT_MS`). */
  flushTimeoutMs?: number;
}

/**
 * An exit function for fatal paths (e.g. the worker's watchdog): flushes queued error reports,
 * bounded by `flushTimeoutMs`, then exits with the code. Exits once, however often it is called.
 */
export function exitAfterFlush(
  reporter: Pick<ErrorReporter, "flush">,
  opts: ExitOptions = {},
): (code: number) => Promise<void> {
  const exit = opts.exit ?? ((code: number) => process.exit(code));
  const timeoutMs = opts.flushTimeoutMs ?? EXIT_FLUSH_TIMEOUT_MS;
  let exiting: Promise<void> | null = null;
  return (code) => {
    exiting ??= flushWithin(reporter, timeoutMs).then(() => exit(code));
    return exiting;
  };
}

/** The part of `process` the handlers attach to. */
export interface ProcessEvents {
  on(event: "uncaughtException", listener: (err: unknown) => void): unknown;
  on(event: "unhandledRejection", listener: (reason: unknown) => void): unknown;
}

export interface ProcessErrorHandlerOptions extends ExitOptions {
  /**
   * Must report `fatal` lines (`createLogger({ onError: reporter.captureLog })`): the handlers
   * log through it, which scrubs the error (`safeError`) and reports it once.
   */
  logger: Logger;
  reporter: Pick<ErrorReporter, "flush">;
  /** `process` by default. */
  target?: ProcessEvents;
}

export interface ProcessErrorHandlers {
  onUncaughtException(err: unknown): Promise<void>;
  onUnhandledRejection(reason: unknown): Promise<void>;
}

/**
 * Installs `uncaughtException` and `unhandledRejection` handlers that log at `fatal` through
 * pino (scrubbed, and reported through the logger's hook), flush the reporter for at most
 * `flushTimeoutMs`, and exit 1.
 *
 * Both exit, which keeps Node's default behaviour: since Node 15 an unhandled rejection is
 * raised as an uncaught exception (`--unhandled-rejections=throw`) and ends the process.
 * Registering a listener would otherwise turn that crash into a silent carry-on. A second
 * failure while the first is flushing is logged and joins the same exit.
 */
export function installProcessErrorHandlers(
  opts: ProcessErrorHandlerOptions,
): ProcessErrorHandlers {
  const target = opts.target ?? process;
  const exit = exitAfterFlush(opts.reporter, opts);

  function fail(err: unknown, msg: string): Promise<void> {
    try {
      opts.logger.fatal({ err }, msg);
    } catch {
      // Logging must not stop the exit.
    }
    return exit(1);
  }

  const handlers: ProcessErrorHandlers = {
    onUncaughtException: (err) => fail(err, "uncaught exception: exiting"),
    onUnhandledRejection: (reason) => fail(reason, "unhandled promise rejection: exiting"),
  };
  target.on("uncaughtException", (err) => void handlers.onUncaughtException(err));
  target.on("unhandledRejection", (reason) => void handlers.onUnhandledRejection(reason));
  return handlers;
}
