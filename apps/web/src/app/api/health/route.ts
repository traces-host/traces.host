import { getServices } from "@/server/context";
import { webEnv } from "@/server/env";
import { reportError } from "@/server/error-sink";
import { json } from "@/server/http";

/**
 * Deploy healthcheck (Railway `healthcheckPath`). Confirms the process is serving and that its
 * configuration is valid. It does not query Postgres or the bucket: the pre-deploy migration
 * already proves the database is reachable, and an outage there should not fail deploys.
 */
export async function GET(): Promise<Response> {
  try {
    webEnv();
    await getServices();
    return json({ ok: true });
  } catch (err) {
    reportError(err, { label: "[health] configuration error" });
    return json({ ok: false }, { status: 503 });
  }
}
