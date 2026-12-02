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
  loadConfig,
  PgBossJobQueue,
  S3BlobStore,
  safeError,
  systemClock,
} from "@traces-host/core-server";
import { registerConsumers } from "./consumers.js";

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

  // Redaction runs in the CLI only; the worker never redacts (manual redactions run in web).
  const redact = await defaultRedactDeps();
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
  console.error("worker failed to start:", safeError(err));
  process.exit(1);
});
