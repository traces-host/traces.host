import type { Instrumentation } from "next";

/**
 * Error reporting for what route handlers don't catch themselves: page and RSC renders,
 * server actions and the proxy (docs/plans/BETA_READINESS_PLAN.md I3). Route handlers wrapped
 * in `route()` turn errors into 500 responses and report them there, so they don't come
 * through here twice.
 *
 * `register()` scrubs `console.error`/`console.warn` (src/server/console-scrub.ts): Next logs
 * the uncaught errors below with its own `console.error(err)`, SQL parameters and all, before
 * `onRequestError` runs. The reporter starts lazily on the first error.
 */
export async function register(): Promise<void> {
  // The literal comparison lets the bundler drop the Node-only import from an edge build.
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { scrubConsole } = await import("./server/console-scrub");
    scrubConsole();
  }
}

/** Next.js control-flow throws (redirect(), notFound(), dynamic bailouts), not failures. */
function isControlFlow(err: unknown): boolean {
  const digest = (err as { digest?: unknown } | null)?.digest;
  if (typeof digest !== "string") return false;
  return (
    digest.startsWith("NEXT_") ||
    digest === "DYNAMIC_SERVER_USAGE" ||
    digest === "BAILOUT_TO_CLIENT_SIDE_RENDERING"
  );
}

export const onRequestError: Instrumentation.onRequestError = async (err, request, context) => {
  // The literal comparison lets the bundler drop the Node-only import from an edge build.
  if (process.env.NEXT_RUNTIME === "nodejs") {
    if (isControlFlow(err)) return;
    const { reportError } = await import("./server/error-sink");
    const reqId = request.headers["x-request-id"];
    reportError(err, {
      label: `[${context.routeType}] unhandled error`,
      method: request.method,
      path: request.path,
      reqId: typeof reqId === "string" ? reqId : null,
      tags: {
        routePath: context.routePath,
        routeType: context.routeType,
        ...(context.renderSource ? { renderSource: context.renderSource } : {}),
      },
    });
  }
};
