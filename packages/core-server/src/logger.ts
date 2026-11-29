import { type Logger, pino } from "pino";

export type { Logger };

export function createLogger(opts: { level?: string; name?: string } = {}): Logger {
  return pino({
    name: opts.name ?? "traces-host",
    level: opts.level ?? "info",
    // Never log presigned URLs or credentials by accident.
    redact: {
      paths: ["*.url", "*.putUrl", "*.downloadUrl", "*.secretAccessKey", "*.password"],
      censor: "[redacted]",
    },
  });
}

/** Logger that drops everything (default for tests). */
export const silentLogger: Logger = pino({ level: "silent" });
