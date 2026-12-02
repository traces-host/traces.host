import { z } from "zod";
import { Trace } from "./schema.js";

export * from "./convert/openai-chat.js";
export * from "./derive.js";
export * from "./sanitize.js";
export * from "./schema.js";
export * from "./shapes.js";
export * from "./walk.js";

export const EXPORT_FORMATS = ["canonical", "openai-chat"] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];

/** JSON Schema for traces.host/v1, generated from the zod source of truth. */
export function traceJsonSchema(): Record<string, unknown> {
  return z.toJSONSchema(Trace, { target: "draft-2020-12", io: "output" }) as Record<
    string,
    unknown
  >;
}

export type ParseTraceResult = { ok: true; trace: Trace } | { ok: false; issues: string[] };

/** Validates untrusted input against traces.host/v1. */
export function parseTrace(input: unknown): ParseTraceResult {
  const r = Trace.safeParse(input);
  if (r.success) return { ok: true, trace: r.data };
  return {
    ok: false,
    issues: r.error.issues.slice(0, 20).map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`),
  };
}
