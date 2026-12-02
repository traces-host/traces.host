import "server-only";
import { createLogger, type Logger } from "@traces-host/core-server";
import { captureLogEntry } from "./error-sink";

let instance: Logger | null = null;

/**
 * The web process's pino logger (docs/plans/BETA_READINESS_PLAN.md I3). `error` and `fatal`
 * lines, including the services' own (`ctx.logger`), go to the error tracker as well.
 */
export function webLogger(): Logger {
  instance ??= createLogger({
    level: process.env.LOG_LEVEL?.trim() || "info",
    name: "web",
    onError: captureLogEntry,
  });
  return instance;
}
