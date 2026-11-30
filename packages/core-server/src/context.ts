import type { Trace } from "@traces-host/format";
import type { Clock } from "./clock.js";
import type { ServiceConfig } from "./config.js";
import type { Database } from "./db/client.js";
import type { Logger } from "./logger.js";
import type { JobQueue } from "./queue/jobs.js";
import type { BlobStore } from "./storage/blob-store.js";

/**
 * Redaction entry points, injected so tests can mock them. Automatic redaction runs only in
 * the CLI; the server applies the manual redactions an owner asks for on the review page.
 */
export interface RedactDeps {
  /** Also adds `count` to the returned trace's `redaction.counts.manual`. */
  applyManualRedactions(trace: Trace, strings: string[]): { trace: Trace; count: number };
}

/** Everything a service needs. Build once per process and pass to `createServices`. */
export interface ServiceContext {
  db: Database;
  blobs: BlobStore;
  queue: JobQueue;
  clock: Clock;
  config: ServiceConfig;
  redact: RedactDeps;
  logger?: Logger;
  /** Injected for api.github.com calls (defaults to global fetch). */
  fetch?: typeof fetch;
}

/** Real manual redaction from @traces-host/redact. */
export async function defaultRedactDeps(): Promise<RedactDeps> {
  const mod = await import("@traces-host/redact");
  return { applyManualRedactions: mod.applyManualRedactions };
}
