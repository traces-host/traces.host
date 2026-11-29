import { traceJsonSchema } from "@traces-host/format";

/** JSON Schema for traces.host/v1 (generated from the zod source of truth). */
export const dynamic = "force-static";

export function GET(): Response {
  return Response.json(traceJsonSchema(), {
    headers: {
      "cache-control": "public, max-age=3600",
      "access-control-allow-origin": "*",
    },
  });
}
