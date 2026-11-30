import type { Trace } from "@traces-host/format";
import type { NerBackend, RedactOptions, RedactResult } from "@traces-host/redact";
import type { Clock } from "./clock.js";
import type { ServiceConfig } from "./config.js";
import type { Database } from "./db/client.js";
import type { Logger } from "./logger.js";
import type { JobQueue } from "./queue/jobs.js";
import type { BlobStore } from "./storage/blob-store.js";

/** Redaction engine entry points, injected so tests can mock them. */
export interface RedactDeps {
  redactTrace(trace: Trace, opts: RedactOptions): Promise<RedactResult>;
  /** Also adds `count` to the returned trace's `redaction.counts.manual`. */
  applyManualRedactions(trace: Trace, strings: string[]): { trace: Trace; count: number };
  /** Server NER backend (privacy-filter). null → rules-only server pass. */
  ner: NerBackend | null;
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

/** Real redaction engine from @traces-host/redact. */
export async function defaultRedactDeps(ner: NerBackend | null = null): Promise<RedactDeps> {
  const mod = await import("@traces-host/redact");
  return { redactTrace: mod.redactTrace, applyManualRedactions: mod.applyManualRedactions, ner };
}
