import { json } from "@/server/http";
import { checkReadiness } from "@/server/readiness";

/**
 * Readiness for external uptime monitors: 200 when Postgres and the bucket answer, else 503.
 * Not the Railway healthcheck (that is /api/health, which stays config-only).
 */
export async function GET(): Promise<Response> {
  const r = await checkReadiness();
  return json(r, { status: r.ok ? 200 : 503 });
}
