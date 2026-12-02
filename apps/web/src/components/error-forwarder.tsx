"use client";

import { useEffect } from "react";

/** At most this many reports per page load; a render loop must not flood the endpoint. */
const MAX_REPORTS = 5;
let sent = 0;
const seen = new Set<string>();

function describe(value: unknown): [string, string, string | undefined] {
  if (value instanceof Error) return [value.name || "Error", value.message, value.stack];
  try {
    return ["NonError", typeof value === "string" ? value : JSON.stringify(value), undefined];
  } catch {
    return ["NonError", String(value), undefined];
  }
}

/**
 * Sends one browser error to `POST /api/errors/client` (same origin, so the CSP doesn't change
 * and no ingest key reaches the page). The server forwards it to the error tracker as service
 * `web-client` (docs/plans/BETA_READINESS_PLAN.md I3). Only the error and the page path are
 * sent: no query string, no page content. Errors with a `digest` came from the server, which
 * has reported them already.
 */
export function reportClientError(value: unknown, fallbackType = "Error"): void {
  if ((value as { digest?: unknown } | null)?.digest !== undefined) return;
  const [described, message, stack] = describe(value);
  const type = described === "NonError" ? fallbackType : described;
  const key = `${type}:${message}`;
  if (sent >= MAX_REPORTS || seen.has(key)) return;
  seen.add(key);
  sent++;
  try {
    fetch("/api/errors/client", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        type: type.slice(0, 200),
        message: message.slice(0, 2_000),
        stack: stack?.slice(0, 8_000),
        path: window.location.pathname.slice(0, 500),
      }),
      keepalive: true,
      credentials: "omit",
    }).catch(() => {});
  } catch {
    // Never let reporting throw in the page.
  }
}

/** Catches uncaught errors and unhandled rejections for the whole page (root layout). */
export function ErrorForwarder() {
  useEffect(() => {
    const onError = (e: ErrorEvent) => {
      // Resource load errors and cross-origin "Script error." carry nothing useful.
      if (!e.error && (!e.message || e.message === "Script error.")) return;
      reportClientError(e.error ?? e.message);
    };
    const onRejection = (e: PromiseRejectionEvent) => {
      reportClientError(e.reason, "UnhandledRejection");
    };
    window.addEventListener("error", onError);
    window.addEventListener("unhandledrejection", onRejection);
    return () => {
      window.removeEventListener("error", onError);
      window.removeEventListener("unhandledrejection", onRejection);
    };
  }, []);
  return null;
}
