/**
 * traces.host background worker: pg-boss consumers for trace.process, export.build,
 * reputation.recompute, ranking.hot-refresh, cleanup and github.refresh, plus their schedules.
 */
import {
  createDb,
  createJobRunner,
  createLogger,
  createServices,
  defaultRedactDeps,
  type JobName,
  type Logger,
  loadConfig,
  PgBossJobQueue,
  S3BlobStore,
  systemClock,
} from "@traces-host/core-server";
import type { NerBackend } from "@traces-host/redact";
import { registerConsumers } from "./consumers.js";

/** Loads the server NER model once, on first use. Failure → warn and continue rules-only. */
function lazyNer(
  opts: { enabled: boolean; cacheDir: string },
  log: Logger,
): () => Promise<NerBackend | null> {
  let p: Promise<NerBackend | null> | null = null;
  return () => {
    p ??= (async () => {
      if (!opts.enabled) {
        log.warn("NER disabled (NER_ENABLED=false): server redaction runs rules-only");
        return null;
      }
      try {
        const { loadNerBackend } = await import("@traces-host/redact-ner");
        const backend = await loadNerBackend({ model: "privacy-filter", cacheDir: opts.cacheDir });
        if (!backend)
          log.warn("privacy-filter NER backend unavailable: server redaction runs rules-only");
        else log.info({ backend: backend.name }, "NER backend loaded");
        return backend;
      } catch (err) {
        log.warn({ err }, "failed to load NER backend: server redaction runs rules-only");
        return null;
      }
    })();
    return p;
  };
}

async function main(): Promise<void> {
  const config = loadConfig();
  const log = createLogger({ level: config.logLevel, name: "worker" });
  const { db, close: closeDb } = createDb(config.databaseUrl, {
    max: config.workerConcurrency * 2 + 2,
  });
  const blobs = new S3BlobStore(config.s3);
  const queue = PgBossJobQueue.create(config.databaseUrl, {
    schedule: true,
    max: config.workerConcurrency + 4,
  });
  queue.boss.on("error", (err) => log.error({ err }, "pg-boss error"));

  const redact = await defaultRedactDeps(null);
  const getNer = lazyNer(config.ner, log);
  const services = createServices({
    db,
    blobs,
    queue,
    clock: systemClock,
    config: config.service,
    redact,
    logger: log,
  });
  const runner = createJobRunner(services);

  await queue.boss.start();
  await queue.ensureQueues();
  await registerConsumers(queue.boss, runner, {
    concurrency: config.workerConcurrency,
    logger: log,
    beforeJob: async (name: JobName) => {
      if (name === "trace.process" && redact.ner === null) redact.ner = await getNer();
    },
  });
  log.info({ concurrency: config.workerConcurrency }, "worker started");

  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    log.info({ signal }, "shutting down: finishing active jobs");
    try {
      await queue.boss.stop({ graceful: true, timeout: 60_000 });
      await closeDb();
    } catch (err) {
      log.error({ err }, "error during shutdown");
      process.exitCode = 1;
    }
    process.exit();
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

main().catch((err) => {
  console.error("worker failed to start:", err);
  process.exit(1);
});
