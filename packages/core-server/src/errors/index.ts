/**
 * `@traces-host/core-server/errors`: the error reporter, the tracker's ingest format and the
 * scrubbing helpers, without the rest of core-server (apps/errors imports only this).
 */
export {
  type CreateLoggerOptions,
  createLogger,
  type ErrorLogEntry,
  isValueField,
  type Logger,
  safeError,
  scrubErrorMessage,
  scrubErrorText,
} from "../logger.js";
export {
  EXIT_FLUSH_TIMEOUT_MS,
  type ExitOptions,
  exitAfterFlush,
  flushWithin,
  installProcessErrorHandlers,
  type ProcessErrorHandlerOptions,
  type ProcessErrorHandlers,
  type ProcessEvents,
} from "./process.js";
export {
  buildEvent,
  cleanPath,
  cleanTags,
  contextFromLog,
  createErrorReporter,
  type ErrorReporter,
  type ErrorReporterOptions,
  errorReporterFromEnv,
  exceptionFrom,
  type ReportContext,
  type ReportLevel,
} from "./reporter.js";
export { cleanFile, isInAppFile, MAX_FRAMES, parseStack, type StackFrame } from "./stack.js";
export {
  type EventContext,
  EventContextSchema,
  type ExceptionInfo,
  ExceptionSchema,
  INGEST_LIMITS,
  type IngestBatch,
  IngestBatchSchema,
  type IngestEvent,
  type IngestEventInput,
  IngestEventSchema,
  type IngestStackFrame,
  LEVELS,
  StackFrameSchema,
} from "./wire.js";
