/**
 * traces.host inference gateway (docs/plans/AGENT_PLAN.md §4): the agent-only `/tc/1/*` API in front
 * of the admin-configured Anthropic and OpenAI-compatible upstreams. Plain `node:http`, because
 * it holds long streams and scales differently from the Next.js app.
 */
import { createServer } from "node:http";
import {
  createDb,
  createInferenceRuntimeService,
  createLogger,
  dbProfileOptions,
  errorReporterFromEnv,
  installProcessErrorHandlers,
  safeError,
  serviceConfig,
  systemClock,
} from "@traces-host/core-server";
import { loadGatewayEnv } from "./config.js";
import { createGateway } from "./gateway.js";
import { createNodeListener } from "./node.js";

/**
 * Railway sends SIGKILL `drainingSeconds` (75) after SIGTERM, so shutdown is budgeted from
 * SIGTERM: in-flight streams get 60 s, the usage writes and the spool's last flush run until
 * 68 s, closing the database pool takes at most 5 s more, and at 73 s the process exits whatever
 * is left (logged first), so the logs and the error report always get out.
 */
const DRAIN_TIMEOUT_MS = 60_000;
const CLOSE_DEADLINE_MS = 68_000;
const HARD_EXIT_MS = 73_000;

// First, so even a startup failure is reported (docs/plans/BETA_READINESS_PLAN.md I3).
const reporter = errorReporterFromEnv(process.env, {
  onDrop: (count, reason) => console.warn(`error reports dropped: ${count} (${reason})`),
});
// Errors nothing caught: logged scrubbed at fatal (so reported), flushed, then exit 1, as Node
// would have exited anyway (packages/core-server/src/errors/process.ts).
installProcessErrorHandlers({
  logger: createLogger({ name: "gateway", onError: reporter.captureLog }),
  reporter,
});

async function main(): Promise<void> {
  const env = loadGatewayEnv();
  // error and fatal lines are reported to the error tracker too.
  const log = createLogger({ level: env.logLevel, name: "gateway", onError: reporter.captureLog });
  const { db, close: closeDb } = createDb(env.databaseUrl, {
    ...dbProfileOptions("gateway"),
    max: 10,
  });
  const runtime = createInferenceRuntimeService({
    db,
    clock: systemClock,
    config: serviceConfig({ secretBox: env.secretBox }),
  });
  const gateway = createGateway({
    runtime,
    clock: systemClock,
    fetch: globalThis.fetch,
    config: env.gateway,
    logger: log,
  });
  gateway.start();

  const server = createServer(createNodeListener(gateway.handle, log));
  // Bounds receiving the whole request (headers and body), not the response: long streams are
  // unaffected, and the gateway gives the body itself 60 s (PRODUCTION_READINESS_PLAN.md G4).
  server.requestTimeout = 120_000;
  server.keepAliveTimeout = 65_000;
  server.listen(env.port, "::", () => {
    log.info({ port: env.port, minAgentVersion: env.gateway.minAgentVersion }, "gateway started");
  });

  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    log.info({ signal, active: gateway.activeRequests() }, "shutting down: draining streams");
    const startedAt = Date.now();
    setTimeout(() => {
      log.error("shutdown ran past its budget; exiting now");
      process.exit(1);
    }, HARD_EXIT_MS).unref();
    server.close();
    server.closeIdleConnections();
    const deadline = startedAt + DRAIN_TIMEOUT_MS;
    while (gateway.activeRequests() > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 250));
    }
    if (gateway.activeRequests() > 0) {
      log.warn({ active: gateway.activeRequests() }, "drain timeout: closing remaining streams");
    }
    server.closeAllConnections();
    // Let the disconnect callbacks run so cut-off streams queue their usage rows.
    await new Promise((r) => setTimeout(r, 100));
    try {
      // Aborted streams record their usage on the way out; wait for that, then flush key stamps.
      await gateway.close({
        signal: AbortSignal.timeout(Math.max(0, startedAt + CLOSE_DEADLINE_MS - Date.now())),
      });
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
  console.error("gateway failed to start:", safeError(err));
  reporter.capture(err, { level: "fatal", label: "gateway failed to start" });
  await reporter.flush();
  process.exit(1);
});
