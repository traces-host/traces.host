/**
 * traces.host background worker: pg-boss consumers for trace.process, export.build,
 * reputation.recompute, ranking.hot-refresh, cleanup and github.refresh, plus their schedules.
 */
import {
  createDb,
  createJobRunner,
  createLogger,
  createServices,
  dbProfileOptions,
  defaultRedactDeps,
  errorReporterFromEnv,
  exitAfterFlush,
  installProcessErrorHandlers,
  loadConfig,
  PgBossJobQueue,
  S3BlobStore,
  safeError,
  systemClock,
  writeCanarySentinel,
} from "@traces-host/core-server";
import { registerConsumers, totalConcurrency, workerPoolSize } from "./consumers.js";
import { createWorkerHealth, parseHealthPort } from "./health.js";

// First, so even a startup failure is reported (docs/plans/BETA_READINESS_PLAN.md I3).
const reporter = errorReporterFromEnv(process.env, {
  onDrop: (count, reason) => console.warn(`error reports dropped: ${count} (${reason})`),
});
// Errors nothing caught: logged scrubbed at fatal (so reported), flushed, then exit 1, as Node
// would have exited anyway (packages/core-server/src/errors/process.ts).
installProcessErrorHandlers({
  logger: createLogger({ name: "worker", onError: reporter.captureLog }),
  reporter,
});

async function main(): Promise<void> {
  const config = loadConfig();
  // error and fatal lines (pg-boss errors, final job failures, the canary) are reported too.
  const log = createLogger({
    level: config.logLevel,
    name: "worker",
    onError: reporter.captureLog,
  });
  const concurrency = {
    process: config.worker.processConcurrency,
    export: config.worker.exportConcurrency,
  };
  // One connection per handler that can run at once, so none waits for the pool
  // (docs/plans/BETA_READINESS_PLAN.md §C14; the budget is in docs/DEPLOY.md).
  const { db, close: closeDb } = createDb(config.databaseUrl, {
    ...dbProfileOptions("worker"),
    max: workerPoolSize(concurrency),
  });
  const blobs = new S3BlobStore(config.s3);
  const queue = PgBossJobQueue.create(config.databaseUrl, {
    schedule: true,
    max: config.workerConcurrency + 4,
  });
  queue.boss.on("error", (err) => log.error({ err }, "pg-boss error"));

  // GET /healthz for Railway's deploy healthcheck, plus a watchdog that exits after 5 minutes
  // unhealthy so the restart policy brings the worker back (docs/plans/BETA_READINESS_PLAN.md
  // §C15). Its own connection, so busy job queries can't starve the ping.
  const healthDb = createDb(config.databaseUrl, { max: 1 });
  const health = createWorkerHealth({
    boss: queue.boss,
    ping: () => healthDb.db.execute("select 1"),
    logger: log,
    // The watchdog's fatal line is reported; post it before exiting (bounded wait).
    exit: exitAfterFlush(reporter),
  });
  const healthPort = parseHealthPort(process.env.PORT);
  if (healthPort === undefined) log.warn("PORT is unset: no /healthz listener");
  else await health.listen(healthPort);
  health.start();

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
  await registerConsumers(queue.boss, runner, { concurrency, logger: log });
  health.markStarted();
  log.info({ concurrency, handlers: totalConcurrency(concurrency), healthPort }, "worker started");

  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    health.markStopping();
    log.info({ signal }, "shutting down: finishing active jobs");
    try {
      await queue.boss.stop({ graceful: true, timeout: 60_000 });
      await health.close();
      await Promise.all([closeDb(), healthDb.close()]);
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
