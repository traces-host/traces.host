/**
 * traces.host error tracker (docs/plans/BETA_READINESS_PLAN.md I3): receives error reports from
 * web, the worker and the gateway, groups them into issues, alerts a webhook on new issues and
 * regressions, and shows them to admins who sign in through traces.host. Plain `node:http`, its
 * own Postgres, the same shape as apps/gateway.
 */
import { createServer } from "node:http";
import { createLogger } from "@traces-host/core-server/errors";
import { createApp } from "./app.js";
import { loadErrorsEnv } from "./config.js";
import { createDb } from "./db/client.js";
import { nodeListener } from "./node.js";

/** How often the retention sweep runs (when ERRORS_EVENT_RETENTION_DAYS is set). */
const RETENTION_INTERVAL_MS = 60 * 60_000;
/** How often ended alert-cap windows are summarised when no ingest does it first. */
const ALERT_SUMMARY_INTERVAL_MS = 60_000;

async function main(): Promise<void> {
  const env = loadErrorsEnv();
  const log = createLogger({ level: env.logLevel, name: "errors" });
  const { db, close: closeDb } = createDb(env.databaseUrl);
  const app = createApp({ db, config: env.config, logger: log });

  if (env.config.ingestKeys.length === 0) {
    log.warn("ERRORS_INGEST_KEYS is empty: every ingest request is refused");
  }
  if (!env.config.signIn) {
    log.warn(
      { missing: env.config.signInProblems },
      "sign-in is not configured: the UI answers 503",
    );
  }

  let retention: ReturnType<typeof setInterval> | null = null;
  if (env.config.eventRetentionDays !== null) {
    const sweep = () =>
      app
        .runRetention()
        .then((r) => r && (r.events > 0 || r.issues > 0) && log.info(r, "retention sweep"))
        .catch((err) => log.error({ err }, "retention sweep failed"));
    retention = setInterval(sweep, RETENTION_INTERVAL_MS);
    retention.unref();
    void sweep();
  }

  let summaries: ReturnType<typeof setInterval> | null = null;
  if (env.config.alertMaxPerServicePerHour !== null) {
    summaries = setInterval(() => app.sendAlertSummaries(), ALERT_SUMMARY_INTERVAL_MS);
    summaries.unref();
  }

  const server = createServer(nodeListener(app, log));
  server.requestTimeout = 30_000;
  server.headersTimeout = 15_000;
  server.keepAliveTimeout = 65_000;
  // `::` covers IPv4 and IPv6; Railway's private network is IPv6.
  server.listen(env.port, "::", () => {
    log.info(
      {
        port: env.port,
        services: env.config.ingestKeys.map((k) => k.service),
        alerts: env.config.alertWebhookUrl !== null,
        alertCapPerServicePerHour: env.config.alertMaxPerServicePerHour,
        alertMutedServices: env.config.alertMutedServices,
        retentionDays: env.config.eventRetentionDays,
      },
      "error tracker started",
    );
  });

  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    log.info({ signal }, "shutting down");
    if (retention) clearInterval(retention);
    if (summaries) clearInterval(summaries);
    server.close();
    server.closeIdleConnections();
    try {
      await app.idle();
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
  console.error("error tracker failed to start:", err instanceof Error ? err.message : err);
  process.exit(1);
});
