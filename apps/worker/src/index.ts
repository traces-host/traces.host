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
  errorReporterFromEnv,
  loadConfig,
  PgBossJobQueue,
  S3BlobStore,
  safeError,
  systemClock,
  writeCanarySentinel,
} from "@traces-host/core-server";
import { registerConsumers } from "./consumers.js";

// First, so even a startup failure is reported (docs/plans/BETA_READINESS_PLAN.md I3).
const reporter = errorReporterFromEnv(process.env, {
  onDrop: (count, reason) => console.warn(`error reports dropped: ${count} (${reason})`),
});

async function main(): Promise<void> {
  const config = loadConfig();
  // error and fatal lines (pg-boss errors, final job failures, the canary) are reported too.
  const log = createLogger({
    level: config.logLevel,
    name: "worker",
    onError: reporter.captureLog,
  });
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
  // The ops.canary schedule reads this back; a failure here is what it would catch.
  await writeCanarySentinel(blobs, systemClock).catch((err) =>
    log.fatal({ err }, "bucket canary: writing the sentinel object failed"),
  );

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
      await reporter.close();
    } catch (err) {
      log.error({ err }, "error during shutdown");
      process.exitCode = 1;
    }
    process.exit();
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

main().catch(async (err) => {
  console.error("worker failed to start:", safeError(err));
  reporter.capture(err, { level: "fatal", label: "worker failed to start" });
  await reporter.flush();
  process.exit(1);
});
