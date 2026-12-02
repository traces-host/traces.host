/** A recording ErrorReporter for web tests (installed with setErrorReportersForTesting). */
import type { ErrorReporter, IngestEventInput } from "@traces-host/core-server";
import type { ErrorLogEntry } from "@traces-host/core-server/errors";

export interface RecordingReporter extends ErrorReporter {
  logs: ErrorLogEntry[];
  events: IngestEventInput[];
  captured: unknown[];
}

export function recordingReporter(enabled = true): RecordingReporter {
  const r: RecordingReporter = {
    enabled,
    logs: [],
    events: [],
    captured: [],
    capture: (err) => void r.captured.push(err),
    captureEvent: (e) => void r.events.push(e),
    captureLog: (entry) => void r.logs.push(entry),
    flush: async () => {},
    close: async () => {},
  };
  return r;
}
