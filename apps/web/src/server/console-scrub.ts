import "server-only";
import { safeError, scrubErrorMessage } from "@traces-host/core-server";

/**
 * Next.js logs uncaught page, RSC and action errors with its own `console.error(err)` before
 * `onRequestError` runs (`RouteModule.onRequestError` in next/dist/server/route-modules). A
 * DrizzleQueryError's message and `params` carry SQL parameters (trace text, drafts included),
 * so that line would bypass the scrubbing pino applies (`safeError`, packages/core-server
 * src/logger.ts). This wraps `console.error` and `console.warn` so every Error argument is
 * logged in its `safeError` form and string arguments lose a drizzle `params:` suffix.
 */
const WRAPPED = Symbol.for("traces-host.console-scrub");

type ConsoleMethod = (...args: unknown[]) => void;

/** One console argument, scrubbed: errors → `safeError`, strings → `params:` cut off. */
export function scrubConsoleArg(arg: unknown): unknown {
  try {
    if (typeof arg === "string") return scrubErrorMessage(arg);
    return safeError(arg);
  } catch {
    // Scrubbing must never swallow the line, nor let an unscrubbed object through.
    return typeof arg === "object" && arg !== null ? "[unloggable value]" : arg;
  }
}

/** Wraps `target.error` and `target.warn`. Calling it again (register() twice) does nothing. */
export function scrubConsole(target: Pick<Console, "error" | "warn"> = console): void {
  for (const name of ["error", "warn"] as const) {
    const original = target[name] as ConsoleMethod & { [WRAPPED]?: true };
    if (original[WRAPPED]) continue;
    const wrapped = function (this: unknown, ...args: unknown[]) {
      return original.apply(this, args.map(scrubConsoleArg));
    } as ConsoleMethod & { [WRAPPED]?: true };
    wrapped[WRAPPED] = true;
    target[name] = wrapped;
  }
}
