/**
 * The error tracker's ingest format (`POST /api/ingest` on apps/errors), shared by the
 * reporter that sends it and the tracker that validates it. Unknown fields are dropped on
 * parse. The service is not part of an event: the tracker takes it from the ingest key.
 */
import { z } from "zod";

/** Protocol limits. The tracker also caps the request size in bytes. */
export const INGEST_LIMITS = {
  eventsPerBatch: 100,
  messageChars: 8_000,
  stackChars: 16_000,
  causeDepth: 5,
  tagCount: 20,
  tagChars: 200,
} as const;

const shortText = (max: number) => z.string().max(max);

export const StackFrameSchema = z.object({
  function: shortText(200).optional(),
  file: shortText(500).optional(),
  line: z.number().int().min(0).max(10_000_000).optional(),
  column: z.number().int().min(0).max(10_000_000).optional(),
  inApp: z.boolean().default(false),
});

export interface ExceptionInfo {
  type: string;
  message: string;
  /** Postgres SQLSTATE or Node error code, when the error had one. */
  code?: string;
  stack?: string;
  frames: z.infer<typeof StackFrameSchema>[];
  cause?: ExceptionInfo;
}

function exceptionSchema(depth: number): z.ZodType<ExceptionInfo, ExceptionInfo> {
  const base = {
    type: shortText(200),
    message: shortText(INGEST_LIMITS.messageChars),
    code: shortText(64).optional(),
    stack: shortText(INGEST_LIMITS.stackChars).optional(),
    frames: z.array(StackFrameSchema).max(100).default([]),
  };
  const schema =
    depth >= INGEST_LIMITS.causeDepth
      ? z.object(base)
      : z.object({ ...base, cause: exceptionSchema(depth + 1).optional() });
  return schema as unknown as z.ZodType<ExceptionInfo, ExceptionInfo>;
}

export const ExceptionSchema = exceptionSchema(0);

const TagValue = z.union([shortText(INGEST_LIMITS.tagChars), z.number(), z.boolean()]);

export const EventContextSchema = z.object({
  reqId: shortText(128).optional(),
  method: shortText(16).optional(),
  path: shortText(500).optional(),
  status: z.number().int().min(0).max(999).optional(),
  job: shortText(100).optional(),
  tags: z
    .record(shortText(64), TagValue)
    .refine((t) => Object.keys(t).length <= INGEST_LIMITS.tagCount, {
      message: `at most ${INGEST_LIMITS.tagCount} tags`,
    })
    .optional(),
});

export const LEVELS = ["warning", "error", "fatal"] as const;

export const IngestEventSchema = z.object({
  /** When the error happened, by the sender's clock (the tracker records its own time too). */
  timestamp: z.iso.datetime({ offset: true }).optional(),
  level: z.enum(LEVELS).default("error"),
  environment: shortText(64).optional(),
  release: shortText(64).optional(),
  message: shortText(INGEST_LIMITS.messageChars),
  exception: ExceptionSchema.optional(),
  context: EventContextSchema.optional(),
});

export const IngestBatchSchema = z.object({
  events: z.array(IngestEventSchema).min(1).max(INGEST_LIMITS.eventsPerBatch),
});

export type IngestStackFrame = z.infer<typeof StackFrameSchema>;
export type EventContext = z.infer<typeof EventContextSchema>;
export type IngestEvent = z.infer<typeof IngestEventSchema>;
/** What a sender builds (defaults filled in by the schema are optional here). */
export type IngestEventInput = z.input<typeof IngestEventSchema>;
export type IngestBatch = z.infer<typeof IngestBatchSchema>;
